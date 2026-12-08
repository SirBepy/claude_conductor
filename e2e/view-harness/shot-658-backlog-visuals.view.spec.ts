// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (the Feed's Dismiss all is now Recap & dismiss, which opens a recap window and then dismisses): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (the phone transport hands a caller's background option to the request): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (Turn into main chat): http-transport.ts gained the turn_main_preview and turn_into_main cases; nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: failed sends moved to failed-sends.ts; what this spec asserts is unchanged.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run with CC_SHOTS=1: the 646 shot passes, the 632 takeover shot fails the same way on the commit before this change.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-01 (pc-1865: the phone transport routes schedule_set_paused): this spec asserts nothing about the transport, and it passes.
// Reviewed 2026-11-25 (the phone transport gzip and the provider-usage read in http-transport.ts): this spec renders a backlog screen and asserts nothing about the transport, and it passes.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-16 (chat heads, pc-1769): the sidebar segments are gone, so an external chat is a head in the stack and there is no group to expand.
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12 (shown badly): http-transport.ts maps one new command, flag_shown_badly; nothing this spec drives changed, and it passes.
// Reviewed 2026-11-12: the card header's asker chip became an avatar for a sub and a "Main chat" chip for a main chat (C5, asker-face.ts); this spec's contract is unchanged and it passes.
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (dash lane 3, code-check fixes): comment rewording, a transport case split and a deleted unused getter; nothing this spec asserts changed.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu (replacing Move to sidebar in the chat menu) and the effort battery colours change nothing this spec asserts; it passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: http-transport.ts gained move_chat_into_main and former_main_chat cases - additive, and this is the mocked-invoke harness, so it never executes here.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: http-transport.ts's clear_session now returns whether the daemon held the close (a boolean) instead of the raw RPC result; nothing this spec asserts reads it, and it passes.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-27: types.ts's QuestionDraft gained an optional per-option `notes` map (AUQ option notes) - additive, no change to this spec's contract.
// Reviewed 2026-10-28 (mirrored todos chip): http-transport.ts's list_ai_todos case also sends an optional session_id; this spec only reads RemoteUnavailableError, so its contract is unchanged.
// Reviewed 2026-10-26 (API-credit accounts): http-transport.ts gained get_api_credit_status and refresh_api_credit_status cases - additive, and this spec only reads RemoteUnavailableError, so its contract is unchanged.
// Reviewed 2026-10-23 (peer account picker): http-transport.ts gained list_machine_accounts and set_machine_project_account cases - additive, and this is the mocked-invoke harness, not HttpTransport, so it never executes here.
// Reviewed 2026-10-22: the phone question card became a fullscreen page (header back arrow + "Question" label and an answer-box send arrow, all hidden on desktop; back collapses the card to its bar instead of falling through) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-08: question-ui.ts's confirmQuestionRendered now also threads the prompt's sessionId to confirm_question_rendered (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-08: types.ts gained a SecretRequestedPayload interface and http-transport.ts gained a respond_secret case for the request_secret MCP tool's masked-value card - additive, no change to this spec's contract.
// Reviewed 2026-10-17: QuestionOption gained an optional `preview` (option-previews.ts) - options without one render exactly as before, so this spec's contract holds.
// Reviewed 2026-10-20 (Mac-mirrored project icon fix): http-transport.ts's get_project_tech/get_project_icon cases now also send a `machine_id` param (null unless a peer machine was explicitly picked) - this is the mocked-invoke harness, not HttpTransport, so this change never executes here at all.
import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { capture, mountSessionsList, mountView, sessionInstance } from "./harness";
import type { Question } from "../../src/views/sessions/permission-modal/types";

// Renders the two remaining changes from the 2026-08-16 backlog
// run (646 card header, 632 takeover alert) so they can be
// eyeballed. 635 is already covered by statusbar-scroll-fade.view.spec.ts.

const DESKTOP = { width: 1200, height: 820 };

const QUESTION: Question = {
  question: "Pasting an image into this card is not supported. Which approach?",
  header: "Approach",
  domain: "ux",
  options: [
    { label: "Attach from disk", description: "opens a file picker", badges: ["recommended"] },
    { label: "Skip the image", description: "answer with text only", badges: ["short_term"] },
  ],
};

interface CardCfg {
  question: Question;
  rightChipHtml?: string;
  degraded: boolean;
}

async function renderCard(page: Page, cfg: CardCfg) {
  await page.evaluate(async (c) => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    mod.renderQuestionUI({
      questions: [c.question],
      rightChipHtml: c.rightChipHtml,
      degradedBuiltin: c.degraded,
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      supportsExtras: true,
      onSubmit: () => {},
      onCancel: () => {},
    });
  }, cfg);
  return page.locator(".prompt-card");
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

// Todo 737: these two once rendered SHA256-identical, so 646's "tell an MCP
// question from a degraded builtin one at a glance" did not exist at all. Hash
// the rendered cards rather than leaving it to a capture nobody diffs.
test("646 - MCP and degraded question cards render differently", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await mountView(page, { invoke: { list_slash_commands: [] } });

  const mcp = await renderCard(page, { question: QUESTION, degraded: false });
  await expect(mcp).toBeVisible();
  await expect(mcp).toContainText("Which approach?");
  await expect(mcp.locator(".prompt-who__icon")).not.toHaveClass(/ph-plugs/);
  await expect(mcp.locator(".question-card-degraded-badge")).toHaveCount(0);
  await expect(mcp.locator(".prompt-card__tool")).toHaveCount(0);
  const mcpPng = await mcp.screenshot();
  if (process.env.CC_SHOTS) await capture(mcp, "question-card-mcp-header");

  const degraded = await renderCard(page, { question: QUESTION, degraded: true });
  await expect(degraded).toBeVisible();
  await expect(degraded).toContainText("Which approach?");
  await expect(degraded.locator(".question-card-degraded-badge")).toHaveCount(1);
  const degradedPng = await degraded.screenshot();
  if (process.env.CC_SHOTS) await capture(degraded, "question-card-degraded-header");

  expect(sha256(degradedPng)).not.toBe(sha256(mcpPng));
  await expect(degraded.locator(".prompt-who__icon")).toHaveClass(/ph-plugs/);

  // rightChipHtml's only live caller is permission-card.ts's question-shaped
  // fallback for a NON-AskUserQuestion tool, never the degraded path.
  const chip = await renderCard(page, {
    question: QUESTION,
    rightChipHtml: `<span class="prompt-card__tool"><code>ExitPlanMode</code></span>`,
    degraded: false,
  });
  await expect(chip.locator(".prompt-card__tool code")).toHaveText("ExitPlanMode");
  if (process.env.CC_SHOTS) await capture(chip, "question-card-fallback-tool-chip");
});

test.describe("@shot", () => {
  test.skip(!process.env.CC_SHOTS, "capture-only, run it with CC_SHOTS=1");

  test("632 - takeover on an unreachable command shows the friendly alert", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const sess = sessionInstance({ session_id: "s1", kind: "external", name: "Manual claude" });
    await mountSessionsList(page, [sess], {
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      list_slash_commands: [],
      list_accounts: [{ id: "acc-1", label: "Personal", colour: "#8b5cf6", icon: "user" }],
      context_status: null,
      instance_token_stats: null,
      get_git_dirty: null,
    });
    await page.locator('li[data-session-id="s1"]').click();

    const takeover = page.locator(".readonly-banner .takeover-btn");
    await expect(takeover).toBeVisible();
    await capture(page.locator(".readonly-banner"), "takeover-readonly-banner");

    await page.evaluate(async () => {
      const mod = await import("/shared/http-transport.ts");
      const core = (window as unknown as {
        __TAURI__: { core: { invoke: (c: string, a?: Record<string, unknown>) => Promise<unknown> } };
      }).__TAURI__.core;
      const orig = core.invoke;
      core.invoke = (cmd, args) =>
        cmd === "takeover_manual"
          ? Promise.reject(new mod.RemoteUnavailableError("takeover_manual"))
          : orig(cmd, args);
    });

    let dialogText: string | null = null;
    page.on("dialog", (d) => {
      dialogText = d.message();
      void d.dismiss();
    });

    await takeover.click();
    await page.locator(".app-confirm-ok").click();
    await page.locator(".cam-account-list .account-chip").first().click();

    await expect.poll(() => dialogText).not.toBeNull();
    expect(dialogText).toBe("Not available on this device.");
  });
});
// Reviewed 2026-10-23: http-transport's list_previews/get_preview/read_image_file cases gained an optional session id; the contract asserted here is unchanged.
// Reviewed 2026-10-23 (attachments for a new chat on a paired machine): http-transport's paste_attachment/read_attachment cases gained an optional machine_id; this spec only reads RemoteUnavailableError, so its contract is unchanged.
