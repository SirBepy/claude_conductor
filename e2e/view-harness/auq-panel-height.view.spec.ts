// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02: a held question card (startMinimized) ignores Ctrl+Enter and opens its page only when it opens; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-22: the phone question card became a fullscreen page (header back arrow + "Question" label and an answer-box send arrow, all hidden on desktop; back collapses the card to its bar instead of falling through) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-08: question-ui.ts's confirmQuestionRendered now also threads the prompt's sessionId to confirm_question_rendered (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

// Regression gate: the horizontal track is a single flex row containing every
// question's panel side by side. Flexbox's auto cross-size is the TALLEST
// sibling's height, so a short 2-option question sitting next to a long,
// many-option one used to render as tall as the long one even while parked
// on its own short panel - reported as "the card looks funny, too tall for a
// simple question" (see question-ui.ts's track-height sync). Assert the card
// is meaningfully shorter on the short panel than on the long one.

test("a short question's card height is not stretched to match a longer sibling panel", async ({ page }) => {
  await mountView(page);

  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    const longOptions = Array.from({ length: 8 }, (_, i) => ({
      label: `Option ${i + 1}`,
      description: "A fairly long description line to pad this option's rendered height out.",
    }));
    mod.renderQuestionUI({
      questions: [
        { question: "Quick pick?", header: "Quick", options: [{ label: "A" }, { label: "B" }] },
        { question: "Long one with many options?", header: "Long", options: longOptions },
      ],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: () => {},
      onCancel: () => {},
    });
  });

  const card = page.locator(".prompt-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Quick pick?");

  const shortHeight = (await card.boundingBox())!.height;

  await card.locator('.prompt-dot[data-dot="1"]').click();
  await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Long one with many options?");
  const longHeight = (await card.boundingBox())!.height;

  // The long panel is tall enough to hit the card's max-height cap (80vh on
  // this viewport) and scroll internally - so the two heights don't scale
  // linearly with content. The regression this guards against is the short
  // panel getting stretched up to that same cap; assert it stays well clear
  // of it and strictly shorter than the long panel's (capped) height.
  expect(shortHeight).toBeLessThan(longHeight * 0.8);
});
