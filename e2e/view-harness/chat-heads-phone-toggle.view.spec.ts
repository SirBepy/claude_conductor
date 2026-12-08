// Reviewed 2026-12-08 (each animated list keeps its own closing rows, and the chat list popover closes when the pill is rebuilt): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, the bar is navigation): the three extra heads stagger in too, so the settle wait grew; what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (a hidden sub's background flush now asks the PC what it already sent before sending): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): updated for the folded stack, and it passes.
// Reviewed 2026-12-04: a failed draft or held send keeps one copy of its text; what this spec asserts is unchanged.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// asserts: src/views/sessions/chat-heads.ts, src/views/sessions/sessions-dom-wiring.ts, src/views/sessions/sidebar.ts, src/views/sessions/sidebar-anim.ts, src/views/sessions/chat-heads-drag.ts
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mountView, mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// On the phone the chats toggle must flip the stack open and shut on every tap. A report said
// each tap replayed the same animation (open stayed open, closed stayed closed).

const MIN = 60_000;
const since = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const chat = (id: string, name: string, pid: number) =>
  sessionInstance({ session_id: id, name, pid, cwd: "C:/Projects/claude_usage_in_taskbar", started_at: since((20 - pid % 100) * MIN), awaiting: "done" });

const SESSIONS = [chat("a", "Alpha", 101), chat("b", "Bravo", 102), chat("c", "Charlie", 103)];
const INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: SESSIONS, get_active_sessions: SESSIONS,
  list_session_characters: {},
  get_project_icon: null,
  get_project_tech: null,
};

const toggle = (page: Page): Locator => page.locator("#sessions-list li[data-heads-toggle]");
const head = (page: Page, id: string): Locator => page.locator(`#sessions-list li[data-session-id="${id}"]`);

async function mount(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 800 });
  await mountViewPhone(page, { view: "sessions", invoke: INVOKE });
  await head(page, "a").waitFor();
  await expect(page.locator("#sessions-list li.row-entering")).toHaveCount(0);
}

/** What the toggle and the stack look like right now, for a trace in the failure message. */
const snap = (page: Page) => page.evaluate(() => ({
  expanded: document.querySelector("#sessions-list li[data-heads-toggle]")?.getAttribute("aria-expanded"),
  heads: document.querySelectorAll("#sessions-list li[data-session-id]:not(.row-exiting)").length,
  entering: document.querySelectorAll("#sessions-list li.row-entering").length,
  exiting: document.querySelectorAll("#sessions-list li.row-exiting").length,
}));

// The desktop window shows Chats again whenever something jumps to it (the rail, a notification,
// History's "open chat", Ctrl+G) and does so while Chats is already the open view.
test.describe("view-harness / chat heads toggle on the desktop", () => {
  test("after Chats is shown again while open, a click still flips the stack once", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, { view: "sessions", invoke: INVOKE });
    await head(page, "a").waitFor();
    await page.evaluate(() => (window as unknown as { showView: (n: string) => void }).showView("sessions"));
    await page.waitForTimeout(300);
    await head(page, "a").waitFor();
    const trace: unknown[] = [];
    for (const want of ["false", "true", "false"]) {
      await toggle(page).click();
      await page.waitForTimeout(450);
      trace.push(await snap(page));
      await expect(toggle(page), `after the click that should make aria-expanded ${want}: ${JSON.stringify(trace)}`).toHaveAttribute("aria-expanded", want);
    }
  });
});

test.describe("view-harness / chat heads toggle on the phone", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("every tap flips the stack between open and shut, and the animation plays once per change", async ({ page }) => {
    await mount(page);
    await page.evaluate(() => {
      const w = window as unknown as { __starts: string[] };
      w.__starts = [];
      document.querySelector("#sessions-list")!.addEventListener("animationstart", (e) => {
        const t = e.target as HTMLElement;
        if (t.dataset.sessionId) w.__starts.push(`${t.dataset.sessionId}:${(e as AnimationEvent).animationName}`);
      });
    });

    const trace: unknown[] = [await snap(page)];
    for (const want of ["false", "true", "false", "true"]) {
      await toggle(page).tap();
      // Six heads stagger in (the three chats, then the divider, Hidden and New chat), so the last one lands later than a lone stack's.
      await page.waitForTimeout(700);
      const now = await snap(page);
      trace.push(now);
      expect(now.expanded, `after the tap that should make aria-expanded ${want}: ${JSON.stringify(trace)}`).toBe(want);
      expect(now.heads).toBe(want === "true" ? 3 : 0);
      expect(now.entering + now.exiting, "no animation is left running").toBe(0);
    }
    // Two opens (3 heads each) and two closes (3 heads each): one "head-in"/"head-out" per head per change.
    const starts = await page.evaluate(() => (window as unknown as { __starts: string[] }).__starts);
    expect(starts.filter((s) => s.endsWith("head-in")).length).toBe(6);
    expect(starts.filter((s) => s.endsWith("head-out")).length).toBe(6);
  });

  // Chats is mounted again while it is already the open view (a notification, a jump from
  // History, the rail): lit reuses the same #sessions-list element, so a mount that leaves its
  // listeners behind doubles every tap (two handlers flip the stack twice: it ends where it began).
  for (const remounts of [1, 2]) {
    test(`after Chats is mounted again ${remounts}x, a tap still flips the stack once`, async ({ page }) => {
      await mount(page);
      for (let i = 0; i < remounts; i++) {
        await page.evaluate(() => (window as unknown as { navigateTo: (n: string) => Promise<void> }).navigateTo("sessions"));
        await head(page, "a").waitFor();
      }
      const trace: unknown[] = [];
      for (const want of ["false", "true", "false"]) {
        await toggle(page).tap();
        await page.waitForTimeout(450);
        trace.push(await snap(page));
        await expect(toggle(page), `after the tap that should make aria-expanded ${want}: ${JSON.stringify(trace)}`).toHaveAttribute("aria-expanded", want);
      }
    });
  }

  // With a chat open the toggle is gone: that chat's own head folds and opens the stack.
  test("with a chat open, every tap on its head still flips the stack", async ({ page }) => {
    await mount(page);
    await head(page, "b").tap();
    const fold = page.locator("#sessions-list li[data-heads-fan]");
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(toggle(page)).toHaveCount(0);
    for (const want of ["true", "false", "true", "false"]) {
      await fold.tap();
      await page.waitForTimeout(450);
      await expect(fold).toHaveAttribute("aria-expanded", want);
      await expect(page.locator("#sessions-list li[data-session-id]:not(.row-exiting)")).toHaveCount(want === "true" ? 3 : 1);
    }
  });

  test("with reduced motion a tap still flips the stack", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page);
    await toggle(page).tap();
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(head(page, "a")).toHaveCount(0);
    await toggle(page).tap();
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await expect(head(page, "a")).toBeVisible();
  });
});
