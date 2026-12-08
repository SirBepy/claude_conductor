// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-12 (pc-1570 control-height sweep): the question card pager dots are 24px; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-02: the question card's header ask button now takes --control-h and its nav arrows --control-h-sm; this spec asserts dividers and passes.
// Reviewed 2026-10-31: the question card's context box and ask band now run edge to edge on desktop too and the domain chip is back on the context row - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-30: the question card's ask band is now two rows (domain chip + Ask button on top, question text under them) and the ? icon is gone - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-29: .icon-btn-sq now sets place-content: center beside place-items, and the question card's Ask button uses display: grid instead of inline-flex, so its glyph is centred - no change to this spec's contract, and it passes.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// asserts: src/views/sessions/permission-modal-track.css, src/views/sessions/permission-modal-shell.css
// Reviewed 2026-10-28: the phone review Submit's 48px min-height now wins over the footer's 32px button rule - no change to this spec's divider contract.
// Reviewed 2026-10-28: the phone page's ask band now runs edge to edge (track viewport widened over the body padding, panels re-inset) - phone-media only, no change to this spec's contract.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";
import { mountView } from "./harness";
import { shotDir } from "./shot-dir";

// Shared, gitignored, per-chat folder for the verification shot.
const SHOT = path.join(shotDir(), "question-card-step2.png");

const QUESTIONS = [
  { question: "First?", options: [{ label: "A" }, { label: "B" }] },
  { question: "Second?", options: [{ label: "C" }, { label: "D" }] },
  { question: "Third?", options: [{ label: "E" }, { label: "F" }] },
];

// The track slides panels sideways, so a divider drawn between neighbouring
// panels lands at the card edge once a later question is active; the rule
// must stay off every panel, not just the first.
async function panelLeftBorders(page: Page): Promise<string[]> {
  return page.locator(".prompt-panel").evaluateAll(
    (els) => els.map((el) => getComputedStyle(el).borderLeftWidth),
  );
}

test.describe("view-harness / question card panels carry no divider (desktop)", () => {
  test("no panel has a left border on any step, including the later questions", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page);
    await page.evaluate(async (q) => {
      const mod = await import("/views/sessions/permission-modal/question-ui.ts");
      mod.renderQuestionUI({
        questions: q as never,
        submitLabel: "Submit",
        submitIcon: "ph-paper-plane-right",
        cancelLabel: "Skip",
        onSubmit: () => {},
        onCancel: () => {},
      });
    }, QUESTIONS);

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    expect((await page.locator(".prompt-panel").count())).toBeGreaterThanOrEqual(2);
    expect((await panelLeftBorders(page)).every((w) => w === "0px")).toBe(true);

    // A single-select pick advances to the next panel on its own.
    await page.locator('.prompt-panel.is-active .prompt-opt', { hasText: "A" }).click();
    await expect(page.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", "1");
    await page.waitForTimeout(500); // let the track's slide settle before the shot
    expect(await panelLeftBorders(page)).toEqual(
      Array.from({ length: await page.locator(".prompt-panel").count() }, () => "0px"),
    );
    await card.screenshot({ path: SHOT });

    await page.locator('.prompt-panel.is-active .prompt-opt', { hasText: "C" }).click();
    await expect(page.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", "2");
    expect((await panelLeftBorders(page)).every((w) => w === "0px")).toBe(true);
  });
});
