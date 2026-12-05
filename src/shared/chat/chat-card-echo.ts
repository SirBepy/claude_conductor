// Which send_message cards Claude also typed as its own text. The Detailed view
// shows the typed text and hides those cards; any other card stays, because it
// would be the only place the reply is (Joe, 2026-12-05: never hide the only
// reply). Derived from the transcript on every render, like chat-card-turns.ts:
// it only toggles classes, and chat-messages.css decides what they hide.

import { detectPrPreviewToken, stripStatusToken, type RenderedMessage } from "./chat-classifiers";
import { blocksToText } from "./content-blocks";
import { startsTurn } from "./chat-next-actions";

const ECHOED = "mc-echoed";
const CLOSING = "chat-closing-line";

/** Tool calls that only deliver or file a reply: text on either side of one still
 *  belongs to the reply. Any other tool call is work, and text before it is
 *  narration of that work. */
const REPLY_TOOLS = /(^|__)(report_turn_status|update_message|write_plan|write_user_todo|ToolSearch|TodoWrite|close_session|finish_subchat)$/;

/** Shorter typed text is a closing line ("Done.") or a "sending it now", never a reply. */
const MIN_REPLY_CHARS = 25;
/** The most typed text one card asks for, so a long report does not demand a long essay. */
const MAX_NEEDED_CHARS = 160;
/** The share of a card's words the typed text has to use. Length alone would let
 *  "I'll file the summary now" hide the card that holds the answer. */
const MIN_SHARED_WORDS = 0.5;
/** And never fewer than this: one shared topic word says nothing. A card with
 *  fewer words than this always stays. */
const MIN_SHARED_COUNT = 2;

/** A card whose whole content typed text can stand in for. Blocker and Your turn
 *  are Joe's to act on, rows, points, visuals, a paste payload and drill-downs
 *  exist nowhere but on the card, and a revised card says something the text
 *  typed before it does not. */
function canBeEchoed(m: RenderedMessage): boolean {
  const card = m.card;
  if (m.kind !== "message" || !card || m.subCard || m.failed || m.retracted || m.revised) return false;
  if (card.kind === "blocker" || card.kind === "do_this" || card.kind === "ack") return false;
  const rows = [card.visuals, card.yourMove, card.done, card.notDone, card.waitingOn, card.points, m.details];
  return !card.copy && !rows.some((r) => r?.length);
}

function typedText(m: RenderedMessage): string {
  if (m.kind !== "assistant" || m.parentToolUseId) return "";
  const text = blocksToText(m.content ?? []);
  // A PR preview row is the tool's card, not words Claude typed.
  return detectPrPreviewToken(text) ? "" : stripStatusToken(text).trim();
}

const isClosingLine = (text: string) => text.length < MIN_REPLY_CHARS && !text.includes("\n");

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}|\p{N}+/gu) ?? []);

/** Whether `typed` says what the card says: long enough, and in mostly its words. */
function says(typed: string, m: RenderedMessage): boolean {
  const card = `${m.card?.verdict ?? ""} ${m.text ?? ""}`.trim();
  if (typed.length < Math.max(MIN_REPLY_CHARS, Math.min(MAX_NEEDED_CHARS, Math.ceil(card.length / 2)))) return false;
  const used = words(typed);
  const wanted = [...words(card)];
  const shared = wanted.filter((w) => used.has(w)).length;
  return shared >= Math.max(MIN_SHARED_COUNT, wanted.length * MIN_SHARED_WORDS);
}

type Els = readonly (HTMLElement | undefined)[];

/** One stretch of a turn with no work in it: a card sent there is echoed when
 *  the text typed there says it. */
function markStretch(messages: readonly RenderedMessage[], els: Els, from: number, to: number): void {
  const typed = messages
    .slice(from, to)
    .map(typedText)
    .filter((t) => !isClosingLine(t))
    .join("\n");
  for (let i = from; i < to; i++) {
    const m = messages[i]!;
    if (m.kind === "message") els[i]?.classList.toggle(ECHOED, canBeEchoed(m) && says(typed, m));
  }
}

const isWork = (m: RenderedMessage | undefined) => m?.kind === "tool_use" && !m.parentToolUseId && !REPLY_TOOLS.test(m.tool ?? "");

/** A short line typed after report_turn_status only ends the turn; it is noise
 *  once the turn has replied, by a card or by text typed since the last work
 *  (narration of that work is no reply). */
function markClosingLines(messages: readonly RenderedMessage[], els: Els, from: number, to: number): void {
  let wrote = false;
  let sent = false;
  let reported = false;
  for (let i = from; i < to; i++) {
    const m = messages[i]!;
    if (m.kind === "tool_use" && !m.parentToolUseId && /(^|__)report_turn_status$/.test(m.tool ?? "")) reported = true;
    const text = typedText(m);
    if (text) els[i]?.classList.toggle(CLOSING, reported && (wrote || sent) && isClosingLine(text));
    if (isWork(m)) wrote = false;
    if (text && !isClosingLine(text)) wrote = true;
    if (m.kind === "message" && !m.failed && !m.retracted && !m.subCard && m.card?.kind !== "ack") sent = true;
  }
}

export function sweepEchoedCards(messages: readonly RenderedMessage[], els: Els): void {
  let turn = 0;
  let stretch = 0;
  for (let i = 0; i <= messages.length; i++) {
    const m = messages[i];
    const turnEnds = !m || startsTurn(m);
    if (turnEnds || isWork(m)) {
      markStretch(messages, els, stretch, i);
      stretch = i + 1;
    }
    if (turnEnds) {
      markClosingLines(messages, els, turn, i);
      turn = i + 1;
    }
  }
}
