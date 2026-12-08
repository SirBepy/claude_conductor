// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (the Feed's Dismiss all is now Recap & dismiss, which opens a recap window and then dismisses): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (a failed Feed read no longer delays the next chat, and the card's own Done and brief reads are background ones): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the Feed's time sits at the row's right edge, Reply and x take its place on hover): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed, dimmed and labelled Resolved only): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// asserts: src/views/sessions/chat-dashboard/feed-rail.ts, src/views/sessions/chat-dashboard/feed-rail.css, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-card.css, src/views/sessions/chat-dashboard/feed-html.ts, src/shared/chat/dashboard/feed-rail-model.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, installFeedMarks, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The Feed's curved left edge and its detail rail (docs/chat-dashboard-feed-spec.md, section 12) in the real
// app shell: an underlined detail link opens a 300px card left of the Feed and the dashboard slides right,
// at every desktop width down to the 720px one-column breakpoint, below which the detail unfolds in its row.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const SEND = "mcp__cc_conductor__send_message";

let n = 0;
const tool = (tool_name: string, input: Record<string, unknown>, id = `t${++n}`) => [
  { type: "tool_use", tool_name, input, id, timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];
const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0 });

const D1 = { id: "d1", label: "The 6 endpoints it hits", body_md: "- `GET /1/members/me/boards`\n- `GET /1/boards/{id}/lists`\n- `GET /1/boards/{id}/cards`\n- `GET /1/cards/{id}/actions`\n- `GET /1/cards/{id}/checklists`\n- `GET /1/tokens/{token}`" };
const D2 = { id: "d2", label: "Why webhooks stay with Joe", body_md: "A webhook is created against a callback URL, and Trello checks that URL from its own servers. The daemon is not reachable from the internet, so Joe registers it once from the Trello UI and the token never needs write scope." };
const D3 = { id: "d3", label: "The 3 missing files", body_md: "- `TauriActivity.kt`\n- `tauri.settings.gradle`\n- `google-services.json`" };

const HISTORY = [
  user("is the Trello sync read only?"),
  ...tool(SEND, {
    kind: "answer",
    verdict: "Yes, the Trello token only needs read access",
    text: "Every call the sync makes is a GET. Checked [the 6 endpoints it hits](#d:d1):\n\n1. Boards and lists come from one batched read\n2. Card comments are only read, never posted\n3. Webhooks stay with Joe, [here is why](#d:d2)",
    details: [D1, D2],
  }),
  ...tool(SEND, { kind: "report", verdict: "Fixed, tests pass", tone: "good", text: "The Feed keeps a sub's answer until Joe dismisses it.", done: ["Sub answers stay"] }),
  ...tool(SEND, {
    kind: "blocker",
    verdict: "Stuck on the Android build",
    text: "Gradle can't find TauriActivity on the fresh checkout. The bootstrap script makes [the 3 missing files](#d:d3), and it needs the NDK path Claude can't see.",
    details: [D3],
  }),
];

async function openChat(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 860 });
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
  await installFeedMarks(page, { context: { started_by: null, earlier: [], has_more: false } });
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
}

const pane = (page: Page) => page.locator("#session-pane");
const feed = (page: Page) => page.locator("#session-pane .cdash-left .cdash-feed");
const row = (page: Page, verdict: string) => feed(page).locator(".fd-row", { has: page.locator(".fd-verdict", { hasText: verdict }) });
const answer = (page: Page) => row(page, "Yes, the Trello token");
const cards = (page: Page) => page.locator("#session-pane .fd-rail .fd-dcard:not(.is-leaving)");
const link = (page: Page, id: string) => answer(page).locator(`.fd-dlink[data-d="${id}"]`);

/** The left edge of the first Feed row, once the body's slide has settled. */
async function feedLeft(page: Page): Promise<number> {
  return feed(page).evaluate((el) => el.getBoundingClientRect().left);
}

test.describe("Feed edge", () => {
  test("a row's colour is its own curved left border: 3px, rounded with the card radius, no stripe", async ({ page }) => {
    await openChat(page, 1280);
    const r = answer(page);
    const s = await r.evaluate((el) => {
      const c = getComputedStyle(el);
      return {
        w: c.borderLeftWidth, topLeft: c.borderTopLeftRadius, bottomLeft: c.borderBottomLeftRadius, topRight: c.borderTopRightRadius,
        color: c.borderLeftColor, tone: c.getPropertyValue("--fd-tone").trim(), before: getComputedStyle(el, "::before").content,
        topW: c.borderTopWidth,
      };
    });
    expect(s.w).toBe("3px");
    expect(s.topW).toBe("1px");
    expect(s.topLeft).toBe("10px");
    expect(s.bottomLeft).toBe("10px");
    expect(s.topRight).toBe("10px");
    expect(s.before === "none" || s.before === "normal").toBe(true);
    // The edge is the kind's colour: three kinds, three different edges.
    const colours = await feed(page).locator(".fd-row").evaluateAll((els) => els.map((el) => getComputedStyle(el).borderLeftColor));
    expect(new Set(colours).size).toBe(3);
    await capture(pane(page), "feed-edge-curved-1280");
  });
});

test.describe("Feed detail rail", () => {
  test("a detail link is underlined, and a click opens a 300px card left of the Feed while the dashboard slides right", async ({ page }) => {
    await openChat(page, 1700);
    await answer(page).click();
    const l = link(page, "d1");
    await expect(l).toBeVisible();
    expect(await l.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe("underline");
    const before = await feedLeft(page);
    await capture(pane(page), "feed-rail-1700-closed");
    await l.click();
    await expect(cards(page)).toHaveCount(1);
    await expect(l).toHaveClass(/is-on/);
    const card = cards(page).first();
    await expect(card.locator(".fd-dcard-t")).toContainText("The 6 endpoints it hits");
    await expect(card.locator(".fd-dcard-b li")).toHaveCount(6);
    // After the slide settles: the card is 300px wide, ends 16px before the Feed, and the Feed moved right.
    await expect.poll(async () => {
      const f = await feed(page).evaluate((el) => el.getBoundingClientRect().left);
      const c = await card.evaluate((el) => el.getBoundingClientRect());
      return { moved: f > before + 20, width: Math.round(c.width), gap: Math.round(f - c.right) };
    }).toEqual({ moved: true, width: 300, gap: 16 });
    // The card sits beside its link: its top is within a line of the link's top, never above the Feed.
    const near = await page.evaluate(({ cs, ls }) => {
      const c = (document.querySelector(cs) as HTMLElement).getBoundingClientRect();
      const k = (document.querySelector(ls) as HTMLElement).getBoundingClientRect();
      return Math.abs(c.top - (k.top - 8));
    }, { cs: "#session-pane .fd-rail .fd-dcard", ls: "#session-pane .fd-dlink[data-d='d1']" });
    expect(near).toBeLessThan(4);
    await capture(pane(page), "feed-rail-1700-open");
  });

  test("several open at once, each beside its own link, and an overlapping one is nudged down", async ({ page }) => {
    await openChat(page, 1700);
    await answer(page).click();
    await link(page, "d1").click();
    await link(page, "d2").click();
    await expect(cards(page)).toHaveCount(2);
    await expect.poll(async () => {
      const [a, b] = await cards(page).evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
      return b!.top >= a!.bottom + 7;
    }).toBe(true);
    const [a, b] = await cards(page).evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
    // d1's card (6 lines) covers d2's link line, so d2's card waits 8px under it.
    // (offsetHeight is a whole number and the rect is not, so the gap reads 8 give or take a pixel.)
    expect(Math.abs(b!.top - a!.bottom - 8)).toBeLessThan(1.5);
    await capture(pane(page), "feed-rail-1700-two-open");
    // The two links are tinted, and one card's x leaves the other.
    await expect(link(page, "d1")).toHaveClass(/is-on/);
    await expect(link(page, "d2")).toHaveClass(/is-on/);
    await cards(page).first().locator(".fd-dcard-x").click();
    await expect(cards(page)).toHaveCount(1);
    await expect(link(page, "d1")).not.toHaveClass(/is-on/);
    await expect(link(page, "d2")).toHaveClass(/is-on/);
  });

  test("folding or dismissing the row closes its cards and the dashboard slides back", async ({ page }) => {
    await openChat(page, 1700);
    await answer(page).click();
    const before = await feedLeft(page);
    await link(page, "d1").click();
    await link(page, "d2").click();
    await expect(cards(page)).toHaveCount(2);
    await answer(page).locator(".fd-top").click();
    await expect(answer(page)).not.toHaveClass(/is-open/);
    await expect(cards(page)).toHaveCount(0);
    await expect.poll(async () => Math.abs((await feedLeft(page)) - before) < 2).toBe(true);
    // Dismissing does the same.
    await answer(page).click();
    await link(page, "d1").click();
    await expect(cards(page)).toHaveCount(1);
    await answer(page).hover();
    await answer(page).locator(".fd-x").click();
    await expect(cards(page)).toHaveCount(0);
  });

  test("applies on a laptop width: the columns narrow, the card stays on screen", async ({ page }) => {
    await openChat(page, 1250);
    await answer(page).click();
    await link(page, "d1").click();
    await expect(cards(page)).toHaveCount(1);
    await expect.poll(async () => {
      const c = await cards(page).first().evaluate((el) => el.getBoundingClientRect());
      const f = await feed(page).evaluate((el) => el.getBoundingClientRect());
      const right = await page.locator("#session-pane .cdash-right").evaluate((el) => el.getBoundingClientRect());
      const p = await pane(page).evaluate((el) => el.getBoundingClientRect());
      return { onScreen: c.left >= p.left + 8, feedWide: f.width >= 380, twoColumns: right.left > f.right, noOverflow: right.right <= p.right };
    }).toEqual({ onScreen: true, feedWide: true, twoColumns: true, noOverflow: true });
    await capture(pane(page), "feed-rail-1250-open");
  });

  test("a window under 1000px stacks the columns while the rail is open, so the Feed is not squeezed", async ({ page }) => {
    await openChat(page, 900);
    await answer(page).click();
    await link(page, "d1").click();
    await expect(cards(page)).toHaveCount(1);
    await expect.poll(async () => {
      const f = await feed(page).evaluate((el) => el.getBoundingClientRect());
      const right = await page.locator("#session-pane .cdash-right").evaluate((el) => el.getBoundingClientRect());
      const c = await cards(page).first().evaluate((el) => el.getBoundingClientRect());
      return { stacked: right.top >= f.bottom - 1, feedWide: f.width >= 380, cardLeftOfFeed: c.right < f.left };
    }).toEqual({ stacked: true, feedWide: true, cardLeftOfFeed: true });
    await capture(pane(page), "feed-rail-900-open");
  });

  test("below the 720px breakpoint the detail unfolds inside its row instead of the rail", async ({ page }) => {
    await openChat(page, 700);
    await answer(page).click();
    await link(page, "d2").click();
    await expect(cards(page)).toHaveCount(0);
    const inline = answer(page).locator(".fd-dcard.is-inline");
    await expect(inline).toHaveCount(1);
    await expect(inline).toContainText("A webhook is created against a callback URL");
    await expect(link(page, "d2")).toHaveClass(/is-on/);
    // The row stays open when the card is read, and its own x closes it.
    await inline.locator(".fd-dcard-b").click();
    await expect(answer(page)).toHaveClass(/is-open/);
    await capture(pane(page), "feed-rail-700-inline");
    await inline.locator(".fd-dcard-x").click();
    await expect(answer(page).locator(".fd-dcard")).toHaveCount(0);
    expect(await page.locator("#session-pane .cdash-body").evaluate((el) => el.hasAttribute("data-fd-rail"))).toBe(false);
  });

  test("with reduced motion the dashboard shifts at once and the card has no entry animation", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openChat(page, 1700);
    await answer(page).click();
    const before = await feedLeft(page);
    await link(page, "d1").click();
    await expect(cards(page)).toHaveCount(1);
    expect(await cards(page).first().evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
    expect(await feedLeft(page)).toBeGreaterThan(before + 20);
  });
});
