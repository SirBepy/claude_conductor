// Reviewed 2026-12-08 (Recap & dismiss puts its merged cards into the Feed, no pop-up): the header test drives the button, the card, its messages and a reload, passing.
// Reviewed 2026-12-07 (the Feed's Dismiss all is now Recap & dismiss): the header test drove the button and its recap window.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (a failed Feed read no longer delays the next chat, and the card's own Done and brief reads are background ones): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-29 (the Feed replaced Waiting on you): this spec was chat-dashboard-waiting.view.spec.ts and now reads the Feed's blocker and to-do rows, their dismiss, Dismiss all and the eye where it read that card, its hover x, Clear all and localStorage mark.
// Reviewed 2026-12-04 (a resolved red sub message stays listed until dismissed): the new test covers it, the others are unchanged.
// asserts: src/shared/chat/dashboard/blocker-notice.ts, src/shared/chat/dashboard/dashboard-model.ts, src/shared/chat/dashboard/feed-model.ts, src/views/sessions/chat-dashboard/dashboard-zones.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-html.ts, src/views/sessions/chat-dashboard/feed-card.css
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { animationsDone, capture, installFeedMarks, invokeCalls, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The Feed's blocker and to-do rows hold only what still stands (Joe, 2026-11-13: three
// stale BLOCKED cards of an iOS build chat, "i hate how easy it is for outdated
// info to just stick... i cant even see when this is written, nor can i remove
// it"). A newer blocker on the same thing replaces an older one even when Joe
// never wrote in between (that chat was driven by relayed messages): the older one
// sits behind the eye with its reason. Each row says when it was written, its x
// dismisses it and the header's Recap & dismiss swaps every row for merged cards once its recap is in.
// A sub's red message is the exception: it stays listed, dimmed and marked
// Resolved, until dismissed.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const SEND = "mcp__cc_conductor__send_message";
// 2026-11-01 18:40 UTC in seconds, as history rows carry it: not today, so the day shows.
const WRITTEN = 1793558400;

let n = 0;
const tool = (tool_name: string, input: Record<string, unknown>, id = `t${++n}`) => [
  { type: "tool_use", tool_name, input, id, timestamp: WRITTEN, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: WRITTEN },
];
const user = (text: string, author?: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: WRITTEN, ...(author ? { author_session_id: author } : {}) });

const IOS_CHAT = [
  user("build the ipa and upload it"),
  ...tool(SEND, { kind: "blocker", verdict: "Bundle checksum mismatch, stopped", text: "The decoded bundle is 10728 bytes but its sha256 is wrong." }),
  user("here is a fresh bundle", "pc-chat"),
  ...tool(SEND, { kind: "blocker", verdict: "Commits pulled, build blocked by hook", text: "A hook blocks every flutter command from Bash." }),
  ...tool(SEND, { kind: "do_this", verdict: "Allow flutter in the hook", text: "Add flutter to the allowed commands." }),
  ...tool(SEND, { kind: "blocker", verdict: "ipa build failed, nothing uploaded", text: "`flutter build ipa` fails at archive." }),
];

async function openChat(page: Page, events: unknown[] = IOS_CHAT, subCards: unknown[] = [], olderPages = false, recap?: unknown): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events, oldest_seq: olderPages ? 5 : 0, newest_seq: events.length + (olderPages ? 5 : 0), has_more: olderPages },
      list_subchat_cards: subCards,
      // The history prefix: no older events, so the cards above the loaded page are all it adds.
      load_dashboard_digest: { events: [], continues_from: null },
    },
  });
  await installFeedMarks(page, { recap });
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
}

const feed = (page: Page) => page.locator("#session-pane .cdash .cdash-feed");
const verdicts = (page: Page) => feed(page).locator(".fd-row:not(.is-off) .fd-verdict");

test.describe("chat dashboard Feed blockers", () => {
  test("keeps only the blocker that still stands, says when it was written, and dismisses rows on request", async ({ page }) => {
    await openChat(page);
    const f = feed(page);
    // The two older blockers were replaced by the newest one; the to-do stays.
    await expect(verdicts(page)).toHaveText(["ipa build failed, nothing uploaded", "Allow flutter in the hook"]);
    await expect(f.locator(".fd-row").first()).toHaveAttribute("data-tone", "danger");
    await expect(f.locator(".fd-row").nth(1)).toHaveAttribute("data-tone", "warning");

    // Each row says when it was written, with the full date in its title.
    const at = f.locator(".fd-row").first().locator(".fd-at");
    const stamp = await page.evaluate((s) => new Date(s * 1000).toLocaleString(), WRITTEN);
    await expect(at).not.toBeEmpty();
    await expect(at).toHaveAttribute("title", stamp);

    // The two older blockers came in the same turn (the fresh bundle was relayed, not Joe's), so
    // they fold into the newest one and nothing stale is left to dismiss.
    await expect(f.locator(".fd-row").first().locator(".fd-earlier")).toHaveText("+2 earlier from this turn");
    await expect(f.locator(".fd-eye")).toHaveCount(0);

    // The x shows on hover and takes the row off the list.
    const first = f.locator(".fd-row").first();
    const x = first.locator(".fd-x");
    await page.mouse.move(5, 5);
    await expect(x).toHaveCSS("opacity", "0");
    await first.hover();
    await expect(x).toHaveCSS("opacity", "1");
    await capture(f, "feed-blocker-hover");
    await x.click();
    await expect(verdicts(page)).toHaveText(["Allow flutter in the hook"]);
    expect((await invokeCalls(page)).some((c) => c.cmd === "feed_mark" && (c.args as { state?: string }).state === "dismissed")).toBe(true);
    await f.locator(".fd-row").first().hover();
    await f.locator(".fd-row .fd-x").click();
    await expect(f.locator(".fd-row:not(.is-off)")).toHaveCount(0);
  });

  test("Recap & dismiss is always on the header and swaps the rows for merged cards in the Feed", async ({ page }) => {
    await openChat(page, IOS_CHAT, [], false, {
      read: [{ title: "The build still fails", line: "Archive stops at the same step, and the hook blocks flutter.", urgent: true, keys: ["*"] }],
      settled: [],
    });
    const f = feed(page);
    await expect(f.locator(".fd-row")).toHaveCount(2);
    const all = f.locator(".fd-all");
    await page.mouse.move(5, 5);
    await expect(all).toHaveCSS("opacity", "1");
    await expect(all).toHaveText("Recap & dismiss");
    await all.click();
    await expect(verdicts(page)).toHaveText(["The build still fails"]);
    await expect(page.locator("#modal-host .fd-recap")).toHaveCount(0);
    const card = f.locator(".fd-row:not(.is-off)").first();
    await expect(card).toHaveAttribute("data-kind", "recap");
    await expect(card).toHaveAttribute("data-tone", "danger");
    await animationsDone(f);
    await capture(f, "feed-recap-card");

    // The messages behind it open from the closed card.
    const fold = card.locator(".fd-ctx-t");
    await expect(fold).toBeVisible();
    await fold.click();
    // Oldest first, the two folded into the newest blocker included.
    await expect(card.locator(".fd-o-v")).toHaveText(["Bundle checksum mismatch, stopped", "Commits pulled, build blocked by hook", "Allow flutter in the hook", "ipa build failed, nothing uploaded"]);
    await animationsDone(f);
    await capture(f, "feed-recap-card-open");

    // The two rows it replaced are not listed again behind the eye, and the card dismisses alone.
    await expect(f.locator(".fd-eye")).toHaveCount(0);
    await card.hover();
    await card.locator(".fd-x").click();
    await page.mouse.move(5, 5);
    await expect(f.locator(".fd-row")).toHaveCount(0);
    await f.locator(".fd-eye").click();
    await expect(f.locator(".fd-row.is-off .fd-reason")).toHaveText(["Dismissed"]);
  });

  test("on a phone width the recap card fits, with its buttons big enough to tap", async ({ page }) => {
    await openChat(page, IOS_CHAT, [], false, {
      read: [{ title: "The build still fails", line: "Archive stops at the same step. See https://ci.example.com/builds/a-very-long-run-name-that-does-not-fit-on-one-line", urgent: false, keys: ["*"] }],
      settled: [],
    });
    await page.setViewportSize({ width: 390, height: 800 });
    const f = feed(page);
    await f.locator(".fd-all").click();
    await expect(verdicts(page)).toHaveText(["The build still fails"]);
    await animationsDone(f);
    const card = f.locator(".fd-row:not(.is-off)").first();
    await card.locator(".fd-ctx-t").click();
    await animationsDone(f);
    expect(await f.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await capture(f, "feed-recap-card-phone");
  });

  // Joe, 2026-11-16: a red BLOCKED "Merged - Its commits are now in master." sat in
  // Waiting on you ("what am I meant to do here, why did this even get shown to me").
  // A success is nothing anyone waits on, and a blocker the daemon took down stays down.
  test("a sub's success card and a retracted blocker never sit in the Feed, a real blocker does", async ({ page }) => {
    const T = WRITTEN * 1000;
    const subBlocker = (id: string, ts: number, over: Record<string, unknown>) => ({
      id, ts, parent_id: SESSION.session_id, kind: "blocker", sub_id: `sub-${id}`, sub_name: `Sub ${id}`, round: null,
      verdict: "Blocked", tone: "bad", text: "needs a decision", points: [], done: [], not_done: [], waiting_on: [], your_move: [],
      facts: null, sum: null, set_key: null, ...over,
    });
    const cards = [
      subBlocker("old", T, { verdict: "Merged", tone: "good", text: "Its commits are now in master." }),
      subBlocker("gone", T + 1000, { verdict: "Not merged", text: "Nothing was merged.", retracted: true }),
      subBlocker("real", T + 2000, { verdict: "Merge conflict", text: "Its commits conflict with master." }),
    ];
    await openChat(page, [user("merge the subs")], cards);
    await expect(verdicts(page)).toHaveText(["Merge conflict"]);
    // Nothing else sits behind the eye either: the success and the retraction are no rows at all.
    await expect(feed(page).locator(".fd-eye")).toHaveCount(0);
    await capture(feed(page), "feed-no-success-card");
  });

  // Joe, 2026-12-04: "theres a big indentation for the time" - hidden Reply and x kept their space.
  test("the time sits at the row's right edge, and Reply and x take its place on hover or keyboard focus", async ({ page }) => {
    await openChat(page);
    const row = feed(page).locator(".fd-row").first();
    const at = row.locator(".fd-at");
    const gap = () => row.evaluate((el) => el.getBoundingClientRect().right - el.querySelector(".fd-at")!.getBoundingClientRect().right);
    await page.mouse.move(5, 5);
    // The row's own right padding and border, nothing more.
    await expect.poll(gap).toBeLessThanOrEqual(12);
    await expect(at).toHaveCSS("opacity", "1");
    // The rows' entrance moves them: measure once it ended.
    await feed(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    const box = await row.boundingBox();

    await row.hover({ position: { x: 100, y: 12 } });
    await expect(at).toHaveCSS("opacity", "0");
    await expect(row.locator(".fd-reply")).toHaveCSS("opacity", "1");
    await expect(row.locator(".fd-x")).toHaveCSS("opacity", "1");
    // Nothing moves, and x lands where the time ended.
    expect(await row.boundingBox()).toEqual(box);
    const end = await row.evaluate((el) => el.querySelector(".fd-x")!.getBoundingClientRect().right - el.querySelector(".fd-at")!.getBoundingClientRect().right);
    expect(Math.abs(end)).toBeLessThanOrEqual(1);
    await capture(feed(page), "feed-row-buttons-hover");

    // A click leaves the row focused: the time comes back once the pointer leaves.
    await row.click({ position: { x: 100, y: 12 } });
    await page.mouse.move(5, 5);
    await expect(at).toHaveCSS("opacity", "1");
    await expect(row.locator(".fd-x")).toHaveCSS("opacity", "0");
    await capture(feed(page), "feed-row-buttons-rest");
    // The keyboard gets the buttons too.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(row).toBeFocused();
    await expect(row.locator(".fd-x")).toHaveCSS("opacity", "1");
    await expect(at).toHaveCSS("opacity", "0");
  });

  // Joe, 2026-12-04: a long-running listener's message turned "Resolved" two minutes
  // later and sat behind the eye before he saw it ("a subchat wrote me a msg, but i
  // didnt see it").
  test("a resolved sub message stays listed, dimmed and labelled Resolved, until it is dismissed, older pages included", async ({ page }) => {
    const T = WRITTEN * 1000;
    const from = (id: string, ts: number, verdict: string, text: string, kind = "blocker") => ({
      id, ts, parent_id: SESSION.session_id, kind, sub_id: "sub-listener", sub_name: "Claude listener", round: null,
      verdict, tone: "neutral", text, points: [], done: [], not_done: [], waiting_on: [], your_move: [],
      facts: null, sum: null, set_key: null,
    });
    const cards = [
      // Older than the loaded history page: it reaches the Feed through the history prefix.
      from("old", T - 3_600_000, "Site needs a push gate", "The tag-back change is done. Two commits are unpushed."),
      from("ask", T + 1000, "A player asks about a 4th wish", "They asked in game whether a 4th wish was ever talked about."),
      from("idea", T + 2000, "The 4th wish idea, for you", "A 4th wish leading to a new dimension, unlocked with something from the bosses."),
    ];
    await openChat(page, [user("listen for the players")], cards, true);

    const f = feed(page);
    // Newest first. The newest card stands (a sub the list does not hold says nothing); each of
    // the sub's earlier ones was replaced by a later one.
    await expect(verdicts(page)).toHaveText(["The 4th wish idea, for you", "A player asks about a 4th wish", "Site needs a push gate"]);
    const rows = f.locator(".fd-row");
    await expect(rows.nth(0)).toHaveAttribute("data-tone", "danger");
    await expect(f.locator(".fd-eye")).toHaveCount(0);
    await page.mouse.move(5, 5);
    await expect(rows.nth(0)).toHaveCSS("opacity", "1");
    for (const i of [1, 2]) {
      await expect(rows.nth(i)).toHaveAttribute("data-tone", "border");
      // Only "Resolved": no other mark sits beside it (Joe, 2026-12-04).
      await expect(rows.nth(i).locator(".fd-top > span:not(.fd-verdict):not(.fd-meta)")).toHaveText(["Resolved"]);
      await expect(rows.nth(i)).toHaveCSS("opacity", "0.45");
    }
    // The row from the history prefix enters after the others: let its entrance end before the shot.
    await f.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await capture(f, "feed-resolved-dimmed-v2");

    // Full strength while pointed at.
    await rows.nth(1).hover();
    await expect(rows.nth(1)).toHaveCSS("opacity", "1");
    await expect(rows.nth(1).locator(".fd-reply")).toHaveCSS("opacity", "1");
    await rows.nth(1).locator(".fd-x").click();
    await expect(verdicts(page)).toHaveText(["The 4th wish idea, for you", "Site needs a push gate"]);
    await f.locator(".fd-all").click();
    await expect(f.locator(".fd-row")).toHaveCount(0);
    await f.locator(".fd-eye").click();
    // The one dismissed by hand, and the recap's card that holds the other two.
    await expect(f.locator(".fd-row.is-off .fd-reason")).toHaveText(["Dealt with", "Dismissed"]);
    await expect(f.locator(".fd-row.is-resolved")).toHaveCount(0);
  });
});
// Reviewed 2026-11-30 against the Feed's context change (a sub row's Joe message, Joe-only fold, list markers): this spec's contract is unchanged.
