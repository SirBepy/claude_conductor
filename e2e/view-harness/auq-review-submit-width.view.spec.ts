// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-03 (one message box everywhere): review's footer Submit button is gone; the box's Send is Submit, at the size it has on the question steps. Rewritten to that contract.
// asserts: src/views/sessions/permission-modal-shell.css, src/views/sessions/permission-modal/question-ui-answer-bar.ts
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-11-02: the question card's header ask button now takes --control-h and its nav arrows --control-h-sm; this spec asserts the Submit width and passes.
// Reviewed 2026-10-31: the question card's context box and ask band now run edge to edge on desktop too and the domain chip is back on the context row - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-30: the question card's ask band is now two rows (domain chip + Ask button on top, question text under them) and the ? icon is gone - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-29: .icon-btn-sq now sets place-content: center beside place-items, and the question card's Ask button uses display: grid instead of inline-flex, so its glyph is centred - no change to this spec's contract, and it passes.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// asserts: src/views/sessions/permission-modal-shell.css
// Reviewed 2026-10-28: the phone page's ask band now runs edge to edge (track viewport widened over the body padding, panels re-inset) - phone-media only, no change to this spec's contract.
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// Joe, 2026-12-03: every slide has the same box on the bottom with Send on the
// right, no variation on the last one.

const SESSION = sessionInstance();

const MULTI = [
  { question: "Which approach?", header: "Approach", options: [{ label: "A" }, { label: "B" }] },
  { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "X" }, { label: "Y" }] },
];

async function openCard(page: Page): Promise<Locator> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator("#sessions-list li[data-session-id='s1']").click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);

  await page.evaluate(async (q) => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({ id: "q-1", session_id: "s1", questions: q as never });
  }, MULTI);
  const card = page.locator(".prompt-card");
  await card.waitFor();
  // The card settles through a transform transition; measure after it.
  await page.waitForTimeout(400);
  return card;
}

const size = (el: Locator) => el.evaluate((e) => ({ w: (e as HTMLElement).offsetWidth, h: (e as HTMLElement).offsetHeight }));

for (const [name, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 412, height: 915 }]] as const) {
  test(`${name} review step submits from the same Send as the questions, with no footer button`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const card = await openCard(page);
    const send = card.locator(".prompt-card__answer-bar .composer-send");
    const onQuestion = await size(send);

    await card.locator(".prompt-num").click();
    await card.locator(".prompt-menu__row.is-review").click();
    await expect(send).toHaveAttribute("title", "Submit");
    await expect(card.locator('.prompt-card__footer > [data-act="primary"]')).toBeHidden();
    expect(await size(send)).toEqual(onQuestion);
  });
}
