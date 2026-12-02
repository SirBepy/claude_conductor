// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-08: index.ts's confirmQuestionRendered calls now also thread the prompt's sessionId (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-08: index.ts gained a `secret-requested` prompt route and queue (the request_secret MCP tool's masked-value card) alongside the existing permission/question routes - additive, no change to this spec's AUQ contract.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// Regression: 2 of 6 picks vanished on a sidebar session switch. Drives the
// real sidebar and selectSession, not the save/restore helpers in isolation,
// so a break anywhere in the mount/teardown path shows up.

declare global {
  interface Window {
    __questionModule?: typeof import("/views/sessions/permission-modal/index.ts");
  }
}

const SESSIONS = [
  sessionInstance(),
  sessionInstance({ session_id: "s2", cwd: "C:/Projects/beta", project_id: "p2", name: "Beta chat" }),
];

const SIX_QUESTIONS = Array.from({ length: 6 }, (_, i) => ({
  question: `Question ${i + 1}?`,
  options: [{ label: "Yes" }, { label: "No" }],
}));

// The daemon still holds the card's prompt: a parked question is only
// re-shown on switch-back while list_pending_prompts agrees it is open.
const PENDING = [{
  id: "q-a-1",
  event: "question-requested",
  durable: true,
  payload: { id: "q-a-1", session_id: "s1", questions: SIX_QUESTIONS },
}];

async function mountSessions(page: Page): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: SESSIONS,
      get_active_sessions: SESSIONS,
      list_pending_prompts: PENDING,
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
}

async function openChat(page: Page, sessionId: string): Promise<void> {
  await page.locator(`#sessions-list li[data-session-id="${sessionId}"]`).click();
  await page.locator("#session-pane .session-composer").waitFor();
}

test.describe("view-harness / AUQ card draft survives a real sidebar session switch", () => {
  test("2 of 6 answers picked, click another session, click back - picks remain", async ({ page }) => {
    await mountSessions(page);
    await openChat(page, "s1");

    await page.evaluate(async (questions) => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      window.__questionModule = qm;
      qm.handleQuestionRequested({ id: "q-a-1", session_id: "s1", questions });
    }, SIX_QUESTIONS);

    const card = page.locator(".prompt-card");
    await expect(card).toHaveCount(1);

    await card.locator('.prompt-panel[data-panel="0"] input[data-label="Yes"]').click();
    await card.locator('.prompt-panel[data-panel="1"] input[data-label="Yes"]').click();
    await expect(card.locator('.prompt-panel[data-panel="0"] input[data-label="Yes"]')).toBeChecked();
    await expect(card.locator('.prompt-panel[data-panel="1"] input[data-label="Yes"]')).toBeChecked();

    await openChat(page, "s2");
    await expect(page.locator(".prompt-card")).toHaveCount(0);

    await openChat(page, "s1");
    const restoredCard = page.locator(".prompt-card");
    await expect(restoredCard).toHaveCount(1);
    await expect(restoredCard.locator('.prompt-panel[data-panel="0"] input[data-label="Yes"]')).toBeChecked();
    await expect(restoredCard.locator('.prompt-panel[data-panel="1"] input[data-label="Yes"]')).toBeChecked();
  });
});
