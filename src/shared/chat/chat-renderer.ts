import type { ChatEvent } from "../../types/ipc.generated";
import { handleCommitRefClick, handleCommitRefKeydown } from "./commit-refs";
import { handleDrillClick, handleDrillAnchorClick } from "./drill-links";
import { handleFileRefClick, handleFileRefContextMenu, handleFileRefKeydown } from "./file-refs";
import { createShownBadlyContextMenu } from "./shown-badly";
import { handleTicketHover, handleTicketHoverOut } from "./ticket-refs";
import { handleTurnMetaHover, handleTurnMetaHoverOut } from "./turn-meta-hover";
import { sessionEvents } from "./event-store";
import { RenderedMessage } from "./chat-transforms";
import { armLazyDiffEnhance } from "./diff-enhancer";
import { type FileEditView } from "./file-edits";
import { type ActivityDetail, type ToolTally } from "./tool-meta";
import { ToolTallyState } from "./tool-tally-state";
import { handleCopyClick, handleSlashClick, handleAttachmentClick, handlePastedLogClick, handleAuqAnswerClick, handleTableFullscreen, handlePrPreviewClick } from "./chat-click-handlers";
import { clampUserMessages } from "./turn-collapse";
import { sweepOldCards } from "./chat-card-turns";
import type { ToolGroup } from "./tool-strip";
import { renderCustomToolView } from "./tool-views";
import { ChatPaginator } from "./chat-pagination";
import { raceSideFetches, startSideFetches, timedPhase, type SideAnswer } from "./chat-side-fetches";
import { refreshAuthorRowTexts } from "./author-message-group";
import type { ChannelMessage } from "../../types/ipc.generated";
import { TurnFooterRegistry, type TurnChipKey, type TurnUsageTotals } from "./turn-chips";
import { buildMessageEl, revealTranscript } from "./chat-dom-renderer";
import { foldClosedRange } from "./chat-turn-fold";
import { onTranscriptTail } from "./chat-resync";
import { flushRenderNow } from "./flush-scheduler";
import { handleChatEvent, type HandleEventOpts } from "./chat-event-handler";
import { bulkLoadEvents, type BulkLoadOpts } from "./chat-event-bulk-load";
import { ElidedImageLoader } from "./elided-image-loader";
import { getCta } from "./cta-registry";
import { sendFailureText } from "../api-credit-blocked";
import {
  createHandleBlockImageClick,
  createHandleScreenshotThumbClick,
  createHandleToolFileClick,
  createHandleToolResultLoadFullClick,
  createHandleElidedImageClick,
  createHandleRetryClick,
  createHandleWaitingChipClick,
  createHandleCtaClick,
  createHandleToolChipClick,
  createHandlePreviewCardClick,
  createHandleDraftCardClick,
} from "./chat-renderer-click-handlers";
import { applySkipMarks, findQuestionIndexById } from "./chat-question-card";
import { fetchSubCards, mergeSubCards, normalizeCards, subCardEvent, subCardRow, SUBCARD_TOOL, type SubCardEntry } from "./subchat-cards";
import { getTransport, isRemote } from "../transport";
import type { DashboardPlan, TurnAction } from "./dashboard/plan-record";

export interface SessionMeta {
  model: string | null;
  /** Full context window input for the latest completed turn (input + cache_creation + cache_read). */
  inputTokens: number;
  hasThinking: boolean;
  /** Accumulated cost estimate across all turns (local API-rate estimate, not actual charge). */
  totalCostUsd: number;
  /** True once any TurnUsage event has been received this session. */
  hasUsage: boolean;
}

export interface CumulativeUsage {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  turns: number;
  costUsd: number;
}

/**
 * Owns the per-session render state and wires the live/history event feeds to
 * the DOM. The heavy lifting lives in two sibling modules that operate on this
 * instance's state (ai_todo 123): `chat-event-handler.ts` (the event→state
 * dispatch) and `chat-dom-renderer.ts` (DOM build + turn-fold/close machinery).
 *
 * Those modules read and mutate the fields below directly, so the fields are
 * public-but-internal: they are the contract between this orchestrator and its
 * two render modules, not a surface for outside callers. Outside code uses only
 * the lifecycle methods, getters, and `on*` callbacks.
 */
export class ChatRenderer {
  container: HTMLElement;
  /** Lazy-loads images a history page elided (elided-image.ts). */
  elidedImages = new ElidedImageLoader(this);
  messages: RenderedMessage[] = [];
  messageEls: HTMLElement[] = [];
  dirtyIndices = new Set<number>();
  unsubscribe: (() => void) | null = null;
  /** Paired with `unsubscribe` - the post-reconcile staleness check. */
  private unsubscribeTail: (() => void) | null = null;
  /** Guards against the 15s heartbeat stacking a second rebuild. Owned by
   *  chat-resync.ts, same public-but-internal contract as `liveBuffer`. */
  _resyncing = false;
  /** Missing-sig set a rebuild already failed to recover; retrying it would
   *  repaint on every heartbeat forever. */
  _resyncFailedFor: string | null = null;
  streamingIndex: number | null = null;
  // The reply bubble a user message was drawn under while it was still open:
  // that reply's late lines grow it (see growOvertakenReply). Held by object,
  // not index, so a rebuilt or shifted message list simply stops matching.
  overtakenReply: RenderedMessage | null = null;
  liveBuffer: ChatEvent[] | null = null;
  // True while the retained pane cache holds this renderer off-screen (see
  // pauseLiveRender). Distinct from `liveBuffer !== null`, which a bulk load
  // also sets - the flag is what tells bulkLoadEvents to re-park on finish.
  _liveParked = false;
  // Pending trailing-edge flush timer for scheduleFlush's throttle (ai_todo
  // streaming-render O(n^2) fix, Fix 2). Non-null while a coalescing window
  // is open; cleared by flushRenderNow or by detach() so a stray timer never
  // fires flushRender() against a renderer reused for a different session.
  _flushTimer: ReturnType<typeof setTimeout> | null = null;
  sessionId: string | null = null;
  // Todo 893: the real repo-channel backlog for this session's project,
  // fetched once per hydrate (loadFromStore, alongside skip marks) so the
  // peer-message chip's inline panel can show real text instead of the wake
  // placeholder. `undefined` until that fetch resolves for THIS sessionId.
  channelMessages?: ChannelMessage[] = undefined;
  _bulkGen = 0;
  /** Counts loadFromStore calls, so a late side-fetch answer and a
   *  superseded load can tell they no longer own the transcript. */
  private _loadSeq = 0;
  meta: SessionMeta = { model: null, inputTokens: 0, hasThinking: false, totalCostUsd: 0, hasUsage: false };
  _cumulative: CumulativeUsage = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, turns: 0, costUsd: 0 };
  activeTurnStart: number | null = null;
  // Where the open FOOTER's tools start, vs. activeTurnStart's "where the
  // current silent-streak segment starts" - a meta tick advances that one while
  // keeping the same strip, so folding from it dropped every pre-tick call.
  // Only a genuinely new turn moves this.
  activeTurnFoldStart: number | null = null;
  // Silent-streak merge: index of the current chain's first meta-turn chip
  // (see classifyMetaTurn), and how many turns have folded into it so far. Null/0 when
  // the open turn isn't (yet) part of a merged streak. See
  // turnProducedVisibleContent in turn-visible-content.ts.
  silentStreakBoundaryIndex: number | null = null;
  silentStreakCount = 0;
  // Per-renderer footer registry (instance state - chip keys are a local
  // sequence, a shared registry would collide across renderer instances).
  turnFooters = new TurnFooterRegistry();
  // Key for the current turn's footer (created on user_message, frozen on
  // close). Null when no turn is in progress.
  activeTurnChipKey: TurnChipKey | null = null;
  // True when the open turn was opened by an is_meta row (a fired
  // ScheduleWakeup, an autopilot tick) rather than by the user. Such a turn
  // renders no bubble of its own, so if it also produces no visible message
  // its footer folds into prevTurnChipKey's at close (enqueueTurnClose).
  activeTurnIsMeta = false;
  // True when the open turn was opened by a silent "continue" (unfreeze,
  // restart-with-resume, or literally typing "continue") - see
  // isSilentSystemUserMessage. Unlike activeTurnIsMeta this always folds into
  // prevTurnChipKey's footer at close regardless of visible content: a
  // continue is explicitly resuming the SAME prior turn, not starting a new
  // one, so its chips must land in the same strip rather than a second box.
  activeTurnIsContinuation = false;
  // Key of the turn that closed most recently - the absorb target above.
  prevTurnChipKey: TurnChipKey | null = null;
  // Monotonically-increasing counter for chip keys. Using a counter instead of
  // Date.now() ensures uniqueness even when tests freeze system time.
  _chipKeySeq = 0;
  // Accumulated streamed assistant text for the current turn (for live token
  // estimate). Reset at each new turn.
  activeTurnStreamedText = "";
  // Turn-scoping marker for the TodoWrite-driven checklist: null = no
  // checklist active for the current turn yet. Reset at each turn boundary.
  turnTodosBaseline: { content: string; status: string }[] | null = null;
  // Running tracker of the full todos array as of the last TodoWrite call.
  // NEVER reset at turn boundaries - only ever overwritten.
  lastTodosSnapshot: { content: string; status: string }[] | null = null;
  // Every plan of the chat, oldest first, kept for the chat dashboard
  // (dashboard-model.ts recordPlan). write_plan draws no transcript row, so
  // this is the only record of it.
  dashPlans: DashboardPlan[] = [];
  // What the turn in flight has done, one entry per tool call, oldest first:
  // the dashboard's status line lists the latest few and counts them by kind.
  // Starts over with each turn Joe starts.
  turnActions: TurnAction[] = [];
  // In-flight TodoWrite tool_use ids, so the paired tool_result can be
  // silently absorbed instead of rendered as a raw tool_result row.
  _todoWriteToolUseIds = new Set<string>();
  // update_message acks: absorbed silently, same as TodoWrite's.
  _updateMsgToolUseIds = new Set<string>();
  // Wall-clock ms when the active turn's user message arrived. Drives the
  // live elapsed display (NEVER derive elapsed from the key - it's a counter).
  activeTurnStartedAtMs = 0;
  /** Ordinal counter for compaction events; incremented each time a compact user_message is seen. */
  compactionCount = 0;
  // Combined usage for the active turn. History replays one turn_usage per
  // assistant line, so output/cache/cost SUM across events; input is the
  // latest (context-size semantics); durationMs is the max seen (live's
  // single result event carries the real one, history carries none).
  activeTurnUsage: TurnUsageTotals | null = null;
  // First/last real event timestamps of the active turn - the duration
  // fallback for history, where duration_ms is absent. Live events all carry
  // timestamp 0, so the span stays 0 there (live has real duration_ms).
  activeTurnFirstTs = 0;
  activeTurnLastTs = 0;
  // Per-type tool-group elements for the turn in progress (key = canonical tool
  // name). Cleared at each turn end; re-populated by groupToolRange each flush.
  activeToolGroups = new Map<string, ToolGroup>();
  closeTurnQueue: {
    start: number;
    end: number;
    chipKey: TurnChipKey | null;
    usage: TurnUsageTotals | null;
    tsSpanMs: number;
    /** Turn to fold this one's footer into once it's collapsed, or null. */
    mergeIntoKey: TurnChipKey | null;
  }[] = [];
  fileEdits: FileEditView[] = [];
  lastActivity: string | null = null;
  // The tool, and its uncut command/path, behind `lastActivity` - what the
  // working bar shows when opened. Same lifecycle as lastActivity.
  lastActivityDetail: ActivityDetail | null = null;
  // True once the tool `lastActivity` describes has RETURNED - the label
  // stays on screen (no blank-to-generic-"Thinking" flash) but the bar
  // suffixes it to show the model is past that step. False while the tool
  // is still in flight, or once a new activity/turn boundary overwrites it.
  activityIdle = false;
  // Canonical tool of the CURRENT activity (the most recent tool_use, the one
  // `lastActivity` describes, e.g. "Editing api.ts" -> "Edit"). Drives the
  // single working-chip highlight so only the chip for what the AI is doing
  // right now pulses - not every tool that has an in-flight call. Cleared on
  // turn boundary / reset, same lifecycle as lastActivity.
  activityToolCanon: string | null = null;
  // Latest <cc-progress:N/M> and TodoWrite in_progress label for THIS chat.
  // Module state in session-thinking-bar.ts is global to the pane, so without
  // a per-renderer copy a cache-hit switch left the previous chat's "Step 1
  // of 6" on every other chat's bar. Same lifecycle as lastActivity.
  lastProgress: { n: number; m: number } | null = null;
  lastTodoActivity: string | null = null;
  // In-flight tool_use ids from handleToolUseEvent's generic path. Activity
  // clears to null only once this drains empty, so back-to-back tool calls
  // don't blank the bar between one result and the next use. Cleared at
  // turn-close so a stale id can't block the next turn.
  outstandingActivityToolIds = new Set<string>();
  // Set when an AUQ tool_use closes the streaming slot via enqueueTurnClose,
  // so the result line's finalizing AssistantMessage (which carries the
  // already-rendered pre-AUQ text) doesn't create a duplicate bubble.
  // auqPreContent records what the streaming slot contained at the moment AUQ
  // fired, so the suppression branch can distinguish the protocol re-emit
  // (same content → suppress) from genuine post-AUQ output (different content
  // → render). Without this, a file-watcher delivery of real post-AUQ content
  // while auqPendingResult is still true silently drops the message.
  auqPendingResult = false;
  auqPreContent: string | null = null;
  // By-type cumulative tool tally state (counts + per-target details, dedup by
  // tool_use id). Owns the data behind the statusline `Read x4 · ...` tally.
  tallyState = new ToolTallyState();
  public onMetaUpdate: ((meta: SessionMeta) => void) | null = null;
  public onFileEditsChanged: ((edits: FileEditView[]) => void) | null = null;
  public onToolTally: ((t: ToolTally) => void) | null = null;
  public onActivityUpdate: ((activity: string | null, idle?: boolean) => void) | null = null;
  public onProgressUpdate: ((n: number, m: number) => void) | null = null;
  public onTodoActivityUpdate: ((activeForm: string | null) => void) | null = null;
  public onSendText: ((text: string) => void) | null = null;
  /** Fired when a next-ai-prompt skill turn completes. Active-session wires this to show the pickup CTA. */
  public onNextAiPromptDone: (() => void) | null = null;
  // Fires once per LIVE event of any type, including ones that change nothing
  // on screen. The thinking bar uses it to tell a working session apart from a
  // dead one; nothing else should depend on its rate.
  public onLiveEvent: (() => void) | null = null;
  /** Fires at the end of every flushRender, even one that drew nothing (a
   *  write_plan call changes no row). The chat dashboard re-derives from it. */
  public onFlushed: (() => void) | null = null;
  /** Set by chat-event-handler when a Skill tool_use for "next-ai-prompt" is seen in a live turn. */
  _nextAiPromptPending = false;
  turnStatus: "done" | "question" | "waiting" | "working" | null = null;
  // True only while bulkLoadEvents replays HISTORY on open. During replay the
  // per-event onActivityUpdate / onFileEditsChanged callbacks are suppressed so
  // the header changes-badge doesn't visibly count up and the thinking bar
  // doesn't flip through every past activity; the final state is delivered once
  // when replay finishes. Live events (after hydration) animate normally.
  hydrating = false;
  /** When the load painted before the skip marks answered (a slow daemon), else null: an
   *  open question card in these rows may already be skipped, so a surface that draws cards waits. */
  sidesPendingSince: number | null = null;
  paginator: ChatPaginator;
  /** Every sub card known for this chat (stored ones plus live arrivals), by
   *  time. They are merged into the events by timestamp, never held in the event store. */
  subCardPool: SubCardEntry[] = [];
  /** Ids of the pool cards already placed in the timeline, so a card is drawn once
   *  however it arrives: a load, an older page, or the live frame. */
  subCardsPlaced = new Set<string>();
  private unsubscribeCards: (() => void) | null = null;
  // Pauses `.rainbow-keyword`'s animation off-screen (todo 185). The Mutation-
  // Observer auto-observes each new `.msg`, so no call site needs to know.
  private animObserver: IntersectionObserver | null = null;
  private animMutationObserver: MutationObserver | null = null;

  setTurnStatus(s: "done" | "question" | "waiting" | "working" | null): void {
    if (this.turnStatus === s) return;
    this.turnStatus = s;
    if (s !== null && this._nextAiPromptPending && !this.hydrating) {
      this._nextAiPromptPending = false;
      this.onNextAiPromptDone?.();
    }
  }

  setActivity(a: string | null, opts: { keepChip?: boolean; idle?: boolean; detail?: ActivityDetail } = {}): void {
    // keepChip skips the highlight clear for the "turn's tools resolved" case
    // (thinking-bar text goes idle, chip keeps pulsing till the turn closes).
    if (a === null && !opts.keepChip) this.activityToolCanon = null;
    if (a === null) { this.lastProgress = null; this.lastTodoActivity = null; }
    // The detail belongs to the label it was set with: a different label with
    // none of its own (a retry notice, "Waiting for your answer") drops it, the
    // idle re-set of the same label keeps it. Set before the same-label early
    // return so the bar's opened block never describes the previous tool.
    const prevDetail = this.lastActivityDetail;
    if (a === null) this.lastActivityDetail = null;
    else if (opts.detail !== undefined) this.lastActivityDetail = opts.detail;
    else if (a !== this.lastActivity) this.lastActivityDetail = null;
    const idle = !!opts.idle;
    // Two tool calls can share a label (a Bash description) with different
    // commands: the bar's opened block shows the detail, so a detail-only change
    // must still notify. Compared by content because each tool_use builds a new
    // object, and the bar's own key guard skips a repaint of identical text.
    const detailChanged = prevDetail?.tool !== this.lastActivityDetail?.tool
      || prevDetail?.text !== this.lastActivityDetail?.text;
    if (this.lastActivity === a && this.activityIdle === idle && !detailChanged) return;
    this.lastActivity = a;
    this.activityIdle = idle;
    // Suppressed during history replay; the final activity is fired once when
    // bulkLoadEvents finishes (see `hydrating`).
    if (!this.hydrating) this.onActivityUpdate?.(a, idle);
  }

  /** Clear all per-turn meta tracking (key, usage, timestamps, streamed text). */
  resetActiveTurnMeta(): void {
    this.activeTurnChipKey = null;
    this.activeTurnIsMeta = false;
    this.activeTurnIsContinuation = false;
    this.activeTurnStreamedText = "";
    this.activeTurnStartedAtMs = 0;
    this.activeTurnUsage = null;
    this.activeTurnFirstTs = 0;
    this.activeTurnLastTs = 0;
    this.silentStreakBoundaryIndex = null;
    this.silentStreakCount = 0;
  }

  /** The ONE place that enumerates every index-typed field. Callers supply the
   *  mapping (prepend: `i => i + n`; splice: `i => i > from ? i - 1 : i`) plus,
   *  optionally, indices to drop from `dirtyIndices` before remapping. A new
   *  index field belongs here, never in a caller. */
  remapIndices(fn: (i: number) => number, drop?: Set<number>): void {
    const mapOrNull = (i: number | null): number | null => (i === null ? null : fn(i));
    this.streamingIndex = mapOrNull(this.streamingIndex);
    this.activeTurnStart = mapOrNull(this.activeTurnStart);
    this.activeTurnFoldStart = mapOrNull(this.activeTurnFoldStart);
    this.silentStreakBoundaryIndex = mapOrNull(this.silentStreakBoundaryIndex);
    // `at` is a row count, not a row: a spliced row before it moves it back, one
    // at or after it (written later) leaves it where it is.
    if (this.dashPlans.length > 0) this.dashPlans = this.dashPlans.map((p) => ({ ...p, at: fn(p.at), lastAt: fn(p.lastAt) }));
    if (this.dirtyIndices.size > 0) {
      const remapped = new Set<number>();
      for (const idx of this.dirtyIndices) {
        if (!drop?.has(idx)) remapped.add(fn(idx));
      }
      this.dirtyIndices = remapped;
    }
    if (this.closeTurnQueue.length > 0) {
      this.closeTurnQueue = this.closeTurnQueue.map((entry) => ({
        ...entry,
        start: fn(entry.start),
        end: fn(entry.end),
      }));
    }
  }

  get cumulativeUsage(): CumulativeUsage {
    return { ...this._cumulative };
  }

  constructor(container: HTMLElement) {
    this.container = container;
    // Edit windows are default-collapsed; their diffs enhance on first open.
    armLazyDiffEnhance(this.container);
    this.container.addEventListener("click", handleCopyClick);
    this.container.addEventListener("click", handleSlashClick);
    this.container.addEventListener("click", handleAttachmentClick);
    this.container.addEventListener("click", createHandleBlockImageClick(this));
    this.container.addEventListener("click", createHandleScreenshotThumbClick(this));
    this.container.addEventListener("click", handlePastedLogClick);
    this.container.addEventListener("click", handleAuqAnswerClick);
    this.container.addEventListener("click", handleTableFullscreen);
    this.container.addEventListener("click", handlePrPreviewClick);
    this.container.addEventListener("click", handleCommitRefClick);
    this.container.addEventListener("keydown", handleCommitRefKeydown);
    this.container.addEventListener("click", handleDrillClick);
    this.container.addEventListener("click", handleDrillAnchorClick);
    this.container.addEventListener("click", handleFileRefClick);
    this.container.addEventListener("contextmenu", handleFileRefContextMenu);
    this.container.addEventListener("contextmenu", createShownBadlyContextMenu(() => this));
    this.container.addEventListener("keydown", handleFileRefKeydown);
    this.container.addEventListener("mouseover", handleTicketHover);
    this.container.addEventListener("mouseout", handleTicketHoverOut);
    this.container.addEventListener("mouseover", handleTurnMetaHover);
    this.container.addEventListener("mouseout", handleTurnMetaHoverOut);
    this.container.addEventListener("click", createHandleToolChipClick(this));
    this.container.addEventListener("click", createHandlePreviewCardClick(this));
    this.container.addEventListener("click", createHandleDraftCardClick(this));
    this.container.addEventListener("click", createHandleToolFileClick(this));
    this.container.addEventListener("click", createHandleToolResultLoadFullClick(this));
    this.container.addEventListener("click", createHandleElidedImageClick(this));
    this.container.addEventListener("click", createHandleRetryClick(this));
    this.container.addEventListener("click", createHandleCtaClick(this));
    this.container.addEventListener("click", createHandleWaitingChipClick(this));
    this.installAnimObserver();
    this.paginator = new ChatPaginator(container, {
      getSessionId: () => this.sessionId,
      getMessages: () => this.messages,
      getMessageEls: () => this.messageEls,
      setMessages: (m) => { this.messages = m; },
      setMessageEls: (els) => { this.messageEls = els; },
      buildMessageEl: (m) => buildMessageEl(m, this.sessionId),
      clampUserMessages: () => clampUserMessages(this.messages, this.messageEls),
      // Rows from an older page were never seen at full size: no shrink animation.
      sweepCards: () => sweepOldCards(this.messages, this.messageEls, false),
      mergeSubCards: (events) => mergeSubCards(events, this.subCardPool, this.subCardsPlaced, this.sessionId !== null && sessionEvents.hasMore(this.sessionId)),
      foldClosedRange: (start, end, usage, tsSpanMs) => foldClosedRange(this, start, end, usage, tsSpanMs),
      // Prepend: every tracked index moves down the transcript by n.
      onShift: (n) => this.remapIndices((i) => i + n),
    });
  }

  async attach(sessionId: string): Promise<void> {
    this.detach();
    this.messages = [];
    this.messageEls = [];
    this.dirtyIndices.clear();
    this.streamingIndex = null;
    this._liveParked = false;
    this.liveBuffer = null;
    this.meta = { model: null, inputTokens: 0, hasThinking: false, totalCostUsd: 0, hasUsage: false };
    this._cumulative = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, turns: 0, costUsd: 0 };
    this.channelMessages = undefined;
    this.subCardPool = [];
    this.subCardsPlaced.clear();
    this.dashPlans = [];
    this.turnActions = [];
    this.fileEdits = [];
    this.lastActivity = null;
    this.lastActivityDetail = null;
    this.activityIdle = false;
    this.activityToolCanon = null;
    this.lastProgress = null;
    this.lastTodoActivity = null;
    this.outstandingActivityToolIds.clear();
    this.activeToolGroups.clear();
    this.tallyState.reset();
    this.onFileEditsChanged?.([]);
    this.onToolTally?.(this.tallyState.build());
    this.onActivityUpdate?.(null);
    this.container.innerHTML = "";
    this.activeTurnStart = null;
    this.activeTurnFoldStart = null;
    this.resetActiveTurnMeta();
    this.prevTurnChipKey = null;
    this.turnFooters.clear();
    this.closeTurnQueue = [];
    this.installAnimObserver();
    this._resubscribe(sessionId);
  }

  /** (Re-)arm the off-screen animation pause (todo 185). One IntersectionObserver
   *  toggles `.anim-paused` on each `.msg`'s `.rainbow-keyword` spans; a sibling
   *  MutationObserver auto-observes/-unobserves `.msg` children as they're
   *  added/removed by streaming, dirty-replace, or pagination. */
  private installAnimObserver(): void {
    this.removeAnimObserver();
    // Same scroll root and same re-arm points as the animation pause, so the
    // elided-image loader rides this hook instead of a second set of call sites.
    this.elidedImages.install(this.scrollRoot());
    // Test/harness environments may lack these (jsdom has no IntersectionObserver
    // at all; some test setups don't stub MutationObserver either) - skip quietly,
    // real browsers always have both.
    if (typeof IntersectionObserver === "undefined" || typeof MutationObserver === "undefined") return;
    const anim = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const paused = !entry.isIntersecting;
          for (const kw of (entry.target as HTMLElement).querySelectorAll<HTMLElement>(".rainbow-keyword")) {
            kw.classList.toggle("anim-paused", paused);
          }
        }
      },
      // Implicit root ignores ancestor overflow: nothing would ever pause.
      { root: this.scrollRoot() },
    );
    this.animObserver = anim;
    this.animMutationObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof HTMLElement && node.classList.contains("msg")) anim.observe(node);
        }
        for (const node of rec.removedNodes) {
          if (node instanceof HTMLElement && node.classList.contains("msg")) anim.unobserve(node);
        }
      }
    });
    this.animMutationObserver.observe(this.container, { childList: true });
  }

  /** Nearest scrollable ancestor, null = viewport. Ignores content size, unlike
   *  the paginator's `findScroller`, so it resolves before the chat overflows. */
  private scrollRoot(): HTMLElement | null {
    if (typeof getComputedStyle === "undefined") return null;
    let n: HTMLElement | null = this.container;
    while (n) {
      const o = getComputedStyle(n).overflowY;
      if (o === "auto" || o === "scroll") return n;
      n = n.parentElement;
    }
    return null;
  }

  private removeAnimObserver(): void {
    this.elidedImages.dispose();
    try { this.animObserver?.disconnect(); } catch { /* ignore */ }
    try { this.animMutationObserver?.disconnect(); } catch { /* ignore */ }
    this.animObserver = null;
    this.animMutationObserver = null;
  }

  private handleLive(ev: ChatEvent): void {
    if (this.liveBuffer !== null) {
      this.liveBuffer.push(ev);
    } else {
      handleChatEvent(this, ev);
    }
  }

  /** Park incoming live events instead of rendering them (retained pane cache,
   *  chat off-screen). Staying subscribed keeps the transcript complete without
   *  a re-fetch, at the cost of an array push instead of a detached DOM build. */
  pauseLiveRender(): void {
    if (this._liveParked) return;
    this._liveParked = true;
    if (this.liveBuffer === null) this.liveBuffer = [];
  }

  /** Render everything parked since {@link pauseLiveRender}, in arrival order. */
  resumeLiveRender(): void {
    if (!this._liveParked) return;
    this._liveParked = false;
    const buffered = this.liveBuffer ?? [];
    this.liveBuffer = null;
    for (const ev of buffered) handleChatEvent(this, ev);
  }

  /** How many live events are waiting for a resume. */
  get parkedEventCount(): number {
    return this._liveParked ? (this.liveBuffer?.length ?? 0) : 0;
  }

  /** Feed a single event through the renderer (live or test-driven). */
  handleEvent(ev: ChatEvent, opts: HandleEventOpts = {}): void {
    handleChatEvent(this, ev, opts);
  }

  async loadFromStore(cwd?: string, opts: BulkLoadOpts = {}): Promise<void> {
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.paginator.cwdHint = cwd;
    const seq = ++this._loadSeq;
    // Skip marks and the real repo-channel backlog, both fetched once per
    // hydrate alongside the history page.
    // On the phone the transcript request goes first: three more reads queued in
    // front of it on a slow link delay the first paint, and none of them is needed
    // to draw it (each is applied in place when it lands).
    const phone = isRemote();
    const earlySides = phone ? null : startSideFetches(sid);
    const earlyCards = phone ? null : fetchSubCards(sid);
    const events = await timedPhase(sid, "history-page", sessionEvents.loadInitial(sid, cwd));
    const sides = earlySides ?? startSideFetches(sid);
    const cardsFetch = earlyCards ?? fetchSubCards(sid);
    // The two side fetches go over the daemon pipe, whose calls have no
    // timeout, so they get a short grace past the history page and no more:
    // the transcript paints without them (no skip fold, posts shown from the
    // transcript's own copy) and a late answer is applied in place below.
    const settled = await raceSideFetches(sides, phone ? 0 : undefined);
    if (this.sessionId !== sid) return;
    if (this._loadSeq === seq) this.sidesPendingSince = settled ? null : Date.now();
    if (settled) {
      [this.paginator.skipMarks, this.channelMessages] = settled;
    } else {
      this.paginator.skipMarks = [];
      this.channelMessages = undefined;
    }
    // The sub cards ride the same short grace as the side fetches: a stuck pipe
    // paints the chat without them, and they are placed in place when they land.
    const cards = await raceCards(cardsFetch, phone ? 0 : 500);
    if (this.sessionId !== sid) return;
    if (cards) this.addSubCards(cards);
    // Cleared right before the merge, so a card that arrived live while the page
    // was loading is placed by this load rather than lost with the rows it wiped.
    this.subCardsPlaced.clear();
    const merged = mergeSubCards([...events], this.subCardPool, this.subCardsPlaced, sessionEvents.hasMore(sid));
    await bulkLoadEvents(this, merged, opts);
    // A newer load superseded this one while it yielded: it owns the DOM and
    // the paginator, and installing here would hook the observer twice.
    if (this.sessionId !== sid || this._loadSeq !== seq) return;
    this.paginator.install();
    // Applied only now, after the visible load is done, and in place: a rebuild
    // here would race a load still hydrating, or wipe the pages the user has
    // since scrolled in.
    if (!settled) {
      void sides.then((answer) => {
        if (this.sessionId !== sid || this._loadSeq !== seq) return;
        this.applyLateSides(answer);
        this.sidesPendingSince = null;
        // No mark means no flush from applyLateSides, and a surface holding its cards back must hear the wait is over.
        this.onFlushed?.();
      });
    }
    if (!cards) {
      void cardsFetch.then((late) => {
        if (this.sessionId !== sid || this._loadSeq !== seq) return;
        const fresh = late.filter((c) => !this.subCardPool.some((p) => p.id === c.id));
        // Their place in the timeline depends on their neighbours, so a late set
        // reloads the page from the cached events instead of splicing rows in.
        if (fresh.length > 0) { this.addSubCards(fresh); void this.loadFromStore(cwd, opts); }
      });
    }
  }

  /** Adds cards to the pool, once each, kept in time order. */
  private addSubCards(cards: readonly SubCardEntry[]): void {
    const known = new Set(this.subCardPool.map((c) => c.id));
    const fresh = cards.filter((c) => !known.has(c.id));
    if (fresh.length === 0) return;
    this.subCardPool = [...this.subCardPool, ...fresh].sort((a, b) => a.ts - b.ts);
  }

  /** A `subchat-card` frame: a sub of this chat drew a card just now. */
  private onSubCardFrame(payload: { session_id?: string; card?: unknown; replace?: boolean } | null | undefined): void {
    if (!payload || payload.session_id !== this.sessionId) return;
    const [card] = normalizeCards([payload.card]);
    if (!card) return;
    // A sub revised or retracted its answer: the same card again, so it swaps in
    // place (pool and row) instead of drawing a second one.
    if (payload.replace) {
      this.subCardPool = this.subCardPool.map((c) => (c.id === card.id ? card : c));
      const idx = this.messages.findIndex((m) => m.kind === "message" && m.subCard?.id === card.id);
      const row = subCardRow({ tool_name: SUBCARD_TOOL, input: card });
      if (idx >= 0 && row) {
        this.messages[idx] = row;
        this.dirtyIndices.add(idx);
        flushRenderNow(this);
        return;
      }
      if (this.subCardPool.some((c) => c.id === card.id)) return;
    }
    this.addSubCards([card]);
    if (this.subCardsPlaced.has(card.id)) return;
    this.subCardsPlaced.add(card.id);
    this.handleLive(subCardEvent(card));
  }

  private applyLateSides([marks, channelMessages]: SideAnswer): void {
    if (marks.length) {
      this.paginator.skipMarks = marks;
      applySkipMarks(this, marks);
      flushRenderNow(this);
    }
    if (channelMessages?.length) {
      this.channelMessages = channelMessages;
      refreshAuthorRowTexts(this.container, channelMessages);
    }
  }

  detach(): void {
    if (this.unsubscribe) {
      try { this.unsubscribe(); } catch { /* ignore */ }
      this.unsubscribe = null;
    }
    if (this.unsubscribeTail) {
      try { this.unsubscribeTail(); } catch { /* ignore */ }
      this.unsubscribeTail = null;
    }
    this.dropCardListener();
    this.paginator.remove();
    this.paginator.resetTurnCarry();
    this.removeAnimObserver();
    if (this._flushTimer !== null) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this.streamingIndex = null;
    this.dirtyIndices.clear();
    this._liveParked = false;
    this.liveBuffer = null;
    this.activeTurnStart = null;
    this.activeTurnFoldStart = null;
    this.resetActiveTurnMeta();
    this.prevTurnChipKey = null;
    this.turnFooters.clear();
    this.activeToolGroups.clear();
    this.closeTurnQueue = [];
    this.setActivity(null);
    this.sessionId = null;
    // A load aborted mid-flight (detach before its settle reveal) must never
    // leave the transcript stuck at opacity 0 when the container is reused.
    revealTranscript(this);
  }

  /** Shared unsubscribe-then-subscribe tail for attach/ensureSubscribed/
   *  swapSubscription. `sessionId`/`unsubscribe` are assigned ONLY here, so
   *  the pair is always written together - no other writer to grep for. */
  private _resubscribe(sessionId: string): void {
    if (this.unsubscribe) {
      try { this.unsubscribe(); } catch { /* ignore */ }
      this.unsubscribe = null;
    }
    if (this.unsubscribeTail) {
      try { this.unsubscribeTail(); } catch { /* ignore */ }
      this.unsubscribeTail = null;
    }
    this.sessionId = sessionId;
    this._resyncFailedFor = null;
    this.unsubscribe = sessionEvents.subscribe(sessionId, (ev) => {
      this.handleLive(ev);
    });
    this.unsubscribeTail = sessionEvents.subscribeTranscriptTail(sessionId, (sigs) => {
      this.onTranscriptTail(sigs);
    });
    this.listenForSubCards();
  }

  private dropCardListener(): void {
    if (!this.unsubscribeCards) return;
    try { this.unsubscribeCards(); } catch { /* ignore */ }
    this.unsubscribeCards = null;
  }

  /** One listener per attached chat. A frame for another chat is ignored in the
   *  handler, so a retained renderer needs no re-arming when the chat changes. */
  private listenForSubCards(): void {
    this.dropCardListener();
    let cancelled = false;
    this.unsubscribeCards = () => { cancelled = true; };
    void getTransport()
      .listen<{ session_id?: string; card?: unknown }>("subchat-card", (p) => this.onSubCardFrame(p))
      .then((off) => {
        // Detached or re-armed before the listener existed: undo it at once.
        if (cancelled) { try { off(); } catch { /* ignore */ } return; }
        this.unsubscribeCards = off;
      })
      .catch(() => { /* no transport (a test double): the stored cards still load */ });
  }

  /** Delegates to chat-resync.ts. Kept as a method so tests can drive the
   *  tail check without reaching into the event store. */
  onTranscriptTail(sigs: string[]): void {
    onTranscriptTail(this, sigs);
  }

  /** Idempotent (re-)subscribe. `sessionId`/`unsubscribe` are only ever set
   *  together by attach/swapSubscription/detach, so the pair alone proves
   *  membership. Self-heals a retained renderer whose subscription was severed
   *  by a path that moved its pane-cache slot without repointing it. */
  ensureSubscribed(sessionId: string): void {
    if (this.sessionId === sessionId && this.unsubscribe !== null) return;
    this._resubscribe(sessionId);
  }

  async swapSubscription(newSessionId: string): Promise<void> {
    if (this.sessionId === newSessionId) return;
    const oldId = this.sessionId;
    if (oldId) {
      // Unsubscribe (without clearing the field - _resubscribe's own guard
      // handles that) BEFORE the swap, so its subscriber-set merge never
      // copies this renderer's own listener into the target and duplicates it.
      try { this.unsubscribe?.(); } catch { /* ignore */ }
      await sessionEvents.swap(oldId, newSessionId);
    }
    this._resubscribe(newSessionId);
  }

  /** Exposed for tests that drive pagination without a real IntersectionObserver. */
  fetchOlder(): Promise<void> {
    return this.paginator.fetchOlder();
  }

  currentSessionId(): string | null {
    return this.sessionId;
  }

  getMeta(): SessionMeta {
    return { ...this.meta };
  }

  getFileEdits(): FileEditView[] {
    return [...this.fileEdits];
  }

  /** The still-unresolved AUQ card with this id, or null. The transcript keeps
   *  the tool_use `input` verbatim, so this is enough to rebuild an answerable
   *  card for a prompt the daemon no longer holds - its store is memory-only
   *  and does not survive a daemon restart. */
  getOpenQuestion(promptId: string): RenderedMessage | null {
    const idx = findQuestionIndexById(this.messages, promptId, true);
    return idx < 0 ? null : this.messages[idx]!;
  }

  /** Mirror the floating AUQ prompt card's live per-question progress into
   *  this session's still-pending question card in the transcript. No-op if
   *  the prompt isn't in this session's loaded range, is already resolved
   *  (its tool_result landed), or progress is unchanged - avoids replacing
   *  the message's DOM node on every keystroke for no visible change. */
  updateQuestionProgress(promptId: string, liveAnswered: boolean[]): void {
    const idx = findQuestionIndexById(this.messages, promptId);
    if (idx < 0) return;
    const m = this.messages[idx]!;
    if (m.text !== undefined) return;
    if (m.liveAnswered && m.liveAnswered.length === liveAnswered.length && m.liveAnswered.every((v, i) => v === liveAnswered[i])) return;
    this.messages[idx] = { ...m, liveAnswered };
    this.dirtyIndices.add(idx);
    flushRenderNow(this);
  }

  /** Clone of the by-type tool tally (no internal refs leaked). */
  get toolTally(): ToolTally {
    return this.tallyState.build();
  }

  /**
   * Rendered custom-view HTML for a tool over ALL loaded messages, or null when
   * the tool has no custom view. Lets the statusline tally popover reuse the
   * exact same Read/File-Changes/Skills/Questions views as the in-chat chips.
   */
  customToolView(tool: string): string | null {
    return renderCustomToolView(tool, this.messages, 0, this.messages.length);
  }

  async loadHistory(events: ChatEvent[], opts: BulkLoadOpts = {}): Promise<void> {
    await bulkLoadEvents(this, events, opts);
  }

  /** Flag the last user bubble as never-delivered and hang a Retry off it.
   * Direct DOM, like injectCta below. The bubble stays deliberately: once the
   * composer clears, it is the only on-screen copy of what the user typed, and
   * Retry re-sends exactly those blocks. */
  markLastUserSendFailed(detail: string, retry: () => Promise<void>): void {
    const last = [...this.container.querySelectorAll<HTMLElement>(".msg.user")].at(-1);
    if (!last || last.querySelector(".send-failed-strip")) return;
    last.classList.add("send-failed");

    const strip = document.createElement("div");
    strip.className = "send-failed-strip";

    const pill = document.createElement("span");
    pill.className = "chat-pill failed-chip";
    pill.title = detail;
    pill.innerHTML = `<i class="ph ph-wifi-slash"></i>Failed to send`;

    const btn = document.createElement("button");
    btn.className = "api-retry-btn";
    btn.innerHTML = `<i class="ph ph-arrow-clockwise"></i>Retry`;
    btn.addEventListener("click", () => {
      btn.disabled = true;
      retry()
        .then(() => {
          last.classList.remove("send-failed");
          strip.remove();
        })
        .catch((err) => {
          console.error("[chat-renderer] retry send failed", err);
          btn.disabled = false;
          pill.title = sendFailureText(err);
        });
    });

    strip.append(pill, btn);
    // With an attachment tray the .msg.user is a transparent wrapper and the
    // danger tint lives on its .msg-bubble, so the strip goes inside that or it
    // would hang under the tray, outside the red box. An attachments-only
    // message has no bubble: the strip then sits under the tray.
    (last.querySelector<HTMLElement>(":scope > .msg-bubble") ?? last).appendChild(strip);
  }

  /** Append an action button to the last assistant message bubble. */
  injectCta(actionId: string): void {
    const action = getCta(actionId);
    if (!action) return;
    const last = [...this.container.querySelectorAll<HTMLElement>(".msg.assistant")].at(-1);
    if (!last) return;
    if (last.querySelector(`.msg-cta[data-cta-id="${actionId}"]`)) return;

    const wrap = document.createElement("div");
    wrap.className = "msg-cta";
    wrap.dataset.ctaId = actionId;

    const btn = document.createElement("button");
    btn.className = "msg-cta-btn";
    btn.dataset.ctaId = actionId;
    if (action.icon) {
      const icon = document.createElement("i");
      icon.className = `ph ph-${action.icon}`;
      btn.appendChild(icon);
    }
    btn.appendChild(document.createTextNode(action.label));
    wrap.appendChild(btn);
    last.appendChild(wrap);
  }
}

/** The card fetch, or null when it is slower than the open should wait. */
async function raceCards(fetch: Promise<SubCardEntry[]>, graceMs: number): Promise<SubCardEntry[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = Symbol("late");
  const got = await Promise.race([
    fetch,
    new Promise<typeof late>((resolve) => { timer = setTimeout(() => resolve(late), graceMs); }),
  ]);
  clearTimeout(timer);
  return got === late ? null : got;
}
