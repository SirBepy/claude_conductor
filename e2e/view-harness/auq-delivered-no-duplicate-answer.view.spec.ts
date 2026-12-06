// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (a hidden sub's background flush now asks the PC what it already sent before sending): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04: failed sends moved to failed-sends.ts; what this spec asserts is unchanged.
// Reviewed 2026-12-03 (a held item whose add failed now survives a re-read of the PC's list, and held writes queue per chat): nothing asserted here changed, run after it and passing.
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

// Regression: `respond_question` reports `delivered` - whether a live blocking
// waiter (the MCP `ask_user_question` tool, our only live AUQ path since the
// built-in tool is disabled) was resolved, meaning the answer already reached
// the model in-band as the tool's own result. `showQuestionCard`'s onSubmit
// used to send the answer as a SECOND, redundant chat message regardless,
// racing the in-flight tool_result and occasionally causing Claude to
// re-invoke ask_user_question - the same question card twice, for an answer
// it already had. Fixed by gating the sentinel answer block on `!delivered`;
// extras (an optional typed message / pasted attachments) still must go
// either way, since the tool_result only ever carries the structured answers.

declare global {
  interface Window {
    __sentBundles?: Array<Array<{ type: string; text?: string }>>;
  }
}

test.describe("view-harness / delivered answer sends no duplicate message", () => {
  test("delivered=true and no extras: answering sends nothing at all", async ({ page }) => {
    await mountView(page, { invoke: { respond_question: true } });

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
      sm.state.heldMessages = held;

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
    await card.locator(".prompt-answer-send").click();

    await expect(card).toHaveCount(0);
    const sendCount = await page.evaluate(() => window.__sentBundles!.length);
    expect(sendCount).toBe(0);
  });

  test("delivered=true with an extra message: only the extra travels, no AUQ_ANSWER_SENTINEL block", async ({ page }) => {
    await mountView(page, { invoke: { respond_question: true } });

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
      sm.state.heldMessages = held;

      // 2 questions so a review step (with the extra-message field) exists -
      // showQuestionCard hardcodes supportsExtras:true regardless of payload.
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
    await card.locator('.prompt-opt input[data-label="A"]').click();
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Q2?");
    await card.locator('.prompt-opt input[data-label="X"]').click();
    await card.locator('.prompt-pager [data-nav="1"]').click();

    await card.locator(".prompt-extra-input").fill("Also check the CI logs while you're at it.");
    await card.locator(".prompt-card__answer-bar .composer-send").click();

    await expect(card).toHaveCount(0);
    const result = await page.evaluate(() => {
      const bundles = window.__sentBundles!;
      const bundle = bundles[0] ?? [];
      return {
        sendCount: bundles.length,
        blockCount: bundle.length,
        hasSentinel: bundle.some((b) => b.type === "text" && b.text?.startsWith("<auq-answer/>")),
        extraText: bundle.find((b) => b.type === "text")?.text ?? null,
      };
    });
    expect(result.sendCount).toBe(1);
    expect(result.blockCount).toBe(1);
    expect(result.hasSentinel).toBe(false);
    // Carries the card-note sentinel (9c7f0ce6), which is distinct from the
    // answer one asserted absent above.
    expect(result.extraText).toBe("<auq-extra/>Also check the CI logs while you're at it.");
  });
});
