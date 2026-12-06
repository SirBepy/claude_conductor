// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-01 (Chats clears its root before each mount so no listener outlives a mount): nothing this spec asserts changed; it passes with the change.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12 (quotes as reply bubbles): renderMarkdown tags every blockquote .md-quote and lifts a leading **Name:** onto a speaker line, the transcript no longer wraps a quote in a copy card (.card-block is gone), and the draft editor's blockquote rule moved into the shared one; nothing this spec asserts changed, and it passes (chat-message-cards and subchat-passed fail their phone-width overflow tests on pristine HEAD too).
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: renderMessage gained a "passed" row kind (the quiet "Passed to X" line); every other kind renders as before - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";
import type { RenderedMessage } from "../../src/shared/chat/chat-transforms";

// Todo 586 follow-up / commit 205b00d0: the meta-turn chips, the retracted
// placeholder and the interrupted-turn dim, rendered through the real
// chat-messages.css cascade rather than asserted as HTML strings.
//
// Meta chips moved inline into the tool-strip (ensureMetaChip, turn-chips.ts)
// - the old `.meta-chip` row is now CSS-hidden bookkeeping only, so this test
// drives the real live pipeline (sessions view + load_history_page) instead.

// Shared, gitignored, session-agnostic - never a live session's <pid>-<ticks> folder.
const SHOTS = ".for_bepy/screenshots/_specs";

const ROWS = [
  { kind: "message", text: "Pushed 3 commits, tests green.", ts: 0 },
  { kind: "message", text: "Committing now.", dimmed: true, ts: 0 },
  { kind: "message", text: "tests failing", retracted: true, ts: 0 },
] satisfies RenderedMessage[];

async function mountChat(page: Page) {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(async (rows) => {
    await import("/views/sessions/sessions.ts");
    const { renderMessage } = await import("/shared/chat/chat-transforms.ts");
    const host = document.createElement("div");
    host.id = "chip-harness";
    host.className = "chat-messages";
    host.style.cssText = "padding:16px;max-width:720px";
    host.innerHTML = rows.map((m) => renderMessage(m)).join("");
    document.body.replaceChildren(host);
  }, ROWS);
  return page.locator("#chip-harness");
}

// ---------------------------------------------------------------------------
// Meta-turn chips: real pipeline (turn footer/tool-strip), not a raw mount.
// ---------------------------------------------------------------------------

// Peer/fleet each close with a send_message bubble (the only thing besides
// raw narration - gated off by default - that counts as "visible", so the
// next meta turn won't streak-merge). Wake fires 3x with nothing between,
// letting the real merge collapse them into one chip with streakCount 3.
function sendMessagePair(id: string, text: string): unknown[] {
  return [
    { type: "tool_use", tool_name: "mcp__cc_conductor__send_message", input: { text }, id, timestamp: 0, parent_tool_use_id: null },
    { type: "tool_result", tool_use_id: id, output: { type: "text", text: "ok" }, is_error: false, timestamp: 0 },
  ];
}

function metaTranscript(): { events: unknown[]; oldest_seq: number; newest_seq: number; has_more: boolean } {
  const events: unknown[] = [
    { type: "user_message", content: [{ type: "text", text: "[repo-channel] session-b: heads up, touching pump.rs" }], timestamp: 0, remote_echo: false, is_meta: true },
    ...sendMessagePair("tu1", "noted"),
    { type: "user_message", content: [{ type: "text", text: "[fleet] worker \"apk\" blocked on prompt 12" }], timestamp: 0, remote_echo: false, is_meta: true },
    ...sendMessagePair("tu2", "ack"),
    { type: "user_message", content: [{ type: "text", text: "Check the research agent." }], timestamp: 0, remote_echo: false, is_meta: true },
    { type: "user_message", content: [{ type: "text", text: "Check the research agent." }], timestamp: 0, remote_echo: false, is_meta: true },
    { type: "user_message", content: [{ type: "text", text: "Check the research agent." }], timestamp: 0, remote_echo: false, is_meta: true },
    ...sendMessagePair("tu3", "done"),
  ];
  return { events, oldest_seq: 0, newest_seq: 0, has_more: false };
}

async function mountMetaChat(page: Page): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [sessionInstance()],
      get_active_sessions: [sessionInstance()],
      load_history_page: metaTranscript(),
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  await page.locator("#session-pane .session-messages .tool-chip--meta").first().waitFor();
}

test("meta-turn chips render inline in the turn strip, one per source, payload not inline", async ({ page }) => {
  await mountMetaChat(page);

  const chips = page.locator("#session-pane .session-messages .tool-chip--meta");
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(0)).toHaveClass(/tool-chip--meta-peer/);
  await expect(chips.nth(0)).toHaveText(/Peer message/);
  await expect(chips.nth(1)).toHaveClass(/tool-chip--meta-fleet/);
  await expect(chips.nth(1)).toHaveText(/Fleet update/);
  await expect(chips.nth(2)).toHaveClass(/tool-chip--meta-wake/);
  await expect(chips.nth(2)).toHaveText(/Scheduled wake.*3/);

  // The wall-of-text this replaced: no chip may be wider than its own row.
  for (let i = 0; i < 3; i++) {
    const box = (await chips.nth(i).boundingBox())!;
    expect(box.height).toBeGreaterThan(14);
    expect(box.height).toBeLessThan(40);
    expect(box.width).toBeLessThan(320);
  }

  // Payload rides the tooltip only.
  await expect(chips.nth(0)).toHaveAttribute("title", /repo-channel/);
  await expect(chips.nth(0)).not.toHaveText(/pump\.rs/);
});

test("a retracted message collapses to a struck pill, not a bubble", async ({ page }) => {
  const host = await mountChat(page);

  const chip = host.locator(".retracted-chip");
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveText(/Retracted/);
  await expect(chip).toHaveCSS("text-decoration-line", "line-through");

  // Must be visually smaller than the real bubble it replaced.
  const chipBox = (await chip.boundingBox())!;
  const bubbleBox = (await host.locator(".msg.assistant").first().boundingBox())!;
  expect(chipBox.width).toBeLessThan(bubbleBox.width);
});

test("an interrupted-turn bubble is dimmed but still readable", async ({ page }) => {
  const host = await mountChat(page);

  const dimmed = host.locator(".msg.assistant.dimmed");
  await expect(dimmed).toHaveCount(1);
  await expect(dimmed).toHaveText(/Committing now/);
  await expect(dimmed).toHaveCSS("opacity", "0.5");
  await expect(dimmed).toHaveCSS("font-style", "italic");

  // Still legible: dimmed, not hidden or collapsed.
  const box = (await dimmed.boundingBox())!;
  expect(box.height).toBeGreaterThan(14);

  await host.screenshot({ path: `${SHOTS}/chat-message-chips.png` });
});
// Reviewed 2026-10-23: the preview-open slug lookup is scoped to the selected chat; the contract asserted here is unchanged.
