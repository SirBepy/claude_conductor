import { invoke } from "../../shared/ipc";
import { type ToolTally } from "../../shared/chat/tool-meta";
import { ToolTallyRow } from "./session-tally";
import type { SessionMeta } from "../../shared/chat/chat-renderer";
import type { GitInfo, ContextStatus } from "../../types/ipc.generated";
import { type ChipType } from "./statusline-catalog";
import { getChatRendererSnapshot } from "../../shared/chat/chat-renderer-bridge";
import { sessionEvents } from "../../shared/chat/event-store";
import { isPendingSessionId } from "../../shared/chat/pending-session-id";
import {
  activeProfile,
  tickTimer,
  updateRowFades,
  stopRowFades,
  hasChip,
  wantsCounts,
  wantsContext,
  wantsTimer,
  wantsDrain,
  wantsGit,
  withForcedAccountChip,
  withForcedModelEffortChip,
  gitInfoCache,
  metaCache,
  countsCache,
  ctxStatusCache,
  drainCache,
  type SessionCounts,
  type StatusbarOptions,
} from "./session-statusbar-helpers";
import { listCachedAccounts, getCachedAccount } from "../../shared/accounts-cache";
import { ensureProviderUsageWatch, type ProviderUsageMap, type ProviderUsageWatch } from "../../shared/provider-usage-watch";
import { providerLimitStatus } from "../../shared/account-limit-status";
import { singleFlight } from "../../shared/single-flight";
import { renderChip as renderChipHtml, type ChipRenderCtx, type ChipAccount } from "./statusbar-chips";
import type { MachineAccountList } from "../../shared/api";
import {
  refreshCounts as fetchCounts,
  refreshContextStatus as fetchContextStatus,
  refreshGitInfo as fetchGitInfoData,
  refreshDirty as fetchDirty,
  resolveLiveCwd,
  startServersPoll as startServersPollData,
} from "./statusbar-data";
import {
  closeChipPopovers as closeAllChipPopovers,
  wireChipPopovers,
  type StatusbarPopovers,
  type ChipPopoverWireCtx,
} from "./session-statusbar-popovers";
import { DrainPopover } from "./drain-popover";
import { AiTodosChip } from "./ai-todos-chip";
import { ServersPopover } from "./servers-popover";
import { ImagesPopover } from "./images-popover";
import { CommitsPopover } from "./commits-popover";
import { GroupGitPopover } from "./group-git-popover";
import { cachedGroupGit, loadGroupGit, type GroupGitSpec, type GroupGitView } from "./group-git";
import { ModelEffortState } from "./session-statusbar-model-effort";
import { OverflowPopover, type OverflowPanelData } from "./overflow-popover";
import { loadStatuslineRows as loadRowsForActiveProfile } from "./session-statusbar-helpers";
import { onMobileViewportChange } from "../../shared/mobile-viewport";
import { visibleInterval } from "../../shared/visible-interval";
import { isRemote } from "../../shared/transport";
import { StatusbarEditor } from "./statusbar-edit";
import { playConfigBump } from "./config-bump";
export {
  loadStatuslineRows,
  saveStatuslineRows,
  loadStatuslineHideZero,
  saveStatuslineHideZero,
  migrateLegacyFields,
  shortModelName,
  formatDuration,
  fetchGitInfo,
  type StatusbarOptions,
} from "./session-statusbar-helpers";

const EMPTY_META: SessionMeta = { model: null, inputTokens: 0, hasThinking: false, totalCostUsd: 0, hasUsage: false };
const EMPTY_GIT_INFO: GitInfo = { branch: null, repo: null, ahead: null, behind: null, sha: null, insertions: null, deletions: null };

// Chip HTML builders live in statusbar-chips.ts (todo 748): a per-render
// ChipRenderCtx snapshot plus callback params replace the `this` reads that
// blocked the earlier ai_todo 98 attempt.
export class SessionStatusbar {
  private container: HTMLElement;
  private rows: ChipType[][];
  private meta: SessionMeta = EMPTY_META;
  private gitInfo: GitInfo = EMPTY_GIT_INFO;
  private gitInfoLoaded = false;
  private metaLoaded = false;
  private counts: SessionCounts | null = null;
  private countsLoaded = false;
  // Daemon-computed context occupancy is the SOLE source of truth for the
  // context chip (ai_todo 31 - the frontend no longer duplicates the
  // window-size heuristic as a fallback; see renderContext). null = not yet
  // fetched or unavailable.
  private ctxStatus: ContextStatus | null = null;
  // Uncommitted-file count for the `dirty` chip (via get_git_dirty IPC, cwd-based).
  private dirtyCount: number | null = null;
  private dirtyLoaded = false;
  // Set for a repo group's main chat: the `git` chip then sums every repo of the group.
  private groupSpec: GroupGitSpec | null;
  private groupGit: GroupGitView | null = null;
  private startedAt: string | null;
  private cwd: string | null;
  // Live working dir the git DATA chips (branch/sha/commits) resolve against.
  // Starts at the spawn `cwd`, then follows the AI into a worktree via
  // `session_live_cwd` (last cwd recorded in the transcript). refreshGitInfo
  // may reassign this back to the spawn `cwd` when the live location has no
  // repo at all, so the git chip still has something to show (ab23f6b3) -
  // which makes it unfit as "where is the AI actually sitting" (todo 921).
  private gitCwd: string | null;
  // True live location, untouched by refreshGitInfo's off-repo fallback.
  // folder/repo chips and driftLabel's "away" segment read this one instead
  // of gitCwd, so an off-repo cwd stays visible even while gitCwd (and the
  // git chip's branch/sha data) fall back to the chat's own repo.
  private liveCwd: string | null;
  // Mirrored chat (multi-machine federation, G10 in docs/multi-machine.md):
  // git/dirty/commits reads proxy to the owning peer via `sessionId` alone.
  // This flag gates what cannot: the folder-explorer button (launches THIS
  // machine's file manager), the todos read (sends `sessionId` only when set)
  // and the account chip (the host's accounts, and no move across machines).
  private mirrored: boolean;
  private sessionId: string | null;
  private modelEffort: ModelEffortState;
  private accountId: string | null;
  // The host machine's accounts for a mirrored chat; null for a local one.
  private hostAccounts: ChipAccount[] | null = null;
  private hostMachineId: string | null = null;
  // Only a failed read is retried: a successful empty list is the host's answer.
  private hostAccountsFailed = false;
  private hostAccountsInFlight = false;
  private destroyed = false;
  // The provider's figures for an Endpoint account's chip tooltip. The watch only starts once the chat's account is an Endpoint one.
  private providerWatch: ProviderUsageWatch | null = null;
  private providerMap: ProviderUsageMap = { usage: {}, tokens: {} };
  private onAccountClick: (() => void) | null;
  private onConfig: ((model: string | null, effort: string, effortEditable: boolean) => void) | null;
  // Global hide-at-zero: when true, count/tool chips resolving to 0 are omitted.
  private hideZero: boolean;
  private durationTimer: (() => void) | null = null;
  private animatedKeys = new Set<string>();
  private watchers = new Set<() => void>();
  private toolTally: ToolTally = { byType: [] };
  // Per-tool chips delegate their drill-down popover to this controller.
  private tally: ToolTallyRow;

  // Popover subsystems (each owns its own state, DOM, and event wiring).
  private drainPopover = new DrainPopover();
  private aiTodosChip = new AiTodosChip();
  private serversPopover = new ServersPopover();
  // Polls the server_supervisor for this project's running dev servers.
  private serversTimer: (() => void) | null = null;
  private imagesPopover = new ImagesPopover();
  private commitsPopover = new CommitsPopover();
  private groupGitPopover = new GroupGitPopover();
  private overflowPopover = new OverflowPopover();
  private mobileUnsub: (() => void) | null = null;
  // In-place layout editing (right-click the bar, or the chat menu). Desktop
  // only: the phone cannot save a layout.
  private layoutEditable: boolean;
  private editor: StatusbarEditor;
  private onContextMenu = (e: MouseEvent) => {
    if (!this.canEditLayout()) return;
    if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    void this.editor.enter();
  };

  constructor(container: HTMLElement, startedAt: string | null, rows: ChipType[][], opts: StatusbarOptions = {}) {
    this.container = container;
    this.startedAt = startedAt;
    this.rows = rows;
    this.cwd = opts.cwd ?? null;
    this.gitCwd = this.cwd;
    this.liveCwd = this.cwd;
    this.mirrored = opts.mirrored ?? false;
    this.groupSpec = opts.groupGit ?? null;
    this.groupGit = this.groupSpec ? cachedGroupGit(this.groupSpec) : null;
    this.sessionId = opts.sessionId ?? null;
    this.modelEffort = new ModelEffortState({
      effort: opts.effort ?? "",
      sessionModel: opts.sessionModel ?? null,
      readOnly: opts.readOnly ?? false,
      onEffortChange: opts.onEffortChange ?? null,
      onModelChange: opts.onModelChange ?? null,
    });
    this.accountId = opts.accountId ?? null;
    this.modelEffort.setAccountId(this.accountId);
    this.onAccountClick = opts.onAccountClick ?? null;
    this.onConfig = opts.onConfig ?? null;
    this.hideZero = opts.hideZero ?? true;
    this.layoutEditable = opts.layoutEditable ?? false;
    this.editor = new StatusbarEditor({
      container,
      hideZero: () => this.hideZero,
      repaint: () => this.render(),
      chipRenderer: () => {
        const ctx = this.chipRenderCtx();
        return (type) => renderChipHtml(type, ctx);
      },
      closePopovers: () => this.closeChipPopovers(),
      onLayout: (rows, profile, hideZero) => {
        this.hideZero = hideZero;
        // Only the profile this window renders feeds the live bar; editing the
        // other one is invisible here until a window of that kind mounts.
        if (profile === activeProfile()) { this.rows = rows; this.startRowData(rows); }
      },
    });
    this.container.addEventListener("contextmenu", this.onContextMenu);
    this.container.className = "session-statusbar";
    this.tally = new ToolTallyRow(this.container, () => this.sessionId);
    // Opening a tool-chip popover dismisses the statusbar-owned popovers, so at
    // most one popover is ever open.
    this.tally.setBeforeOpen(() => this.closeChipPopovers());
    this.mobileUnsub = onMobileViewportChange(() => void this.reloadRowsForViewport());

    if (this.gitCwd) {
      const cached = gitInfoCache.get(this.gitCwd);
      if (cached) { this.gitInfo = cached; this.gitInfoLoaded = true; }
    } else {
      this.gitInfoLoaded = true;
    }
    if (this.sessionId) {
      const cachedMeta = metaCache.get(this.sessionId);
      if (cachedMeta) { this.meta = cachedMeta; this.metaLoaded = true; }
      this.seedSessionCaches(this.sessionId);
    }

    if (this.mirrored && opts.machineId) {
      this.hostMachineId = opts.machineId;
      this.hostAccounts = [];
      void this.loadHostAccounts(opts.machineId);
    }

    this.render();
    this.startRowData(this.rows);
  }

  /** A failed read leaves the list empty, so the chip stays hidden rather
   *  than naming a local account the host does not have. `updateMeta` retries
   *  it, so a peer link that was still reconnecting at mount does not hide the
   *  chip for the life of the bar. */
  private async loadHostAccounts(machineId: string): Promise<void> {
    if (this.hostAccountsInFlight) return;
    this.hostAccountsInFlight = true;
    try {
      const list = await invoke<MachineAccountList>("list_machine_accounts", { machineId, cwd: this.cwd });
      this.hostAccounts = list?.accounts ?? [];
      this.hostAccountsFailed = false;
      // A fetch that lands after destroy() would repaint a detached container.
      if (!this.destroyed) this.render();
    } catch (e) {
      this.hostAccountsFailed = true;
      console.warn("[statusbar] list_machine_accounts failed", e);
    } finally {
      this.hostAccountsInFlight = false;
    }
  }

  /** Start the fetches/timers behind whichever chips `rows` carries. Also runs
   *  when the layout editor adds a chip, so it fills in without a remount. */
  private startRowData(rows: ChipType[][]): void {
    if (wantsTimer(rows) && !this.durationTimer) this.startTimer();
    if (wantsCounts(rows)) void this.refreshCounts();
    if (wantsContext(rows)) void this.refreshContextStatus();
    // Resolve the live git cwd (may follow the AI into a worktree), then fetch
    // git info + dirty against it. Owns all git fetching for live sessions.
    // Also runs for a mirrored chat (G10 in docs/multi-machine.md):
    // `resolveGitCwd`/`refreshGitInfo`/`refreshDirty` all send `this.sessionId`
    // alongside `cwd`, which the daemon forwards one hop to the owning peer -
    // `cwd` itself is never read locally for a mirrored chat.
    if (wantsGit(rows)) void this.resolveGitCwd();
    if (wantsGit(rows)) void this.refreshGroupGit();
    if (hasChip(rows, "ai_todos") && this.cwd) {
      void this.aiTodosChip.refresh(this.cwd, () => this.render(), this.mirrored ? this.sessionId : null);
    }
    if (wantsDrain(rows)) void this.refreshDrain();
    if (hasChip(rows, "servers") && this.cwd && !this.serversTimer) this.startServersPoll();
  }

  /** True when this bar offers in-place layout editing right now. */
  canEditLayout(): boolean {
    return this.layoutEditable && !isRemote();
  }

  /** Enter edit mode (chat menu entry point; right-click is wired above). */
  beginLayoutEdit(): void {
    if (this.canEditLayout()) void this.editor.enter();
  }

  /** Seed counts/ctxStatus/drain from cache for `id`. Meta is constructor-only
   *  (see the constructor's own cache block): setSessionId intentionally
   *  leaves it, since the session's own model/usage meta arrives via
   *  updateMeta as soon as the chat mounts, not from this cache. */
  private seedSessionCaches(id: string): void {
    const cachedCounts = countsCache.get(id);
    if (cachedCounts) { this.counts = cachedCounts; this.countsLoaded = true; }
    const cachedCtx = ctxStatusCache.get(id);
    if (cachedCtx) this.ctxStatus = cachedCtx;
    const cachedDrain = drainCache.get(id);
    if (cachedDrain) this.drainPopover.drain = cachedDrain;
  }

  /** Servers are external processes with no event stream, so poll on a light
   *  interval; the popover only re-renders the bar when the list changes. */
  private startServersPoll(): void {
    const cwd = this.cwd;
    if (!cwd) return;
    this.serversTimer = startServersPollData(() => void this.serversPopover.refresh(cwd, () => this.render()));
  }

  /** Resolve the session's live working dir (the AI may have moved into a
   *  worktree) and refresh git info + dirty against it. Falls back to the spawn
   *  cwd when the live lookup is unavailable. */
  private async resolveGitCwd(): Promise<void> {
    const spawn = this.cwd;
    if (!spawn) return;
    const effective = this.sessionId ? await resolveLiveCwd(this.sessionId, spawn) : spawn;
    const changed = effective !== this.gitCwd;
    this.gitCwd = effective;
    this.liveCwd = effective;
    // Seed instantly from cache for the new dir (a revisit paints without flicker).
    if (changed) {
      const cached = gitInfoCache.get(effective);
      if (cached) { this.gitInfo = cached; this.gitInfoLoaded = true; this.render(); }
    }
    await this.refreshGitInfo();
    if (hasChip(this.rows, "dirty")) await this.refreshDirty();
    // Folder chip renders from gitCwd; repaint if it moved off the spawn dir.
    if (changed) this.render();
  }

  // Both commands re-scan the whole transcript on the blocking pool, and a
  // live turn asks for them on every usage line - single-flight keeps that to
  // one scan at a time plus one trailing rerun.
  private readonly refreshCounts = singleFlight(() => this.fetchCountsNow());
  private readonly refreshContextStatus = singleFlight(() => this.fetchContextStatusNow());

  private async fetchCountsNow(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    await fetchCounts({
      sessionId: sid,
      isCurrent: () => this.sessionId === sid,
      onClear: () => { this.counts = null; this.countsLoaded = false; this.render(); },
      onUpdate: (counts) => { this.counts = counts; this.countsLoaded = true; this.render(); },
    });
  }

  private async fetchContextStatusNow(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    await fetchContextStatus({
      sessionId: sid,
      isCurrent: () => this.sessionId === sid,
      hadUsage: this.meta.hasUsage,
      hasCtxStatus: () => !!this.ctxStatus,
      allowRetry: true,
      onResult: (r) => { this.ctxStatus = r; this.render(); },
      scheduleRetry: (fn) => setTimeout(fn, 1500),
    });
  }

  /** A live cwd outside any repo answers with a null branch, and renderGitChip
   *  prints NOTHING without one - so one `cd` into an install or temp dir takes
   *  the whole chip down, ahead count included. The chat's own repo beats an
   *  empty statusbar, so retry there once (bounded: cwd === this.cwd). */
  /** Re-fetch the git chip after a push / pull / checkout made elsewhere
   *  (Code mode). */
  refreshGit(): void {
    void this.refreshGitInfo();
    void this.refreshGroupGit();
  }

  /** Switches the `git` chip to the group's combined one once the chat is known to be a group's
   *  main chat (resolved after the bar is up, so a chat open never waits on it). */
  setGroupGit(spec: GroupGitSpec | null): void {
    if (this.destroyed || this.groupSpec === spec) return;
    this.groupSpec = spec;
    this.groupGit = spec ? cachedGroupGit(spec) : null;
    this.render();
    void this.refreshGroupGit();
  }

  /** Re-reads every repo of the group behind the combined chip. Single-flight, like the
   *  counts reads: a turn's finish and a push both ask, and one scan per repo is enough. */
  private readonly refreshGroupGit = singleFlight(() => this.fetchGroupGitNow());

  private async fetchGroupGitNow(): Promise<void> {
    const spec = this.groupSpec;
    if (!spec) return;
    const view = await loadGroupGit(spec);
    if (this.destroyed || this.groupSpec !== spec) return;
    this.groupGit = view;
    this.render();
  }

  private async refreshGitInfo(): Promise<void> {
    const cwd = this.gitCwd;
    if (!cwd) return;
    let offRepo = false;
    await fetchGitInfoData({
      cwd,
      sessionId: this.sessionId,
      isCurrent: () => this.gitCwd === cwd,
      onSuccess: (info) => {
        // `info` is null from a transport that degrades an unwired command;
        // that is not an off-repo cwd and retrying elsewhere can't fix it.
        if (info && !info.branch && this.cwd && cwd !== this.cwd) { offRepo = true; return; }
        this.updateGitInfo(info);
      },
      onUnavailable: () => { this.gitInfoLoaded = true; this.render(); },
    });
    if (offRepo) {
      // Only gitCwd (the git-DATA source) falls back here - liveCwd stays at
      // the AI's true off-repo location so folder/repo/driftLabel don't lie
      // about where it actually is (todo 921).
      this.gitCwd = this.cwd;
      await this.refreshGitInfo();
    }
  }

  private async refreshDirty(): Promise<void> {
    const cwd = this.gitCwd;
    if (!cwd) return;
    await fetchDirty({
      cwd,
      sessionId: this.sessionId,
      isCurrent: () => this.gitCwd === cwd,
      onSuccess: (count) => { this.dirtyCount = count; this.dirtyLoaded = true; this.render(); },
      onUnavailable: () => { this.dirtyLoaded = true; this.render(); },
    });
  }

  private async refreshDrain(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    await this.drainPopover.refresh(sid, () => this.render(), () => {
      const anchor = this.container.querySelector<HTMLElement>(".sb-drain-btn");
      if (anchor) this.drainPopover.open(anchor);
    });
  }

  updateMeta(meta: SessionMeta): void {
    const turnJustCompleted = !this.meta.hasUsage && meta.hasUsage;
    this.meta = meta;
    this.metaLoaded = true;
    if (this.sessionId) metaCache.set(this.sessionId, meta);
    this.render();
    if (this.hostMachineId && this.hostAccountsFailed) void this.loadHostAccounts(this.hostMachineId);
    if (wantsCounts(this.rows)) void this.refreshCounts();
    if (wantsContext(this.rows)) void this.refreshContextStatus();
    if (wantsDrain(this.rows)) void this.refreshDrain();
    // Re-resolve the live cwd too: the completed turn may have moved the AI
    // into (or out of) a worktree.
    if (turnJustCompleted && this.cwd) {
      if (wantsGit(this.rows)) void this.resolveGitCwd();
      else void this.refreshGitInfo();
      void this.refreshGroupGit();
    }
  }

  updateGitInfo(info: GitInfo): void {
    // A transport that silently degrades an unwired command answers null, and
    // one null here takes the whole bar's render down with it.
    this.gitInfo = info ?? EMPTY_GIT_INFO;
    this.gitInfoLoaded = true;
    if (this.gitCwd) gitInfoCache.set(this.gitCwd, info);
    this.render();
    if (hasChip(this.rows, "dirty")) void this.refreshDirty();
  }

  updateToolTally(t: ToolTally): void {
    this.toolTally = t;
    this.render();
    this.tally.update(t);
  }

  /** Wire the shared custom-view provider (the chat renderer's message-derived
   *  HTML) so the tool-chip popovers reuse the in-chat Read/File-Changes/Skills/
   *  Questions views. Forwarded to the ToolTallyRow controller. */
  setToolViewProvider(fn: (tool: string) => string | null): void {
    this.tally.setCustomViewProvider(fn);
  }

  /** True when `cwd` still matches the live git cwd (may have moved via
   *  resolveGitCwd since a caller's own fetch for `cwd` started). */
  isCurrentCwd(cwd: string): boolean {
    return this.gitCwd === cwd;
  }

  setSessionId(id: string): void {
    this.sessionId = id;
    this.counts = null;
    this.countsLoaded = false;
    this.ctxStatus = null;
    this.drainPopover.drain = null;
    this.drainPopover.close();
    this.seedSessionCaches(id);
    this.render();
    if (wantsCounts(this.rows)) void this.refreshCounts();
    if (wantsContext(this.rows)) void this.refreshContextStatus();
    if (wantsDrain(this.rows)) void this.refreshDrain();
    // Fallback for fast turns that complete before the JS event-store listener
    // is set up (the live turn_usage event is dropped). Re-check after 3 s; by
    // then any fast turn is done and the JSONL is definitely flushed.
    if (wantsContext(this.rows) && id && !isPendingSessionId(id)) {
      setTimeout(() => {
        if (this.sessionId === id && !this.ctxStatus) void this.refreshContextStatus();
      }, 3000);
    }
  }

  /** Repaint the account chip after an in-place account switch. That switch
   *  keeps the session id, so nothing remounts the statusbar for us and the
   *  chip would otherwise keep naming the account the chat just left. */
  setAccountId(id: string | null): void {
    if (this.accountId === id) return;
    this.accountId = id;
    this.modelEffort.setAccountId(id);
    this.render();
  }

  setReadOnlyEffort(readOnly: boolean): void {
    if (this.modelEffort.setReadOnlyEffort(readOnly)) this.render();
  }

  /** Follows the registry's model and effort for the chat on screen. They change
   *  outside this bar: turning "Use subchats" on raises the chat's effort to high
   *  (model unchanged) in the registry (applied at its next send), and a draft's pick is
   *  replaced by what the daemon actually started. Empty values are skipped, since
   *  a row that never recorded either says nothing. */
  syncModelEffort(model: string | null | undefined, effort: string | null | undefined): void {
    let changed = false;
    if (model && this.modelEffort.sessionModel !== model) {
      this.modelEffort.sessionModel = model;
      changed = true;
    }
    if (effort && this.modelEffort.effort !== effort) {
      this.modelEffort.effort = effort;
      changed = true;
    }
    if (changed) this.render();
  }

  /** Switches the model chip from draft-local editing to live editing once the
   *  real agent process has spawned (a draft's onModelChange must not survive
   *  into the started session, or picking a model would only update local
   *  state instead of calling set_session_model). */
  disableModelEdit(): void {
    if (this.modelEffort.disableModelEdit()) this.render();
  }

  /** Open (or dismiss) the model slider on `anchor`. Public because the pane
   *  header prints model/effort too and routes its own clicks here, so both
   *  surfaces share one popover and one commit path. `anchor` may sit outside
   *  this statusbar's container. */
  toggleModelPopover(anchor: HTMLElement): void {
    this.modelEffort.toggleModelPopover(
      anchor, this.sessionId, this.meta.model,
      () => this.closeChipPopovers(), () => this.render(),
    );
  }

  /** Effort's counterpart to `toggleModelPopover`. A read-only (external)
   *  session has no effort to set, so the click is swallowed here rather than
   *  in each caller. */
  toggleEffortPopover(anchor: HTMLElement): void {
    this.modelEffort.toggleEffortPopover(
      anchor, this.sessionId,
      () => this.closeChipPopovers(), () => this.render(),
    );
  }

  /** Open (or dismiss) the model and effort sliders together on `anchor`, which
   *  may sit outside this statusbar's container (the phone's bottom sheet). */
  toggleComboPopover(anchor: HTMLElement): void {
    this.modelEffort.toggleComboPopover(
      anchor, this.sessionId, this.meta.model,
      () => this.closeChipPopovers(), () => this.render(),
    );
  }

  /** What the chips are drawn from, for a surface that draws its own (the phone's
   *  bottom sheet). `watch` fires after every repaint of this bar. */
  snapshot(): ChipRenderCtx { return this.chipRenderCtx(); }

  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => { this.watchers.delete(fn); };
  }

  /** Reads git and context even when the saved layout carries neither chip. */
  loadSheetData(): void {
    void this.resolveGitCwd();
    void this.refreshGroupGit();
    void this.refreshContextStatus();
  }

  openAccountPicker(): void { this.onAccountClick?.(); }

  /** Alt+1-4 (shortcuts registered in sessions-dom-wiring.ts). `slot` is
   *  0-based. */
  async pickModelSlot(slot: number): Promise<void> {
    const dir = await this.modelEffort.pickModelSlot(slot, this.sessionId, this.meta.model, () => this.render());
    if (dir !== null) playConfigBump("model", dir);
  }

  /** Alt+Up/Down. */
  async stepEffort(step: 1 | -1): Promise<void> {
    const dir = await this.modelEffort.stepEffort(step, this.sessionId, () => this.render());
    if (dir !== null) playConfigBump("effort", dir);
  }

  destroy(): void {
    this.destroyed = true;
    this.providerWatch?.stop();
    this.providerWatch = null;
    if (this.durationTimer) { this.durationTimer(); this.durationTimer = null; }
    if (this.serversTimer) { this.serversTimer(); this.serversTimer = null; }
    if (this.mobileUnsub) { this.mobileUnsub(); this.mobileUnsub = null; }
    this.container.removeEventListener("contextmenu", this.onContextMenu);
    this.editor.exit();
    this.tally.destroy();
    this.closeChipPopovers();
    this.watchers.clear();
    stopRowFades(this.container);
  }

  /** Desktop and phone hold independent layouts, so crossing the breakpoint
   *  swaps which one is live - a narrowed desktop window counts as a phone. */
  private async reloadRowsForViewport(): Promise<void> {
    this.rows = await loadRowsForActiveProfile();
    this.render();
  }

  private startTimer(): void {
    this.durationTimer = visibleInterval(() => tickTimer(this.container, this.startedAt), 1000);
  }

  /** The provider's one-liner for this chat's account, or null for any other kind. A mirrored chat's account lives on the peer, so it has none. */
  private providerNote(): string | null {
    const id = this.accountId;
    if (!id || this.mirrored || this.destroyed) return null;
    const acc = getCachedAccount(id);
    if (!acc) return null;
    this.providerWatch = ensureProviderUsageWatch(this.providerWatch, [acc], (map) => {
      this.providerMap = map;
      if (!this.destroyed) this.render();
    });
    if (acc.kind !== "endpoint") return null;
    return providerLimitStatus(this.providerMap.usage[id], this.providerMap.tokens[id]).text;
  }

  /** Assemble the read-only snapshot + callback params statusbar-chips.ts's
   *  pure renderChip needs, once per render() rather than per chip. */
  private chipRenderCtx(): ChipRenderCtx {
    return {
      meta: this.meta,
      metaLoaded: this.metaLoaded,
      sessionModel: this.modelEffort.sessionModel,
      effort: this.modelEffort.effort,
      readOnlyEffort: this.modelEffort.readOnlyEffort,
      accountId: this.accountId,
      // Moving a chat to another account is refused for a peer's chat
      // (move_session_to_account is phone/desktop only), so its chip is a label.
      hasAccountClick: !!this.onAccountClick && !this.mirrored,
      hostAccounts: this.hostAccounts,
      accountNote: this.providerNote(),
      gitInfo: this.gitInfo,
      gitInfoLoaded: this.gitInfoLoaded,
      groupGit: this.groupGit,
      gitCwd: this.gitCwd,
      liveCwd: this.liveCwd,
      counts: this.counts,
      countsLoaded: this.countsLoaded,
      ctxStatus: this.ctxStatus,
      dirtyCount: this.dirtyCount,
      dirtyLoaded: this.dirtyLoaded,
      startedAt: this.startedAt,
      toolTally: this.toolTally,
      hideZero: this.hideZero,
      cwd: this.cwd,
      animatedKeys: this.animatedKeys,
      renderToolChip: (tool, count, hideZero) => this.tally.renderChipFor(tool, count, hideZero),
      renderAiTodosChip: (cwd, animClass) => this.aiTodosChip.renderChip(cwd, animClass),
      renderDrainChip: (animClass) => this.drainPopover.renderChip(animClass),
      renderServersChip: (cwd, animClass) => this.serversPopover.renderChip(cwd, animClass),
      renderImagesChip: (animClass) => this.imagesPopover.renderChip(animClass),
    };
  }

  /** Snapshot for the overflow panel. Rebuilt per open (and per re-anchor) so a
   *  panel left open through a turn keeps counting up with the bar. */
  private overflowData(): OverflowPanelData {
    return {
      counts: this.counts,
      startedAt: this.startedAt,
      drain: this.drainPopover.drain,
      toolTally: this.toolTally,
    };
  }

  private renderChip(type: ChipType, ctx: ChipRenderCtx): string {
    return renderChipHtml(type, ctx);
  }

  /** Recomputed each render from the live renderer's messages/messageEls (a
   *  single linear pass, same cost class as the other per-render chip data) so
   *  the images chip stays in sync with mid-turn attachment/screenshot arrivals
   *  without a dedicated refresh trigger. */
  private refreshImages(): void {
    if (!hasChip(this.rows, "images")) return;
    const snapshot = getChatRendererSnapshot();
    if (!snapshot) return;
    const hasMore = snapshot.sessionId ? sessionEvents.hasMore(snapshot.sessionId) : false;
    this.imagesPopover.refresh(snapshot.messages, snapshot.messageEls, hasMore, snapshot.sessionId, snapshot.cwd);
  }

  private render(): void {
    if (this.editor.active) { this.renderEditing(); return; }
    this.refreshImages();
    // .sb-row is overflow-x: auto; innerHTML rebuild below destroys the nodes
    // and resets scrollLeft, so snapshot by row index and restore after.
    const scrollLefts = Array.from(this.container.querySelectorAll<HTMLElement>(".sb-row"), (r) => r.scrollLeft);
    const ctx = this.chipRenderCtx();
    const rows = withForcedModelEffortChip(
      withForcedAccountChip(this.rows, (this.hostAccounts ?? listCachedAccounts()).length),
      activeProfile(),
    );
    const rowsHtml = rows.map((row) => {
      const chips = row.map((t) => this.renderChip(t, ctx)).filter(Boolean).join("");
      return chips ? `<div class="sb-row">${chips}</div>` : "";
    }).filter(Boolean).join("");

    this.container.innerHTML = `
      <div class="sb-rows">${rowsHtml || '<span class="sb-empty">No chips</span>'}</div>
    `;

    this.container.querySelectorAll<HTMLElement>(".sb-row").forEach((row, i) => {
      if (!scrollLefts[i]) return;
      // Right after the innerHTML rebuild, the new row's scrollable width
      // isn't established yet; writing scrollLeft here clamps to 0 on some
      // runs (todo 988, Playwright: "Expected 40, Received 0"). Reading a
      // layout-dependent property first forces that pending layout to settle.
      void row.offsetWidth;
      row.scrollLeft = scrollLefts[i];
    });

    this.container.querySelector<HTMLElement>(".sb-folder-btn")?.addEventListener("click", () => {
      if (this.liveCwd && !this.mirrored) void invoke<void>("open_in_explorer", { path: this.liveCwd });
    });

    this.container.querySelector<HTMLElement>(".sb-account-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.onAccountClick?.();
    });

    this.tally.wireChips();

    wireChipPopovers(this.container, this.popoverWireCtx());
    this.modelEffort.comboPopover.sync(this.modelEffort.sessionModel ?? "", this.modelEffort.effort);

    updateRowFades(this.container);
    this.onConfig?.(this.modelEffort.sessionModel ?? this.meta.model, this.modelEffort.effort, !this.modelEffort.readOnlyEffort);
    for (const watcher of this.watchers) watcher();
  }

  /** Edit mode paints the editor's markup instead and wires NO chip popovers or
   *  click handlers, so a click on a chip can never open one while editing. */
  private renderEditing(): void {
    this.container.innerHTML = this.editor.html();
    this.editor.afterPaint();
    this.onConfig?.(this.modelEffort.sessionModel ?? this.meta.model, this.modelEffort.effort, !this.modelEffort.readOnlyEffort);
  }

  /** The popovers a closeChipPopovers() sweep dismisses, bundled for reuse by
   *  both the wiring ctx below and this class's own closeChipPopovers(). */
  private popoverBundle(): StatusbarPopovers {
    return {
      drainPopover: this.drainPopover,
      serversPopover: this.serversPopover,
      imagesPopover: this.imagesPopover,
      commitsPopover: this.commitsPopover,
      groupGitPopover: this.groupGitPopover,
      effortPopover: this.modelEffort.effortPopover,
      modelPopover: this.modelEffort.modelPopover,
      comboPopover: this.modelEffort.comboPopover,
      overflowPopover: this.overflowPopover,
      tally: this.tally,
    };
  }

  /** Snapshot session-statusbar-popovers.ts's wireChipPopovers needs, once per
   *  render() rather than per handler (same pattern as chipRenderCtx()). */
  private popoverWireCtx(): ChipPopoverWireCtx {
    return {
      ...this.popoverBundle(),
      // Real cwd even when mirrored: the commits popover and
      // Code mode's openers now route through `sessionId` below, which the
      // daemon forwards to the owning peer (G10, docs/multi-machine.md) -
      // only open-in-explorer (the folder button, wired separately above)
      // stays local-only, since it launches this machine's own file manager.
      cwd: this.cwd,
      sessionId: this.sessionId,
      effortAnchor: this.modelEffort.effortAnchor,
      modelAnchor: this.modelEffort.modelAnchor,
      comboAnchor: this.modelEffort.comboAnchor,
      toggleComboPopover: (anchor) => this.toggleComboPopover(anchor),
      toggleModelPopover: (anchor) => this.toggleModelPopover(anchor),
      toggleEffortPopover: (anchor) => this.toggleEffortPopover(anchor),
      overflowData: () => this.overflowData(),
      groupGit: () => this.groupGit,
    };
  }

  /** Dismiss every chip popover (both statusbar-owned and the tool-tally one). */
  closeChipPopovers(): void {
    closeAllChipPopovers(this.popoverBundle());
  }
}
