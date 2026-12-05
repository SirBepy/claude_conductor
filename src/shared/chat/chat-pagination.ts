import type { ChatEvent } from "../../types/ipc.generated";
import { parseDetails } from "./chat-details";
import { reviseCard } from "./chat-message-kinds";
import { linkifyDrillRefs } from "./drill-links";
import { linkifyFilePaths } from "./file-refs";
import type { RenderedMessage } from "./chat-transforms";
import { eventToRenderedMessage, originSessionIdOf, isBoundaryMessage, cleanUserBlocks, extractAuqAnswerText, extractAuqAnswerCardId, stripAuqAnswerBlock, extractAuqExtraText, stripAuqExtraBlock, AUQ_SKIPPED_TEXT } from "./chat-transforms";
import type { SkipMark } from "./skip-marks";
import { sessionEvents } from "./event-store";
import { highlightCodeBlocks, highlightInlineCode } from "./code-highlighter";
import { isAskQuestionTool, isShowPreviewTool, isWriteDraftTool } from "./tool-meta";
import { previewCardIndex, previewRefusalReason, refusePreview, supersedePreview } from "./chat-preview-card";
import { isQuestionResolutionText } from "./tool-views";
import { draftResultFieldsOf } from "./chat-draft-card";
import { applyPassedResult, isSubchatSend } from "./chat-subchat-passed";
import { hasAskedQuestions } from "./question-texts";
import { isRemote } from "../transport";
import { isRefusedAsk, refusedQuestionCard, findNearestOpenQuestionId, findLastQuestionId, findStrandedSentinelAnswer, findStrandedSentinelExtra, matchSkipMarks } from "./chat-question-card";
import type { TurnUsageTotals } from "./turn-chips";

// Re-exported: tests/chat-mcp-ask-question.test.mjs imports matchSkipMarks
// from this module (its original home before it moved to chat-question-card.ts).
export { matchSkipMarks };

export interface PaginatorCallbacks {
  getSessionId(): string | null;
  getMessages(): RenderedMessage[];
  getMessageEls(): HTMLElement[];
  setMessages(m: RenderedMessage[]): void;
  setMessageEls(els: HTMLElement[]): void;
  buildMessageEl(m: RenderedMessage): HTMLElement;
  clampUserMessages(): void;
  /** Re-derive which message cards are old after rows were prepended. */
  sweepCards(): void;
  /** Splices a main chat's sub cards into an older page by timestamp. Absent
   *  for a paginator that has none. */
  mergeSubCards?(events: ChatEvent[]): ChatEvent[];
  /** Called after a prepend with the number of rows inserted at the front. */
  onShift(n: number): void;
  /**
   * Fold a closed turn range [start, end) into its footer (tool chip strip +
   * meta row settled from `usage`). Implemented by ChatRenderer; the paginator
   * computes the ranges and per-turn usage out of the raw prepended events.
   */
  foldClosedRange(start: number, end: number, usage: TurnUsageTotals | null, tsSpanMs: number): void;
}

function emptyTotals(): TurnUsageTotals {
  return { durationMs: 0, outputTokens: 0, inputTokens: 0, cacheCreate: 0, cacheRead: 0, costUsd: 0, awaiting: null };
}

/** Combine two partial usage accumulations of the SAME turn (batch straddle).
 *  `b` is chronologically later (see prependEvents' carry comments), so its
 *  status marker wins the last-non-null fold when present. */
function mergeTotals(a: TurnUsageTotals | null, b: TurnUsageTotals | null): TurnUsageTotals | null {
  if (!a) return b;
  if (!b) return a;
  return {
    durationMs: Math.max(a.durationMs, b.durationMs),
    outputTokens: a.outputTokens + b.outputTokens,
    inputTokens: b.inputTokens || a.inputTokens,
    cacheCreate: a.cacheCreate + b.cacheCreate,
    cacheRead: a.cacheRead + b.cacheRead,
    costUsd: a.costUsd + b.costUsd,
    awaiting: b.awaiting ?? a.awaiting ?? null,
  };
}

/** Resolve the 1-based `n` a revise/retract call addresses: n=1 is the newest
 *  `kind:"message"` row, -1 when out of the last-two-boundaries window.
 *  Shared by the live path (full history) and this module's prependEvents
 *  (single batch only - cross-batch ordering is out of scope, todo 590). */
export function resolveOrdinalIn(messages: RenderedMessage[], n: number): number {
  if (!Number.isInteger(n) || n < 1) return -1;
  let boundaries = 0;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (isBoundaryMessage(m)) {
      if (++boundaries >= 2) return -1;
      continue;
    }
    if (m.kind === "message" && !m.retracted && !m.subCard && ++seen === n) return i;
  }
  return -1;
}

/** Back-to-back page loads allowed while the sentinel stays in view. */
const MAX_CHAINED_PAGES = 3;
/** On the phone the observer never loads a page the user did not ask for: a chat's newest
 *  few messages often fold to a few lines, so the sentinel is on screen the moment the chat
 *  opens, and following it would fetch older pages back to back (one request each over a slow
 *  tunnel) before the user has looked at what they opened the chat for. The phone loads older
 *  messages when a drag or wheel has reached the top, or on a tap on "Load older messages",
 *  which the sentinel shows from the start (the only way to load more when the sentinel never
 *  leaves the screen, since the observer then fires no new callback). The cap counts the page
 *  the user asked for: with 1, a page that still leaves the top in view waits for a tap. */
const MAX_CHAINED_PAGES_PHONE = 1;
const chainCap = (): number => (isRemote() ? MAX_CHAINED_PAGES_PHONE : MAX_CHAINED_PAGES);
/** scrollTop under this after a prepend = the sentinel is still on screen. */
const STILL_AT_TOP_PX = 50;

export class ChatPaginator {
  cwdHint: string | undefined;
  /** Durable Skip marks, from the non-paginated
   *  `get_skipped_question_marks` lookup. Empty = no fold, exactly as before. */
  skipMarks: SkipMark[] = [];
  private topSentinel: HTMLElement | null = null;
  private topObserver: IntersectionObserver | null = null;
  // Usage + timestamp span carried between prepend batches for the turn that
  // straddles them: its closing boundary (and trailing usage) arrive in one
  // batch, its opening user message only in a LATER (older) one.
  private carryUsage: TurnUsageTotals | null = null;
  private carryFirstTs = 0;
  private carryLastTs = 0;
  // Pages fetched back-to-back with the sentinel still in view. A tool-heavy
  // chat folds to almost no height, so the sentinel never leaves the viewport
  // and an unbounded chain walks the whole transcript (a 7.5MB, 362-turn chat
  // took ~20s to open). Past the cap the sentinel waits for a click instead.
  private chainedPages = 0;
  /** A drag or wheel happened on the transcript since it was last (re)loaded. Programmatic
   *  scrolls (the open's own jump to the bottom) fire `scroll` but never these. */
  private userReached = false;
  private watchingInput = false;

  constructor(private container: HTMLElement, private cb: PaginatorCallbacks) {}

  install(): void {
    this.remove();
    const sid = this.cb.getSessionId();
    if (!sid || !sessionEvents.hasMore(sid)) return;
    const sentinel = document.createElement("div");
    sentinel.className = "chat-top-sentinel";
    sentinel.innerHTML = '<div class="chat-top-spinner" hidden></div>';
    this.container.prepend(sentinel);
    this.topSentinel = sentinel;
    const needsTap = this.chainedPages >= chainCap();
    if (needsTap || isRemote()) {
      sentinel.innerHTML =
        '<div class="chat-top-spinner" hidden></div><button type="button" class="chat-top-load-older">Load older messages</button>';
      sentinel.querySelector("button")?.addEventListener("click", () => {
        this.chainedPages = 0;
        void this.fetchOlder();
      });
    }
    if (needsTap) return;
    this.watchUserInput();
    this.topObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && (!isRemote() || this.userReached)) void this.fetchOlder();
      }
    });
    this.topObserver.observe(sentinel);
  }

  private watchUserInput(): void {
    if (this.watchingInput) return;
    this.watchingInput = true;
    const mark = (): void => { this.userReached = true; };
    this.container.addEventListener("wheel", mark, { passive: true });
    this.container.addEventListener("touchmove", mark, { passive: true });
  }

  remove(): void {
    if (this.topObserver) {
      try { this.topObserver.disconnect(); } catch { /* ignore */ }
      this.topObserver = null;
    }
    if (this.topSentinel && this.topSentinel.parentNode) {
      this.topSentinel.parentNode.removeChild(this.topSentinel);
    }
    this.topSentinel = null;
  }

  /**
   * Forget the cross-batch turn carry. Called on session attach / reload -
   * NOT from remove(), which install() invokes between batches of the same
   * session (that would lose the straddling turn's usage).
   */
  resetTurnCarry(): void {
    this.carryUsage = null;
    this.carryFirstTs = 0;
    this.carryLastTs = 0;
    this.chainedPages = 0;
    this.userReached = false;
  }

  async fetchOlder(): Promise<void> {
    const sid = this.cb.getSessionId();
    if (!sid) return;
    if (!sessionEvents.hasMore(sid)) {
      this.remove();
      return;
    }
    const spinner = this.topSentinel?.querySelector(".chat-top-spinner") as HTMLElement | null;
    if (spinner) spinner.hidden = false;
    const scroller = this.findScroller();
    const oldScrollTop = scroller ? scroller.scrollTop : 0;
    const oldScrollHeight = scroller ? scroller.scrollHeight : 0;

    const older = await sessionEvents.loadOlder(sid, this.cwdHint);
    if (this.cb.getSessionId() !== sid) return;

    if (!older || older.length === 0) {
      if (spinner) spinner.hidden = true;
      if (!sessionEvents.hasMore(sid)) this.remove();
      return;
    }

    this.prependEvents(this.cb.mergeSubCards ? this.cb.mergeSubCards(older) : older);
    if (this.cb.getSessionId() !== sid) return;

    if (scroller) {
      const newScrollHeight = scroller.scrollHeight;
      scroller.scrollTop = oldScrollTop + (newScrollHeight - oldScrollHeight);
    }

    // Scrolled away from the top means the user is reading, not chaining.
    if (scroller && scroller.scrollTop >= STILL_AT_TOP_PX) this.chainedPages = 0;
    else this.chainedPages++;

    if (sessionEvents.hasMore(sid)) {
      this.install();
    } else {
      this.remove();
    }
  }

  prependEvents(events: ChatEvent[]): void {
    if (events.length === 0) return;

    // A rejected send_message (validation failure) renders as a "Failed to
    // send" ghost, same as the live path - not dropped. Its paired tool_result
    // is absorbed silently either way (see chat-event-handler.ts's tool_result
    // is_error branch).
    const rejectedSendIds = new Set<string>();
    for (const ev of events) {
      if (ev.type !== "tool_result" || !ev.is_error) continue;
      const src = events.find((e) => e.type === "tool_use" && e.id === ev.tool_use_id);
      if (src?.type === "tool_use" && src.tool_name === "mcp__cc_conductor__send_message" && !src.parent_tool_use_id) {
        rejectedSendIds.add(src.id);
      }
    }
    // update_message (revise/retract) never renders its own row - it mutates
    // an earlier kind:"message" entry instead (applied in the loop below).
    // Its tool_result is absorbed silently, same as rejectedSendIds' pairs.
    const updateMsgIds = new Set<string>();
    for (const ev of events) {
      if (ev.type === "tool_use" && ev.tool_name === "mcp__cc_conductor__update_message" && !ev.parent_tool_use_id) {
        updateMsgIds.add(ev.id);
      }
    }
    // A write_draft tool_result never renders its own row either - it carries
    // the draft id, which is what makes the card a live view of the store row
    // rather than a snapshot (chat-draft-card.ts). Same absorb as the live
    // path's handleToolResultEvent.
    const draftToolIds = new Set<string>();
    const draftResultById = new Map<string, Partial<RenderedMessage>>();
    for (const ev of events) {
      if (ev.type === "tool_use" && isWriteDraftTool(ev.tool_name) && !ev.parent_tool_use_id) {
        draftToolIds.add(ev.id);
      }
    }
    for (const ev of events) {
      if (ev.type !== "tool_result" || !draftToolIds.has(ev.tool_use_id)) continue;
      const fields = draftResultFieldsOf(ev.output);
      draftResultById.set(ev.tool_use_id, ev.is_error || !fields ? { draftFailed: true } : fields);
    }
    // A refused show_preview never gets its own card: the live path takes the
    // painted card back on the error result (handleToolResultEvent), so here a
    // refused push is told apart up front and its result absorbed. An accepted
    // push's result is left alone, as live.
    const previewRefusalById = new Map<string, string>();
    for (const ev of events) {
      if (ev.type !== "tool_result" || !ev.is_error) continue;
      const src = events.find((e) => e.type === "tool_use" && e.id === ev.tool_use_id);
      if (src?.type === "tool_use" && isShowPreviewTool(src.tool_name) && !src.parent_tool_use_id) {
        previewRefusalById.set(src.id, previewRefusalReason(ev.output));
      }
    }
    // A refusal that landed on an adjacent, already-rendered page never appears
    // in `events`; it stands there as a plain tool_result row, so pair across by
    // tool_use_id. This page's card is refused and that row's element is taken
    // off screen, as the live path absorbs the result into the card. The message
    // entry stays so every index the renderer holds into `messages` still lines up.
    const previewPushIds = new Set<string>();
    for (const ev of events) {
      if (ev.type === "tool_use" && isShowPreviewTool(ev.tool_name) && !ev.parent_tool_use_id) previewPushIds.add(ev.id);
    }
    if (previewPushIds.size > 0) {
      const renderedMessages = this.cb.getMessages();
      const renderedEls = this.cb.getMessageEls();
      renderedMessages.forEach((m, i) => {
        if (m.kind !== "tool_result" || !m.is_error || !m.tool_use_id || !previewPushIds.has(m.tool_use_id)) return;
        if (!previewRefusalById.has(m.tool_use_id)) previewRefusalById.set(m.tool_use_id, previewRefusalReason(m.output));
        renderedEls[i]?.remove();
      });
    }
    // A `subchat send` tool_result never renders its own row either: it names the
    // sub that got the message and is folded into the "Passed to X" row, the way
    // the live path's handleToolResultEvent does.
    const passedResultById = new Map<string, Extract<ChatEvent, { type: "tool_result" }>>();
    for (const ev of events) {
      if (ev.type === "tool_use" && isSubchatSend(ev.tool_name, ev.input, ev.parent_tool_use_id)) {
        const result = events.find((e) => e.type === "tool_result" && e.tool_use_id === ev.id);
        if (result?.type === "tool_result") passedResultById.set(ev.id, result);
      }
    }
    // A question's tool_result never renders its own row - it resolves the card
    // instead, mirroring chat-event-handler.ts's live absorb. A receipt-only
    // result carries no resolution, leaving the card open for the fold below.
    const questionAnswerById = new Map<string, string>();
    const questionToolIds = new Set<string>();
    const questionCards: { id: string; ts: number }[] = [];
    // MCP asks refused before the daemon took them (see isRefusedAsk), or with nothing to ask: no card is drawn, and
    // none may soak up an answer, a skip mark or a note meant for the real one.
    const refusedQuestionIds = new Set<string>();
    for (const ev of events) {
      if (ev.type === "tool_use" && isAskQuestionTool(ev.tool_name) && !ev.parent_tool_use_id) {
        questionToolIds.add(ev.id);
        questionCards.push({ id: ev.id, ts: Number(ev.timestamp) });
        const result = events.find((e) => e.type === "tool_result" && e.tool_use_id === ev.id);
        if (!hasAskedQuestions(ev.input) || (result?.type === "tool_result" && isRefusedAsk({ tool: ev.tool_name }, result))) refusedQuestionIds.add(ev.id);
      }
    }
    const liveQuestionCards = (upTo: number) => questionCards.slice(0, upTo).filter((c) => !refusedQuestionIds.has(c.id));
    for (const ev of events) {
      if (ev.type !== "tool_result" || !questionToolIds.has(ev.tool_use_id)) continue;
      const text = !ev.is_error && ev.output?.type === "text" ? ev.output.text : "";
      if (isQuestionResolutionText(text)) questionAnswerById.set(ev.tool_use_id, text);
    }
    // The real ask channel is fire-and-forget: tool_result above is always a
    // receipt, the real answer arrives later as a sentinel-tagged
    // user_message. Pair via chat-question-card.ts's findNearestOpenQuestionId
    // - same "one AUQ in flight" rule as resolvePendingQuestionCard, over ids
    // instead of RenderedMessage (none built yet at this point).
    const sentinelAnswerById = new Map<string, string>();
    const foldedUserMsgs = new Map<ChatEvent, string>();
    // Cross-page answers render immediately at the ask (no in-batch anchor
    // to defer to, unlike sentinelAnswerById below).
    const strandedAnswerById = new Map<string, string>();
    {
      const resolvedSoFar = new Set(questionAnswerById.keys());
      let opened = 0; // question cards this batch has seen so far
      for (const ev of events) {
        if (ev.type === "tool_use" && isAskQuestionTool(ev.tool_name) && !ev.parent_tool_use_id) {
          opened++;
          continue;
        }
        if (ev.type !== "user_message") continue;
        const cleanedContent = cleanUserBlocks(ev.content);
        const answer = extractAuqAnswerText(cleanedContent);
        if (answer === null) continue;
        // A named card wins over position: an answer to a REOPENED older card
        // arrives after newer ones, so the nearest-open walk would fold it
        // onto the wrong question.
        const namedId = extractAuqAnswerCardId(cleanedContent);
        const qid = namedId && questionToolIds.has(namedId)
          ? namedId
          : findNearestOpenQuestionId(liveQuestionCards(opened), resolvedSoFar);
        if (qid === null) continue;
        sentinelAnswerById.set(qid, answer);
        foldedUserMsgs.set(ev, qid);
        resolvedSoFar.add(qid);
      }
      // An answer that landed on an adjacent, already-rendered page never
      // appears in `events` - reach across via cb.getMessages() (replay-only).
      const strandedQid = findNearestOpenQuestionId(liveQuestionCards(questionCards.length), resolvedSoFar);
      if (strandedQid !== null) {
        const stranded = findStrandedSentinelAnswer(this.cb.getMessages());
        if (stranded !== null) {
          strandedAnswerById.set(strandedQid, stranded);
          resolvedSoFar.add(strandedQid);
        }
      }
    }
    // The card's extra-message note (<auq-extra/>), keyed like sentinelAnswerById
    // above but without "still open" gating - it can attach to an already-answered
    // card (the in-band `delivered` path resolves the answer from the tool_result
    // alone, so the note always arrives as its own later message).
    const sentinelExtraById = new Map<string, string>();
    const foldedExtraMsgs = new Map<ChatEvent, string>();
    // Cross-page extras render at the ask, mirroring strandedAnswerById above.
    const strandedExtraById = new Map<string, string>();
    {
      let opened = 0;
      for (const ev of events) {
        if (ev.type === "tool_use" && isAskQuestionTool(ev.tool_name) && !ev.parent_tool_use_id) {
          opened++;
          continue;
        }
        if (ev.type !== "user_message") continue;
        const blocks = cleanUserBlocks(ev.content);
        const extra = extractAuqExtraText(blocks);
        if (extra === null) continue;
        // The note rides in the same send as its card's answer, which names the card:
        // an older card answered out of order owns its note, not the newest one.
        const asked = liveQuestionCards(opened);
        const named = extractAuqAnswerCardId(blocks);
        const qid = named && asked.some((c) => c.id === named) ? named : findLastQuestionId(asked);
        if (qid === null) continue;
        sentinelExtraById.set(qid, extra);
        foldedExtraMsgs.set(ev, qid);
      }
      // An extra note that landed on an adjacent, already-rendered page never
      // appears in `events` - reach across via cb.getMessages() (replay-only).
      // No "still open" gating (see findLastQuestionId), so guard against
      // clobbering a note this batch already folded onto the same card.
      const strandedExtraQid = findLastQuestionId(liveQuestionCards(questionCards.length));
      if (strandedExtraQid !== null && !sentinelExtraById.has(strandedExtraQid)) {
        const strandedExtra = findStrandedSentinelExtra(this.cb.getMessages());
        if (strandedExtra !== null) strandedExtraById.set(strandedExtraQid, strandedExtra);
      }
    }
    // Folded in client-side; never spliced into the page's cursor math.
    const skippedQuestionIds = matchSkipMarks(
      liveQuestionCards(questionCards.length),
      this.skipMarks,
      new Set([...questionAnswerById.keys(), ...sentinelAnswerById.keys(), ...strandedAnswerById.keys()]),
    );
    // Answered-later-in-this-page cards render at the answer, not the ask site.
    const deferredQuestions = new Map<string, RenderedMessage>();
    const filtered = events.filter((ev) =>
      !(ev.type === "tool_result" && (rejectedSendIds.has(ev.tool_use_id) || updateMsgIds.has(ev.tool_use_id) || questionToolIds.has(ev.tool_use_id) || draftToolIds.has(ev.tool_use_id) || previewRefusalById.has(ev.tool_use_id) || passedResultById.has(ev.tool_use_id))));

    const messages = this.cb.getMessages();
    const messageEls = this.cb.getMessageEls();
    const newMessages: RenderedMessage[] = [];
    const newEls: HTMLElement[] = [];
    const frag = document.createDocumentFragment();

    // Per-turn bookkeeping: a boundary row (user message / compaction) CLOSES
    // the turn formed by the rows before it, so the usage and timestamps
    // accumulated up to that point belong to that turn.
    const boundaries: Array<{
      index: number;
      usage: TurnUsageTotals | null;
      firstTs: number;
      lastTs: number;
    }> = [];
    let acc: TurnUsageTotals | null = null;
    let accFirstTs = 0;
    let accLastTs = 0;

    for (const ev of filtered) {
      if (ev.type === "turn_usage") {
        // Usage events render nothing; they sum into the open turn (history
        // replays one per assistant line).
        acc = acc ?? emptyTotals();
        acc.outputTokens += Number(ev.output_tokens) || 0;
        acc.inputTokens = Number(ev.input_tokens) || acc.inputTokens;
        acc.cacheCreate += Number(ev.cache_creation_input_tokens) || 0;
        acc.cacheRead += Number(ev.cache_read_input_tokens) || 0;
        acc.costUsd += Number(ev.total_cost_usd) || 0;
        acc.durationMs = Math.max(acc.durationMs, Number(ev.duration_ms) || 0);
        // Same last-non-null fold as chat-event-handler.ts's live/bulk path.
        if (ev.awaiting) acc.awaiting = ev.awaiting;
        continue;
      }
      if (ev.type === "tool_use" && updateMsgIds.has(ev.id)) {
        const input = (ev.input ?? {}) as { message?: unknown; text?: unknown; retract?: unknown };
        const idx = resolveOrdinalIn(newMessages, typeof input.message === "number" ? input.message : NaN);
        if (idx >= 0) {
          const prev = newMessages[idx]!;
          const updated = input.retract === true
            ? { ...prev, retracted: true, dimmed: false }
            : { ...prev, text: typeof input.text === "string" ? input.text : prev.text, details: parseDetails(input) ?? prev.details, card: reviseCard(prev.card, input), dimmed: false, revised: true };
          newMessages[idx] = updated;
          const newEl = this.cb.buildMessageEl(updated);
          frag.replaceChild(newEl, newEls[idx]!);
          newEls[idx] = newEl;
        }
        continue;
      }
      const answeredQid = ev.type === "user_message" ? foldedUserMsgs.get(ev) : undefined;
      const extraQid = ev.type === "user_message" ? foldedExtraMsgs.get(ev) : undefined;
      if (ev.type === "user_message" && (answeredQid !== undefined || extraQid !== undefined)) {
        // Folded into the card's text/extraText - only held prose riding the
        // same bundle (held-messages.ts's bundleHeld) still renders.
        if (answeredQid !== undefined) {
          const card = deferredQuestions.get(answeredQid);
          if (card) {
            deferredQuestions.delete(answeredQid);
            newMessages.push(card);
            const cardEl = this.cb.buildMessageEl(card);
            newEls.push(cardEl);
            frag.appendChild(cardEl);
          }
        }
        let remainder = cleanUserBlocks(ev.content);
        if (answeredQid !== undefined) remainder = stripAuqAnswerBlock(remainder);
        if (extraQid !== undefined) remainder = stripAuqExtraBlock(remainder);
        if (remainder.length === 0) continue;
        const rMsg: RenderedMessage = { kind: "user", content: remainder, ts: Number(ev.timestamp), authorSessionId: ev.author_session_id ?? null };
        boundaries.push({ index: newMessages.length, usage: acc, firstTs: accFirstTs, lastTs: accLastTs });
        acc = null;
        accFirstTs = rMsg.ts > 0 ? rMsg.ts : 0;
        accLastTs = accFirstTs;
        newMessages.push(rMsg);
        const rEl = this.cb.buildMessageEl(rMsg);
        newEls.push(rEl);
        frag.appendChild(rEl);
        continue;
      }
      const msg = eventToRenderedMessage(ev);
      if (!msg) continue;
      msg.originSessionId = originSessionIdOf(ev);
      if (ev.type === "tool_use" && msg.kind === "question" && refusedQuestionIds.has(ev.id)) {
        Object.assign(msg, refusedQuestionCard(msg));
      }
      if (ev.type === "tool_use" && msg.kind === "message" && rejectedSendIds.has(ev.id)) {
        msg.failed = true;
      }
      if (ev.type === "tool_use" && msg.kind === "passed") {
        const result = passedResultById.get(ev.id);
        if (result) Object.assign(msg, applyPassedResult(msg, result.output, result.is_error));
      }
      if (ev.type === "tool_use" && msg.kind === "preview") {
        // Same rule as the live path, applied to the rows this page is building:
        // a re-push replaces its slug's card in place, and a refused push
        // either leaves the earlier card as it was or, with none, is a stub.
        const refusal = previewRefusalById.get(ev.id);
        const idx = previewCardIndex(newMessages, msg.previewSlug);
        if (idx >= 0) {
          if (refusal !== undefined) continue;
          newMessages[idx] = supersedePreview(newMessages[idx]!, msg);
          const newEl = this.cb.buildMessageEl(newMessages[idx]!);
          frag.replaceChild(newEl, newEls[idx]!);
          newEls[idx] = newEl;
          continue;
        }
        // This page is older than every row on screen: a newer accepted card
        // for the slug already stands for this one.
        const newerIdx = previewCardIndex(messages, msg.previewSlug);
        if (newerIdx >= 0 && messages[newerIdx]!.previewFailed === undefined) continue;
        if (refusal !== undefined) Object.assign(msg, refusePreview(msg, ev.id, refusal));
      }
      if (ev.type === "tool_use" && msg.kind === "draft") {
        // Result second, but never letting an empty recipient blank the input's
        // own - see the live path's matching fold.
        const fields = draftResultById.get(ev.id);
        if (fields) Object.assign(msg, fields, { draftRecipient: fields.draftRecipient || msg.draftRecipient });
      }
      // Baked in before the branches below so it survives regardless of
      // which one runs (see sentinelExtraById above).
      if (ev.type === "tool_use" && msg.kind === "question" && sentinelExtraById.has(ev.id)) {
        msg.extraText = sentinelExtraById.get(ev.id);
      } else if (ev.type === "tool_use" && msg.kind === "question" && strandedExtraById.has(ev.id)) {
        msg.extraText = strandedExtraById.get(ev.id);
      }
      if (ev.type === "tool_use" && msg.kind === "question" && sentinelAnswerById.has(ev.id)) {
        msg.text = sentinelAnswerById.get(ev.id);
        deferredQuestions.set(ev.id, msg);
        continue;
      }
      if (ev.type === "tool_use" && msg.kind === "question" && questionAnswerById.has(ev.id)) {
        msg.text = questionAnswerById.get(ev.id);
      } else if (ev.type === "tool_use" && msg.kind === "question" && strandedAnswerById.has(ev.id)) {
        msg.text = strandedAnswerById.get(ev.id);
      } else if (ev.type === "tool_use" && msg.kind === "question" && skippedQuestionIds.has(ev.id)) {
        msg.text = AUQ_SKIPPED_TEXT;
      }
      if (isBoundaryMessage(msg)) {
        boundaries.push({ index: newMessages.length, usage: acc, firstTs: accFirstTs, lastTs: accLastTs });
        acc = null;
        accFirstTs = msg.ts > 0 ? msg.ts : 0;
        accLastTs = accFirstTs;
      } else if (msg.ts > 0) {
        if (accFirstTs === 0) accFirstTs = msg.ts;
        if (msg.ts > accLastTs) accLastTs = msg.ts;
      }
      newMessages.push(msg);
      const el = this.cb.buildMessageEl(msg);
      newEls.push(el);
      frag.appendChild(el);
    }

    if (newMessages.length === 0) {
      // Pure-usage batch: its totals still belong to the straddling turn.
      this.carryUsage = mergeTotals(acc, this.carryUsage);
      return;
    }

    // Anchor on the container's first real child, not on the first message's
    // element: a leading partial turn folds its tool rows into a footer that
    // sits AFTER the turn's last authored bubble (a send_message summary), so
    // the first message's root child is that footer and the older rows would
    // land between the bubble and its footer, above the turn's opener.
    const sentinel = this.topSentinel && this.topSentinel.parentNode === this.container ? this.topSentinel : null;
    let anchor: Element | null = this.container.firstElementChild;
    if (anchor === sentinel) anchor = sentinel ? sentinel.nextElementSibling : null;
    if (anchor) {
      this.container.insertBefore(frag, anchor);
    } else if (sentinel) {
      this.container.appendChild(frag);
    } else {
      this.container.prepend(frag);
    }

    const shift = newMessages.length;
    const merged = [...newMessages, ...messages];
    this.cb.setMessages(merged);
    this.cb.setMessageEls([...newEls, ...messageEls]);
    this.cb.onShift(shift);

    // ── Fold the closed turns this prepend completed ──────────────────────
    // Prepended slice indices ARE merged indices (rows go in at the front).
    if (boundaries.length === 0) {
      // No boundary in the slice: the whole batch extends the still-open
      // straddling turn. Pool its usage/span and wait for an older batch to
      // bring the opening user message.
      this.carryUsage = mergeTotals(acc, this.carryUsage);
      if (accFirstTs > 0 && (this.carryFirstTs === 0 || accFirstTs < this.carryFirstTs)) this.carryFirstTs = accFirstTs;
      if (accLastTs > this.carryLastTs) this.carryLastTs = accLastTs;
      // Fold the batch into that turn's footer now, the same heal
      // foldLeadingPartialTurn does at load: left flat, quiet mode hides every
      // row and a long tool-only turn shows nothing new per page. No usage
      // yet; the opening batch settles the meta row through the same footer.
      let end = merged.length;
      for (let j = shift; j < merged.length; j++) {
        if (isBoundaryMessage(merged[j]!)) { end = j; break; }
      }
      this.cb.foldClosedRange(0, end, null, 0);
    } else {
      for (let i = 0; i < boundaries.length; i++) {
        const start = boundaries[i]!.index + 1;
        if (i + 1 < boundaries.length) {
          // Turn fully inside the slice; its usage was recorded when its
          // closing boundary was hit.
          const closer = boundaries[i + 1]!;
          const span = closer.firstTs > 0 && closer.lastTs > closer.firstTs ? closer.lastTs - closer.firstTs : 0;
          this.cb.foldClosedRange(start, closer.index, closer.usage, span);
        } else {
          // Trailing range: closes at the first boundary of PREVIOUSLY
          // rendered content (which may itself have arrived flat - this heals
          // it). Usage = this slice's trailing accumulation + the carry from
          // newer batches of the same turn.
          let end = merged.length;
          for (let j = shift; j < merged.length; j++) {
            if (isBoundaryMessage(merged[j]!)) { end = j; break; }
          }
          const usage = mergeTotals(acc, this.carryUsage);
          const firstTs = accFirstTs > 0 ? accFirstTs : this.carryFirstTs;
          const lastTs = Math.max(accLastTs, this.carryLastTs);
          const span = firstTs > 0 && lastTs > firstTs ? lastTs - firstTs : 0;
          this.cb.foldClosedRange(start, end, usage, span);
        }
      }
      // The slice's leading partial segment (rows before its first boundary)
      // belongs to a turn an OLDER batch will close: its usage was recorded
      // at this slice's first boundary. Carry it forward.
      const first = boundaries[0]!;
      this.carryUsage = first.usage;
      this.carryFirstTs = first.firstTs;
      this.carryLastTs = first.lastTs;
    }

    void highlightCodeBlocks(this.container);
    highlightInlineCode(this.container);
    linkifyFilePaths(this.container);
    linkifyDrillRefs(this.container);
    this.cb.clampUserMessages();
    this.cb.sweepCards();
  }

  findScroller(): HTMLElement | null {
    let n: HTMLElement | null = this.container;
    while (n) {
      const overflowY = getComputedStyle(n).overflowY;
      if ((overflowY === "auto" || overflowY === "scroll") && n.scrollHeight > n.clientHeight) {
        return n;
      }
      n = n.parentElement;
    }
    return null;
  }
}
