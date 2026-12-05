// Messages that did not go out and still offer a Retry on their bubble, per
// chat, in the order they were typed. In memory on purpose: a page reload drops
// the bubbles with it, and sent-outbox.ts still holds their text.

import type { ChatEvent } from "../../types/ipc.generated";
import { invoke } from "../ipc";
import { sendFailureText } from "../api-credit-blocked";
import { isLinkError } from "../link-error";
import { cleanUserBlocks, isCompactUserMessage, isSilentSystemUserMessage } from "./chat-classifiers";
import { extractAuqAnswerText, extractAuqExtraText } from "./chat-event-to-message";
import type { RenderedMessage } from "./chat-transforms";
import { sessionEvents } from "./event-store";

export interface FailedSend {
  /** The optimistic event whose bubble this is. */
  event: ChatEvent;
  /** The id the PC delivers this message under, at most once. */
  clientMsgId: string;
  detail: string;
  /** The PC never answered, so this one has to go out ahead of a later one's Retry. */
  linkDown: boolean;
  retrying: boolean;
  /** One more attempt, in the send lane by the time the call returns. Resolves
   *  once the message is delivered or held, rejects when it failed again. */
  attempt: () => Promise<void>;
}

const failed = new Map<string, FailedSend[]>();
/** Chats whose held list carries a message typed before ones still waiting here:
 *  a Retry put it there, so it has to go out first. */
const heldGoesFirst = new Set<string>();
const listeners = new Set<(sessionId: string) => void>();

export function failedSends(sessionId: string): readonly FailedSend[] {
  return failed.get(sessionId) ?? [];
}

export function addFailedSend(sessionId: string, send: Omit<FailedSend, "retrying">): void {
  failed.set(sessionId, [...failedSends(sessionId), { ...send, retrying: false }]);
  changed(sessionId);
}

function removeFailedSend(sessionId: string, event: ChatEvent): void {
  const rest = failedSends(sessionId).filter((s) => s.event !== event);
  if (rest.length === failedSends(sessionId).length) return;
  if (rest.length > 0) {
    failed.set(sessionId, rest);
  } else {
    failed.delete(sessionId);
    heldGoesFirst.delete(sessionId);
  }
  changed(sessionId);
}

/** The PC put a message off until the turn ends and the held list took it over.
 *  No-op for one that never waited here. True when the held list now has to go
 *  out ahead of later messages still waiting here. */
export function movedToHeld(sessionId: string, event: ChatEvent): boolean {
  const list = failedSends(sessionId);
  const at = list.findIndex((s) => s.event === event);
  if (at === -1) return false;
  const first = list.slice(at + 1).some((s) => s.linkDown);
  if (first) heldGoesFirst.add(sessionId);
  removeFailedSend(sessionId, event);
  return first;
}

/** The message that went first is off the held list, so what is staged from now
 *  on waits behind the failures again. */
export function heldNoLongerFirst(sessionId: string): void {
  heldGoesFirst.delete(sessionId);
}

/** Ids this page learned the PC delivered, oldest first. */
const delivered = new Set<string>();
const DELIVERED_MAX = 200;

export function wasDelivered(clientMsgId: string): boolean {
  return delivered.has(clientMsgId);
}

const deliveredListeners = new Set<(sessionId: string, clientMsgId: string) => void>();

export function onDelivered(listener: (sessionId: string, clientMsgId: string) => void): void {
  deliveredListeners.add(listener);
}

/** The PC has this message, whatever became of the answer to its send. Its
 *  bubble stays: it now stands for a sent message. */
function noteDelivered(sessionId: string, clientMsgId: string): boolean {
  delivered.add(clientMsgId);
  if (delivered.size > DELIVERED_MAX) delivered.delete(delivered.values().next().value!);
  for (const listener of deliveredListeners) listener(sessionId, clientMsgId);
  const send = failedSends(sessionId).find((s) => s.clientMsgId === clientMsgId);
  if (send) removeFailedSend(sessionId, send.event);
  return !!send;
}

const asking = new Map<string, { ids: string[]; run: Promise<boolean> }>();
const askedAt = new Map<string, number>();
const ASK_AGAIN_MS = 10_000;
/** A page read waits this long for the answer: on a stalled link the history must
 *  not queue behind it. */
const PAGE_WAIT_MS = 4_000;

const lostIds = (sessionId: string): string[] =>
  failedSends(sessionId).filter((s) => s.linkDown).map((s) => s.clientMsgId);

/** Ask the PC which of this chat's swallowed messages it did receive. True when
 *  at least one stopped waiting for a Retry. Only the phone's sends can be
 *  swallowed, so only its transport is ever asked. */
export function confirmDeliveries(sessionId: string): Promise<boolean> {
  const ids = lostIds(sessionId);
  if (ids.length === 0) return Promise.resolve(false);
  // A running ask answers only for the messages that were lost when it left.
  const running = asking.get(sessionId);
  if (running && ids.every((id) => running.ids.includes(id))) return running.run;
  const run = invoke<string[]>("delivered_sends", { sessionId, ids })
    .then((found) => {
      askedAt.set(sessionId, Date.now());
      return found.map((id) => noteDelivered(sessionId, id)).includes(true);
    })
    .catch((err) => {
      console.warn("[failed-sends] could not ask what was delivered", err);
      return false;
    })
    .finally(() => {
      if (asking.get(sessionId)?.run === run) asking.delete(sessionId);
    });
  asking.set(sessionId, { ids, run });
  return run;
}

/** `confirmDeliveries` for every chat, open or not. Runs on each list refresh,
 *  so a message the PC never got is not asked about on every one. */
export async function confirmAllDeliveries(): Promise<boolean> {
  const due = [...failed.keys()].filter((id) => Date.now() - (askedAt.get(id) ?? 0) >= ASK_AGAIN_MS);
  return (await Promise.all(due.map(confirmDeliveries))).includes(true);
}

sessionEvents.setSendTracker({
  echoed: (sessionId, clientMsgId) => void noteDelivered(sessionId, clientMsgId),
  // Asked before a history page is read: a rebuild must not put a delivered
  // message's failed bubble back beside its history copy.
  beforePage: (sessionId) => {
    if (lostIds(sessionId).length === 0) return null;
    return Promise.race([confirmDeliveries(sessionId), new Promise((r) => setTimeout(r, PAGE_WAIT_MS))]);
  },
});

/** A message the link swallowed still waits for its Retry, so the held list may
 *  not go out on its own ahead of it. */
export function awaitsRetry(sessionId: string): boolean {
  return !heldGoesFirst.has(sessionId) && failedSends(sessionId).some((s) => s.linkDown);
}

export function onFailedSendsChange(listener: (sessionId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Send `target` again, after every earlier message the link swallowed. */
export function retryFailedSend(sessionId: string, target: FailedSend): void {
  const list = failedSends(sessionId);
  const upTo = list.indexOf(target);
  // Nothing is awaited between these calls: each joins the send lane behind the one before.
  for (const send of list.slice(0, upTo + 1)) {
    if (!send.retrying && (send === target || send.linkDown)) void attemptAgain(sessionId, send);
  }
}

async function attemptAgain(sessionId: string, send: FailedSend): Promise<void> {
  send.retrying = true;
  changed(sessionId);
  try {
    await send.attempt();
    removeFailedSend(sessionId, send.event);
  } catch (err) {
    console.error("[failed-sends] retry failed", err);
    send.retrying = false;
    send.detail = sendFailureText(err);
    send.linkDown = isLinkError(err);
    changed(sessionId);
  }
}

function changed(sessionId: string): void {
  for (const listener of listeners) listener(sessionId);
}

/** A loaded history page does not hold a message that never arrived, so a
 *  rebuild of the chat would drop its bubble and the Retry with it. */
export function withFailedSends(sessionId: string, events: readonly ChatEvent[]): ChatEvent[] {
  const waiting = failedSends(sessionId).map((s) => s.event);
  for (const ev of waiting) sessionEvents.restoreSynthetic(sessionId, ev);
  return [...events, ...waiting.filter((ev) => !events.includes(ev))];
}

/** Hang the "Failed to send" strip on each failed message's own bubble. Direct
 *  DOM, and the bubble stays: once the composer clears it is the only on-screen
 *  copy of what was typed. Returns the rows painted, to pass back next time. */
export function paintFailedSends(
  sessionId: string,
  messages: readonly RenderedMessage[],
  els: readonly HTMLElement[],
  painted: ReadonlySet<HTMLElement>,
): Set<HTMLElement> {
  const next = new Set<HTMLElement>();
  const bare: FailedSend[] = [];
  const draw = (el: HTMLElement, send: FailedSend): void => {
    next.add(el);
    drawStrip(el, sessionId, send);
  };
  for (const send of failedSends(sessionId)) {
    const row = ownRow(send.event, messages, els, next);
    if (row === undefined) {
      if (mayDrawNoBubble(send.event)) bare.push(send);
    } else if (row) {
      draw(row, send);
    }
  }
  // A /compact, or an answer folded into its question card, draws no bubble of
  // its own: it borrows the newest free one, so it can still be retried.
  for (const send of bare) {
    const spare = [...els].reverse().find((el) => el.matches(".msg.user:not(.author-marker)") && !next.has(el));
    if (spare) draw(spare, send);
  }
  for (const el of painted) {
    if (next.has(el)) continue;
    el.classList.remove("send-failed");
    el.querySelector(".send-failed-strip")?.remove();
  }
  return next;
}

/** The element of the message's own bubble: null while it is not drawn yet,
 *  undefined when the transcript holds no row for it. */
function ownRow(
  event: ChatEvent,
  messages: readonly RenderedMessage[],
  els: readonly HTMLElement[],
  taken: ReadonlySet<HTMLElement>,
): HTMLElement | null | undefined {
  if (event.type !== "user_message") return undefined;
  const ts = Number(event.timestamp);
  const blocks = cleanUserBlocks(event.content);
  // A typed "continue" is drawn as the auto-continue's system row, not as a bubble.
  if (isSilentSystemUserMessage(blocks)) {
    const at = messages.findIndex((m) => m.kind === "system" && m.ts === ts && m.text === "Continuing session…");
    if (at !== -1) return els[at] ?? null;
  }
  // A row can hold fewer blocks than were sent: a question card takes its answer.
  const sent = new Set(blocks.map((b) => JSON.stringify(b)));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const el = els[i];
    if (m.kind !== "user" || m.authorSessionId || m.ts !== ts || (el && taken.has(el))) continue;
    if (m.content?.every((b) => sent.has(JSON.stringify(b)))) return el ?? null;
  }
  return undefined;
}

function mayDrawNoBubble(event: ChatEvent): boolean {
  if (event.type !== "user_message") return false;
  const blocks = cleanUserBlocks(event.content);
  return isCompactUserMessage(event.content) || extractAuqAnswerText(blocks) !== null || extractAuqExtraText(blocks) !== null;
}

function drawStrip(el: HTMLElement, sessionId: string, send: FailedSend): void {
  el.classList.add("send-failed");
  let strip = el.querySelector<HTMLElement>(".send-failed-strip");
  if (!strip) {
    strip = document.createElement("div");
    strip.className = "send-failed-strip";
    strip.innerHTML =
      `<span class="chat-pill failed-chip"><i class="ph ph-wifi-slash"></i>Failed to send</span>` +
      `<button class="api-retry-btn"><i class="ph ph-arrow-clockwise"></i>Retry</button>`;
    // With an attachment tray the .msg.user is a transparent wrapper and the
    // danger tint lives on its .msg-bubble, so the strip goes inside that or it
    // would hang under the tray, outside the red box. An attachments-only
    // message has no bubble: the strip then sits under the tray.
    (el.querySelector<HTMLElement>(":scope > .msg-bubble") ?? el).appendChild(strip);
  }
  strip.querySelector<HTMLElement>(".failed-chip")!.title = send.detail;
  const btn = strip.querySelector<HTMLButtonElement>(".api-retry-btn")!;
  btn.disabled = send.retrying;
  btn.onclick = () => retryFailedSend(sessionId, send);
}
