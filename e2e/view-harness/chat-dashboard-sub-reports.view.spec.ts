// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-23 (Plan card follow-ups): a main chat counts as a main chat only while a sub has not finished (so an all-finished chat keeps its Attachments card), and the Plan card keeps the chat Joe is writing to only while its box has text or focus; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-23 (merged Plan card): a main chat's Plan card now lists its subs as feature lines and drops the Subchats and Attachments cards, and SubCardItem gained a steps list; nothing this spec asserts changed, and it passes in the run of every dependent spec.
// Reviewed 2026-11-23 (merged Plan card, tracker marks): dashboard-zones.ts draws a ticket link row with its tracker's outline mark; nothing this spec asserts changed, and it passes (run of every dependent spec).
// asserts: src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/shared/chat/subchat-cards.ts
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// A main chat's subs report back with finish cards. One that answers Joe's question is a row of the
// Feed, and Messages view draws each card in the transcript.

const CWD = "C:/Projects/conductor";
const MIN = 60_000;
const NOW = Date.now();
const MAIN = sessionInstance({ session_id: "main", name: "App polish batch", pid: 101, cwd: CWD });
const sub = (id: string, name: string, pid: number, startedAt = "2026-11-17T08:00:00Z") =>
  sessionInstance({ session_id: id, name, pid, cwd: CWD, subchat_of: "main", subchat_finished: true, awaiting: "done", busy: false, started_at: startedAt });
// Two chats carry the id pc-0031: the build, then a review. The other two stand alone.
const SUBS = [
  sub("sub-a", "pc-0031-dup-subchat-toggle", 102, "2026-11-17T08:00:00Z"),
  sub("sub-c", "pc-0031-review", 105, "2026-11-17T09:00:00Z"),
  sub("sub-b", "hide-chips-on-input", 103),
  sub("sub-q", "why-slow", 104),
];

const finish = (id: string, subId: string, name: string, ts: number, verdict: string, text: string, over: Record<string, unknown> = {}) => ({
  id, ts, parent_id: "main", kind: "finish", sub_id: subId, sub_name: name, round: 1, model: "sonnet", effort: "high",
  verdict, tone: "good", text, points: [], done: ["Root cause found"], not_done: [], waiting_on: [], your_move: [],
  facts: null, sum: null, set_key: null, ...over,
});

const SEND = "mcp__cc_conductor__send_message";
const T_FIRST = NOW - 30 * MIN;
const HISTORY = [
  { type: "user_message", content: [{ type: "text", text: "fix these three things" }], timestamp: T_FIRST, remote_echo: false, is_meta: false, author_session_id: null },
  { type: "tool_use", tool_name: SEND, input: { kind: "report", verdict: "3 jobs handed to subs", text: "All three run as subs." }, id: "m1", timestamp: T_FIRST + 1000, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: "m1", output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];

const CARDS = [
  // Older than the loaded page: the dashboard hides the transcript, so no older page ever loads.
  finish("f-old", "sub-b", "hide-chips-on-input", T_FIRST - 60 * MIN, "Chips hide while typing", "The draft screen's chip row hides with text in the box."),
  finish("f-a", "sub-a", "pc-0031-dup-subchat-toggle", NOW - 10 * MIN, "pc-0031: Not two toggles", "Use subchats and Plain chat instead are separate cards; a CSS tie painted the hidden one."),
  finish("f-c", "sub-c", "pc-0031-review", NOW - 3 * MIN, "pc-0031: review fixes in, still a go", "Review found no blockers."),
  finish("f-q", "sub-q", "why-slow", NOW - 5 * MIN, "The history read is not it", "Chat open spends its time in the bulk load.", { question: "Why is chat open slow?" }),
];

async function openMain(page: Page, chatView: "dashboard" | "messages"): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountView(page, {
    view: "sessions",
    chatView,
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [MAIN, ...SUBS],
      get_active_sessions: [MAIN, ...SUBS],
      list_subchats_on: ["main"],
      load_history_page: { events: HISTORY, oldest_seq: 10, newest_seq: 12, has_more: true },
      list_subchat_cards: CARDS,
      list_session_images: { images: [] },
      get_sub_brief: { brief: null },
      list_previews: [],
    },
  });
  await page.locator(`#sessions-list li[data-session-id="main"]`).click();
}

test.describe("chat dashboard / sub reports", () => {
  test("a finish carrying Joe's question is a Feed answer", async ({ page }) => {
    await openMain(page, "dashboard");
    await expect(page.locator("#session-pane .cdash .cdash-feed .fd-row[data-kind='answer']")).toContainText("The history read is not it");
    await expect(page.locator("#session-pane .cdash-left .cdash-feed .fd-row[data-kind='report']")).toContainText("3 jobs handed to subs");
  });

  test("Messages view draws the same finish cards in the transcript", async ({ page }) => {
    await openMain(page, "messages");
    const subCard = page.locator('#session-pane .session-messages .mc-root[data-sub-card="1"]');
    // The page has an older one unloaded, so only cards from its first row on are placed here.
    await expect(subCard.filter({ hasText: "Not two toggles" })).toHaveCount(1);
    await expect(subCard.filter({ hasText: "The history read is not it" })).toHaveCount(1);
    await expect(subCard.filter({ hasText: "Chips hide while typing" })).toHaveCount(0);
  });
});
// Reviewed 2026-11-30 against the Feed's context change (a sub row's Joe message, Joe-only fold, list markers): this spec's contract is unchanged.
