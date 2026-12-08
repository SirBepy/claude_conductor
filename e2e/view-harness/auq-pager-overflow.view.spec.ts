// Reviewed 2026-12-08: the chats list became a desktop dialog; the question-number list asserted here is unchanged.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-19: a question card pick now carries the card body's scrollTop across its rebuild (question-ui-render.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-12: the card header's asker chip became an avatar for a sub and a "Main chat" chip for a main chat (C5, asker-face.ts); this spec's contract is unchanged and it passes.
// Reviewed 2026-11-12 (pc-1570 control-height sweep): the question card pager dots are 24px; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-31: the question card's context box and ask band now run edge to edge on desktop too and the domain chip is back on the context row - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-30: the question card's ask band is now two rows (domain chip + Ask button on top, question text under them) and the ? icon is gone - this spec's contract is unchanged and it passes.
// asserts: src/views/sessions/permission-modal-header.css, src/views/sessions/permission-modal/number-list.ts, src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/permission-modal/question-ui-templates.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// Reviewed 2026-12-07 (new card top): the dots are gone; many questions are a number, a thin line and a list that scrolls.
// With many questions the header keeps its buttons on the card: the number
// stands for all of them, and its list scrolls to the current one.

const SESSION = sessionInstance();
const COUNT = 60;

const MANY = Array.from({ length: COUNT }, (_, i) => ({
  question: `Question ${i + 1}?`,
  header: `Q${i + 1}`,
  options: [{ label: "A" }, { label: "B" }],
}));

async function mountSession(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
  await page.locator("#sessions-list li[data-session-id='s1']").click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
}

test.describe("view-harness / question pager with many questions", () => {
  test("a number, a line and a scrolling list instead of one dot per question", async ({ page }) => {
    await mountSession(page);
    await page.evaluate(async (q) => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      qm.handleQuestionRequested({ id: "q-1", session_id: "s1", questions: q as never });
    }, MANY);
    const card = page.locator(".prompt-card");
    await card.waitFor();
    await page.waitForTimeout(400);

    const cardBox = (await card.boundingBox())!;
    const next = (await card.locator('.prompt-pager [data-nav="1"]').boundingBox())!;
    expect(next.x + next.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
    const line = await card.locator(".prompt-progress").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(line.scroll).toBeLessThanOrEqual(line.client);
    await expect(card.locator(".prompt-num")).toHaveText(`1/${COUNT}`);

    await card.locator('.prompt-seg[data-seg="30"]').evaluate((el) => (el as HTMLElement).click());
    await expect(card.locator(".prompt-num")).toHaveText(`31/${COUNT}`);
    await card.locator(".prompt-num").click();
    const menu = card.locator(".prompt-menu");
    await expect(menu.locator(".prompt-menu__row.is-current")).toBeInViewport();
    await page.waitForTimeout(300);
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(cardBox.y + cardBox.height + 1);
    const list = await menu.locator(".prompt-menu__scroll").evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
    expect(list.scroll).toBeGreaterThan(list.client);

    await capture(card, "question-pager-overflow");
  });
});
