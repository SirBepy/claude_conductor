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

// AUQ horizontal-track flow: every question is a real, always-rendered panel
// in a scroll-snap track with a progress line, a number list and caret arrows - no Next/Review/
// Back buttons, no `.prompt-tab` screens (those were retired). Exercises
// renderQuestionUI directly (dynamic import of the dev-served module) so no
// session/composer mount or daemon is needed - ensureHost() falls back to a
// viewport-fixed card when neither .session-composer nor .session-pane exist.
//
// Locators are scoped to `.prompt-panel.is-active` (or `.nth(i)`) throughout:
// since panels are never virtualized, a bare `.prompt-q__text` etc. matches
// every question's panel at once and trips Playwright strict mode. The
// free-text input lives outside the panel, in the fixed `.prompt-card__answer-bar`
// (synced to whichever tab is active), so it's addressed via `card` instead.

declare global {
  interface Window {
    __auqResult?: { submitted?: Record<string, string | string[]>; cancelled?: boolean; extra?: string };
    __auqDraftChanges?: Array<{ freeText: [number, string][]; selections: [number, string | string[]][]; activeTab: number }>;
  }
}

async function openCard(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    window.__auqResult = {};
    window.__auqDraftChanges = [];
    mod.renderQuestionUI({
      questions: [
        {
          question: "Which approach?",
          header: "Approach",
          options: [{ label: "A" }, { label: "B" }],
        },
        {
          question: "Which features?",
          header: "Features",
          multiSelect: true,
          options: [{ label: "X" }, { label: "Y" }],
        },
        {
          question: "Anything else?",
          header: "Notes",
          options: [{ label: "Nope" }],
        },
      ],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: (answers) => { window.__auqResult!.submitted = answers; },
      onCancel: () => { window.__auqResult!.cancelled = true; },
      // Maps/Sets don't structured-clone across the page.evaluate boundary
      // cleanly for later inspection, so flatten to plain arrays here.
      onDraftChange: (draft) => {
        window.__auqDraftChanges!.push({
          freeText: Array.from(draft.freeText.entries()),
          selections: Array.from(draft.selections.entries()).map(([k, v]) => [k, v instanceof Set ? Array.from(v) : v]),
          activeTab: draft.activeTab,
        });
      },
    });
  });
}

// The review step has no segment on the progress line; the number list reaches it.
async function openReview(card: import("@playwright/test").Locator): Promise<void> {
  await card.locator(".prompt-num").click();
  await card.locator(".prompt-menu:not(.is-closing) .prompt-menu__row.is-review").click();
}

test.describe("view-harness / AUQ horizontal-track pager flow", () => {
  test("answering via free text alone (no option click) still counts as answered", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    const activePanel = card.locator(".prompt-panel.is-active");
    await expect(activePanel.locator(".prompt-q__text")).toHaveText("Which approach?");

    const arrow = card.locator('.prompt-pager [data-nav="1"]');
    await expect(arrow).toBeDisabled();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("Go with plan A, typed not clicked");
    await expect(arrow).toBeEnabled();
    await expect(card.locator('.prompt-seg[data-seg="0"]')).toHaveClass(/is-answered/);
  });

  test("progress line: clicking a segment scrolls to that panel; current and answered classes are independent", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    const dot0 = card.locator('.prompt-seg[data-seg="0"]');
    const dot1 = card.locator('.prompt-seg[data-seg="1"]');

    // Segment 0 starts current but unanswered - the two classes aren't linked.
    await expect(dot0).toHaveClass(/is-current/);
    await expect(dot0).not.toHaveClass(/is-answered/);

    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A");
    // Now both classes apply to the same segment at once.
    await expect(dot0).toHaveClass(/is-current/);
    await expect(dot0).toHaveClass(/is-answered/);

    await dot1.click();
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Which features?");
    await expect(dot1).toHaveClass(/is-current/);
    await expect(dot0).not.toHaveClass(/is-current/);
    // Segment 0's fill (answered) persists after moving away from it.
    await expect(dot0).toHaveClass(/is-answered/);
  });

  test("arrows are disabled at the first/last panel; three rapid clicks advance three panels via a tracked index", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    const prevArrow = card.locator('.prompt-pager [data-nav="-1"]');
    const nextArrow = card.locator('.prompt-pager [data-nav="1"]');
    await expect(prevArrow).toBeDisabled();

    // Answer all three questions via segment jumps (not the arrow) so every
    // forward arrow click below is unlocked, then return to panel 0.
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A");
    await card.locator('.prompt-seg[data-seg="1"]').click();
    await card.locator('.prompt-panel.is-active .prompt-q__opts input[data-label="X"]').check();
    await card.locator('.prompt-seg[data-seg="2"]').click();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("done");
    await card.locator('.prompt-seg[data-seg="0"]').click();
    await expect(card.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", "0");

    // Three back-to-back clicks must land on panel 3 (the summary), not get
    // stuck at 1 - the index is a plain counter, never read back mid-animation.
    await nextArrow.click();
    await nextArrow.click();
    await nextArrow.click();

    await expect(card.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", "3");
    await expect(nextArrow).toBeDisabled();
  });

  test("the trailing summary panel lists every answer; clicking a row jumps back to that question's panel", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A (typed)");
    await card.locator('.prompt-seg[data-seg="1"]').click();
    await card.locator('.prompt-panel.is-active .prompt-q__opts input[data-label="X"]').check();
    await card.locator('.prompt-seg[data-seg="2"]').click();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("nothing else");
    await openReview(card);

    const summaryPanel = card.locator(".prompt-panel.is-active");
    const rows = summaryPanel.locator(".prompt-summary-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0).locator(".prompt-summary-row__answer")).toHaveText("A (typed)");
    await expect(rows.nth(1).locator(".prompt-summary-row__answer")).toHaveText("X");
    await expect(rows.nth(2).locator(".prompt-summary-row__answer")).toHaveText("nothing else");

    await rows.nth(1).click();
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Which features?");
  });

  test("submit is never blocked on review; the submitted payload is keyed by question text", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    // The number list is not gated, so jump straight to review with nothing
    // answered yet. 3ed8494c: Submit fires from there regardless - an
    // unanswered question ships as NO_ANSWER_TEXT rather than a dead button.
    await openReview(card);
    const primaryBtn = card.locator('[data-act="primary"]');
    await expect(primaryBtn).toHaveText(/Submit/);
    await expect(primaryBtn).toBeEnabled();

    await card.locator('.prompt-summary-row').nth(0).click();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A (typed)");
    await openReview(card);

    await card.locator('.prompt-summary-row').nth(1).click();
    await card.locator('.prompt-panel.is-active .prompt-q__opts input[data-label="X"]').check();
    await openReview(card);

    await card.locator('.prompt-summary-row').nth(2).click();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("nothing else");
    await openReview(card);
    await expect(primaryBtn).toBeEnabled();

    await primaryBtn.click();
    const result = await page.evaluate(() => window.__auqResult);
    expect(result?.submitted).toEqual({
      "Which approach?": "A (typed)",
      "Which features?": ["X"],
      "Anything else?": "nothing else",
    });
    await expect(card).toHaveCount(0);
  });

  test("the box's Send reads Next and Submit is absent on every question panel", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    const send = card.locator(".prompt-card__answer-bar .composer-send");
    await expect(card.locator('.prompt-card__footer [data-act="primary"]')).toBeHidden();
    await expect(send).toHaveAttribute("title", "Next");
    await expect(send).toBeDisabled();
    await expect(card.locator('[data-act="submit"]')).toHaveCount(0);

    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A (typed)");
    await expect(send).toBeEnabled();
    await send.click();

    // Now on question 2 of 3 - still Next, Submit still absent.
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Which features?");
    await expect(send).toHaveAttribute("title", "Next");
    await expect(card.locator('[data-act="submit"]')).toHaveCount(0);
  });

  test("multiSelect: a real option, 'None of the above', or free text alone all unlock the arrow; None is exclusive", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A");
    await card.locator('.prompt-seg[data-seg="1"]').click();
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Which features?");

    const arrow = card.locator('.prompt-pager [data-nav="1"]');
    const panel = card.locator(".prompt-panel.is-active");
    const noneBox = panel.locator('.prompt-opt input[data-label="None of the above"]');
    const xBox = panel.locator('.prompt-opt input[data-label="X"]');
    await expect(noneBox).toBeVisible();
    await expect(arrow).toBeDisabled();

    // A real option unlocks the arrow.
    await xBox.check();
    await expect(arrow).toBeEnabled();

    // "None of the above" is exclusive: picking it clears the real option, and
    // is itself a valid, unlock-worthy answer.
    await noneBox.check();
    await expect(xBox).not.toBeChecked();
    await expect(arrow).toBeEnabled();

    // Picking a real option again clears None back out.
    await xBox.check();
    await expect(noneBox).not.toBeChecked();
    await expect(arrow).toBeEnabled();

    // Unchecking the only selection re-locks the arrow; free text alone also
    // unlocks it, with nothing checked.
    await xBox.uncheck();
    await expect(arrow).toBeDisabled();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("actually, something else entirely");
    await expect(arrow).toBeEnabled();
  });

  test("Ctrl+Enter advances to the next unanswered panel, lands on review (not a submit) after the last one, and submits from review", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    let activePanel = card.locator(".prompt-panel.is-active");
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A (typed)");
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").press("Control+Enter");

    activePanel = card.locator(".prompt-panel.is-active");
    await expect(activePanel.locator(".prompt-q__text")).toHaveText("Which features?");

    await activePanel.locator('.prompt-q__opts input[data-label="X"]').check();
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").press("Control+Enter");

    activePanel = card.locator(".prompt-panel.is-active");
    await expect(activePanel.locator(".prompt-q__text")).toHaveText("Anything else?");

    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("nothing else");
    // Last question now answered - Ctrl+Enter advances to review, it does NOT submit.
    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").press("Control+Enter");
    await expect(card.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", "3");
    expect(await page.evaluate(() => window.__auqResult?.submitted)).toBeUndefined();

    // Ctrl+Enter from review submits.
    await page.keyboard.press("Control+Enter");
    const result = await page.evaluate(() => window.__auqResult);
    expect(result?.submitted).toEqual({
      "Which approach?": "A (typed)",
      "Which features?": ["X"],
      "Anything else?": "nothing else",
    });
    await expect(card).toHaveCount(0);
  });

  test("onDraftChange fires with the live draft as the user types and navigates (persistence + chat-sync feed off this)", async ({ page }) => {
    await mountView(page);
    await openCard(page);

    const card = page.locator(".prompt-card");
    // Fires once on the initial render too, with an empty draft - except Q2
    // (multiSelect) gets a pre-seeded empty Set so its checkboxes have
    // something to mutate, per the existing multiSelect init in renderQuestionUI.
    let changes = await page.evaluate(() => window.__auqDraftChanges ?? []);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.at(-1)).toEqual({ freeText: [], selections: [[1, []]], activeTab: 0 });

    await card.locator(".prompt-card__answer-bar .prompt-q__other-input").fill("A (typed)");
    changes = await page.evaluate(() => window.__auqDraftChanges ?? []);
    expect(changes.at(-1)).toEqual({ freeText: [[0, "A (typed)"]], selections: [[1, []]], activeTab: 0 });

    await card.locator('.prompt-seg[data-seg="1"]').click();
    changes = await page.evaluate(() => window.__auqDraftChanges ?? []);
    // Jumping via the segment re-renders, so activeTab moves to 1, freeText kept.
    expect(changes.at(-1)).toEqual({ freeText: [[0, "A (typed)"]], selections: [[1, []]], activeTab: 1 });

    await card.locator('.prompt-panel.is-active .prompt-q__opts input[data-label="X"]').check();
    changes = await page.evaluate(() => window.__auqDraftChanges ?? []);
    expect(changes.at(-1)).toEqual({ freeText: [[0, "A (typed)"]], selections: [[1, ["X"]]], activeTab: 1 });
  });
});

// ai_todo 821: a single question - even with supportsExtras (the review
// panel's only other reason to exist) - never gets a second panel or a live
// pager. ai_todo 850: it shows only its own answer field, never a second box -
// typed prose combines with the picked option instead (computeAnswer).
test.describe("view-harness / AUQ single-question card has no review step", () => {
  async function openSingleCard(page: import("@playwright/test").Page): Promise<void> {
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/permission-modal/question-ui.ts");
      window.__auqResult = {};
      mod.renderQuestionUI({
        questions: [{ question: "Deploy now?", header: "Deploy", options: [{ label: "Yes" }, { label: "No" }] }],
        submitLabel: "Submit",
        submitIcon: "ph-paper-plane-right",
        cancelLabel: "Skip",
        supportsExtras: true,
        onSubmit: (answers, extras) => {
          window.__auqResult!.submitted = answers;
          window.__auqResult!.extra = extras.additionalMessage;
        },
        onCancel: () => { window.__auqResult!.cancelled = true; },
      });
    });
  }

  test("renders one panel with no pager arrows and exactly one text box", async ({ page }) => {
    await mountView(page);
    await openSingleCard(page);

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    await expect(card.locator(".prompt-panel")).toHaveCount(1);
    await expect(card.locator(".prompt-pager [data-nav]")).toHaveCount(0);
    await expect(card.locator(".prompt-q__other-input")).toBeVisible();
    await expect(card.locator(".prompt-extra-input")).toHaveCount(0);
  });

  test("one click submits the pick plus the typed note - no review step to page through", async ({ page }) => {
    await mountView(page);
    await openSingleCard(page);

    const card = page.locator(".prompt-card");
    await card.locator('.prompt-panel[data-panel="0"] input[data-label="Yes"]').click();
    await card.locator(".prompt-q__other-input").fill("please double-check staging first");
    await card.locator(".prompt-card__answer-bar .composer-send").click();

    const result = await page.evaluate(() => window.__auqResult);
    expect(result?.submitted).toEqual({ "Deploy now?": ["Yes", "please double-check staging first"] });
    await expect(card).toHaveCount(0);
  });

  test("Ctrl+Enter submits directly - never advances to a hidden review tab", async ({ page }) => {
    await mountView(page);
    await openSingleCard(page);

    const card = page.locator(".prompt-card");
    await card.locator('.prompt-panel[data-panel="0"] input[data-label="Yes"]').click();
    await card.locator(".prompt-q__other-input").press("Control+Enter");

    const result = await page.evaluate(() => window.__auqResult);
    expect(result?.submitted).toEqual({ "Deploy now?": "Yes" });
    await expect(card).toHaveCount(0);
  });

  // Joe, 2026-12-07: a key never answers a card with nothing in it (the footer button still can).
  test("Ctrl+Enter with nothing answered submits nothing", async ({ page }) => {
    await mountView(page);
    await openSingleCard(page);

    const card = page.locator(".prompt-card");
    await card.locator(".prompt-q__other-input").press("Control+Enter");

    expect(await page.evaluate(() => window.__auqResult?.submitted)).toBeUndefined();
    await expect(card).toHaveCount(1);
  });
});
