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

// Regression (todo 849): reopenPendingPrompt's no-local-park path used to fetch
// list_pending_prompts twice, once in rehydratePendingPrompts and again in
// newestOpenQuestion, for the same session on the same click.

const DAEMON_PROMPT_ID = "799df8a4-9d30-4294-bbb1-36b05a4b6949";

interface InvokeCall { cmd: string; args?: { id?: string } }

async function listPendingPromptsCalls(page: import("@playwright/test").Page): Promise<InvokeCall[]> {
  return page.evaluate(() =>
    ((window as unknown as { __ccInvokeCalls: InvokeCall[] }).__ccInvokeCalls)
      .filter((c) => c.cmd === "list_pending_prompts")
  );
}

test.describe("view-harness / reopening a transcript card fetches pending prompts once", () => {
  test("an MCP-tool_use_id reopen issues exactly one list_pending_prompts call", async ({ page }) => {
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

      sm.state.sessions = [{ session_id: "sess-A" }] as unknown as typeof sm.state.sessions;
      sm.state.selectedId = "sess-A";
      qm.setSelectedSessionId("sess-A");

      const pane = document.createElement("div");
      pane.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(pane);

      // A transcript card only ever knows Claude's tool_use_id, which can
      // never match the daemon's own prompt uuid (todo 833) - this always
      // walks the rehydrate-then-newest-open-question path.
      await qm.reopenPendingPrompt("sess-A", "toolu_01ULdtGKPTGNUqFwfGG5sfAp");
    });

    const calls = await listPendingPromptsCalls(page);
    expect(calls).toHaveLength(1);
  });
});
