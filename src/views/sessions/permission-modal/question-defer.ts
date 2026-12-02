/** A question card that arrives while Joe is writing a message does not take the
 *  screen: it mounts as its bar (the minimized card, which names the question and
 *  has a Restore button) and opens by itself once he sends the message, or ten
 *  seconds pass with no keystroke. Opening it by hand is the bar's own click, and
 *  ends the wait. The message he was typing is in the composer, which a card never
 *  touches, so nothing is lost when it opens or closes. */

import { state } from "../state";
import { expandActiveCard, getActiveCardId, isActiveCardMinimized } from "./question-state";

/** How long the box must be quiet before a held card opens. */
export const TYPING_DEFER_MS = 10_000;
const POLL_MS = 250;

/** Whether a message is being written: text in the focused box, or a keystroke
 *  within the last ten seconds. */
export function isTypingNow(now: number = Date.now()): boolean {
  const snap = state.composer?.typingSnapshot?.();
  if (!snap) return false;
  // A box emptied after the last keystroke was sent: nothing is being written.
  return snap.writing || (snap.lastClearAt < snap.lastKeyAt && now - snap.lastKeyAt < TYPING_DEFER_MS);
}

let timer: ReturnType<typeof setInterval> | null = null;
let heldId: string | null = null;

function stop(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
  heldId = null;
}

/** True while card `id` waits on Joe's typing. The daemon's re-announce of a card
 *  already up expands it (index.ts), which must not cut the wait short. */
export function isHeldForTyping(id: string): boolean {
  return heldId === id;
}

/** Opens card `cardId` (mounted as its bar) when Joe sends or goes quiet. One
 *  watch at a time: a later held card takes over the same timer, since only one
 *  card is ever on screen. Ends on its own once the card is gone, was opened by
 *  hand, or has been opened here. */
export function openCardWhenTypingStops(cardId: string, onOpened?: () => void): void {
  stop();
  heldId = cardId;
  const armedAt = Date.now();
  timer = setInterval(() => {
    // Gone (answered, skipped, swapped) or opened by Joe's click: nothing to do.
    if (getActiveCardId() !== cardId || !isActiveCardMinimized(cardId)) { stop(); return; }
    const snap = state.composer?.typingSnapshot?.();
    const now = Date.now();
    // A card that arrived over a stale draft counts its ten seconds from arrival.
    const quietSince = Math.max(snap?.lastKeyAt ?? 0, armedAt);
    const sent = !!snap && snap.lastClearAt >= armedAt;
    if (!snap || sent || now - quietSince >= TYPING_DEFER_MS) {
      stop();
      if (expandActiveCard({ id: cardId })) onOpened?.();
    }
  }, POLL_MS);
}
