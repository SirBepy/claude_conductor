// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (wide previews fit a phone, and the message box's "+" is a bottom sheet there): nothing this spec asserts changed, and it passes.
// asserts: src/views/sessions/more-sheet/more-sheet.ts, src/views/sessions/more-sheet/more-sheet.css, src/views/sessions/more-sheet/sheet-shell.ts, src/views/sessions/more-sheet/sheet-drag.ts, src/views/sessions/more-sheet/sheet-chips.ts, src/views/sessions/more-sheet/sheet-rows.ts, src/views/sessions/more-sheet/composer-pull.ts, src/views/sessions/chat-heads-bar.ts, src/views/sessions/chat-heads-bar.css, src/views/sessions/chat-heads.ts, src/views/sessions/sessions-dom-wiring.ts
import { test, expect, type Locator, type Page } from "@playwright/test";
import { capture, mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The phone's chat controls: the ⋮ in the header and a swipe up from the message
// box open one bottom sheet, and the chat heads' buttons stand in a bottom bar.

const LONG_MODEL = "some-vendor/extremely-long-model-name-preview-2026-12";

const chat = (id: string, name: string, pid: number, model = "claude-opus-5-5") =>
  sessionInstance({ session_id: id, name, pid, model, cwd: "C:/Projects/conductor", project_id: "p-cc", account_id: "acc-1" });

const invoke = (model?: string) => {
  const sessions = [chat("a", "Fix the footer", 101, model), chat("b", "Bravo", 102)];
  return {
    ...SESSIONS_BASE_INVOKE,
    list_instances: sessions, get_active_sessions: sessions,
    list_session_characters: {},
    get_project_icon: null,
    get_project_tech: null,
    list_accounts: [
      { id: "acc-1", label: "personal", icon: "user", colour: "#8b5cf6", kind: "subscription" },
      { id: "acc-2", label: "work", icon: "briefcase", colour: "#f59e0b", kind: "subscription" },
    ],
    get_git_info: { branch: "master", repo: "conductor", ahead: 3, behind: 0, sha: "abc1234", insertions: null, deletions: null },
    context_status: { pct_used: 34, occupancy: 68000, window: 200000, window_known: true },
  };
};

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

async function open(page: Page, model?: string): Promise<void> {
  await mountViewPhone(page, { view: "sessions", invoke: invoke(model) });
  await page.locator('#sessions-list li[data-session-id="a"]').first().tap();
  await page.locator("#session-pane .session-composer textarea").waitFor();
}

const sheet = (page: Page) => page.locator(".msheet");
const opened = (page: Page) => page.locator('.msheet[data-state="open"]');
const chip = (page: Page, key: string) => page.locator(`.msheet-chip[data-chip="${key}"]`);
/** The sheet's spring has come to rest. */
const rested = (page: Page) => expect.poll(() => page.locator(".msheet").evaluate((el) => (el as HTMLElement).style.getPropertyValue("--msheet-at"))).toBe("1");
const boxes = (page: Page) => page.locator(".msheet-chip").evaluateAll((els) => els.map((el) => {
  const r = el.getBoundingClientRect();
  return { y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
}));

async function openSheet(page: Page): Promise<void> {
  await page.locator("#viewMoreBtn").tap();
  await expect(opened(page)).toBeVisible();
  await rested(page);
}

/** A finger on the message box going through `dys` (pixels from where it landed), lifting at the last. */
async function swipeFromBox(page: Page, dys: number[], midway?: () => Promise<void>): Promise<void> {
  const box = (await page.locator("#session-pane .session-composer textarea").boundingBox())!;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  let from = 0;
  for (const to of dys) {
    for (let i = 1; i <= 8; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(y + from + ((to - from) * i) / 8) }] });
      await page.waitForTimeout(16);
    }
    from = to;
    await midway?.();
    midway = undefined;
  }
  // A finger that rests before lifting carries no flick.
  await page.waitForTimeout(120);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + from }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test.describe("view-harness / the phone's chat sheet", () => {
  test("the menu opens a sheet with the chips in one line, thumb-sized rows and the panel tiles", async ({ page }) => {
    await open(page);
    await expect(page.locator(".fab-dial-fab")).toHaveCount(0);
    await openSheet(page);
    await expect(page.locator(".msheet-chip")).toHaveCount(4);
    await expect(chip(page, "model")).toContainText("Opus 5.5");
    await expect(chip(page, "git")).toHaveText("↑3");
    await expect(chip(page, "context")).toHaveText("34%");
    await expect(chip(page, "account")).toHaveText("");
    expect(new Set((await boxes(page)).map((b) => b.y)).size).toBe(1);
    const rows = await page.locator('[data-rows="main"] .msheet-row').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(Math.min(...rows)).toBeGreaterThanOrEqual(48);
    await expect(page.locator(".msheet-tile")).toHaveText(["Preview", "Todos", "Drafts"]); // Todos is the project's list
    // One size for every tile.
    const sizes = await page.locator(".msheet-tile").evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.height)];
    }));
    expect(new Set(sizes.map((s) => s.join("x"))).size).toBe(1);
    await capture(page, "phone-sheet");

    await chip(page, "git").tap();
    const branch = page.locator(".msheet-branch-popover");
    await expect(branch).toContainText("master");
    await expect(branch).toContainText("3 commits not pushed");
    await capture(page, "phone-sheet-branch");
    await chip(page, "git").tap();
    await expect(branch).toHaveCount(0);

    await chip(page, "model").tap();
    const both = page.locator(".sb-model-effort-popover");
    await expect(both).toBeInViewport();
    await expect(both.locator("input[type=range]")).toHaveCount(0);
    // Two rows of buttons, every one the same height.
    const heights = await both.locator(".sb-me-seg").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    expect(heights.length).toBeGreaterThan(5);
    expect(new Set(heights).size).toBe(1);
    // A popup in the middle of the screen over a dimmed backdrop, not pinned to the chip.
    await page.waitForTimeout(350);
    const at = (await both.boundingBox())!;
    const view = page.viewportSize()!;
    expect(Math.abs(at.x + at.width / 2 - view.width / 2)).toBeLessThan(2);
    expect(Math.abs(at.y + at.height / 2 - view.height / 2)).toBeLessThan(2);
    await expect(page.locator(".sb-popover-scrim")).toBeVisible();
    await capture(page, "phone-sheet-model");
    await page.keyboard.press("Escape");
    await expect(both).toHaveCount(0);
    await expect(page.locator(".sb-popover-scrim")).toHaveCount(0);
    await expect(opened(page)).toBeVisible();

    await page.locator('[data-row="more"]').tap();
    await expect(page.locator('[data-rows="more"] [data-row="code"]')).toBeInViewport();
    await page.waitForTimeout(350);
    await capture(page, "phone-sheet-more");
  });

  test("the chips keep their size whatever the model is called", async ({ page }) => {
    await open(page);
    await openSheet(page);
    await expect(page.locator(".msheet-chip")).toHaveCount(4);
    const short = await boxes(page);
    // A page of its own: the first one's chat heads would still stand over this header.
    const other = await page.context().newPage();
    await open(other, LONG_MODEL);
    await openSheet(other);
    await expect(chip(other, "model")).toContainText("some-vendor");
    await expect(other.locator(".msheet-chip")).toHaveCount(4);
    expect(await boxes(other)).toEqual(short);
    await capture(other, "phone-sheet-long-model");
  });

  test("a swipe up from the message box pulls the sheet, and dragging back down cancels", async ({ page }) => {
    await open(page);
    const progress = () => page.locator(".msheet").evaluate((el) => Number((el as HTMLElement).style.getPropertyValue("--msheet-at")));
    await swipeFromBox(page, [-120, 0], async () => {
      // Under the finger, part of the way up.
      expect(await progress()).toBeGreaterThan(0.1);
      expect(await progress()).toBeLessThan(0.9);
      await capture(page, "phone-sheet-pulling");
    });
    await expect(sheet(page)).toHaveCount(0);

    await swipeFromBox(page, [-380]);
    await expect(opened(page)).toBeVisible();
    await rested(page);
  });

  test("the open chat heads put the places in a bar at the bottom and Hidden and New chat under the stack", async ({ page }) => {
    await open(page);
    await page.locator("#sessions-list li[data-heads-fan]").tap();
    const bar = page.locator(".heads-bar.is-open");
    await expect(bar).toBeVisible();
    // Chats, Dashboard, Jarvis, Settings (and the recorder only in the Android app).
    await expect(bar.locator(".heads-bar-btn:visible")).toHaveCount(4);
    await expect(bar.locator('[data-bar="chats"]')).toHaveClass(/is-on/);
    await expect(bar.locator('[data-bar="menu"]')).toHaveCount(0);
    const heights = await bar.locator(".heads-bar-btn:visible").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(56);
    // Hidden and New chat stand under the chats, behind a divider, as big as a chat head.
    const list = page.locator("#sessions-list");
    const eye = list.locator("li.chat-head-hidden");
    const plus = list.locator("#sessionsFab");
    // The stack's fan has settled: no head is still leaving.
    await expect(list.locator("li.row-exiting, li.row-entering")).toHaveCount(0);
    await expect(eye).toHaveClass(/is-dim/);
    await expect(list.locator("li.chat-head-divider")).toHaveCount(1);
    const at = async (loc: Locator) => (await loc.boundingBox())!;
    const last = await at(list.locator("li[data-session-id]").last());
    const rule = await at(list.locator("li.chat-head-divider"));
    const eyeBox = await at(eye);
    const plusBox = await at(plus);
    expect(rule.y).toBeGreaterThan(last.y + last.height - 1);
    expect(eyeBox.y).toBeGreaterThan(rule.y);
    expect(plusBox.y).toBeGreaterThan(eyeBox.y);
    expect(Math.round(eyeBox.width)).toBe(44);
    expect(Math.round(plusBox.width)).toBe(44);
    await capture(page, "phone-heads-bar");
    // A place opens through the side menu's own item.
    await bar.locator('[data-bar="settings"]').tap();
    await expect(page.locator(".view-settings, #view-settings").first()).toBeVisible();
  });
});
