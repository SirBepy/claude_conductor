// A swipe up from the message box pulls the phone's sheet up under the finger.
// Delegated on the pane, which outlives the box: every chat switch draws a new one.

import { trackVerticalDrag } from "./sheet-drag";
import { pullMoreSheet } from "./more-sheet";

export function wireComposerPull(pane: HTMLElement): () => void {
  return trackVerticalDrag(pane, {
    direction: -1,
    begin: (target) => {
      const box = target.closest(".composer-shell .composer-field");
      // A question card has a field of its own, and its swipes are the card's.
      if (!box || box.closest(".prompt-card-host")) return null;
      // Text long enough to scroll keeps the swipe.
      if (target instanceof HTMLTextAreaElement && target.scrollHeight > target.clientHeight + 1) return null;
      return pullMoreSheet();
    },
  });
}
