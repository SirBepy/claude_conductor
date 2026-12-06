// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (a hidden sub's background flush now asks the PC what it already sent before sending): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04: failed sends moved to failed-sends.ts; what this spec asserts is unchanged.
// Reviewed 2026-12-03 (a held item whose add failed now survives a re-read of the PC's list, and held writes queue per chat): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: a subchat send tool_use now converts to a "passed" row; every other tool_use converts as before - this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-08: index.ts's confirmQuestionRendered calls now also thread the prompt's sessionId (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-08: index.ts gained a `secret-requested` prompt route and queue (the request_secret MCP tool's masked-value card) alongside the existing permission/question routes - additive, no change to this spec's AUQ contract.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

// Regression for ai_todo 446: the AUQ review step's "add a message" extra text
// used to be staged into the held-messages queue AFTER the answer's own send,
// so it sat unsent until the user hit "Send now". Fixed in
// permission-modal/index.ts's onSubmit by staging the extras FIRST, then
// letting the single flushHeldWithDraft() call fold them (via the real
// bundleHeld, cca356d8) alongside the answer's isolated sentinel block into
// ONE outgoing bundle.
//
// Drives the real UI: handleQuestionRequested -> showQuestionCard ->
// renderQuestionUI, real DOM clicks/typing through Next -> Review -> Submit,
// a real HeldMessages instance (stage/flushHeldWithDraft/bundleHeld all
// production code) with only its `send` I/O boundary stubbed to capture the
// outgoing bundle instead of hitting the daemon.

declare global {
  interface Window {
    __sentBundles?: Array<Array<{ type: string; text?: string }>>;
    __held?: { hasItemsForActive(): boolean };
  }
}

test.describe("view-harness / AUQ review-step extra message rides in the SAME send as the answer", () => {
  test("answering a 2-question card + typing an extra message sends exactly once, folded correctly", async ({ page }) => {
    await mountView(page, { invoke: { respond_question: null } });

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");
      const { HeldMessages } = await import("/shared/chat/held-messages.ts");

      const sid = "sess-1";
      sm.state.selectedId = sid;
      qm.setSelectedSessionId(sid);

      const pane = document.createElement("div");
      pane.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(pane);

      window.__sentBundles = [];
      const held = new HeldMessages();
      held.attach({
        sessionId: sid,
        chipSlot: document.createElement("div"),
        anchor: document.createElement("div"),
        send: (blocks) => { window.__sentBundles!.push(blocks as Array<{ type: string; text?: string }>); },
        interrupt: async () => {},
        getDraftBlocks: () => [],
        isDraftEmpty: () => true,
        isComposing: () => false,
        clearComposer: () => {},
        focusComposer: () => {},
        getIsBusy: () => false,
        onChange: () => {},
      });
      window.__held = held;
      sm.state.heldMessages = held;

      qm.handleQuestionRequested({
        id: "q1",
        session_id: sid,
        questions: [
          { question: "Q1?", header: "Q1", options: [{ label: "A" }, { label: "B" }] },
          { question: "Q2?", header: "Q2", options: [{ label: "X" }, { label: "Y" }] },
        ],
      });
    });

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();

    // Q1 (single-select, auto-advances to Q2 since it's not the last question).
    await card.locator('.prompt-opt input[data-label="A"]').click();
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Q2?");

    // Q2 is last: answering it does not auto-advance further; the arrow leads
    // to the summary panel instead.
    await card.locator('.prompt-opt input[data-label="X"]').click();
    await card.locator('.prompt-pager [data-nav="1"]').click();

    // Summary screen: type the extra message, then Submit (the box's Send).
    await card.locator(".prompt-extra-input").fill("Also check the CI logs while you're at it.");
    await card.locator(".prompt-card__answer-bar .composer-send").click();

    await expect(card).toHaveCount(0);

    const result = await page.evaluate(async () => {
      // Imported, not re-declared: the sentinel carries an `id` attribute once a
      // card is named, so a local copy of the bare spelling silently stops matching.
      const { AUQ_ANSWER_PREFIX, AUQ_ANSWER_RE } = await import("/shared/chat/chat-event-to-message.ts");
      const bundles = window.__sentBundles!;
      const bundle = bundles[0] ?? [];
      const sentinelBlock = bundle.find((b) => b.type === "text" && b.text?.startsWith(AUQ_ANSWER_PREFIX));
      const extraBlock = bundle.find((b) => b.type === "text" && b.text?.includes("CI logs"));
      return {
        sendCount: bundles.length,
        foldText: sentinelBlock ? sentinelBlock.text!.replace(AUQ_ANSWER_RE, "") : null,
        extraText: extraBlock?.text ?? null,
        stillHeld: window.__held!.hasItemsForActive(),
      };
    });

    // Exactly one send - the extras did not go out as a second, later message.
    expect(result.sendCount).toBe(1);
    // The fold text is ONLY the Q/A pair - no leaked extra prose.
    expect(result.foldText).toContain("Q: Q1?\nA: A");
    expect(result.foldText).toContain("Q: Q2?\nA: X");
    expect(result.foldText).not.toContain("CI logs");
    // The extra still rides in the same bundle, tagged with its own sentinel
    // (9c7f0ce6) so the card folds it rather than spawning a detached bubble.
    expect(result.extraText).toBe("<auq-extra/>Also check the CI logs while you're at it.");
    // Nothing left sitting in the held queue after the single flush.
    expect(result.stillHeld).toBe(false);
  });
});
