// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run with CC_SHOTS=1: the extra-message shot follows the new hint, the two composer seam shots fail the same way on the commit before this change.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-08: index.ts's confirmQuestionRendered calls now also thread the prompt's sessionId (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-08: index.ts gained a `secret-requested` prompt route and queue (the request_secret MCP tool's masked-value card) alongside the existing permission/question routes - additive, no change to this spec's AUQ contract.
import { expect, test, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// Todo 699: the thinking-bar/composer fusion (b167f0e7) and the AUQ
// extra-message padding (236274b6) shipped on mockup review alone. These shots
// put the real cascade on screen so the seam can be judged from pixels.

const DESKTOP = { width: 1200, height: 820 };

// No turn_usage: the turn stays OPEN, so the thinking bar keeps its label.
function openTurnTranscript(): { events: unknown[]; oldest_seq: number; newest_seq: number; has_more: boolean } {
  return {
    events: [
      { type: "user_message", content: [{ type: "text", text: "Wire the composer seam." }], timestamp: 0, remote_echo: false, is_meta: false },
      { type: "assistant_message", content: [{ type: "text", text: "On it - reading the stylesheet first." }], timestamp: 0 },
      { type: "tool_use", tool_name: "Read", input: { file_path: "src/views/sessions/sessions.css" }, id: "tu-read-1", timestamp: 0, parent_tool_use_id: null },
    ],
    oldest_seq: 0,
    newest_seq: 0,
    has_more: false,
  };
}

async function mountChat(page: Page, busy: boolean): Promise<void> {
  const sess = sessionInstance(busy ? { busy: true, awaiting: null } : { busy: false, awaiting: "done" });
  await page.setViewportSize(DESKTOP);
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [sess],
      get_active_sessions: [sess],
      load_history_page: openTurnTranscript(),
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  await page.locator("#session-pane .session-composer").first().waitFor();
}

test.describe("@shot", () => {
  test.skip(!process.env.CC_SHOTS, "capture-only, run it with CC_SHOTS=1");

  test("composer, thinking bar up mid-turn", async ({ page }) => {
    await mountChat(page, true);

    const shell = page.locator("#session-pane .composer-shell");
    const thinking = shell.locator(".session-thinking");
    const composer = shell.locator(".session-composer");
    await expect(thinking).toBeVisible();
    await expect(thinking.locator(".thinking-text")).not.toHaveText("");
    await expect(composer).toBeVisible();

    // Fused = the bar's bottom edge IS the composer's top edge, same column.
    const bar = (await thinking.boundingBox())!;
    const box = (await composer.boundingBox())!;
    expect(Math.abs(bar.y + bar.height - box.y)).toBeLessThan(1.5);
    expect(Math.abs(bar.x - box.x)).toBeLessThan(1.5);
    expect(Math.abs(bar.width - box.width)).toBeLessThan(1.5);
    await expect(thinking).toHaveCSS("border-bottom-left-radius", "0px");

    await capture(shell, "composer-thinking-mid-turn");
  });

  test("composer, idle", async ({ page }) => {
    await mountChat(page, false);

    const shell = page.locator("#session-pane .composer-shell");
    await expect(shell).toBeVisible();
    await expect(shell.locator(".session-thinking")).toBeHidden();
    // Sole visible child, so the composer takes the full 8px rounding back.
    await expect(shell.locator(".session-composer")).toHaveCSS("border-top-left-radius", "8px");

    await capture(shell, "composer-idle");
  });

  test("AUQ review step, extra-message field", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await mountView(page, { invoke: { respond_question: null } });

    await page.evaluate(async () => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      const sm = await import("/views/sessions/state.ts");
      const sid = "sess-1";
      sm.state.selectedId = sid;
      qm.setSelectedSessionId(sid);

      const pane = document.createElement("div");
      pane.innerHTML = '<div class="session-composer"></div>';
      document.body.appendChild(pane);

      qm.handleQuestionRequested({
        id: "q1",
        session_id: sid,
        questions: [
          { question: "Which lane should the builder take?", header: "Lane", options: [{ label: "Inline" }, { label: "Subagent" }] },
          { question: "Ship it behind a flag?", header: "Flag", options: [{ label: "Yes" }, { label: "No" }] },
        ],
      });
    });

    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();
    await card.locator('.prompt-opt input[data-label="Inline"]').click();
    await expect(card.locator(".prompt-panel.is-active .prompt-q__text")).toHaveText("Ship it behind a flag?");
    await card.locator('.prompt-opt input[data-label="Yes"]').click();
    await card.locator('.prompt-pager [data-nav="1"]').click();

    const extra = card.locator(".prompt-card__answer-bar .composer-field");
    await expect(extra).toBeVisible();
    const input = extra.locator(".prompt-extra-input");
    await expect(input).toHaveAttribute("placeholder", /Anything else to add/);
    await expect(input).toBeVisible();
    expect((await input.boundingBox())!.height).toBeGreaterThan(20);

    await capture(extra, "auq-extra-message-padding");
    await capture(card, "auq-extra-message-card");
  });
});
