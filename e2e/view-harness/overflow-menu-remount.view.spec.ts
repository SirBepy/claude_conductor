// Reviewed 2026-12-06 (the phone ⋮ opens a bottom sheet and stands in an open chat only): the spec opens a chat first and asserts the sheet.
// Reviewed 2026-11-09: #viewMoreBtn renders on the phone only, so this spec mounts the phone transport and asserts the dropdown again.
import { test, expect } from "@playwright/test";
import { mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// Regression for todo 687: wireOverflowMenu's #viewMoreBtn click listener was
// never removed in its own teardown, so a same-view remount (lit-html reuses
// the button node) stacked a second listener - one click then fired both,
// opening then immediately re-closing the menu. The button is phone-only now
// (the desktop opens the command palette with Ctrl+Shift+P), so this mounts the
// phone transport.

const CHAT = sessionInstance({ session_id: "a", name: "Alpha", pid: 101 });

const BASE_INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: [CHAT],
  get_active_sessions: [CHAT],
  get_when_done_state: { phase: "disarmed" },
};

// The ⋮ stands in an open chat's header (the chat list has none), so each step opens the chat.
async function mountSessions(page: import("@playwright/test").Page): Promise<void> {
  await mountViewPhone(page, { view: "sessions", invoke: BASE_INVOKE });
  await openChat(page);
}

async function openChat(page: import("@playwright/test").Page): Promise<void> {
  const head = page.locator('#sessions-list li[data-session-id="a"]').first();
  const more = page.locator("#viewMoreBtn");
  // A remount may bring the open chat back, or land on the list with its stack shut.
  await page.locator('#viewMoreBtn:visible, #sessions-list li[data-session-id="a"]:visible, #sessions-list li[data-heads-toggle]:visible').first().waitFor();
  if (!(await more.isVisible())) {
    if (!(await head.isVisible())) await page.locator("#sessions-list li[data-heads-toggle]").click();
    await head.click();
  }
  await more.waitFor();
}

test.describe("view-harness / overflow menu remount", () => {
  test("stays openable after a same-view remount", async ({ page }) => {
    await mountSessions(page);

    // Force a second mount of the same view, exactly as router.ts's
    // navigateTo does on a same-view navigation - the exposed global lets the
    // test trigger it without a second full page load.
    await page.evaluate(() => (window as unknown as { navigateTo: (n: string) => Promise<void> }).navigateTo("sessions"));
    await openChat(page);

    await page.locator("#viewMoreBtn").click();

    await expect(page.locator('.msheet[data-state="open"]')).toBeVisible();
  });

  // Leaving Chats and coming back rebuilds .view-header from scratch, while
  // mobile-header-merge.ts's remembered "home" still pointed at the old,
  // detached one - so the fresh ⋮ was filed away into nothing.
  test("survives a round trip through another view", async ({ page }) => {
    await mountSessions(page);

    const navigateTo = (n: string) =>
      page.evaluate((name) => (window as unknown as { navigateTo: (n: string) => Promise<void> }).navigateTo(name), n);
    await navigateTo("dashboard");
    await navigateTo("sessions");
    await openChat(page);

    await expect(page.locator("#viewMoreBtn")).toBeVisible();
    await page.locator("#viewMoreBtn").click();
    await expect(page.locator('.msheet[data-state="open"]')).toBeVisible();
  });
});
