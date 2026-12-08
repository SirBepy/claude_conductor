// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the Backlog is switched off, shared/backlog-switch.ts): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-07 (a question card that focuses its own option as it renders no longer pulls the pages onto Chat): the question test below is the proof, it failed without the fix.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view): its transcript scroller joined the page-swipe check below; the rest is unchanged and passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// asserts: src/views/sessions/chat-dashboard/phone-pages.ts, src/views/sessions/chat-dashboard/phone-pages.css, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/more-sheet/more-sheet.ts, src/views/sessions/fab-dial.ts, src/views/sessions/session-header.ts
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
// asserts: src/views/sessions/chat-dashboard/picks-card.ts, src/views/sessions/chat-dashboard/test-progress-card.ts
// asserts: src/views/sessions/chat-heads.css
import { test, expect, type Page } from "@playwright/test";
import { capture, mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// A main chat on the phone (docs/design/phone-dashboard/): a header that is the
// name and the menu, three swipe pages under tabs, and one message box under all
// of them, with a collapsed question bar standing on it.

const MAIN = sessionInstance({ session_id: "main", name: "Conductor", pid: 201, cwd: "C:/Projects/conductor", project_id: "p-cc" });
const PLAIN = sessionInstance({ session_id: "plain", name: "Fix the footer", pid: 202, cwd: "C:/Projects/conductor", project_id: "p-cc" });
const SUB = sessionInstance({ session_id: "sub-1", name: "Footer sub", pid: 203, cwd: "C:/Projects/conductor", project_id: "p-cc", subchat_of: "main", busy: true });
const SESSIONS = [MAIN, PLAIN, SUB];

let n = 0;
const tool = (tool_name: string, input: Record<string, unknown>, id = `t${++n}`) => [
  { type: "tool_use", tool_name, input, id, timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];
const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0 });
const SEND = "mcp__cc_conductor__send_message";
const HISTORY = [
  user("can the phone show the dashboard?"),
  ...tool(SEND, { kind: "answer", verdict: "Yes", tone: "good", text: "As three swipe pages." }),
  user("do it, and tell me what you need"),
  ...tool("mcp__cc_conductor__write_plan", { steps: [{ text: "Build the pages", status: "active" }, { text: "Check on a phone", status: "pending" }] }),
  ...tool(SEND, { kind: "blocker", verdict: "Needs a pairing code", tone: "bad", text: "The test phone is not paired yet." }),
];

const INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: SESSIONS, get_active_sessions: SESSIONS,
  list_subchats_on: ["main"],
  list_session_characters: {},
  get_project_icon: null,
  get_project_tech: null,
  load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
};

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

async function open(page: Page, id: string, extra: Record<string, unknown> = {}): Promise<void> {
  await mountViewPhone(page, { view: "sessions", invoke: { ...INVOKE, ...extra } });
  await page.locator(`#sessions-list li[data-session-id="${id}"]`).first().tap();
  await page.locator("#session-pane .session-composer").waitFor();
}

const pane = (page: Page) => page.locator("#session-pane");
const tab = (page: Page, i: number) => pane(page).locator(`.cdp-tab[data-page="${i}"]`);
const scrolledTo = (page: Page) => pane(page).locator(".cdp-scroller").evaluate((el) => Math.round((el.scrollLeft / el.clientWidth) * 100) / 100);

// Listed as pending by the daemon, as a real open question is: a card the list
// does not hold is cleared by the next poll.
const PENDING = [{
  id: "q1", event: "question-requested", durable: false,
  payload: { id: "q1", session_id: "main", questions: [{ question: "Which phone should the pass run on?", options: [{ label: "Redmi" }, { label: "Z Flip4" }] }] },
}];

test.describe("view-harness / the phone's main chat dashboard", () => {
  test("opens on Needs you, with the Feed there, the plan on Progress and the transcript on Chat", async ({ page }) => {
    await open(page, "main");
    await expect(tab(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(pane(page).locator(".cdash-left .fd-row")).toHaveCount(2);
    await expect.poll(() => scrolledTo(page)).toBe(1);
    await expect(pane(page).locator(".cdash-left .fd-row").first()).toBeInViewport();
    // Only the blocker waits on Joe; the answer does not count. One sub works.
    await expect(tab(page, 1).locator(".cdp-count")).toHaveText("1");
    await expect(tab(page, 2).locator(".cdp-count")).toHaveText("1");
    await capture(page, "phone-dashboard-needs-you");

    await tab(page, 2).tap();
    await expect.poll(() => scrolledTo(page)).toBe(2);
    await expect(pane(page).locator(".cdash-right .cdash-plan")).toBeInViewport();
    await capture(page, "phone-dashboard-progress");

    // The message box is under every page, and sending from one stays on it.
    const box = pane(page).locator(".session-composer textarea");
    await expect(box).toBeInViewport();
    await box.fill("go ahead");
    await pane(page).locator(".session-composer .composer-send").first().tap();
    await expect(pane(page).locator(".cdp-chat .session-messages")).toContainText("go ahead");
    await page.waitForTimeout(500); // long enough for a smooth page scroll to have moved
    await expect.poll(() => scrolledTo(page)).toBe(2);

    await tab(page, 0).tap();
    await expect.poll(() => scrolledTo(page)).toBe(0);
    await expect(pane(page).locator(".cdp-chat .session-messages")).toBeInViewport();
    await expect(box).toBeInViewport();
    // No floating button: the sheet behind the header's menu holds the panels.
    await expect(pane(page).locator(".fab-dial-fab")).toHaveCount(0);
    await capture(page, "phone-dashboard-chat");
  });

  test("the open chat's head in the header wears no ring until a finger is on it", async ({ page }) => {
    await open(page, "main");
    const head = page.locator('.chat-heads-list[data-fan="closed"] > .chat-head.active');
    const shadow = () => head.evaluate((el) => getComputedStyle(el).boxShadow);
    await expect.poll(shadow).toBe("none");
    await capture(page, "phone-head-at-rest");
    const box = (await head.boundingBox())!;
    // A held mouse button stands in for the finger: headless Chromium gives an injected touch no :active.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // The 4px spread is the ring itself.
    await expect.poll(shadow).toContain("0px 0px 0px 4px");
    await capture(page, "phone-head-pressed");
  });

  test("Back closes the chat's menu and leaves the chat open", async ({ page }) => {
    await open(page, "main");
    await page.locator("#viewMoreBtn").tap();
    await expect(page.locator('.msheet[data-state="open"]')).toBeVisible();
    await page.evaluate(() => (window as unknown as { __ccHandleBack: () => boolean }).__ccHandleBack());
    await expect(page.locator(".msheet")).toHaveCount(0);
    await expect(pane(page).locator(".session-composer")).toHaveCount(1);
    await expect(page.locator(".view-sessions")).toHaveAttribute("data-mobile-pane", "chat");
  });

  test("a swipe's scroll position moves the selected tab", async ({ page }) => {
    await open(page, "main");
    await expect.poll(() => scrolledTo(page)).toBe(1);
    await pane(page).locator(".cdp-scroller").evaluate((el) => { el.scrollLeft = el.clientWidth * 2; });
    await expect(tab(page, 2)).toHaveAttribute("aria-selected", "true");
  });

  test("a finger swipe that starts on the transcript turns the page, and no scroller inside a page swallows it", async ({ page }) => {
    await open(page, "main");
    await tab(page, 0).tap();
    await expect.poll(() => scrolledTo(page)).toBe(0);
    const box = (await pane(page).locator(".cdp-chat .session-messages").boundingBox())!;
    // Real touch events: setting scrollLeft skips the overscroll chaining a finger goes
    // through, and CDP's synthesizeScrollGesture scrolls nothing in this headless page.
    const cdp = await page.context().newCDPSession(page);
    const from = Math.round(box.x + box.width * 0.85);
    const y = Math.round(box.y + box.height / 2);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
    for (let i = 1; i <= 12; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from - Math.round(i * box.width * 0.058), y }] });
      await page.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => scrolledTo(page)).toBe(1);
    // The card lists that scroll on their own, which a seeded chat does not always draw.
    const chained = await pane(page).locator(".cdp-dash .cdp-col .cdash-col").first().evaluate((col) =>
      ["cdash-llist", "pf-msgs"].map((name) => {
        const list = col.appendChild(document.createElement("div"));
        list.className = name;
        const x = getComputedStyle(list).overscrollBehaviorX;
        list.remove();
        return x;
      }));
    expect(chained).toEqual(["auto", "auto"]);
  });

  test("the header is the project's name and the menu, whose sheet holds history", async ({ page }) => {
    await open(page, "main");
    const header = pane(page).locator(".session-header");
    await expect(header.locator(".meta-proj")).toHaveText("conductor");
    await expect(header.locator(".meta-cfg")).toBeHidden();
    await expect(header.locator(".session-header-avatar-wrap")).toBeHidden();
    await expect(header.locator(".sub-count-btn")).toBeHidden();
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(58);
    const more = header.locator("#viewMoreBtn");
    const box = (await more.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(pane(page).locator(".session-statusbar")).toBeHidden();

    await more.tap();
    await page.locator('.msheet [data-tile="history"]').tap();
    await expect(page.locator(".msheet")).toHaveCount(0);
    await expect(page.getByRole("dialog").first()).toBeVisible();
    await page.waitForTimeout(600); // the dialog's own fade-in, for the picture
    await capture(page, "phone-dashboard-history");
  });

  test("a question opens full screen from any page, and closed it is a bar on every page", async ({ page }) => {
    await open(page, "main", { list_pending_prompts: PENDING });
    await expect.poll(() => scrolledTo(page)).toBe(1);
    const card = page.locator("#prompt-card-host .prompt-card");
    await expect(card).toBeVisible();
    const full = (await card.boundingBox())!;
    const area = (await pane(page).boundingBox())!;
    expect(full.height).toBeGreaterThanOrEqual(area.height - 2);
    expect(Math.round(full.x)).toBe(Math.round(area.x));
    await capture(page, "phone-dashboard-question-card");

    await page.locator('#prompt-card-host [data-act="minimize"]').tap();
    const bar = page.locator("#prompt-card-host .prompt-collapsed");
    await expect(bar).toBeInViewport();
    const composer = pane(page).locator(".session-composer");
    // How far the bar stands above the message box under the pages; below zero would cover it.
    const gap = async () => {
      const b = (await bar.boundingBox())!;
      return Math.round((await composer.boundingBox())!.y - (b.y + b.height));
    };
    await expect.poll(gap).toBeGreaterThanOrEqual(-1);
    await expect.poll(gap).toBeLessThanOrEqual(10);
    await capture(page, "phone-dashboard-question-bar");

    await tab(page, 2).tap();
    await expect.poll(() => scrolledTo(page)).toBe(2);
    await expect(bar).toBeInViewport();
    await expect.poll(gap).toBeLessThanOrEqual(10);

    await tab(page, 0).tap();
    await expect.poll(() => scrolledTo(page)).toBe(0);
    await expect(bar).toBeInViewport();
    await expect.poll(gap).toBeGreaterThanOrEqual(-1);
    await expect.poll(gap).toBeLessThanOrEqual(10);
    await capture(page, "phone-dashboard-question-bar-chat");

    await tab(page, 1).tap();
    await bar.tap();
    await expect(page.locator("#prompt-card-host .prompt-card")).toBeVisible();
  });

  test("Autopilot picks join Needs you and its count, and a test run draws on Progress", async ({ page }) => {
    const picks = [{
      id: "P1", date: "2026-12-04T01:00:00+01:00", who: "Footer", sub: "sub-1",
      question: "Which header colour?", options: ["Teal", "Navy"], pick: "Teal",
      reason: "It matches the logo.", landed: "src/header.css", status: "unreviewed", instead: null, corrected_note: null,
    }];
    await open(page, "main", { picks_state: { owner: "main", picks } });
    await expect(pane(page).locator(".cdash-left .cdash-picks .pk-item")).toHaveCount(1);
    // The blocker and the unreviewed pick.
    await expect(tab(page, 1).locator(".cdp-count")).toHaveText("2");
    // The phone hears a run off its global stream. The harness closes that socket,
    // so this takes over from the next redial and pushes the daemon's own frame.
    const frame = JSON.stringify({ method: "test_progress", params: {
      session_id: "main",
      runs: [{ runner: "vitest", passed: 40, failed: 0, total: 100, failing: [], failing_more: 0, state: "running", at_ms: 1 }],
    } });
    await page.routeWebSocket(/\/api\/global\/stream/, (ws) => { ws.send(frame); });
    await tab(page, 2).tap();
    await expect.poll(() => scrolledTo(page)).toBe(2);
    const row = pane(page).locator('.cdash-right .cdash-tests .tp-run[data-tp="vitest"]');
    await expect(row.locator(".tp-pass")).toHaveText("40 passed", { timeout: 15_000 });
    await expect(row).toBeInViewport();
    await capture(page, "phone-dashboard-progress-tests");
    await tab(page, 1).tap();
    await pane(page).locator(".cdash-picks").scrollIntoViewIfNeeded();
    await expect(pane(page).locator(".cdash-picks .pk-item")).toBeInViewport();
    await capture(page, "phone-dashboard-picks");
  });

  test("a chat that is not a main chat keeps Messages and its header", async ({ page }) => {
    await open(page, "plain");
    await expect(pane(page).locator(".cdp-tabs")).toHaveCount(0);
    await expect(pane(page).locator(".session-messages")).toBeVisible();
  });
});
