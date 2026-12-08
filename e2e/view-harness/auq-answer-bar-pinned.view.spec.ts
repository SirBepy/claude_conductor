// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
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

// Shared, gitignored, session-agnostic - never a live session's <pid>-<ticks> folder.
const SHOTS = ".for_bepy/screenshots/_specs";

// Todo 602: visual capture only, no assertions beyond "it rendered" - the
// screenshots are the deliverable (commit 6a04d431 pinned the answer bar
// below the scrolling body via .prompt-card__answer-bar; see host.ts).

test("answer bar stays visible below scrolled option content", async ({ page }) => {
  await mountView(page);

  const longOptions = Array.from({ length: 10 }, (_, i) => ({
    label: `Option ${i + 1}`,
    description: "A fairly long description line to pad this option's rendered height out so the body scrolls.",
  }));
  await page.evaluate(async (opts) => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    mod.renderQuestionUI({
      questions: [{
        question: "Which of these many options fits best for the long-running migration plan?",
        header: "Migration approach",
        domain: "arch",
        options: opts,
      }],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: () => {},
      onCancel: () => {},
    });
  }, longOptions);

  const card = page.locator(".prompt-card");
  await expect(card).toBeVisible();

  const freeText = card.locator(".prompt-q__other-input");
  await freeText.fill("My own typed answer to prove the field stays reachable");

  await card.screenshot({
    path: `${SHOTS}/auq-answer-bar-unscrolled.png`,
  });

  await card.locator(".prompt-card__body").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await card.screenshot({
    path: `${SHOTS}/auq-answer-bar-scrolled.png`,
  });

  const barBox = (await card.locator(".prompt-card__answer-bar").boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  expect(barBox.y).toBeGreaterThanOrEqual(cardBox.y);
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(cardBox.y + cardBox.height + 1);
});
