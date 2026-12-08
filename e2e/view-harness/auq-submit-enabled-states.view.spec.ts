// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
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

// Todo 880: pins the already-deliberate Submit-enabled behaviour documented
// at question-ui-render.ts's updatePrimaryButton (~line 138) - Submit is
// NEVER blocked, unlike Next (which stays gated on answeredAt). An
// unanswered question becomes NO_ANSWER_TEXT in the onSubmit payload instead
// of silently vanishing. This spec only pins the state; the design question
// itself is settled and out of scope (see the todo).
//
// A single-question card has no review/summary panel (hasSummary =
// questions.length > 1), so the lone panel's own Submit button is the one
// under test - no Next/pager gating to route around.

declare global {
  interface Window {
    // Matches auq-flow.view.spec.ts's declaration exactly - `declare global`
    // augmentations for the same property must agree project-wide (TS2717).
    __auqResult?: { submitted?: Record<string, string | string[]>; cancelled?: boolean; extra?: string };
  }
}

async function openSingleQuestionCard(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    window.__auqResult = {};
    mod.renderQuestionUI({
      questions: [
        {
          question: "Pick a colour",
          header: "Colour",
          options: [{ label: "Red" }, { label: "Blue" }],
        },
      ],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: (answers) => { window.__auqResult!.submitted = answers; },
      onCancel: () => { window.__auqResult!.cancelled = true; },
    });
  });
}

test.describe("view-harness / AUQ Submit is never gated by selection", () => {
  test("Submit is enabled with nothing selected", async ({ page }) => {
    await mountView(page);
    await openSingleQuestionCard(page);

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    // The box's Send is the card's Submit.
    const submitBtn = card.locator(".prompt-card__answer-bar .composer-send");
    await expect(submitBtn).toHaveAttribute("title", "Submit");
    await expect(submitBtn).toBeEnabled();

    // Submitting from this exact state records the deliberate NO_ANSWER_TEXT
    // fallback rather than being blocked or silently dropping the question.
    await submitBtn.click();
    const result = await page.evaluate(() => window.__auqResult?.submitted);
    expect(result).toEqual({ "Pick a colour": "(No answer provided)" });
  });

  test("Submit stays enabled once an option is selected", async ({ page }) => {
    await mountView(page);
    await openSingleQuestionCard(page);

    const card = page.locator(".prompt-card");
    const submitBtn = card.locator(".prompt-card__answer-bar .composer-send");
    await card.locator('.prompt-opt input[data-label="Blue"]').click();
    await expect(submitBtn).toBeEnabled();

    await submitBtn.click();
    const result = await page.evaluate(() => window.__auqResult?.submitted);
    expect(result).toEqual({ "Pick a colour": "Blue" });
  });

  test("Submit stays enabled once free text is typed (no option clicked)", async ({ page }) => {
    await mountView(page);
    await openSingleQuestionCard(page);

    const card = page.locator(".prompt-card");
    const submitBtn = card.locator(".prompt-card__answer-bar .composer-send");
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("Teal, not on the list");
    await expect(submitBtn).toBeEnabled();

    await submitBtn.click();
    const result = await page.evaluate(() => window.__auqResult?.submitted);
    expect(result).toEqual({ "Pick a colour": "Teal, not on the list" });
  });
});
