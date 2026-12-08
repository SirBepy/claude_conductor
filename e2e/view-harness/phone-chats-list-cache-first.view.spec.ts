// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (a hidden sub's background flush now asks the PC what it already sent before sending): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04: a failed draft or held send keeps one copy of its text; what this spec asserts is unchanged.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): sidebar.ts's held-message auto-flush skips a put-away chat; this spec's chats are not put away, so nothing it asserts changed, and it passes.
// Reviewed 2026-11-21 (the open chat's viewed mark is renewed every minute by a heartbeat in chat-seen.ts, started from sidebar.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on sidebar.ts.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12 (project main chat): the initial load also reads the projects' main-chat pointers; it is awaited beside the list and a failed read keeps the old state, so the cache-first paint this spec asserts is unchanged, and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05 (hidden subs): sidebar.ts now keeps a sub out of the unread marking and the favicon count; this spec's cached rows carry no subchat_of and it asserts the cache-first paint only, so its contract is unaffected and it passed after the change.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// asserts: src/views/sessions/sessions-initial-load.ts, src/views/sessions/sidebar.ts
import { test, expect } from "@playwright/test";
import { SESSIONS_BASE_INVOKE, sessionInstance, mountViewPhone } from "./harness";

// The phone's tunnel drops often. A reopened app paints the chats list it saw
// last before list_instances answers, instead of a blank list behind it.

const ROW = sessionInstance({ session_id: "s-cached", name: "Cached chat row" });

test("a reloaded phone paints the last-known chats list while list_instances never answers", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await mountViewPhone(page, {
    view: "sessions",
    invoke: { ...SESSIONS_BASE_INVOKE, list_instances: [ROW], get_active_sessions: [ROW] },
  });
  await page.locator('#sessions-list li[data-session-id="s-cached"]').waitFor();

  // Registered after the harness's own route, so it runs first.
  await page.route("**/api/rpc", async (route) => {
    const body = route.request().postDataJSON() as { method: string };
    if (body.method === "list_instances") return; // the tunnel never answers
    await route.fallback();
  });
  await page.reload();
  await expect(page.locator('#sessions-list li[data-session-id="s-cached"]')).toBeVisible({ timeout: 5000 });
});

test("a failed list_instances on the phone keeps the cached list instead of blanking it", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await mountViewPhone(page, {
    view: "sessions",
    invoke: { ...SESSIONS_BASE_INVOKE, list_instances: [ROW], get_active_sessions: [ROW] },
  });
  await page.locator('#sessions-list li[data-session-id="s-cached"]').waitFor();

  await page.route("**/api/rpc", async (route) => {
    const body = route.request().postDataJSON() as { method: string };
    if (body.method === "list_instances") return route.fulfill({ status: 502, json: { message: "tunnel down" } });
    await route.fallback();
  });
  await page.reload();
  await page.waitForTimeout(1500);
  await expect(page.locator('#sessions-list li[data-session-id="s-cached"]')).toBeVisible();
});
