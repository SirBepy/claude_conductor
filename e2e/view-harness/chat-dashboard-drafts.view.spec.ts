// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (the Feed's Dismiss all is now Recap & dismiss, which opens a recap window and then dismisses): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (a failed Feed read no longer delays the next chat, and the card's own Done and brief reads are background ones): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Feed's time sits at the row's right edge, Reply and x take its place on hover): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed, dimmed and labelled Resolved only): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-29 (the Feed replaced the Drafts card): a write_draft draft is now a Feed row (kind draft) with an Open in Drafts button, so this spec reads those rows where it read the card's draft cards, Copy and Edit; the copied draft sits behind the eye as "Copied". Copy and Edit live in the Drafts panel, not here.
// asserts: src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/chat-dashboard/dashboard-zones.ts, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-html.ts, src/shared/chat/dashboard/dashboard-model.ts, src/shared/chat/dashboard/drafts-model.ts, src/shared/chat/chat-draft-card.ts
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { capture, installFeedMarks, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// Drafts in the real app shell (docs/chat-dashboard-feed-spec.md, "Drafts"): messages
// Claude wrote for Joe to send elsewhere (write_draft) are Feed rows. One row per
// draft, the draft's topic as its verdict and "For <recipient>." before its body; a
// copied draft leaves the list and waits behind the eye; Open in Drafts hands the
// draft to the Drafts panel.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const DRAFT_TOOL = "mcp__cc_conductor__write_draft";

const variant = (recipient: string, body: string, n = 1, author = "ai") => ({
  recipient, handle_n: 1, current: n,
  versions: [{ n, body, author, note: "", created_at: "" }],
  person: null, platform: null, sent: false,
});
const stored = (id: string, topic: string, v: ReturnType<typeof variant>, state = "needs-you") => ({
  id, topic, brief: "", receipts: [], variants: [v], state, origin_session_id: SESSION.session_id, origin_label: "", created_at: "", updated_at: "", seen_by_origin: true,
});

const LIV = stored("c", "Weekly status", variant("Liv", "Hi Liv,\n\nThis week: Trello links are done and ship Thursday.", 2), "copied");
const BRUNO = stored("a", "When v0.2.150 lands", variant("Bruno", "Hey Bruno, v0.2.150 goes out **Thursday the 14th** around noon.\n\nIt carries the Trello links you asked about. I'll ping you when it's live."));
const SC = stored("b", "Fix shipped", variant("sc-1234", "Fixed in v0.2.150 (out Thursday the 14th).\n\nThe hover card now waits for the board to confirm the card id. Moving this to Ready for QA.", 2, "user"));

let n = 0;
const draft = (input: Record<string, unknown>, d: unknown, id = `w${++n}`) => [
  { type: "tool_use", tool_name: DRAFT_TOOL, input, id, timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: JSON.stringify({ ok: true, draft: d }) }, is_error: false, timestamp: 0 },
];
const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0 });

const HISTORY = [
  user("draft liv's weekly status"),
  ...draft({ action: "add", topic: "Weekly status", recipient: "Liv", body: "Hi Liv" }, LIV),
  user("draft a slack reply to bruno about when the release lands, and a comment on sc-1234 saying it's fixed"),
  ...draft({ action: "add", topic: "When v0.2.150 lands", recipient: "Bruno", body: "Hey Bruno" }, BRUNO),
  ...draft({ action: "add", topic: "Fix shipped", recipient: "sc-1234", body: "Fixed" }, SC),
];

async function openChat(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      get_settings: { theme: "void", chatView: "dashboard" },
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
      ask_list_threads: [],
      list_previews: [],
      list_message_drafts: { drafts: [LIV, BRUNO, SC] },
      set_draft_state: null,
    },
  });
  await installFeedMarks(page);
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
}

const feed = (page: Page) => page.locator("#session-pane .cdash-left .cdash-feed");

test.describe("chat dashboard Feed drafts", () => {
  test("lists each draft once as a row, newest first, and keeps the copied one behind the eye", async ({ page }) => {
    await openChat(page);
    const f = feed(page);
    await expect(f).toBeVisible();
    const rows = f.locator(".fd-row[data-kind='draft']:not(.is-off)");
    await expect(rows).toHaveCount(2);
    // The verdict is the topic; the closed text leads with who it is for.
    await expect(rows.nth(0).locator(".fd-verdict")).toHaveText("Fix shipped");
    await expect(rows.nth(1).locator(".fd-verdict")).toHaveText("When v0.2.150 lands");
    await expect(rows.nth(0).locator(".fd-text")).toContainText("For sc-1234 #1.");
    // A copied draft is not something to send any more: it waits behind the eye with its reason.
    await expect(f.locator(".fd-row", { hasText: "Weekly status" })).toHaveCount(0);
    await f.locator(".fd-eye").click();
    const copied = f.locator(".fd-row.is-off[data-kind='draft']");
    await expect(copied.locator(".fd-verdict")).toHaveText("Weekly status");
    await expect(copied.locator(".fd-reason")).toHaveText("Copied");
    await capture(page.locator("#session-pane"), "chat-dashboard-feed-drafts");
  });

  test("a click opens a draft to its whole body and Open in Drafts hands it to the Drafts panel", async ({ page }) => {
    await openChat(page);
    const row = feed(page).locator(".fd-row[data-kind='draft']", { hasText: "When v0.2.150 lands" });
    await row.click();
    await expect(row).toHaveClass(/is-open/);
    await expect(row.locator(".fd-text")).toContainText("I'll ping you when it's live.");
    await page.evaluate(() => {
      const w = window as unknown as { __opened: string[] };
      w.__opened = [];
      window.addEventListener("cc-draft-open", (e) => w.__opened.push((e as CustomEvent<{ id: string }>).detail.id));
    });
    await row.locator("[data-act='fd-drafts']").click();
    expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual(["a"]);
  });
});
// Reviewed 2026-11-30 against the Feed's context change (a sub row's Joe message, Joe-only fold, list markers): this spec's contract is unchanged.
