// asserts: src/shared/chat/chat-detail-pref.ts, src/shared/chat/chat-card-echo.ts, src/shared/chat/chat-messages.css, src/shared/chat/chat-message-cards.css, src/shared/chat/chat-message-card.ts, src/shared/state.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The plain-chat look and the Detailed / Normal switch, through the real renderer
// and CSS: Detailed shows what Claude typed and hides only the cards that text
// already said; Normal shows the cards.

const SESSION = sessionInstance();

const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0, remote_echo: false });
const said = (text: string) => ({ type: "assistant_message", content: [{ type: "text", text }], streaming: false, timestamp: 0 });
const call = (id: string, name: string, input: Record<string, unknown>) => [
  { type: "tool_use", tool_name: name, input, id, timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];
const send = (id: string, input: Record<string, unknown>) => call(id, "mcp__cc_conductor__send_message", input);
const report = (id: string) => call(id, "mcp__cc_conductor__report_turn_status", { status: "done" });

const EVENTS = [
  user("Where does the export button go?"),
  ...call("t1", "Read", { file_path: "src/report/header.ts" }),
  said("In the report header, right of the date range, on the same row as **Print**. The menu there already holds PDF, so CSV can join the same list."),
  ...send("s1", { kind: "answer", verdict: "In the report header", text: "Right of the date range, on the same row as Print. The menu there already holds PDF." }),
  ...report("r1"),
  said("Done."),
  user("Good. Add a CSV option too."),
  ...call("t2", "Edit", { file_path: "src/report/header.ts" }),
  ...send("s2", { kind: "report", verdict: "CSV is in", text: "It sits next to PDF and uses the date range you picked.", done: ["Tests pass"] }),
  ...send("s3", { kind: "do_this", verdict: "Sign in to staging admin", text: "The download check needs a logged-in session." }),
  ...report("r2"),
  said("Done."),
];

async function mount(page: Page, settings: Record<string, unknown>): Promise<void> {
  await page.setViewportSize({ width: 1100, height: 760 });
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      get_settings: settings,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: EVENTS, oldest_seq: 0, newest_seq: EVENTS.length, has_more: false },
    },
  });
  // The harness skips boot's theme paint; the screenshots are for judging, so paint the default dark.
  await page.evaluate(() => Object.assign(document.documentElement.dataset, { theme: "void", mode: "dark" }));
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await expect(page.locator("#session-pane .session-messages .mc-root")).toHaveCount(3);
}

const chat = (page: Page) => page.locator("#session-pane .session-messages");
const card = (page: Page, verdict: string) => chat(page).locator(".mc-root", { hasText: verdict });

test("Detailed shows the typed reply, hides the card it said, and keeps every only reply", async ({ page }) => {
  await mount(page, {});
  await expect(page.locator("html")).toHaveAttribute("data-chat-detail", "detailed");
  const typed = chat(page).locator(".msg.assistant.chat-narration", { hasText: "CSV can join the same list" });
  await expect(typed).toBeVisible();
  await expect(card(page, "In the report header")).toBeHidden();
  // Nothing typed for these: the card is the only reply.
  await expect(card(page, "CSV is in")).toBeVisible();
  await expect(card(page, "Sign in to staging admin")).toBeVisible();
  await expect(chat(page).locator(".msg.assistant", { hasText: /^Done\.$/ }).first()).toBeHidden();

  // A card is an ordinary small bubble: same text size, its icon, no label, a tone edge on Your turn only.
  const yours = card(page, "Sign in to staging admin").locator(".mc-card");
  await expect(yours.locator(".mc-full .mc-icon")).toHaveAttribute("aria-label", "Your turn");
  await expect(yours).toHaveCSS("border-left-width", "3px");
  await expect(card(page, "CSV is in").locator(".mc-card")).toHaveCSS("border-left-width", "1px");
  const size = await typed.evaluate((e) => getComputedStyle(e).fontSize);
  await expect(yours.locator(".mc-full .mc-verdict")).toHaveCSS("font-size", size);
  const widths = await yours.evaluate((e) => ({ card: e.getBoundingClientRect().width, pane: e.closest(".session-messages")!.getBoundingClientRect().width }));
  expect(widths.card).toBeGreaterThan(200);
  expect(widths.card).toBeLessThan(widths.pane * 0.9);
  await capture(page.locator("#session-pane"), "chat-detail-detailed");
});

test("Normal shows the cards only", async ({ page }) => {
  await mount(page, { chatDetail: "normal" });
  await expect(page.locator("html")).toHaveAttribute("data-chat-detail", "normal");
  await expect(card(page, "In the report header")).toBeVisible();
  await expect(card(page, "CSV is in")).toBeVisible();
  await expect(card(page, "Sign in to staging admin")).toBeVisible();
  await expect(chat(page).locator(".chat-narration").first()).toBeHidden();
  await expect(chat(page).getByText("CSV can join the same list")).toBeHidden();
  await capture(page.locator("#session-pane"), "chat-detail-normal");
});
