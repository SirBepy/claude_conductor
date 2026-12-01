// Reviewed 2026-12-01: the desktop question card no longer covers the composer and the transcript padding is capped at its flex height (permission-modal-shell.css, question-ui-layout.ts); nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-19: a question card pick now carries the card body's scrollTop across its rebuild (question-ui-render.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-12: the card header's asker chip became an avatar for a sub and a "Main chat" chip for a main chat (C5, asker-face.ts); this spec's contract is unchanged and it passes.
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-02: the question card's header ask button now takes --control-h and its nav arrows --control-h-sm; this spec asserts option notes and passes.
// Reviewed 2026-10-31: the question card's context box and ask band now run edge to edge on desktop too and the domain chip is back on the context row - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-30: the question card's ask band is now two rows (domain chip + Ask button on top, question text under them) and the ? icon is gone - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-29: .icon-btn-sq now sets place-content: center beside place-items, and the question card's Ask button uses display: grid instead of inline-flex, so its glyph is centred - no change to this spec's contract, and it passes.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// asserts: src/views/sessions/permission-modal/question-ui-templates.ts, src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/permission-modal/question-ui-answer-bar.ts, src/views/sessions/permission-modal-shell.css, src/views/sessions/permission-modal-question.css
// Reviewed 2026-10-28: the phone page's ask band now runs edge to edge (track viewport widened over the body padding, panels re-inset) - phone-media only, no change to this spec's contract.
import { test, expect, type Page } from "@playwright/test";
import { mountView } from "./harness";

// Joe, 2026-10-26: a pencil on each ticked option opens a note box under it,
// the desktop answer box loses its own send arrow (Next is the one way
// forward), and review's Submit is a capped CTA with an "Add a note" row.

declare global {
  interface Window { __auqSubmitted?: { answers: Record<string, string | string[]>; extra: string } }
}

async function openCard(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1100, height: 820 });
  await mountView(page);
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    mod.renderQuestionUI({
      questions: [
        { question: "Which sections?", header: "Sections", multiSelect: true, options: [{ label: "Top strip" }, { label: "Kalendar" }] },
        { question: "Range?", header: "Range", options: [{ label: "6 months" }, { label: "12 months" }] },
      ],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      supportsExtras: true,
      onSubmit: (answers, extras) => { window.__auqSubmitted = { answers, extra: extras.additionalMessage }; },
      onCancel: () => {},
    });
  });
}

test("desktop: notes on ticked options ride in the answer; review is one normal-width Submit", async ({ page }) => {
  await openCard(page);
  const card = page.locator(".prompt-card");
  const active = card.locator(".prompt-panel.is-active");

  await expect(card.locator(".prompt-card__answer-bar textarea")).toBeVisible();
  await expect(card.locator(".prompt-card__answer-bar .composer-field-send")).toHaveCount(0);
  await expect(card.locator("[data-note-toggle]")).toHaveCount(0);

  await active.locator('input[data-label="Top strip"]').click();
  const pencil = active.locator('[data-note-toggle="Top strip"]');
  await expect(pencil).toBeVisible();
  // Tapping the pencil must not untick the option it sits inside.
  await pencil.click();
  await expect(active.locator('input[data-label="Top strip"]')).toBeChecked();
  const note = active.locator(".prompt-opt__note-input");
  await expect(note).toBeFocused();
  await page.keyboard.type("feels meh");
  await expect(active.locator('input[data-label="Top strip"]')).toBeChecked();

  await card.locator('[data-act="primary"]').click();
  await card.locator('.prompt-panel.is-active input[data-label="6 months"]').click();
  await card.locator('[data-act="primary"]').click();

  const review = card.locator(".prompt-panel.is-active .prompt-summary");
  await expect(review.locator(".prompt-summary-row__note")).toHaveText("Top strip: feels meh");
  const submit = card.locator('.prompt-card__footer [data-act="primary"]');
  const box = (await submit.boundingBox())!;
  const footer = (await card.locator(".prompt-card__footer").boundingBox())!;
  // Normal button width on desktop (Joe, 2026-10-27: the 280px CTA read as too big).
  expect(box.width).toBeLessThan(160);
  // Right-aligned, where Next sat on the steps before.
  expect(footer.x + footer.width - (box.x + box.width)).toBeLessThan(20);

  await review.locator('[data-act="add-note"]').click();
  await expect(review.locator(".prompt-extra-input")).toBeFocused();
  await page.keyboard.type("one more");
  await submit.click();

  const sent = await page.evaluate(() => window.__auqSubmitted);
  expect(sent?.answers["Which sections?"]).toEqual(["Top strip (note: feels meh)"]);
  expect(sent?.extra).toBe("one more");
});
