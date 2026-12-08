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

// AUQ "/" skill-suggestion popup (Joe's request: "when writing in the AUQ
// card, I wanna see skills suggestion, the same way we do it in normal
// chat"). Reuses shared/chat/caret-popup/{popup,providers/slash}.ts verbatim
// (same class the composer wires up), so this exercises the AUQ-specific
// integration in question-ui.ts: anchor positioning, and the keydown wiring
// that must NOT let a popup-consumed Escape also bubble to the card's own
// Escape-cancels-the-whole-card handler.

const SLASH_ENTRIES = [
  { name: "close", args: null, description: "Session retrospective", source: { kind: "user-skill" } },
  { name: "commit", args: null, description: "Commit changes", source: { kind: "user-skill" } },
];

async function openCard(page: import("@playwright/test").Page, opts: { supportsExtras?: boolean; twoQuestions?: boolean } = {}): Promise<void> {
  const { supportsExtras = false, twoQuestions = false } = opts;
  await page.evaluate(async ({ supportsExtras, twoQuestions }) => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    const questions = twoQuestions
      ? [
          { question: "Which approach?", header: "Approach", options: [{ label: "A" }, { label: "B" }] },
          { question: "Anything else?", header: "Notes", options: [{ label: "Nope" }] },
        ]
      : [
          { question: "Which approach?", header: "Approach", options: [{ label: "A" }, { label: "B" }] },
        ];
    mod.renderQuestionUI({
      questions,
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      supportsExtras,
      onSubmit: () => {},
      onCancel: () => {},
    });
  }, { supportsExtras, twoQuestions });
}

test.describe("view-harness / AUQ slash-suggestion popup", () => {
  test("typing / in the per-question free-text field shows suggestions, picking one inserts the command", async ({ page }) => {
    await mountView(page, { invoke: { list_slash_commands: SLASH_ENTRIES } });
    await openCard(page);

    const card = page.locator(".prompt-card");
    const input = card.locator(".prompt-q__other-input");
    await input.fill("/cl");

    const popup = card.locator(".caret-popup");
    await expect(popup).toBeVisible();
    await expect(popup.locator(".row")).toHaveCount(1);
    await expect(popup.locator(".row .head")).toHaveText("/close");

    await popup.locator(".row").click();
    await expect(input).toHaveValue("/close ");
    await expect(popup).toBeHidden();
  });

  test("Escape closes only the popup, not the whole card", async ({ page }) => {
    await mountView(page, { invoke: { list_slash_commands: SLASH_ENTRIES } });
    await openCard(page);

    const card = page.locator(".prompt-card");
    const input = card.locator(".prompt-q__other-input");
    await input.fill("/c");
    await expect(card.locator(".caret-popup")).toBeVisible();

    await input.press("Escape");
    await expect(card.locator(".caret-popup")).toBeHidden();
    // The card itself must still be up - a real regression here would have
    // the document-level Escape-cancels-card handler also fire.
    await expect(card).toBeVisible();
  });

  test("ArrowDown/Enter picks the highlighted suggestion", async ({ page }) => {
    await mountView(page, { invoke: { list_slash_commands: SLASH_ENTRIES } });
    await openCard(page);

    const card = page.locator(".prompt-card");
    const input = card.locator(".prompt-q__other-input");
    // "comm" (not "co") - fuzzy subsequence matching means "co" matches both
    // "close" and "commit", which would make this test's "exactly one
    // suggestion" premise flaky.
    await input.fill("/comm");
    const popup = card.locator(".caret-popup");
    await expect(popup.locator(".row")).toHaveCount(1);
    await expect(popup.locator(".row .head")).toHaveText("/commit");

    await input.press("Enter");
    await expect(input).toHaveValue("/commit ");
    await expect(popup).toBeHidden();
    // Enter without a modifier must not have also submitted/advanced the card.
    await expect(card.locator(".prompt-q__text")).toHaveText("Which approach?");
  });

  test("also works on the review-step additional-message field", async ({ page }) => {
    await mountView(page, { invoke: { list_slash_commands: SLASH_ENTRIES } });
    await openCard(page, { supportsExtras: true, twoQuestions: true });

    const card = page.locator(".prompt-card");
    const nextArrow = card.locator('.prompt-pager [data-nav="1"]');
    // Answer both questions via free text, no option clicks, then reach the
    // summary/review screen where the extra-message field lives.
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A");
    await nextArrow.click();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("done");
    await nextArrow.click();

    const extraInput = card.locator(".prompt-extra-input");
    await expect(extraInput).toBeVisible();
    await extraInput.fill("remember to /cl");

    // Review's box is the same answer bar the questions use.
    const popup = card.locator(".prompt-card__answer-bar .caret-popup");
    await expect(popup).toBeVisible();
    await popup.locator(".row").click();
    await expect(extraInput).toHaveValue("remember to /close ");
  });
});
