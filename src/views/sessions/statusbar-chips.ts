// Pure chip-HTML builders for SessionStatusbar, extracted per todo 748. Every
// function here reads only its `ChipRenderCtx` param - no `this`, no DOM - so
// a caller assembles the ctx once per render() and reuses it across chips.
import { escapeHtml } from "../../shared/escape-html";
import { chatModelLabel } from "../../shared/model-name";
import { type ToolTally } from "../../shared/chat/tool-meta";
import { formatTokenCount } from "../../shared/chat/turn-chips";
import type { SessionMeta } from "../../shared/chat/chat-renderer";
import type { Account, GitInfo, ContextStatus } from "../../types/ipc.generated";
import { type ChipType, isToolChip, chipToolName } from "./statusline-catalog";
import { getCachedAccount, listCachedAccounts, capitalize } from "../../shared/accounts-cache";
import { formatDuration, shortModelName, windowKnown, type SessionCounts } from "./session-statusbar-helpers";
import { groupGitTotals, type GroupGitView } from "./group-git";

/** The display fields the account chip reads, shared by a local cached
 *  `Account` and a paired machine's redacted `MachineAccount`. */
export type ChipAccount = Pick<Account, "id" | "label" | "colour" | "icon">;

export interface ChipRenderCtx {
  meta: SessionMeta;
  metaLoaded: boolean;
  sessionModel: string | null;
  effort: string;
  readOnlyEffort: boolean;
  accountId: string | null;
  hasAccountClick: boolean;
  // Set only for a chat hosted on a paired machine: account ids are per
  // machine, so its `accountId` names one of THAT machine's accounts and the
  // local cache can never resolve it. Empty until the host's list arrives.
  hostAccounts?: ChipAccount[] | null;
  // One line of what the account's provider reports ("$12.40 left"), for the chip's tooltip. Endpoint accounts only.
  accountNote?: string | null;
  gitInfo: GitInfo;
  gitInfoLoaded: boolean;
  // Set only in a repo group's main chat: the `git` chip then draws the group's
  // combined up/down chip instead of the chat's own repo (group-git.ts).
  groupGit?: GroupGitView | null;
  // What git DATA was fetched against; falls back to the spawn repo when the
  // live cwd has no repo of its own.
  gitCwd: string | null;
  // Where the AI actually is. Every location chip reads this, never gitCwd.
  liveCwd: string | null;
  counts: SessionCounts | null;
  countsLoaded: boolean;
  ctxStatus: ContextStatus | null;
  dirtyCount: number | null;
  dirtyLoaded: boolean;
  startedAt: string | null;
  toolTally: ToolTally;
  hideZero: boolean;
  cwd: string | null;
  animatedKeys: Set<string>;
  renderToolChip: (tool: string, count: number, hideZero: boolean) => string;
  renderAiTodosChip: (cwd: string | null, animClass: (key: string) => string) => string;
  renderDrainChip: (animClass: (key: string) => string) => string;
  renderServersChip: (cwd: string | null, animClass: (key: string) => string) => string;
  renderImagesChip: (animClass: (key: string) => string) => string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** True while the live git cwd is still inside the dir the chat was opened in;
 *  the repo/folder chips stay hidden until it isn't. Prefix-matched on a
 *  separator boundary so `/foo-2` never reads as inside `/foo`, and
 *  case-insensitively because Windows paths are. */
export function isAtSpawnLocation(spawnCwd: string | null, gitCwd: string | null): boolean {
  if (!spawnCwd || !gitCwd) return false;
  const spawn = normalizePath(spawnCwd);
  const live = normalizePath(gitCwd);
  return live === spawn || live.startsWith(`${spawn}/`);
}

/** False while refreshGitInfo's off-repo fallback has gitCwd pointing at the
 *  spawn repo, so `gitInfo.repo` names that repo rather than where the AI is. */
function gitInfoIsForLiveLocation(ctx: ChipRenderCtx): boolean {
  return ctx.gitCwd === ctx.liveCwd;
}

export function animClass(animatedKeys: Set<string>, key: string): string {
  if (animatedKeys.has(key)) return "";
  animatedKeys.add(key);
  return " sb-fadein";
}

export function skeletonChip(key: string, extraClass: string, iconClass: string, width: string): string {
  return `<span class="sb-chip sb-skeleton ${extraClass}" data-skeleton="${key}" style="min-width:${width}"><i class="ph ${iconClass}"></i><span class="sb-skel-bar"></span></span>`;
}

export function clockText(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ── chip dispatch ──────────────────────────────────────────────────────────
export function renderChip(type: ChipType, ctx: ChipRenderCtx): string {
  const ac = (key: string) => animClass(ctx.animatedKeys, key);
  if (isToolChip(type)) {
    const tool = chipToolName(type);
    const count = ctx.toolTally.byType.find((b) => b.tool === tool)?.count ?? 0;
    return ctx.renderToolChip(tool, count, ctx.hideZero);
  }
  switch (type) {
    case "model": {
      // sessionModel wins: it's the optimistic value set the instant the
      // picker commits, while meta.model only catches up once a fresh turn's
      // system-init event streams in (respawn is silent until the next
      // message) - meta-first here let the chip snap back to the stale model.
      const model = ctx.sessionModel ?? ctx.meta.model;
      if (model) return `<span class="sb-chip sb-model sb-model-btn${ac("model")}" role="button" tabindex="0"><i class="ph ph-robot"></i>${escapeHtml(shortModelName(model))}</span>`;
      if (!ctx.metaLoaded) return skeletonChip("model", "sb-model", "ph-robot", "70px");
      return "";
    }
    case "model_effort": {
      const model = ctx.sessionModel ?? ctx.meta.model;
      if (!model) return ctx.metaLoaded ? "" : skeletonChip("model_effort", "sb-model-effort", "ph-robot", "110px");
      const name = chatModelLabel(model);
      const effort = ctx.effort ? `<span class="sb-me-dot" aria-hidden="true">·</span><span>${escapeHtml(ctx.effort)}</span>` : "";
      const label = [name, ctx.effort && `${ctx.effort} effort`].filter(Boolean).join(", ");
      return `<span class="sb-chip sb-model-effort sb-model-effort-btn${ac("model_effort")}" role="button" tabindex="0" title="${escapeHtml(label)}. Change model or effort" aria-label="${escapeHtml(label)}"><i class="ph ph-robot"></i><span class="sb-me-name">${escapeHtml(name)}</span>${effort}</span>`;
    }
    case "account": {
      // Naming the only account is zero information (todo 883) - the chip
      // only earns its pixels once there's a second one to distinguish from.
      const host = ctx.hostAccounts;
      if ((host ?? listCachedAccounts()).length <= 1) return "";
      const acc = host ? host.find((a) => a.id === ctx.accountId) ?? null : getCachedAccount(ctx.accountId);
      // A draft with no bound or default account starts with none picked
      // (new-chat-config.ts); the chip is how it gets one.
      if (!acc && ctx.hasAccountClick && !ctx.accountId) {
        return `<span class="sb-chip sb-account sb-account-btn sb-account-none${ac("account")}" role="button" tabindex="0" title="Pick the account this chat bills" aria-label="Pick account"><i class="ph ph-user-circle-dashed"></i><span class="sb-chip-label">Pick account</span></span>`;
      }
      if (!acc) return "";
      const clickable = ctx.hasAccountClick ? " sb-account-btn" : "";
      const note = ctx.accountNote ? ` - ${ctx.accountNote}` : "";
      return `<span class="sb-chip sb-account${clickable}${ac("account")}" style="--acc:${escapeHtml(acc.colour)}" role="button" tabindex="0" title="${escapeHtml(capitalize(acc.label) + note)}${ctx.hasAccountClick ? " - click to move this chat to a different account" : ""}" aria-label="${escapeHtml(capitalize(acc.label))}"><i class="ph ph-${escapeHtml(acc.icon)}"></i><span class="sb-chip-label">${escapeHtml(capitalize(acc.label))}</span></span>`;
    }
    case "effort": {
      if (!ctx.effort) return "";
      const cls = ctx.readOnlyEffort ? " readonly" : " sb-effort-btn";
      return `<span class="sb-chip sb-effort${cls}${ac("effort")}" role="button" tabindex="0"><i class="ph ph-gauge"></i>${escapeHtml(ctx.effort)}</span>`;
    }
    case "context_pct": return renderContext(false, ctx);
    case "context_tokens": return renderContext(true, ctx);
    case "thinking":
      return ctx.meta.hasThinking ? `<span class="sb-chip sb-thinking active${ac("thinking")}"><i class="ph ph-brain"></i>thinking</span>` : "";
    case "git": return ctx.groupGit ? renderGroupGitChip(ctx.groupGit, ctx) : renderGitChip(ctx);
    case "overflow":
      return `<span class="sb-chip sb-overflow sb-overflow-btn${ac("overflow")}" role="button" tabindex="0" title="Session stats, drain and tool mix"><i class="ph ph-chart-bar"></i></span>`;
    case "branch": {
      if (ctx.gitInfo.branch) return `<span class="sb-chip sb-branch sb-branch-btn${ac("branch")}" role="button" tabindex="0"><i class="ph ph-git-branch"></i>${escapeHtml(ctx.gitInfo.branch)}</span>`;
      if (!ctx.gitInfoLoaded) return skeletonChip("branch", "sb-branch", "ph-git-branch", "60px");
      return "";
    }
    case "repo": {
      if (isAtSpawnLocation(ctx.cwd, ctx.liveCwd)) return "";
      if (ctx.gitInfo.repo && gitInfoIsForLiveLocation(ctx)) return `<span class="sb-chip sb-repo${ac("repo")}"><i class="ph ph-folder-simple"></i>${escapeHtml(ctx.gitInfo.repo)}</span>`;
      if (!ctx.gitInfoLoaded) return skeletonChip("repo", "sb-repo", "ph-folder-simple", "80px");
      return "";
    }
    case "folder": {
      // Follows the true live cwd (not gitCwd, which can fall back to the
      // spawn repo off-repo - todo 921), so it stays coherent with the
      // branch/repo chips when the AI is working in a worktree.
      const dir = ctx.liveCwd;
      if (!dir || isAtSpawnLocation(ctx.cwd, dir)) return "";
      const folderName = dir.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? dir;
      const cwdEsc = escapeHtml(dir);
      return `<span class="sb-chip sb-folder sb-folder-btn${ac("folder")}" role="button" title="${cwdEsc}" data-cwd="${cwdEsc}"><i class="ph ph-folder-open"></i>${escapeHtml(folderName)}</span>`;
    }
    case "commits": return renderCommits("both", ctx);
    case "commits_ahead": return renderCommits("ahead", ctx);
    case "commits_behind": return renderCommits("behind", ctx);
    case "dirty": return renderDirty(ctx);
    case "sha":
      if (ctx.gitInfo.sha) return `<span class="sb-chip sb-sha${ac("sha")}"><i class="ph ph-hash"></i>${escapeHtml(ctx.gitInfo.sha)}</span>`;
      return ctx.gitInfoLoaded ? "" : skeletonChip("sha", "sb-sha", "ph-hash", "60px");
    case "diffstat": return renderDiffstat(ctx);
    case "messages": {
      if (ctx.counts) {
        const n = ctx.counts.prompts;
        if (n === 0 && ctx.hideZero) return "";
        return `<span class="sb-chip sb-messages${ac("messages")}"><i class="ph ph-chat-circle"></i>${n} ${n === 1 ? "msg" : "msgs"}</span>`;
      }
      return ctx.countsLoaded ? "" : skeletonChip("messages", "sb-messages", "ph-chat-circle", "52px");
    }
    case "turns": {
      if (ctx.counts) {
        const n = ctx.counts.turns;
        if (n === 0 && ctx.hideZero) return "";
        return `<span class="sb-chip sb-turns${ac("turns")}"><i class="ph ph-arrows-clockwise"></i>${n} ${n === 1 ? "turn" : "turns"}</span>`;
      }
      return ctx.countsLoaded ? "" : skeletonChip("turns", "sb-turns", "ph-arrows-clockwise", "55px");
    }
    case "duration":
      if (!ctx.startedAt) return "";
      return `<span class="sb-chip sb-duration${ac("duration")}"><i class="ph ph-timer"></i><span class="sb-duration-text">${formatDuration(ctx.startedAt)}</span></span>`;
    case "cost": return renderCost(ctx);
    case "clock":
      return `<span class="sb-chip sb-clock${ac("clock")}"><i class="ph ph-clock"></i><span class="sb-clock-text">${clockText()}</span></span>`;
    case "ai_todos": return ctx.renderAiTodosChip(ctx.cwd, ac);
    case "drain": return ctx.renderDrainChip(ac);
    case "servers": return ctx.renderServersChip(ctx.cwd, ac);
    case "images": return ctx.renderImagesChip(ac);
    case "separator":
      return `<span class="sb-separator" aria-hidden="true"></span>`;
    case "flex_separator":
      return `<span class="sb-flex-sep" aria-hidden="true"></span>`;
    default: return "";
  }
}

/** Names the repo the AI has moved into, or "" while it is still in the chat's
 *  own repo. Shared by the git chip (which prints it as a segment) and the git
 *  card (which prints it as the drift footer), so the two can never disagree
 *  about whether drift is happening. */
export function driftLabel(spawnCwd: string | null, gitCwd: string | null, repo: string | null): string {
  if (isAtSpawnLocation(spawnCwd, gitCwd)) return "";
  if (repo) return repo;
  return gitCwd ? gitCwd.split(/[\\/]+/).filter(Boolean).pop() ?? "" : "";
}

/** Prints only what the reader cannot already assume: the branch always,
 *  ahead/behind only when non-zero, a struck-out cloud when there is no upstream
 *  to be ahead or behind OF, and the repo name only once the AI has left the
 *  chat's own repo - that name's presence IS the drift signal. */
export function renderGitChip(ctx: ChipRenderCtx): string {
  const g = ctx.gitInfo;
  if (!g.branch) {
    return ctx.gitInfoLoaded ? "" : skeletonChip("git", "sb-git", "ph-git-branch", "77px");
  }
  const segs: string[] = [];
  const title: string[] = [];
  const away = driftLabel(ctx.cwd, ctx.liveCwd, gitInfoIsForLiveLocation(ctx) ? g.repo : null);
  if (away) {
    segs.push(`<span class="sb-git-seg sb-git-away"><i class="ph ph-arrow-bend-up-right"></i>${escapeHtml(away)}</span>`);
    title.push(`Claude is in ${away}`);
  }
  segs.push(`<span class="sb-git-seg sb-git-branch-seg"><i class="ph ph-git-branch"></i>${escapeHtml(g.branch)}</span>`);
  title.push(`on ${g.branch}`);
  const ahead = g.ahead ?? 0, behind = g.behind ?? 0;
  if (g.ahead === null && g.behind === null) {
    segs.push(`<span class="sb-git-seg sb-git-noup"><i class="ph ph-cloud-slash"></i></span>`);
    title.push("no upstream branch");
  } else {
    if (ahead > 0) { segs.push(`<span class="sb-git-seg sb-git-ahead">↑${ahead}</span>`); title.push(`${ahead} unpushed`); }
    if (behind > 0) { segs.push(`<span class="sb-git-seg sb-git-behind">↓${behind}</span>`); title.push(`${behind} incoming`); }
  }
  const body = segs.join(`<span class="sb-git-rule"></span>`);
  return `<span class="sb-chip sb-git sb-git-btn${animClass(ctx.animatedKeys, "git")}" role="button" tabindex="0" title="${escapeHtml(title.join(", "))}">${body}</span>`;
}

/** A group's one git chip: its name, then the commits to push and pull summed over
 *  every repo (nothing to push or pull reads "in sync"). Clicking it opens the
 *  per-repo table (group-git-popover.ts); only commits count here, since Joe reads the
 *  chip to know what to push or pull, and uncommitted files sit in the table's Changed column. */
export function renderGroupGitChip(g: GroupGitView, ctx: ChipRenderCtx): string {
  const name = escapeHtml(g.name);
  if (!g.loaded) return skeletonChip("git", "sb-git", "ph-stack-simple", "77px");
  const { up, down } = groupGitTotals(g.rows);
  const cls = `sb-chip sb-group-git-btn${animClass(ctx.animatedKeys, "git")}`;
  if (up === 0 && down === 0) {
    return `<span class="${cls} sb-group-git-sync" role="button" tabindex="0" title="${name}: nothing to push or pull"><i class="ph ph-check-circle"></i>${name} in sync</span>`;
  }
  const segs = [
    up > 0 ? `<span class="sb-git-seg sb-git-ahead">↑${up}</span>` : "",
    down > 0 ? `<span class="sb-git-seg sb-git-behind">↓${down}</span>` : "",
  ].join("");
  const title = [up > 0 ? `${up} to push` : "", down > 0 ? `${down} to pull` : ""].filter(Boolean).join(", ");
  return `<span class="${cls} sb-git" role="button" tabindex="0" title="${name}: ${title}"><span class="sb-git-seg"><i class="ph ph-stack-simple"></i>${name}</span><span class="sb-git-rule"></span>${segs}</span>`;
}

/** The context chip for a known status: the status bar's own markup, also drawn
 *  by the dashboard. */
export function contextChipHtml(c: ContextStatus, asTokens: boolean, fadeClass = ""): string {
  const occ = Number(c.occupancy).toLocaleString();
  if (!windowKnown(c)) {
    // The provider states no window for this model: the size is real, a percent of it would not be.
    return `<span class="sb-chip sb-context${fadeClass}" title="${occ} tokens (conversation + system prompt + tools); this model's window is not known, so no percent"><i class="ph ph-stack"></i>${formatTokenCount(Number(c.occupancy), { decimals: 0 })}</span>`;
  }
  const raw = c.pct_used;
  const estimated = c.confidence === "heuristic";
  const cls = raw >= 80 ? " danger" : raw >= 50 ? " warn" : "";
  const win = Number(c.window).toLocaleString();
  const note = estimated ? " (estimated)" : "";
  const pctStr = raw < 1 && raw > 0 ? "<1" : String(Math.min(100, Math.round(raw)));
  const body = asTokens ? `${formatTokenCount(Number(c.occupancy), { decimals: 0 })} / ${formatTokenCount(Number(c.window), { decimals: 0 })}` : `${pctStr}%`;
  return `<span class="sb-chip sb-context${cls}${fadeClass}" title="${occ} / ${win} tokens (conversation + system prompt + tools)${note}"><i class="ph ph-stack"></i>${body}</span>`;
}

export function renderContext(asTokens: boolean, ctx: ChipRenderCtx): string {
  const key = asTokens ? "context_tokens" : "context_pct";
  if (ctx.ctxStatus) {
    // Here, not in contextChipHtml: the dashboard draws that chip too, and redraws often.
    const c = ctx.ctxStatus;
    if (windowKnown(c) && c.pct_used >= 100) console.warn("[ctx-100] context pinned at 100% (daemon)", { occupancy: String(c.occupancy), window: String(c.window), model: c.model, confidence: c.confidence });
    return contextChipHtml(ctx.ctxStatus, asTokens, animClass(ctx.animatedKeys, key));
  } else if (ctx.startedAt === null && !ctx.metaLoaded) {
    // startedAt is null only pre-start (pending pane); with no meta streamed
    // in yet, nothing is actually loading, so 0% beats a skeleton.
    return `<span class="sb-chip sb-context${animClass(ctx.animatedKeys, key)}"><i class="ph ph-stack"></i>${asTokens ? "0" : "0%"}</span>`;
  } else if (!ctx.metaLoaded || ctx.meta.hasUsage) {
    // No independent window heuristic here anymore (ai_todo 31): the daemon's
    // context_status is the sole source of truth. While it's still resolving
    // (or hasn't been fetched yet) show a loading skeleton instead of an
    // estimate; once meta reports usage with no context_status forthcoming,
    // this keeps showing the skeleton rather than silently going stale.
    return skeletonChip(key, "sb-context", "ph-stack", asTokens ? "70px" : "40px");
  }
  return "";
}

export function renderCommits(mode: "ahead" | "behind" | "both", ctx: ChipRenderCtx): string {
  const a = ctx.gitInfo.ahead ?? null, b = ctx.gitInfo.behind ?? null;
  const key = `commits_${mode}`;
  if (a === null && b === null) {
    if (!ctx.gitInfoLoaded) return skeletonChip("commits", "sb-commits", "ph-arrows-down-up", "44px");
    // No upstream tracking branch (as opposed to 0 ahead/0 behind, which is
    // Some(0)/Some(0)). Mirrors VS Code's "Publish Branch" cloud icon rather
    // than hiding the chip, so an unpushed branch reads as expected-empty.
    // Clickable (sb-commits-btn) so the popover's Publish button is reachable.
    if (mode === "both" && ctx.gitInfo.branch) {
      return `<span class="sb-chip sb-commits sb-commits-btn${animClass(ctx.animatedKeys, key)}" role="button" tabindex="0" title="No upstream tracking branch - click to publish"><i class="ph ph-cloud-arrow-up"></i></span>`;
    }
    return "";
  }
  let txt = "", icon = "ph-arrows-down-up";
  if (mode === "ahead") { txt = `↑${a ?? 0}`; icon = "ph-arrow-up"; }
  else if (mode === "behind") { txt = `↓${b ?? 0}`; icon = "ph-arrow-down"; }
  else { txt = `↑${a ?? 0} ↓${b ?? 0}`; }
  return `<span class="sb-chip sb-commits sb-commits-btn${animClass(ctx.animatedKeys, key)}" role="button" tabindex="0" title="${a ?? 0} ahead, ${b ?? 0} behind upstream"><i class="ph ${icon}"></i>${txt}</span>`;
}

export function renderDirty(ctx: ChipRenderCtx): string {
  const n = ctx.dirtyCount;
  if (n === null) return ctx.dirtyLoaded ? "" : skeletonChip("dirty", "sb-dirty", "ph-pencil-simple", "44px");
  if (n === 0 && ctx.hideZero) return "";
  return `<span class="sb-chip sb-dirty${animClass(ctx.animatedKeys, "dirty")}" title="${n} uncommitted file${n === 1 ? "" : "s"}"><i class="ph ph-pencil-simple"></i>${n} dirty</span>`;
}

export function renderDiffstat(ctx: ChipRenderCtx): string {
  const ins = ctx.gitInfo.insertions, del = ctx.gitInfo.deletions;
  if (ins == null && del == null) return ctx.gitInfoLoaded ? "" : skeletonChip("diffstat", "sb-diffstat", "ph-plus-minus", "50px");
  if ((ins ?? 0) === 0 && (del ?? 0) === 0 && ctx.hideZero) return "";
  return `<span class="sb-chip sb-diffstat${animClass(ctx.animatedKeys, "diffstat")}" title="uncommitted: +${ins ?? 0} / -${del ?? 0}"><i class="ph ph-plus-minus"></i><span class="sb-ins">+${ins ?? 0}</span> <span class="sb-del">-${del ?? 0}</span></span>`;
}

export function renderCost(ctx: ChipRenderCtx): string {
  const c = ctx.meta.totalCostUsd;
  if (!ctx.metaLoaded) return skeletonChip("cost", "sb-cost", "ph-currency-dollar", "44px");
  if ((!c || c <= 0) && ctx.hideZero) return "";
  return `<span class="sb-chip sb-cost${animClass(ctx.animatedKeys, "cost")}" title="Estimated session cost (local estimate, not a charge)"><i class="ph ph-currency-dollar"></i>~$${(c ?? 0).toFixed(2)}</span>`;
}
