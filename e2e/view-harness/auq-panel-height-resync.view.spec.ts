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

// Adopted orphan (question-ui-render.ts's panelResizeObs): .prompt-track-viewport
// clips vertically (see its CSS doc comment), so a one-shot height snapshot
// goes stale after a post-render reflow and cuts the last option off. Assert
// the last option's box stays fully inside the clipped viewport.

function options(n: number) {
  return Array.from({ length: n }, (_, i) => ({ label: `Option ${i + 1}` }));
}

test("a post-render reflow re-syncs the track height so the last option stays visible", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });

  await page.evaluate(async (opts) => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    mod.renderQuestionUI({
      questions: [{ question: "Pick one?", options: opts }],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: () => {},
      onCancel: () => {},
    });
  }, options(4));

  const card = page.locator(".prompt-card");
  await expect(card).toBeVisible();

  // Simulate the reflow: grow the last option's own content well after the
  // initial height snapshot was taken (markdown/webfont swap-in stand-in).
  await page.evaluate(() => {
    const label = document.querySelector(".prompt-panel.is-active .prompt-opt:last-child .prompt-opt__label");
    if (label) label.textContent = "A much longer option label that wraps onto several extra lines".repeat(3);
  });

  // ResizeObserver callbacks land on their own frame - poll until the track's
  // inline height catches up with the (now taller) active panel's own height.
  await expect.poll(() =>
    page.evaluate(() => {
      const track = document.querySelector<HTMLElement>(".prompt-track")!;
      const panel = document.querySelector<HTMLElement>(".prompt-panel.is-active")!;
      return Math.abs(parseFloat(track.style.height) - panel.offsetHeight) < 1;
    }),
  ).toBe(true);

  const { optBottom, viewportBottom } = await page.evaluate(() => {
    const viewport = document.querySelector(".prompt-track-viewport")!.getBoundingClientRect();
    const lastOpt = document.querySelector(".prompt-panel.is-active .prompt-opt:last-child")!.getBoundingClientRect();
    return { optBottom: lastOpt.bottom, viewportBottom: viewport.bottom };
  });
  // The clipped viewport's bottom edge must sit at or below the last
  // option's own bottom edge - a stale (small) height leaves the viewport's
  // edge above it, clipping the option's text off mid-line.
  expect(optBottom).toBeLessThanOrEqual(viewportBottom + 1);

  await card.screenshot({
    path: ".for_bepy/screenshots/_specs/auq-panel-height-resync.png",
  });
});
