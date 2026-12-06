// The note above the composer of a chat that reads as a main chat while the rest of its switch
// waits for the current work to end (daemon `subchats/pending_main.rs`). Drawn in the recipe of
// "Continue the plan?" (continue-plan.css), a status with nothing to answer: turning "Use
// subchats" off in the chat menu calls the switch off, and a switch that fails raises a card.

import { afterPaint } from "../../shared/after-paint";
import type { Instance } from "../../types/ipc.generated";
import { leave } from "./continue-plan";
import { pendingSwitch, waitingLine } from "./turn-into-main-model";

/** Draws, patches or removes the note for `sess`. Safe on every instances change: a note that is
 *  already up only has its text patched, so its entrance never replays. */
export function syncTurningMainNote(pane: ParentNode, sess: Instance | undefined): void {
  const slot = pane.querySelector<HTMLElement>(".turning-main-slot");
  if (!slot) return;
  const waiting = pendingSwitch(sess);
  if (!waiting) return leave(slot);
  const line = waitingLine(waiting);
  const shown = slot.querySelector<HTMLElement>(".continue-plan:not(.is-leaving) .cpl-line");
  if (shown) {
    if (shown.textContent !== line) shown.textContent = line;
    return;
  }
  slot.innerHTML = `<section class="continue-plan turning-main" role="status"><div class="cpl-inner"><div class="cpl-body">`
    + `<div class="cpl-head"><i class="ph ph-hourglass-medium cpl-icon"></i><strong class="cpl-title">Switching once its work ends</strong></div>`
    + `<p class="cpl-line"></p></div></div></section>`;
  slot.querySelector<HTMLElement>(".cpl-line")!.textContent = line;
  const part = slot.firstElementChild!;
  // One frame after insertion, so the entrance has a start state to move from.
  afterPaint(() => part.classList.add("is-open"));
}
