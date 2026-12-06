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

// Regression: since commit a3ef1d1a made the `closing` flag a daemon-registry
// broadcast to EVERY window, isForSelectedSession's old bypass
// (`state.sessions.some(s => s.session_id === eventSessionId && s.closing)`)
// admitted a card for ANY closing session into whichever chat's pane
// happened to be on screen. Fixed by removing the bypass (gating.ts) so a
// closing session's prompt parks and replays exactly like any other
// non-selected session's prompt.
//
// Drives the real production wiring - handleQuestionRequested (exported from
// permission-modal/index.ts for this purpose), isForSelectedSession,
// ensureHost, storePendingPrompt, replayPendingPrompt - directly, rather than
// a full sidebar-click session switch: fully mounting a second session pane
// goes through active-session-mount.ts (owned by a concurrent session/FORBIDDEN
// here) and needs a daemon-shaped Instance + many more invoke mocks than this
// bug needs to reproduce. Session state is set directly instead.

declare global {
  interface Window {
    __questionModule?: typeof import("/views/sessions/permission-modal/index.ts");
    __stateModule?: typeof import("/views/sessions/state.ts");
  }
}

test.describe("view-harness / closing session's AUQ card does not bleed into the selected pane", () => {
  test("session A (closing) gets no card over session B's (selected) pane; A's card replays after switching to A", async ({ page }) => {
    await mountView(page);

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");
      window.__questionModule = qm;
      window.__stateModule = sm;

      // Session B is selected; session A is closing (daemon-broadcast flag).
      sm.state.sessions = [
        { session_id: "sess-A", closing: true },
        { session_id: "sess-B", closing: false },
      ] as unknown as typeof sm.state.sessions;
      sm.state.selectedId = "sess-B";
      qm.setSelectedSessionId("sess-B");

      // Only B's pane/composer exists, exactly as in the real app (one pane
      // mounted at a time).
      const paneB = document.createElement("div");
      paneB.id = "pane-B";
      paneB.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(paneB);

      // A's question-requested event arrives while B is on screen.
      qm.handleQuestionRequested({
        id: "q-a-1",
        session_id: "sess-A",
        questions: [{ question: "Proceed with the closing session's step?", options: [{ label: "Yes" }, { label: "No" }] }],
      });
    });

    // The bug: this card used to mount right here, over B's composer.
    await expect(page.locator(".prompt-card")).toHaveCount(0);

    const parked = await page.evaluate(() => window.__questionModule!.pendingPromptSessionIds().has("sess-A"));
    expect(parked).toBe(true);

    // Switch to session A: swap the pane, update selection, replay.
    await page.evaluate(async () => {
      const qm = window.__questionModule!;
      const sm = window.__stateModule!;
      document.getElementById("pane-B")?.remove();
      const paneA = document.createElement("div");
      paneA.id = "pane-A";
      paneA.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(paneA);

      sm.state.selectedId = "sess-A";
      qm.setSelectedSessionId("sess-A");
      qm.replayPendingPrompt("sess-A");
    });

    const card = page.locator(".prompt-card");
    await expect(card).toHaveCount(1);
    await expect(page.locator("#pane-A .prompt-card")).toHaveCount(1);

    // showQuestionCard re-parks while it's on screen (so a further switch-away
    // and back still re-surfaces it) - re-parking here is correct, not a leak.
    const reparkedWhileShown = await page.evaluate(() => window.__questionModule!.pendingPromptSessionIds().has("sess-A"));
    expect(reparkedWhileShown).toBe(true);
  });
});
