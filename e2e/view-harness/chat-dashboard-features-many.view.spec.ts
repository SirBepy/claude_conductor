// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view reads as a plain chat, rules scoped to .pf-chatview): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (Full history only when it holds more, Done selected by itself while Doing is empty, a dashed circle on an empty Doing): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-03 (Joe's pause on Plan lines: a pause mark where the age was, and a queued sub Joe paused says so): what this spec asserts is unchanged and it passes.
// asserts: src/views/sessions/chat-dashboard/features-html.ts, src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/features-card.css, src/views/sessions/chat-dashboard/features-popup.ts, src/shared/chat/dashboard/features-model.ts
import { test, expect, type Locator, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance, userMsg } from "./harness";

// A Plan line with many subs: the trail runs finished (oldest first), asking, working, queued, and the
// chats that do not fit the card's width fold into one +N at its start, the oldest finished first (a
// green +N). Nothing else folds while a finished chat keeps an icon; asking always shows; nothing
// overflows at any width, and opening a line leaves its trail where it was. A line's right-click menu is asserted in
// chat-dashboard-features.view.spec.ts.

const CWD = "C:/Projects/cv-site";
const MIN = 60_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
type Over = Parameters<typeof sessionInstance>[0];
const sub = (id: string, name: string, pid: number, over: Over = {}) =>
  sessionInstance({ session_id: id, name, pid, cwd: CWD, subchat_of: "main", busy: false, awaiting: null, ...over });

const MAIN = sessionInstance({ session_id: "main", name: "Release", pid: 100, cwd: CWD });

type Mix = { done: number; working: number; asking: number; queued: number };
/** One feature (todo pc-1900): finished subs first (they started first), then working, asking, queued. */
function crowd(mix: Mix) {
  const states: string[] = [
    ...Array(mix.done).fill("done"), ...Array(mix.working).fill("working"), ...Array(mix.asking).fill("asking"), ...Array(mix.queued).fill("queued"),
  ];
  return states.map((st, i) => {
    const over: Over = { started_at: ago((states.length - i) * 5 * MIN + MIN) };
    if (st === "done") Object.assign(over, { subchat_finished: true, awaiting: "done" });
    if (st === "working") Object.assign(over, { busy: true, progress: { plan: null, state_since: ago(MIN) } });
    if (st === "asking") Object.assign(over, { awaiting: "question" });
    if (st === "queued") Object.assign(over, { started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Invite modal" } as never });
    return sub(`s${i}`, `pc-1900 chat ${i}`, 200 + i, over);
  });
}

const HISTORY = [userMsg("go")];
async function openMain(page: Page, subs: ReturnType<typeof crowd>, width: number): Promise<void> {
  const all = [MAIN, ...subs];
  await page.setViewportSize({ width, height: 900 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: all,
      get_active_sessions: all,
      list_subchats_on: ["main"],
      load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
      context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
      list_subchat_cards: [],
      list_session_images: { images: [] },
      list_chat_questions: { questions: [] },
      list_done_history: { subs: [], total: 0 },
      get_sub_brief: { brief: { task: "Wire the contact form", goal: "Match the mock", done_when: "Tests green", kind: "build" } },
      list_previews: [],
    },
  });
  await page.locator(`#sessions-list li[data-session-id="main"]`).click();
  await page.locator("#session-pane .cdash").waitFor();
  // Every sub's stored kind (build) lands after the first draw, which redraws the lines: wait for it, so a
  // spec that opens a list never races that redraw.
  await page.waitForFunction(() => {
    const icons = [...document.querySelectorAll(".cdash-plan .pf-trail .pf-ti i")];
    return icons.length > 0 && icons.every((i) => i.classList.contains("ph-code"));
  });
}

const plan = (page: Page) => page.locator("#session-pane .cdash-plan");
const line = (page: Page) => plan(page).locator('.pf-feat[data-feat="todo:pc-1900"]');
const states = (loc: Locator) => loc.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.st ?? ""));

/** Nothing spills: the line fits its row, the trail starts inside it, and the name keeps room to read. */
async function expectFits(page: Page): Promise<void> {
  const m = await line(page).locator(".pf-row").evaluate((row) => {
    const r = row.getBoundingClientRect();
    const t = row.querySelector(".pf-trail")!.getBoundingClientRect();
    const title = row.querySelector(".pf-rmain")!.getBoundingClientRect();
    return { overflow: row.scrollWidth - row.clientWidth, trailLeft: t.left - r.left, trailRight: r.right - t.right, title: title.width };
  });
  expect(m.overflow).toBeLessThanOrEqual(0);
  expect(m.trailLeft).toBeGreaterThanOrEqual(0);
  expect(m.trailRight).toBeGreaterThanOrEqual(0);
  expect(m.title).toBeGreaterThanOrEqual(60);
}

/** The finished fold first: while one keeps an icon, the +N names nothing but finished chats. */
async function expectFinishedFoldFirst(page: Page): Promise<void> {
  const icons = new Set(await states(line(page).locator(".pf-ti")));
  const folded = new Set<string>();
  for (const tip of await line(page).locator(".pf-fold").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.tip ?? ""))) {
    for (const [word, st] of [["asking", "asking"], ["working", "working"], ["queued", "queued"], ["finished", "done"]] as const) if (tip.includes(word)) folded.add(st);
  }
  if (icons.has("done")) expect([...folded].filter((st) => st !== "done")).toEqual([]);
}

const MIXES: Record<number, Mix> = {
  3: { done: 1, working: 1, asking: 1, queued: 0 },
  6: { done: 2, working: 2, asking: 1, queued: 1 },
  12: { done: 6, working: 3, asking: 1, queued: 2 },
  20: { done: 11, working: 4, asking: 1, queued: 4 },
};
const ORDER = ["done", "asking", "working", "queued"];

test.describe("chat dashboard / Plan line with many subs", () => {
  test("a line of three subs is the plain trail, finished first, then asking and working", async ({ page }) => {
    await openMain(page, crowd(MIXES[3]!), 1280);
    await expect(line(page).locator(".pf-ti")).toHaveCount(3);
    await expect(line(page).locator(".pf-fold")).toHaveCount(0);
    expect(await states(line(page).locator(".pf-ti"))).toEqual(["done", "asking", "working"]);
    await expectFits(page);
  });

  for (const [width, label] of [[1920, "wide"], [1280, "desktop"], [390, "phone"], [340, "small phone"]] as const) {
    for (const n of [6, 12, 20]) {
      test(`${n} subs at ${label} width: in order, the +N at the start, finished folded first, asking shows, nothing overflows`, async ({ page }) => {
        await openMain(page, crowd(MIXES[n]!), width);
        const drawn = await states(line(page).locator(".pf-ti"));
        expect(drawn).toEqual([...drawn].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)));
        expect(drawn).toContain("asking");
        // The slots hold: icons plus the +N never pass the budget (8, 7 or 5 by the line's width).
        const host = await line(page).evaluate((e) => (e.parentElement as HTMLElement).clientWidth);
        const slots = host >= 450 ? 8 : host >= 360 ? 7 : 5;
        const cells = await line(page).locator(".pf-trail > *").count();
        expect(cells).toBeLessThanOrEqual(slots);
        if (n > slots) {
          await expect(line(page).locator(".pf-trail > :first-child")).toHaveClass(/pf-fold/);
        } else await expect(line(page).locator(".pf-fold")).toHaveCount(0);
        await expectFinishedFoldFirst(page);
        await expectFits(page);
        await capture(plan(page), `chat-dashboard-features-many-${n}-${label}`);
      });
    }
  }

  test("a +N holding only finished chats is green", async ({ page }) => {
    await openMain(page, crowd({ done: 9, working: 1, asking: 1, queued: 0 }), 1280);
    const fold = line(page).locator(".pf-fold");
    await expect(fold).toHaveAttribute("data-st", "done");
    await expect(fold).toHaveText("+5");
  });

  test("the +N opens the line and its chat list; a pick shows that chat, a second click shuts the list", async ({ page }) => {
    await openMain(page, crowd(MIXES[20]!), 1280);
    const fold = line(page).locator(".pf-fold");
    await fold.click();
    await expect(line(page)).toHaveClass(/is-open/);
    const pop = page.locator(".pf-pop");
    await expect(pop).toBeVisible();
    // Every chat of the line, in the trail's order.
    await expect(pop.locator(".pf-pop-row")).toHaveCount(20);
    await expect(pop.locator(".pf-pop-n").first()).toHaveText("pc-1900 chat 0");
    const dd = plan(page).locator(".pf-dd-chat");
    // The line's ids unfold under its name after the list opened: the list must end up clear of its button.
    await expect.poll(async () => {
      const [b, p] = [(await dd.boundingBox())!, (await pop.boundingBox())!];
      return p.y >= b.y + b.height || p.y + p.height <= b.y;
    }).toBe(true);
    // The list leaves the way it came instead of popping out.
    await page.evaluate(() => {
      const left: string[] = [];
      (window as unknown as { __left: string[] }).__left = left;
      new MutationObserver((ms) => {
        for (const n of ms.flatMap((m) => [...m.removedNodes])) {
          if (n instanceof HTMLElement && n.classList.contains("pf-pop")) left.push(n.className);
        }
      }).observe(document.body, { childList: true });
    });
    await dd.click();
    await expect(pop).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __left: string[] }).__left)).toEqual([expect.stringContaining("is-out")]);
    await dd.click();
    await pop.locator(".pf-pop-row").nth(0).click();
    await expect(pop).toHaveCount(0);
    // The first of the list is the oldest finished chat, inside the +N, which says it holds the shown one.
    await expect(dd).toHaveAttribute("data-st", "done");
    await expect(fold).toHaveClass(/is-sel/);
  });

  for (const n of [3, 12, 20]) {
    for (const [width, label] of [[1280, "desktop"], [390, "phone"], [340, "small phone"]] as const) {
      test(`opening a line of ${n} subs at ${label} width leaves its trail on the title's row, unmoved`, async ({ page }) => {
        await openMain(page, crowd(MIXES[n]!), width);
        const boxes = () => line(page).locator(".pf-trail > *").evaluateAll((els) => els.map((e) => {
          const r = e.getBoundingClientRect();
          const row = e.closest(".pf-row")!.getBoundingClientRect();
          return [Math.round(r.left - row.left), Math.round(r.top - row.top)];
        }));
        const shut = await boxes();
        // On the name, never on a trail icon or +N, which have their own click.
        await line(page).locator(".pf-title").click();
        await expect(line(page).locator(".pf-row")).toHaveAttribute("aria-expanded", "true");
        expect(await boxes()).toEqual(shut);
        await expectFits(page);
        // No underline and no coloured edge marks the shown chat: its icon keeps its tint.
        await expect(line(page).locator(".pf-ti.is-sel")).toHaveCSS("box-shadow", "none");
        await capture(plan(page), `chat-dashboard-features-open-${n}-${label}`);
        // A second click (and Enter from the keyboard) folds it back.
        await line(page).locator(".pf-row").focus();
        await page.keyboard.press("Enter");
        await expect(line(page).locator(".pf-row")).toHaveAttribute("aria-expanded", "false");
      });
    }
  }

  test("Escape shuts the +N's list", async ({ page }) => {
    await openMain(page, crowd(MIXES[12]!), 1280);
    await line(page).locator(".pf-fold").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".pf-pop")).toBeVisible();
    await expect(page.locator(".pf-pop-row.is-on")).toBeFocused();
    // The popover wires Escape one timer tick after it opens (outside-dismiss.ts), and Chromium runs an input
    // event before that tick: press again until it takes.
    await expect(async () => {
      await page.keyboard.press("Escape");
      await expect(page.locator(".pf-pop")).toHaveCount(0, { timeout: 250 });
    }).toPass();
    await expect(plan(page).locator(".pf-dd-chat")).toBeFocused();
  });

  test("hovering a +N names what is inside it", async ({ page }) => {
    await openMain(page, crowd({ done: 9, working: 1, asking: 1, queued: 0 }), 1280);
    const fold = line(page).locator(".pf-fold");
    await fold.hover();
    await expect(fold).toHaveAttribute("data-tip", "5 finished");
    await expect.poll(() => fold.evaluate((e) => getComputedStyle(e, "::after").opacity)).toBe("1");
  });
});
