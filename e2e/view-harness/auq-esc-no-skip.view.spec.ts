// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// A right-click on the enlarged picture opens the shared image menu (src/shared/image-menu).
// Reviewed 2026-12-02: a held question card (startMinimized) ignores Ctrl+Enter and opens its page only when it opens; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-19 (pc-1789, the lightbox steps through a group of images with arrows, buttons and a swipe): run after the change and it passes.
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-22: the phone question card became a fullscreen page (header back arrow + "Question" label and an answer-box send arrow, all hidden on desktop; back collapses the card to its bar instead of falling through) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-08: question-ui.ts's confirmQuestionRendered now also threads the prompt's sessionId to confirm_question_rendered (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-19: lightbox.ts's caption box now sends+closes on Ctrl/Cmd+Enter - a different key than this spec's Escape, no change to the contract here.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

// Escape must never skip an AUQ card. A skipped card settles as SKIPPED, with
// no answer at all reaching the agent, and Escape is reflexive enough to burn
// a whole prompt by accident. Its only remaining job is dropping focus out of
// a text field; the minimized bar's "Skip" button is the one explicit route.
//
// Absorbs todo 442's lightbox regression: an Escape meant for an image
// lightbox atop the card used to cancel the card on the same keypress. Drives
// the real renderQuestionUI + openLightbox entry points so this survives a
// render() rewrite.

declare global {
  interface Window {
    // Must stay identical to auq-flow.view.spec.ts's declaration: TS merges
    // global interfaces, and a property declared twice with differing types is
    // an error in whichever file declares it second.
    __auqResult?: { submitted?: Record<string, string | string[]>; cancelled?: boolean; extra?: string };
  }
}

async function openCard(page: import("@playwright/test").Page, withLightbox: boolean): Promise<void> {
  await page.evaluate(async (openImage) => {
    const questionUi = await import("/views/sessions/permission-modal/question-ui.ts");
    window.__auqResult = {};
    questionUi.renderQuestionUI({
      questions: [{ question: "Which approach?", header: "Approach", options: [{ label: "A" }, { label: "B" }] }],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: (answers) => { window.__auqResult!.submitted = answers; },
      onCancel: () => { window.__auqResult!.cancelled = true; },
    });
    if (openImage) {
      const lightbox = await import("/shared/chat/lightbox.ts");
      lightbox.openLightbox({ type: "text", content: "unrelated preview text", filename: "note.txt" });
    }
  }, withLightbox);
}

test.describe("view-harness / Escape never skips an AUQ card", () => {
  test("Escape closes only the topmost lightbox, and still never cancels the card", async ({ page }) => {
    await mountView(page);
    await openCard(page, true);

    const card = page.locator(".prompt-card");
    const overlay = page.locator(".lightbox-overlay");
    await expect(card).toBeVisible();
    await expect(overlay).toBeVisible();

    // First Escape: meant for the image on top. Closes ONLY the lightbox.
    await page.keyboard.press("Escape");
    await expect(overlay).toHaveCount(0);
    await expect(card).toBeVisible();
    let result = await page.evaluate(() => window.__auqResult);
    expect(result?.cancelled).toBeUndefined();

    // Second Escape: nothing above the card anymore, and it still stays put.
    // The lightbox guard defers a dismissal that no longer exists at all.
    await page.keyboard.press("Escape");
    await expect(card).toBeVisible();
    result = await page.evaluate(() => window.__auqResult);
    expect(result?.cancelled).toBeUndefined();
  });

  test("Escape blurs the focused answer field instead of cancelling", async ({ page }) => {
    await mountView(page);
    await openCard(page, false);

    const card = page.locator(".prompt-card");
    const field = page.locator(".prompt-card__answer-bar textarea");
    await expect(card).toBeVisible();
    await field.focus();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");

    await page.keyboard.press("Escape");

    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("TEXTAREA");
    await expect(card).toBeVisible();
    const result = await page.evaluate(() => window.__auqResult);
    expect(result?.cancelled).toBeUndefined();
  });

  test("the Skip button is still the one route to answering nothing", async ({ page }) => {
    await mountView(page);
    await openCard(page, false);

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card).toBeVisible();

    await page.locator('.prompt-card [data-act="minimize"]').click();
    await page.locator('.prompt-collapsed [data-act="cancel"]').click();

    await expect(card).toHaveCount(0);
    const result = await page.evaluate(() => window.__auqResult);
    expect(result?.cancelled).toBe(true);
  });
});
