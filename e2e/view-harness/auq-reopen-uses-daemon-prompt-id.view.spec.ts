// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-08: index.ts's confirmQuestionRendered calls now also thread the prompt's sessionId (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-08: index.ts gained a `secret-requested` prompt route and queue (the request_secret MCP tool's masked-value card) alongside the existing permission/question routes - additive, no change to this spec's AUQ contract.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

// Regression (todo 833): a transcript card click answered the card's own
// tool_use_id, which settles no daemon record, so the real prompt stayed in
// pending_prompts and re-surfaced forever. Asserts on the id that reaches
// respond_question, the byte that actually settles the prompt.

const DAEMON_PROMPT_ID = "799df8a4-9d30-4294-bbb1-36b05a4b6949";
const TRANSCRIPT_CARD_ID = "toolu_01ULdtGKPTGNUqFwfGG5sfAp";

declare global {
  interface Window {
    __questionModule?: typeof import("/views/sessions/permission-modal/index.ts");
    __stateModule?: typeof import("/views/sessions/state.ts");
    __reopened?: boolean;
  }
}

interface InvokeCall { cmd: string; args?: { id?: string; skipped?: boolean } }

async function respondQuestionCalls(page: import("@playwright/test").Page): Promise<InvokeCall[]> {
  return page.evaluate(() =>
    ((window as unknown as { __ccInvokeCalls: InvokeCall[] }).__ccInvokeCalls)
      .filter((c) => c.cmd === "respond_question")
  );
}

test.describe("view-harness / reopening a transcript question card settles the DAEMON's prompt id", () => {
  test("Skip on a reopened card answers the daemon uuid, not the transcript tool_use_id", async ({ page }) => {
    await mountView(page, {
      invoke: {
        list_pending_prompts: [
          {
            id: DAEMON_PROMPT_ID,
            event: "question-requested",
            durable: true,
            payload: {
              id: DAEMON_PROMPT_ID,
              session_id: "sess-A",
              seq: 7,
              questions: [{ question: "How should I handle the red gate?", options: [{ label: "Skip it" }, { label: "Fix it" }] }],
            },
          },
        ],
        get_session_drafts: {},
        respond_question: false,
      },
    });

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");
      window.__questionModule = qm;
      window.__stateModule = sm;

      sm.state.sessions = [{ session_id: "sess-A" }] as unknown as typeof sm.state.sessions;
      sm.state.selectedId = "sess-A";
      qm.setSelectedSessionId("sess-A");

      const pane = document.createElement("div");
      pane.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(pane);

      // What sessions.ts's pane click handler does for a `.tool-qa-a--pending`
      // card: it only ever knows the transcript's id.
      window.__reopened = await qm.reopenPendingPrompt("sess-A", "toolu_01ULdtGKPTGNUqFwfGG5sfAp");
    });

    expect(await page.evaluate(() => window.__reopened)).toBe(true);
    const card = page.locator(".prompt-card");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("How should I handle the red gate?");

    await card.locator('[data-act="minimize"]').click();
    await page.locator('.prompt-collapsed [data-act="cancel"]').click();

    const calls = await respondQuestionCalls(page);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args?.skipped).toBe(true);
    // The whole bug in one assertion: this used to be TRANSCRIPT_CARD_ID.
    expect(calls[0]!.args?.id).toBe(DAEMON_PROMPT_ID);
    expect(calls[0]!.args?.id).not.toBe(TRANSCRIPT_CARD_ID);
  });

  test("with no open daemon prompt, the transcript rebuild still answers the card", async ({ page }) => {
    await mountView(page, {
      invoke: { list_pending_prompts: [], get_session_drafts: {}, respond_question: false },
    });

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");
      sm.state.sessions = [{ session_id: "sess-A" }] as unknown as typeof sm.state.sessions;
      sm.state.selectedId = "sess-A";
      qm.setSelectedSessionId("sess-A");
      // The daemon's prompt store is memory-only, so a restart leaves the
      // transcript as the only source - that fallback must survive this fix.
      sm.state.renderer = {
        getOpenQuestion: () => ({
          input: { questions: [{ question: "Survived the daemon restart?", options: [{ label: "Yes" }] }] },
        }),
      } as unknown as typeof sm.state.renderer;

      const pane = document.createElement("div");
      pane.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(pane);

      window.__reopened = await qm.reopenPendingPrompt("sess-A", "toolu_01ULdtGKPTGNUqFwfGG5sfAp");
    });

    expect(await page.evaluate(() => window.__reopened)).toBe(true);
    await expect(page.locator(".prompt-card")).toContainText("Survived the daemon restart?");

    await page.locator('.prompt-card [data-act="minimize"]').click();
    await page.locator('.prompt-collapsed [data-act="cancel"]').click();
    const calls = await respondQuestionCalls(page);
    expect(calls[0]!.args?.id).toBe(TRANSCRIPT_CARD_ID);
  });
});
