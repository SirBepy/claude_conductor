// Reviewed 2026-12-08 (Recap & dismiss puts its merged cards into the Feed, no pop-up): the stagger test still ends on the empty note and a new one checks the card opens, passing.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (a failed Feed read no longer delays the next chat, and the card's own Done and brief reads are background ones): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the Feed's time sits at the row's right edge, Reply and x take its place on hover): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed, dimmed and labelled Resolved only): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// asserts: src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-motion.ts, src/views/sessions/chat-dashboard/feed-card.css, src/views/sessions/chat-dashboard/feed-html.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, installFeedMarks, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// A dismiss in a real engine: the row swipes out from where it stands, no other row is moved or
// replayed, and the rows below and the card's height travel there instead of jumping.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const SEND = "mcp__cc_conductor__send_message";
const DAY = 86_400_000;

const send = (id: string, kind: string, verdict: string, at: number) => [
  { type: "tool_use", tool_name: SEND, input: { kind, verdict, text: "Each project keeps its own board id.", ...(kind === "report" ? { tone: "good" } : {}) }, id, timestamp: at, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: at },
];

function history(): unknown[] {
  const now = Date.now();
  return [
    { type: "user_message", content: [{ type: "text", text: "go" }], timestamp: now - DAY },
    // Four tones: sends of one turn in one tone would fold into one row.
    ...send("old", "report", "Yesterday's report", now - DAY),
    ...send("c", "answer", "Third row", now - 3000),
    ...send("b", "do_this", "Second row", now - 2000),
    ...send("a", "blocker", "Top row", now - 1000),
  ];
}

async function openChat(page: Page, width = 1280, recap?: unknown): Promise<void> {
  const events = history();
  await page.setViewportSize({ width, height: 860 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events, oldest_seq: 0, newest_seq: events.length, has_more: false },
    },
  });
  await installFeedMarks(page, { recap });
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
  await expect(page.locator(".cdash-feed .fd-row")).toHaveCount(4);
  // The first draw's staggered entrance is over once no item carries its class.
  await expect(page.locator(".cdash-feed .fd-item.is-new")).toHaveCount(0);
}

/** Holds exiting items in the DOM and stops every animation at `ms`, so a frame can be read and shot. */
async function freezeAt(page: Page, act: string, ms: number) {
  return page.evaluate(async ({ act, ms }) => {
    const list = document.querySelector<HTMLElement>(".cdash-feed .fd-list")!;
    const card = list.closest<HTMLElement>(".cdash-feed")!;
    const w = window as unknown as { __hold?: boolean; __remove?: () => void };
    if (!w.__remove) {
      const remove = Element.prototype.remove;
      w.__remove = remove;
      Element.prototype.remove = function (this: Element) {
        if (w.__hold && this.classList.contains("fd-item")) return;
        remove.call(this);
      };
    }
    w.__hold = true;
    const name = (n: Node) => (n as HTMLElement).dataset?.fdItem ?? "";
    const moved: string[] = [];
    const obs = new MutationObserver((recs) => recs.forEach((r) => r.removedNodes.forEach((n) => moved.push(name(n)))));
    obs.observe(list, { childList: true });
    const heightBefore = card.getBoundingClientRect().height;
    if (act === "undo") document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    else list.closest(".cdash-feed")!.querySelector<HTMLElement>(act)!.click();
    // Recap & dismiss starts the exit only once its recap is in.
    const until = Date.now() + 3000;
    while (act === ".fd-all" && !list.querySelector(".is-leaving") && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    for (const a of list.getAnimations({ subtree: true })) {
      a.pause();
      a.currentTime = ms;
    }
    const items = [...list.children].map((el) => {
      const row = el.firstElementChild!;
      return {
        key: name(el),
        height: el.getBoundingClientRect().height,
        top: el.getBoundingClientRect().top,
        x: new DOMMatrix(getComputedStyle(row).transform === "none" ? undefined : getComputedStyle(row).transform).m41,
        opacity: Number(getComputedStyle(el).opacity),
        replays: el.getAnimations().filter((a) => (a as CSSAnimation).animationName === "fd-in").length,
      };
    });
    obs.disconnect();
    return { items, moved, heightBefore, heightNow: card.getBoundingClientRect().height };
  }, { act, ms });
}

const release = (page: Page) => page.evaluate(() => {
  (window as unknown as { __hold?: boolean }).__hold = false;
  const list = document.querySelector(".cdash-feed .fd-list")!;
  list.getAnimations({ subtree: true }).forEach((a) => a.finish());
  list.querySelectorAll(":scope > .is-leaving").forEach((el) => el.remove());
});

for (const width of [1280, 390]) {
  test(`a dismissed row swipes out in place while the rest close up (${width}px)`, async ({ page }) => {
    await openChat(page, width);
    const feed = page.locator("#session-pane .cdash-feed");
    await capture(feed, `feed-motion-${width}-0-before`);
    const early = await freezeAt(page, '[data-fd-key="b"] .fd-x', 110);
    await capture(feed, `feed-motion-${width}-1-swipe`);
    expect(early.items.map((i) => i.key)).toEqual(["day:Today", "a", "b", "c", "day:Yesterday", "old"]);
    expect(early.moved).toEqual([]);
    for (const i of early.items.filter((i) => i.key !== "b")) {
      expect(i.replays).toBe(0);
      expect(i.opacity).toBe(1);
    }
    expect(early.items.find((i) => i.key === "b")!.x).toBeGreaterThan(50);
    // Part way closed: the card is between its old height and its new one.
    expect(early.heightNow).toBeLessThan(early.heightBefore);
    await page.evaluate(() => document.querySelector(".cdash-feed .fd-list")!.getAnimations({ subtree: true }).forEach((a) => { a.currentTime = 200; }));
    await capture(feed, `feed-motion-${width}-2-closing`);
    const later = await feed.evaluate((el) => el.getBoundingClientRect().height);
    expect(later).toBeLessThan(early.heightNow);
    await release(page);
    await expect(feed.locator(".fd-row")).toHaveCount(3);
    await capture(feed, `feed-motion-${width}-3-after`);
    // The end of the exit is where the removal lands: nothing jumps by a gap.
    const settled = await feed.evaluate((el) => el.getBoundingClientRect().height);
    expect(settled).toBeLessThan(later);

    const back = await freezeAt(page, "undo", 120);
    await capture(feed, `feed-motion-${width}-4-undo`);
    expect(back.items.map((i) => i.key)).toEqual(["day:Today", "a", "b", "c", "day:Yesterday", "old"]);
    expect(back.moved).toEqual([]);
    expect(back.items.find((i) => i.key === "b")!.x).toBeGreaterThan(0);
    await release(page);
  });
}

test("the card does not jump when the exit's last frame gives way to the removal", async ({ page }) => {
  await openChat(page);
  const feed = page.locator("#session-pane .cdash-feed");
  for (const key of ["b", "old"]) {
    await freezeAt(page, `[data-fd-key="${key}"] .fd-x`, 5000);
    const held = await feed.evaluate((el) => el.getBoundingClientRect().height);
    await release(page);
    const gone = await feed.evaluate((el) => el.getBoundingClientRect().height);
    expect(Math.abs(gone - held)).toBeLessThan(1.5);
  }
});

test("Recap & dismiss lets the rows go in a stagger and the empty note opens as they close", async ({ page }) => {
  await openChat(page);
  const feed = page.locator("#session-pane .cdash-feed");
  const mid = await freezeAt(page, ".fd-all", 150);
  await capture(feed, "feed-motion-all-1-mid");
  const x = (k: string) => mid.items.find((i) => i.key === k)!.x;
  expect(x("a")).toBeGreaterThan(x("b"));
  expect(x("b")).toBeGreaterThan(x("c"));
  expect(mid.moved).toEqual([]);
  await release(page);
  await expect(feed.locator(".fd-row")).toHaveCount(0);
  await expect(feed.locator(".fd-empty")).toBeVisible();
  await capture(feed, "feed-motion-all-2-after");
});

test("the merged card opens its height while the recapped rows leave", async ({ page }) => {
  await openChat(page, 1280, { read: [{ title: "Four things in one", line: "Each project keeps its own board id.", urgent: false, keys: ["*"] }], settled: [] });
  const feed = page.locator("#session-pane .cdash-feed");
  const mid = await freezeAt(page, ".fd-all", 200);
  await capture(feed, "feed-motion-recap-1-mid");
  const card = mid.items.find((i) => i.key.startsWith("recap:"))!;
  expect(card.height).toBeGreaterThan(0);
  await release(page);
  await expect(feed.locator(".fd-row")).toHaveCount(1);
  await expect.poll(() => feed.locator(".fd-item").evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(card.height);
  await capture(feed, "feed-motion-recap-2-after");
});

test("reduced motion fades the row and moves nothing sideways", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openChat(page);
  const mid = await freezeAt(page, '[data-fd-key="b"] .fd-x', 100);
  const b = mid.items.find((i) => i.key === "b")!;
  expect(b.x).toBe(0);
  expect(b.opacity).toBeLessThan(1);
  expect(mid.heightNow).toBeCloseTo(mid.heightBefore, 0);
  await release(page);
});
