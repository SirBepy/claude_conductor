// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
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

// Regression for ai_todo 820: a failed follow-up send_message went unsurfaced
// (respond_question already accepted the card) and clearQuestionDraft ran
// unconditionally, destroying the typed answer. Fixed: send wrapped in
// try/catch, a toast on failure, draft cleared only once delivery succeeds.

// No state.heldMessages attached, so onSubmit takes the direct
// invoke("send_message") branch (flushHeldWithDraft already has its own
// recovery via sendWithFailureRecovery, ai_todo 800) - drives submit via
// button clicks, not Enter (todo 836 is unrelated and separate).

declare global {
  interface Window {
    __sendMessageCalls?: number;
  }
}

test.describe("view-harness / AUQ answer delivery failure surfaces and stays recoverable", () => {
  test("send_message rejected: a toast appears, the draft survives, no silent success", async ({ page }) => {
    await mountView(page, { invoke: { respond_question: null } });
    page.on("console", (m) => console.log("[BROWSER]", m.text()));

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");

      const sid = "sess-1";
      sm.state.selectedId = sid;
      qm.setSelectedSessionId(sid);
      // No held-messages controller attached: onSubmit takes the direct
      // invoke("send_message") branch, not flushHeldWithDraft.
      sm.state.heldMessages = null;

      window.__sendMessageCalls = 0;
      const w = window as unknown as {
        __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
      };
      const realInvoke = w.__TAURI__.core.invoke;
      w.__TAURI__.core.invoke = (cmd, args) => {
        if (cmd === "send_message") {
          window.__sendMessageCalls = (window.__sendMessageCalls ?? 0) + 1;
          return Promise.reject(new Error("network blip"));
        }
        return realInvoke(cmd, args);
      };

      qm.handleQuestionRequested({
        id: "q1",
        session_id: sid,
        questions: [{ question: "Q1?", header: "Q1", options: [{ label: "A" }, { label: "B" }] }],
      });
    });

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    await card.locator('.prompt-opt input[data-label="A"]').click();
    // A one-question card submits in a single step (ai_todo 821); only two or
    // more questions get a review panel.
    await card.locator(".prompt-card__answer-bar .composer-send").click();

    // The card tears down on submit regardless of outcome (question-ui.ts) -
    // the failure signal and draft survival are what's under test, not this.
    await expect(card).toHaveCount(0);

    // The failure signal: a toast, not a silent drop.
    await expect(page.locator(".toast")).toBeVisible();
    await expect(page.locator(".toast")).toContainText("Answer delivery failed");

    const result = await page.evaluate(() => ({
      sendMessageCalls: window.__sendMessageCalls,
      draftSurvived: localStorage.getItem("auq-draft:v1:q1") !== null,
    }));
    expect(result.sendMessageCalls).toBe(1);
    // Recoverable: the failed send must NOT have wiped the typed answer.
    expect(result.draftSurvived).toBe(true);
  });
});
