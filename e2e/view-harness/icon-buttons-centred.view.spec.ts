// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (Settings > Accounts & models is one page with tabs and its own Add buttons per company, and API keys is its own page, settings-api-keys): the new page and the API keys page join the routes whose icon buttons are measured.
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-11-02 (later): the question card's header buttons now size from --control-h / --control-h-sm; glyph centring is unchanged and this spec passes.
// Reviewed 2026-11-02: .icon-btn is now var(--control-h) square (36px, 44px on a phone) instead of 32px / 44px; this spec asserts glyph centring, not size, and passes.
// Reviewed 2026-10-31: the question card's context box and ask band now run edge to edge on desktop too and the domain chip is back on the context row - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-30: the question card's ask band is now two rows (domain chip + Ask button on top, question text under them) and the ? icon is gone - this spec's contract is unchanged and it passes.
// asserts: src/styles/base.css, src/views/sessions/permission-modal-shell.css, src/views/sessions/permission-modal-question.css
import { test, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";
import { expectIconButtonsCentred } from "./icon-centering";

// Every icon-only button on the busiest surface (sidebar, chat header,
// composer, an open question card with a domain chip) keeps its glyph centred,
// on desktop and phone. A sweep rather than a per-button check, so a new
// surface rule that breaks centring on any button fails here first.

const SESSION = sessionInstance();

const QUESTION = [{
  question: "Which cache layer should hold the session index?",
  header: "Cache",
  domain: "tooling",
  options: [
    { label: "Memory", description: "Fast, lost on restart." },
    { label: "Disk", description: "Survives restart." },
  ],
}];

async function openChatWithCard(page: Page): Promise<void> {
  await page.addInitScript(() => { (window as unknown as { __ccPrivateAsk?: boolean }).__ccPrivateAsk = true; }); // the private ask is off by default
  await mountView(page, {
    view: "sessions",
    // Dashboard view, where the card's Ask button shows (Messages view has none).
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      ask_list_threads: [],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator("#sessions-list li[data-session-id='s1']").click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
  await page.evaluate(async (q) => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({ id: "q-1", session_id: "s1", questions: q as never });
  }, QUESTION);
  await page.locator(".prompt-card").waitFor();
  await page.locator('.prompt-card [data-act="ask-inline"]').waitFor();
}

test("desktop: every icon-only button has its glyph centred", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openChatWithCard(page);
  await expectIconButtonsCentred(page);
});

test("phone: every icon-only button has its glyph centred", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openChatWithCard(page);
  await expectIconButtonsCentred(page);
});

// The other top-level routes, booted on the shared seed: no per-view data, so
// this covers each view's chrome (headers, toolbars, empty states).
const ROUTES = [
  "dashboard", "schedule", "characters", "skills",
  "settings", "settings-accounts", "settings-api-keys", "settings-appearance", "settings-permissions",
  "settings-power", "settings-remote-access", "settings-shortcuts",
];
const VIEWPORTS = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };

for (const [device, size] of Object.entries(VIEWPORTS)) {
  for (const view of ROUTES) {
    test(`${device} ${view}: every icon-only button has its glyph centred`, async ({ page }) => {
      await page.setViewportSize(size);
      await mountView(page, { view, invoke: SESSIONS_BASE_INVOKE });
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(300);
      await expectIconButtonsCentred(page);
    });
  }
}
