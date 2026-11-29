// asserts: src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-html.ts, src/views/sessions/chat-dashboard/feed-card.css, src/views/sessions/chat-dashboard/feed-api.ts, src/shared/chat/dashboard/feed-model.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, installFeedMarks, invokeCalls, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The Feed (docs/chat-dashboard-feed-spec.md) in the real app shell: Claude's messages to
// Joe as rows with a kind-coloured edge. Every row starts closed on one line, a click opens
// the whole message, x or Delete dismisses with Ctrl+Z to undo, and the Context fold reads
// what led up to the row through feed_context.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const SEND = "mcp__cc_conductor__send_message";

let n = 0;
const tool = (tool_name: string, input: Record<string, unknown>, id = `t${++n}`) => [
  { type: "tool_use", tool_name, input, id, timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];
const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0 });

const HISTORY = [
  user("is the board id stored per project?"),
  ...tool(SEND, { kind: "answer", verdict: "Yes, per project", text: "Each project keeps its own board id.\n\n- Shortcut next to it\n- Trello in the same row" }),
  ...tool(SEND, { kind: "do_this", verdict: "Add the Trello key", text: "Paste TRELLO_API_KEY in the key modal." }),
  ...tool(SEND, { kind: "report", verdict: "Trello is in", tone: "good", text: "Trello works next to Shortcut and Linear.", done: ["Board id per project"] }),
];

const CONTEXT = {
  started_by: { role: "user", text: "is the board id stored per project?", at_ms: 0, brief: false },
  earlier: [{ role: "assistant", text: "Reading the tracker settings first.", at_ms: 0, brief: false }],
  has_more: false,
};

async function openChat(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
    },
  });
  await installFeedMarks(page, { context: CONTEXT });
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
}

const feed = (page: Page) => page.locator("#session-pane .cdash-left .cdash-feed");
const row = (page: Page, verdict: string) => feed(page).locator(".fd-row", { has: page.locator(".fd-verdict", { hasText: verdict }) });

test.describe("chat dashboard Feed", () => {
  test("each kind is a row with its own edge colour, closed on one line, newest first", async ({ page }) => {
    await openChat(page);
    const rows = feed(page).locator(".fd-row");
    await expect(rows.locator(".fd-verdict")).toHaveText(["Trello is in", "Add the Trello key", "Yes, per project"]);
    await expect(rows.nth(0)).toHaveAttribute("data-kind", "report");
    await expect(rows.nth(0)).toHaveAttribute("data-tone", "success");
    await expect(rows.nth(1)).toHaveAttribute("data-kind", "do_this");
    await expect(rows.nth(1)).toHaveAttribute("data-tone", "warning");
    await expect(rows.nth(2)).toHaveAttribute("data-kind", "answer");
    await expect(rows.nth(2)).toHaveAttribute("data-tone", "primary");
    // The edge takes its colour from --fd-tone: the three kinds do not share one.
    const edges = await rows.evaluateAll((els) => els.map((el) => getComputedStyle(el).getPropertyValue("--fd-tone").trim()));
    expect(edges.every(Boolean)).toBe(true);
    expect(new Set(edges).size).toBe(3);
    await expect(feed(page).locator(".fd-row.is-open")).toHaveCount(0);
    await capture(page.locator("#session-pane"), "chat-dashboard-feed-rows");
  });

  test("a click opens the whole message and a second click closes it", async ({ page }) => {
    await openChat(page);
    const r = row(page, "Yes, per project");
    // Closed: the text is one plain line, no list.
    await expect(r.locator(".fd-text li")).toHaveCount(0);
    await r.click();
    await expect(r).toHaveClass(/is-open/);
    await expect(r.locator(".fd-text li")).toHaveText(["Shortcut next to it", "Trello in the same row"]);
    await capture(page.locator("#session-pane"), "chat-dashboard-feed-open");
    await r.click();
    await expect(r).not.toHaveClass(/is-open/);
    await expect(r.locator(".fd-text li")).toHaveCount(0);
  });

  test("Delete dismisses the focused row and Ctrl+Z brings it back", async ({ page }) => {
    await openChat(page);
    const r = row(page, "Add the Trello key");
    await r.focus();
    await page.keyboard.press("Delete");
    await expect(row(page, "Add the Trello key")).toHaveCount(0);
    await expect(feed(page).locator(".fd-row")).toHaveCount(2);
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "feed_mark").map((c) => (c.args as { state: string }).state)).toEqual(["dismissed"]);
    await page.mouse.move(5, 5);
    await page.keyboard.press("Control+z");
    await expect(row(page, "Add the Trello key")).toHaveCount(1);
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "feed_mark").map((c) => (c.args as { state: string }).state)).toEqual(["dismissed", "restored"]);
  });

  test("the Context fold reads what led up to the row and says which chat wrote it", async ({ page }) => {
    await openChat(page);
    const r = row(page, "Yes, per project");
    // The fold's button shows once the row is open.
    await r.click();
    await r.locator(".fd-ctx-t").click();
    await expect(r.locator(".fd-ctx")).toHaveClass(/is-open/);
    // Oldest first: the earlier message, then what started the turn, then who wrote the row.
    await expect(r.locator(".fd-ctx-in .fd-q")).toHaveCount(2);
    await expect(r.locator(".fd-ctx-in .fd-q").first()).toContainText("Reading the tracker settings first.");
    await expect(r.locator(".fd-ctx-in .fd-q").nth(1)).toContainText("is the board id stored per project?");
    await expect(r.locator(".fd-ctx-in .fd-from")).toHaveText("From this chat");
    expect((await invokeCalls(page)).filter((c) => c.cmd === "feed_context")).toHaveLength(1);
    await capture(page.locator("#session-pane"), "chat-dashboard-feed-context");
    // A second click on the fold's button closes it.
    await r.locator(".fd-ctx-t").click();
    await expect(r.locator(".fd-ctx")).not.toHaveClass(/is-open/);
  });
});
