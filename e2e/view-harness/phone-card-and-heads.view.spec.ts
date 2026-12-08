// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (the phone's lone head in the header wears no ring at rest, and Back closes the chat's menu): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (a hidden sub's background flush now asks the PC what it already sent before sending): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// asserts: src/views/sessions/chat-dashboard/phone-strip.ts, src/views/sessions/chat-dashboard/phone-strip.css, src/views/sessions/chat-dashboard/chat-view-pref.ts, src/views/sessions/chat-heads.ts, src/views/sessions/chat-heads.css, src/views/sessions/chat-heads-drag.ts, src/views/sessions/sessions-dom-wiring.ts, src/views/sessions/sidebar.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The phone's main chat, steps 4 and 5 (docs/design/phone-dashboard/): the
// latest-message card on the two column pages, and a head stack folded down to
// the open chat's head.

const chat = (id: string, name: string, pid: number, extra: Record<string, unknown> = {}) =>
  sessionInstance({ session_id: id, name, pid, cwd: "C:/Projects/conductor", project_id: "p-cc", awaiting: "done", ...extra });
const SESSIONS = [chat("main", "Conductor", 201), chat("b", "Fix the footer", 202), chat("c", "Release notes", 203)];

const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 1_764_800_000_000 });
const LONG = "do it, and tell me what you need from me before the pass starts: which phone to use, whether the Wi-Fi can go off for the test, and who reads the pairing code back to you afterwards";
const blocker = [
  { type: "tool_use", tool_name: "mcp__cc_conductor__send_message", input: { kind: "blocker", verdict: "Needs a pairing code", tone: "bad", text: "The test phone is not paired yet." }, id: "t1", timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: "t1", output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];
const HISTORY = [user("can the phone show the dashboard?"), user(LONG), ...blocker];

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

const pane = (page: Page) => page.locator("#session-pane");
const strip = (page: Page, i = 1) => pane(page).locator(`.cdp-col[data-page="${i}"] .cdash-strip`);
const head = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]:not(.row-exiting)`);
const heads = (page: Page) => page.locator("#sessions-list li.chat-head:not(.row-exiting)");
const fanHead = (page: Page) => page.locator("#sessions-list li[data-heads-fan]:not(.row-exiting)");
const settled = (page: Page) => expect(page.locator("#sessions-list li:is(.row-entering, .row-exiting)")).toHaveCount(0);
const back = (page: Page) => page.evaluate(() => {
  const ev = new CustomEvent("chat-heads-back", { detail: { handled: false } });
  document.dispatchEvent(ev);
  return ev.detail.handled;
});

async function open(page: Page, extra: Record<string, unknown> = {}): Promise<void> {
  await mountViewPhone(page, { view: "sessions", invoke: { ...INVOKE, ...extra } });
  await head(page, "main").first().tap();
  await pane(page).locator(".cdp-tabs").waitFor();
  await strip(page).locator(".cdash-strip-text").waitFor();
  await settled(page);
}

test.describe("view-harness / the phone's latest-message card", () => {
  test("two lines at rest, with no sender or time, and a history icon without text or count", async ({ page }) => {
    await open(page);
    const card = strip(page);
    await expect(card).toHaveAttribute("data-card", "two-line");
    await expect(card.locator(".cdash-strip-who")).toHaveCount(0);
    await expect(card.locator(".cdash-strip-time")).toBeHidden();
    const hist = card.locator(".cdash-strip-hist");
    await expect(hist).toHaveText("");
    await expect(hist.locator("i.ph-clock-counter-clockwise")).toHaveCount(1);
    const rest = (await card.boundingBox())!.height;
    expect(rest).toBeGreaterThanOrEqual(66);
    expect(rest).toBeLessThanOrEqual(82);
    // The Progress page has its own card.
    await expect(strip(page, 2).locator(".cdash-strip-text")).toContainText("do it");
    await capture(page, "phone-card-two-line");

    await card.locator(".cdash-strip-msg").tap();
    await expect(card.locator(".cdash-strip-time")).toBeVisible();
    await expect(card.locator(".cdash-strip-msg")).toHaveAttribute("aria-expanded", "true");
    await expect.poll(async () => (await card.boundingBox())!.height).toBeGreaterThan(rest + 20);
    expect(await card.locator(".cdash-strip-text").evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await capture(page, "phone-card-two-line-open");
    await card.locator(".cdash-strip-msg").tap();
    await expect(card.locator(".cdash-strip-time")).toBeHidden();
  });

  test("the icon lists the earlier messages; picking one shows it, and closing returns to the latest", async ({ page }) => {
    await open(page);
    const card = strip(page);
    const pop = card.locator(".cdash-pop");
    await expect(pop).toBeHidden();
    await card.locator(".cdash-strip-hist").tap();
    await expect(pop.locator(".cdash-pop-row")).toHaveCount(2);
    await expect(pop).toBeVisible();
    await page.waitForTimeout(350);
    await capture(page, "phone-card-history");
    await pop.locator('.cdash-pop-row[data-i="0"]').tap();
    await expect(pop).toBeHidden();
    await expect(card.locator(".cdash-strip-text")).toContainText("can the phone show");
    await expect(card.locator(".cdash-strip-time")).toBeVisible();
    // Focus never jumps to the other page's card, which would scroll the pages.
    await expect(pane(page).locator('.cdp-tab[data-page="1"]')).toHaveAttribute("aria-selected", "true");
    await card.locator(".cdash-strip-msg").tap();
    await expect(card.locator(".cdash-strip-text")).toContainText("do it");

    await card.locator(".cdash-strip-hist").tap();
    await expect(pop).toBeVisible();
    await page.touchscreen.tap(20, 700);
    await expect(pop).toBeHidden();
  });

  test("the desktop's setting turns it into one line", async ({ page }) => {
    await open(page, { get_settings: { theme: "void", phoneLatestCard: "one-line" } });
    const card = strip(page);
    await expect(card).toHaveAttribute("data-card", "one-line");
    const box = (await card.boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(56);
    const hist = (await card.locator(".cdash-strip-hist").boundingBox())!;
    const msg = (await card.locator(".cdash-strip-msg").boundingBox())!;
    expect(hist.x).toBeGreaterThanOrEqual(msg.x + msg.width);
    expect(Math.round(hist.width)).toBe(34);
    await capture(page, "phone-card-one-line");
  });
});

test.describe("view-harness / the phone's folded head stack", () => {
  const cardWidth = (page: Page) => pane(page).locator(".cdash-left > *").first().evaluate((el) => Math.round(el.getBoundingClientRect().width));

  test("only the open chat's head shows; a tap fans the others over the page without moving it", async ({ page }) => {
    await open(page);
    await expect(heads(page)).toHaveCount(1);
    await expect(fanHead(page)).toHaveAttribute("aria-expanded", "false");
    await expect(fanHead(page)).toHaveAttribute("data-session-id", "main");
    const closed = await cardWidth(page);
    await capture(page, "phone-heads-closed");

    await fanHead(page).tap();
    await expect(fanHead(page)).toHaveAttribute("aria-expanded", "true");
    await expect(head(page, "b")).toBeVisible();
    await expect(head(page, "c")).toBeVisible();
    await settled(page);
    expect(await cardWidth(page)).toBe(closed);
    console.log(`[phone-heads] card width ${closed}px closed and open`);
    await page.waitForTimeout(350);
    await capture(page, "phone-heads-fanned");

    // A tap beside the heads closes the fan and reaches nothing under it, not even the card.
    const under = (await strip(page).locator(".cdash-strip-msg").boundingBox())!;
    await page.touchscreen.tap(under.x + under.width * 0.7, under.y + under.height / 2);
    await expect(heads(page)).toHaveCount(1);
    await expect(strip(page).locator(".cdash-strip-msg")).toHaveAttribute("aria-expanded", "false");

    await fanHead(page).tap();
    await expect(head(page, "b")).toBeVisible();
    await fanHead(page).tap();
    await expect(heads(page)).toHaveCount(1);
  });

  test("tapping a fanned head opens that chat, with the fan folded onto its head", async ({ page }) => {
    await open(page);
    await fanHead(page).tap();
    await settled(page);
    await head(page, "b").tap();
    await expect(fanHead(page)).toHaveAttribute("data-session-id", "b");
    await expect(fanHead(page)).toHaveAttribute("aria-expanded", "false");
    await expect(heads(page)).toHaveCount(1);
    // The head that was folding the stack is an ordinary one again.
    await fanHead(page).tap();
    await settled(page);
    await expect(head(page, "main")).not.toHaveAttribute("data-heads-fan", "1");
    await expect(head(page, "main")).not.toHaveAttribute("aria-expanded", /.*/);
  });

  test("back closes an open fan; from a folded one it opens the list, and the next back leaves", async ({ page }) => {
    await open(page);
    await fanHead(page).tap();
    await expect(head(page, "b")).toBeVisible();
    expect(await back(page)).toBe(true);
    await expect(heads(page)).toHaveCount(1);
    expect(await back(page)).toBe(true);
    await expect(head(page, "b")).toBeVisible();
    expect(await back(page)).toBe(false);
  });

  test("a head tap that picks nothing new still folds the fan", async ({ page }) => {
    await open(page);
    await fanHead(page).tap();
    await settled(page);
    // A tap that no handler turns into a chat switch: the row has lost its id.
    await head(page, "b").evaluate((li) => li.removeAttribute("data-session-id"));
    await page.locator('#sessions-list li[data-row-key="s:b"]').tap();
    await expect(fanHead(page)).toHaveAttribute("aria-expanded", "false");
    await expect(heads(page)).toHaveCount(1);
  });

  test("a long press on a fanned head still shows its card, and one on the folding head does too", async ({ page }) => {
    await open(page);
    for (const id of ["main", "b"]) {
      if (id === "b") { await fanHead(page).tap(); await settled(page); }
      const at = (await head(page, id).boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x + at.width / 2, y: at.y + at.height / 2 }] });
      await page.waitForTimeout(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(page.locator(".cc-row-card")).toBeVisible();
      // The long press opened the card, not the chat or the fan.
      await expect(fanHead(page)).toHaveAttribute("aria-expanded", id === "b" ? "true" : "false");
      await page.touchscreen.tap(300, 700);
      await expect(page.locator(".cc-row-card")).toBeHidden();
    }
  });

  test("a long press that wanders off the folding head shows no card and opens no fan", async ({ page }) => {
    await open(page);
    const at = (await fanHead(page).boundingBox())!;
    const x = at.x + at.width / 2;
    const y = at.y + at.height / 2;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 14 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(300);
    await expect(page.locator(".cc-row-card")).toBeHidden();
    await expect(fanHead(page)).toHaveAttribute("aria-expanded", "false");
    // The next tap is an ordinary one again.
    await fanHead(page).tap();
    await expect(fanHead(page)).toHaveAttribute("aria-expanded", "true");
  });

  test("a drag among the fanned heads saves an order that keeps the folding head in its place", async ({ page }) => {
    const saved: unknown[] = [];
    await open(page, { set_chat_heads_order: null });
    page.on("request", (r) => {
      const body = r.postData();
      if (body?.includes("set_chat_heads_order")) saved.push(JSON.parse(body).params);
    });
    // Open the second chat, so the folding head's place is not the front of the stack.
    await fanHead(page).tap();
    await settled(page);
    await head(page, "b").tap();
    await expect(fanHead(page)).toHaveAttribute("data-session-id", "b");
    await fanHead(page).tap();
    await settled(page);
    await expect(fanHead(page)).toHaveAttribute("data-heads-home", "1");
    const keys = await heads(page).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.sessionId));
    const others = keys.filter((k): k is string => !!k && k !== "b");
    expect(others).toEqual(["main", "c"]);
    const want = ["c", "b", "main"];
    const from = (await head(page, others[1]!).boundingBox())!;
    const to = (await head(page, others[0]!).boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, y?: number) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: y === undefined ? [] : [{ x: from.x + from.width / 2, y }] });
    await touch("touchStart", from.y + from.height / 2);
    await page.waitForTimeout(550);
    for (let i = 1; i <= 8; i++) await touch("touchMove", from.y + from.height / 2 - ((from.y - to.y + 14) * i) / 8);
    await page.waitForTimeout(200);
    await touch("touchEnd");
    await expect.poll(() => saved.length).toBeGreaterThan(0);
    expect((saved.at(-1) as { order: string[] }).order).toEqual(want.map((id) => `s:${id}`));
    expect(await heads(page).first().getAttribute("data-session-id")).toBe("b");
  });
});
