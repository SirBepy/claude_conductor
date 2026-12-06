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

// Regression for todo 860: gating.ts tracked one "latest" prompt id per
// SESSION, so an in-flight settle for an older card found the pointer already
// moved to a newer sibling and dropped the answer before send_message ever
// saw it. Fixed: staleness is now tracked per prompt id, not per session.

// Named distinctly from the sibling specs' `window.__sendMessageCalls` (a
// plain counter there): this spec needs the full call payload, not a count,
// and a shared property name across files with two different types is a
// TS2717 "subsequent declarations must have the same type" error (todo 887).
declare global {
  interface Window {
    __sendMessageCallArgs?: Array<{ sessionId?: string; blocks?: Array<{ type: string; text?: string }> }>;
    __resolveOldSettle?: () => void;
  }
}

test.describe("view-harness / answering a still-pending OLDER card still delivers", () => {
  test("a newer sibling arriving mid-settle does not drop the older card's answer", async ({ page }) => {
    await mountView(page, { invoke: {} });
    page.on("console", (m) => console.log("[BROWSER]", m.text()));

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");

      const sid = "sess-1";
      sm.state.selectedId = sid;
      qm.setSelectedSessionId(sid);
      // No held-messages controller: onSubmit takes the direct
      // invoke("send_message") branch, easiest to assert on here.
      sm.state.heldMessages = null;

      const pane = document.createElement("div");
      pane.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(pane);

      window.__sendMessageCallArgs = [];
      const w = window as unknown as {
        __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
      };
      const realInvoke = w.__TAURI__.core.invoke;
      // The older card's own respond_question settle is held open, so its
      // onSubmit is still awaiting when the newer sibling's event fires below
      // - the exact race that used to move the session's "latest" pointer out
      // from under it.
      w.__TAURI__.core.invoke = (cmd, args) => {
        if (cmd === "respond_question" && args?.id === "q-old") {
          // false: not a live blocking waiter, so onSubmit still needs to
          // build+send the sentinel-tagged answer block itself below.
          return new Promise((resolve) => { window.__resolveOldSettle = () => resolve(false); });
        }
        if (cmd === "send_message") {
          window.__sendMessageCallArgs!.push(args as { sessionId?: string; blocks?: Array<{ type: string; text?: string }> });
          return Promise.resolve(null);
        }
        return realInvoke(cmd, args);
      };

      qm.handleQuestionRequested({
        id: "q-old",
        session_id: sid,
        questions: [{ question: "Which monitor?", header: "Monitor", options: [{ label: "Primary" }, { label: "Secondary" }] }],
      });
    });

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    await card.locator('.prompt-opt input[data-label="Primary"]').click();
    // Card tears down synchronously on submit; onSubmit keeps running async.
    await card.locator(".prompt-answer-send").click();
    await expect(card).toHaveCount(0);

    // The newer, independently-pending sibling arrives while the older
    // card's settle is still in flight.
    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      qm.handleQuestionRequested({
        id: "q-new",
        session_id: "sess-1",
        questions: [{ question: "End with a release?", header: "Release", options: [{ label: "Yes" }, { label: "No" }] }],
      });
    });
    await expect(card).toBeVisible();
    await expect(card).toContainText("End with a release?");

    // Let the older card's settle resolve now that the sibling has landed.
    await page.evaluate(() => window.__resolveOldSettle!());

    await expect.poll(() => page.evaluate(() => window.__sendMessageCallArgs!.length)).toBe(1);
    const sent = await page.evaluate(() => window.__sendMessageCallArgs![0]);
    const text = sent?.blocks?.[0]?.text ?? "";
    // (b) delivery is keyed to the OLDER card's own id, not the sibling's.
    expect(text).toContain('id="q-old"');
    expect(text).not.toContain('id="q-new"');
    expect(text).toContain("Primary");

    // The newer card is unaffected by the older one's settle.
    await expect(card).toBeVisible();
    await expect(card).toContainText("End with a release?");
  });
});
