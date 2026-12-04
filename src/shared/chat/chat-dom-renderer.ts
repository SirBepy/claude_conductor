// DOM-node construction for ChatRenderer (ai_todo 123; turn-fold/close-queue
// machinery split out to chat-turn-fold.ts, ai_todo 837).
// These are free functions taking the renderer `r` rather than methods, because
// the dispatch (chat-event-handler.ts) and these renderers share the same ~25
// pieces of instance state and TS has no partial classes. `r`'s members are the
// internal contract; behavior is byte-identical to the pre-split methods.

import { RenderedMessage, renderMessage } from "./chat-transforms";
import { highlightCodeBlocks, highlightInlineCode } from "./code-highlighter";
import { hydrateAttachments } from "./attachment-hydrator";
import { resolveCommitRefs } from "./commit-refs";
import { linkifyTickets } from "./ticket-refs";
import { linkifyFilePaths } from "./file-refs";
import { linkifyDrillRefs } from "./drill-links";
import { toolSummary } from "./tool-meta";
import { asObj, strField } from "../obj-utils";
import { localTime } from "../formatters";
import { groupToolRange } from "./tool-strip";
import { clampUserMessages } from "./turn-collapse";
import { groupAttachmentTray, refoldAttachmentTray } from "./message-attachment-tray";
import { renderQuestionCardHtml } from "./tool-views";
import { renderPreviewCardHtml, mountPreviewFrame } from "./chat-preview-card";
import { renderDraftCardHtml, mountDraftCard } from "./chat-draft-card";
import type { ChatRenderer } from "./chat-renderer";
import { sweepOldCards } from "./chat-card-turns";
import { ensureActiveTurnFooter, applyRunningHighlight, processTurnCloseQueue } from "./chat-turn-fold";

// Re-exported for callers still importing scroll helpers from here (ai_todo 598
// moved their implementation to chat-scroll.ts).
export { isElNearBottom, isNearBottom, scrollToBottom, beginRevealHold, revealTranscript, scrollToBottomWhenSettled } from "./chat-scroll";

// The working bar ellipsises by width, so its label only needs a sanity cap.
const FULL_LABEL_MAX = 400;

/** The one-line label the working bar prints. A shell call shows its description,
 *  else its command whole (toolSummary stops the command at 48 characters). */
export function describeActivityFull(toolName: string, input: unknown): string {
  return buildActivity(toolName, input, true);
}

/** The same label cut to 60 characters, for the agent dots' tooltip lines. */
export function describeActivity(toolName: string, input: unknown): string {
  return buildActivity(toolName, input, false);
}

function buildActivity(toolName: string, input: unknown, full: boolean): string {
  let { target } = toolSummary(toolName, input);
  if (full && (toolName === "Bash" || toolName === "PowerShell")) {
    const obj = asObj(input);
    target = strField(obj, "description") || strField(obj, "command").replace(/\s+/g, " ").trim();
  }
  let s: string;
  switch (toolName) {
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      s = `Editing ${target}`;
      break;
    case "Write":
      s = `Writing ${target}`;
      break;
    case "Read":
      s = `Reading ${target}`;
      break;
    case "Bash":
    case "PowerShell":
      s = `Running: ${target}`;
      break;
    case "Grep":
      s = `Grepping ${target}`;
      break;
    case "Glob":
      s = `Searching ${target}`;
      break;
    default:
      s = `${toolName}…`;
  }
  const max = full ? FULL_LABEL_MAX : 60;
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** True when `activity` is the label describeActivity gives the turn-status
 *  report tool (bare or mcp__<server>__-prefixed). It has no verb of its own,
 *  so the label is the raw tool name, which reads as busy work once the report
 *  has landed and only the closing text line is left to write. */
export function isTurnStatusActivity(activity: string | null): boolean {
  return activity !== null && /(^|__)report_turn_status…$/.test(activity);
}

export function flushRender(r: ChatRenderer): void {
  // Elements actually added or replaced THIS call - the highlight/wrap
  // passes below only ever need to look inside these, not the whole
  // container (ai_todo streaming-render O(n^2) fix, Fix 3). `appendedAny`
  // additionally gates clampUserMessages, which only ever has new work when
  // a message was appended (a dirty-replaced element is always the
  // streaming/question slot, never `kind: "user"`).
  const touchedEls: HTMLElement[] = [];
  let appendedAny = false;
  if (r.dirtyIndices.size > 0) {
    for (const idx of r.dirtyIndices) {
      if (idx < r.messageEls.length) {
        const newEl = buildMessageEl(r.messages[idx]!, r.sessionId);
        const oldEl = r.messageEls[idx]!;
        oldEl.replaceWith(newEl);
        r.messageEls[idx] = newEl;
        touchedEls.push(newEl);
      }
    }
    r.dirtyIndices.clear();
  }
  if (r.messageEls.length < r.messages.length) {
    appendedAny = true;
    const frag = document.createDocumentFragment();
    while (r.messageEls.length < r.messages.length) {
      const idx = r.messageEls.length;
      const el = buildMessageEl(r.messages[idx]!, r.sessionId);
      frag.appendChild(el);
      r.messageEls.push(el);
      touchedEls.push(el);
    }
    r.container.appendChild(frag);
  }
  processTurnCloseQueue(r);
  ensureActiveTurnFooter(r);
  const foldStart = r.activeTurnFoldStart ?? r.activeTurnStart;
  if (foldStart !== null) {
    const footer = r.activeTurnChipKey !== null ? r.turnFooters.getOrCreateFooter(r.activeTurnChipKey) : null;
    groupToolRange(r.messages, r.messageEls, foldStart, r.messages.length, r.activeToolGroups, footer, r.channelMessages);
  }
  applyRunningHighlight(r);
  // Every path that adds or replaces a row lands here, so this is where a card
  // that a later turn has now overtaken shrinks. Not animated while a history
  // replay is building the chat: those cards were never seen at full size.
  if (touchedEls.length > 0) sweepOldCards(r.messages, r.messageEls, !r.hydrating);
  // A failed message's row may have just been drawn or rebuilt.
  r.paintFailedSends();
  r.onFlushed?.();
  // Nothing rendered this flush (a redundant trailing-throttle tick, or a
  // turn_usage settle with no pending dirty/appended state): the passes
  // below only ever act on new/changed elements, so there is nothing for
  // them to do - skip the whole-container querySelectorAll cost entirely.
  if (touchedEls.length === 0) return;
  for (const el of touchedEls) {
    void highlightCodeBlocks(el);
    highlightInlineCode(el);
    linkifyDrillRefs(el, r.container);
    linkifyFilePaths(el);
    void resolveCommitRefs(el, r.paginator.cwdHint);
    void linkifyTickets(el, r.paginator.cwdHint);
  }
  if (appendedAny) clampUserMessages(r.messages, r.messageEls);
}

/** Finalize any in-progress streaming bubble in place (else a later boundary
 *  overwrites the wrong slot). Split out of enqueueTurnClose so the
 *  silent-streak merge in chat-event-handler.ts can call just this half. */
export function finalizeStreamingBubble(r: ChatRenderer): void {
  if (r.streamingIndex === null) return;
  const existing = r.messages[r.streamingIndex] as RenderedMessage;
  r.messages[r.streamingIndex] = { ...existing, streaming: false };
  r.dirtyIndices.add(r.streamingIndex);
  r.streamingIndex = null;
}

/** `sessionId` is only read by the `kind:"draft"` branch, which needs a scope to
 *  call `list_message_drafts` with - every other row type is self-contained. */
export function buildMessageEl(m: RenderedMessage, sessionId: string | null = null): HTMLElement {
  if (m.kind === "question") {
    const el = document.createElement("div");
    // A refused ask draws nothing, like a rejected send_message (see renderMessage).
    if (m.failed) {
      el.className = "msg system failed-marker";
      return el;
    }
    el.className = "msg question-card";
    // Click-to-reopen needs to name the card it came from - two open cards
    // are indistinguishable otherwise (see sessions.ts's reopen handler).
    if (m.id) el.dataset.questionId = m.id;
    el.innerHTML = renderQuestionCardHtml(m);
    return el;
  }
  if (m.kind === "preview") {
    const el = document.createElement("div");
    el.className = "msg preview-card open";
    el.innerHTML = renderPreviewCardHtml(m);
    void mountPreviewFrame(el, m);
    return el;
  }
  if (m.kind === "draft") {
    const el = document.createElement("div");
    // A dropped draft has no body worth expanding, so only that one lands folded.
    el.className = m.draftAction === "drop" ? "msg draft-card" : "msg draft-card open";
    el.innerHTML = renderDraftCardHtml(m);
    mountDraftCard(el, m, sessionId);
    return el;
  }
  const wrap = document.createElement("div");
  wrap.innerHTML = renderMessage(m);
  const el = wrap.firstElementChild as HTMLElement;
  // Raw narration (assistant prose, tool calls/results): hidden by default,
  // shown only when the container carries show-raw-chat (see message-filter-pref.ts).
  // A finalized /create-pr turn renders its preview card INSIDE the assistant
  // row (renderMessage), so tagging the whole row would hide the card with the
  // prose. That row stays visible and only its prose moves into a narration
  // wrapper, so quiet mode still shows nothing but the card.
  const prCard = m.kind === "assistant" ? el.querySelector<HTMLElement>(":scope > .pr-preview-card") : null;
  if (prCard) {
    const prose = document.createElement("div");
    prose.className = "chat-narration";
    while (el.firstChild && el.firstChild !== prCard) prose.appendChild(el.firstChild);
    el.insertBefore(prose, prCard);
  } else if (m.kind === "assistant" || m.kind === "tool_use" || m.kind === "tool_result") {
    el.classList.add("chat-narration");
  }
  // Hover-timestamp label. History lines carry a real epoch (parsed from the
  // transcript's RFC3339 string backend-side); live `-p` stream events carry
  // ts=0, so approximate those with the render moment (≈ arrival). Display-only:
  // we deliberately don't write back to m.ts, which stays 0 for live so the
  // turn-span/duration logic keeps using duration_ms instead of a wall span.
  const ms = m.ts ? (m.ts < 1e10 ? m.ts * 1000 : m.ts) : Date.now();
  el.dataset.ts = localTime(new Date(ms));
  if (el.querySelector(".attachment-chip[data-attachment-path]")) {
    if (m.kind === "user") groupAttachmentTray(el);
    void hydrateAttachments(el, sessionId, () => refoldAttachmentTray(el));
  }
  return el;
}
