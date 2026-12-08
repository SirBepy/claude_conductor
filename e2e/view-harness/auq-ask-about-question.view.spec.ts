// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-29 (the Feed replaced the Answers card): the thread surface an Ask opened is gone, so this spec now pins that a question card offers no Ask button in either chat view while the private ask stays switched off (private-ask.ts); the old thread, reply and Back flow is deleted with the card.
// asserts: src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/question-ask.ts, src/views/sessions/private-ask.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/permission-modal-shell.css
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// A question card's Ask used to open a thread in the dashboard's Answers card. The Feed
// replaced that card and the private ask is switched off (docs/chat-dashboard-feed-spec.md,
// pc-1831 brings it back as a regular subchat), so no chat view draws an Ask button, and the
// dashboard's Feed does not stand in for a thread the card could minimize into.

const SESSION = sessionInstance();

const QUESTION = [{
  question: "Which cache layer should hold the session index?",
  options: [
    { label: "Memory", description: "Fast, lost on restart." },
    { label: "Disk", description: "Survives restart." },
  ],
}];

async function openCard(page: Page, chatView: "dashboard" | "messages"): Promise<void> {
  await mountView(page, {
    view: "sessions",
    chatView,
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      answers_state: { read: {}, threads: {}, questions: [], dismissed: {}, restored: {} },
    },
  });
  await page.locator(`#sessions-list li[data-session-id='${SESSION.session_id}']`).click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
  await page.evaluate(async ([q, sid]) => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({ id: "q-1", session_id: sid as string, questions: q as never });
  }, [QUESTION, SESSION.session_id] as const);
  await page.locator(".prompt-card").waitFor();
}

for (const view of ["dashboard", "messages"] as const) {
  test(`in ${view} view the question card has no Ask while the private ask is off`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await openCard(page, view);
    // Not rendered at all, not merely hidden by a layout rule.
    await expect(page.locator('.prompt-card [data-act="ask-inline"]')).toHaveCount(0);
    await expect(page.locator('.prompt-card [data-act="ask"]')).toHaveCount(0);
    // The card stays the way to answer: Ask never took it away.
    await expect(page.locator(".prompt-card")).toBeVisible();
  });
}
