// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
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

// Joe, 2026-10-26: a pencil on each ticked option opens a note box under it.
// Joe, 2026-12-03: every step, review included, ends in the same message box
// whose Send is Next / Submit.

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

test("desktop: notes on ticked options ride in the answer; review submits from the same box", async ({ page }) => {
  await openCard(page);
  const card = page.locator(".prompt-card");
  const active = card.locator(".prompt-panel.is-active");
  const send = card.locator(".prompt-card__answer-bar .composer-send");

  await expect(card.locator(".prompt-card__answer-bar textarea")).toBeVisible();
  await expect(send).toBeVisible();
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

  await send.click();
  await card.locator('.prompt-panel.is-active input[data-label="6 months"]').click();
  await send.click();

  const review = card.locator(".prompt-panel.is-active .prompt-summary");
  await expect(review.locator(".prompt-summary-row__note")).toHaveText("Top strip: feels meh");
  await expect(card.locator('.prompt-card__footer [data-act="primary"]')).toBeHidden();
  await expect(send).toHaveAttribute("title", "Submit");

  await card.locator(".prompt-card__answer-bar .prompt-extra-input").fill("one more");
  await send.click();

  const sent = await page.evaluate(() => window.__auqSubmitted);
  expect(sent?.answers["Which sections?"]).toEqual(["Top strip (note: feels meh)"]);
  expect(sent?.extra).toBe("one more");
});
