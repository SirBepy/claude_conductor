// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (the phone's lone head in the header wears no ring at rest, and Back closes the chat's menu): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (a hidden sub's background flush now asks the PC what it already sent before sending): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04: a failed draft or held send keeps one copy of its text; what this spec asserts is unchanged.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-21 (the open chat's viewed mark is renewed every minute by a heartbeat in chat-seen.ts, started from sidebar.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on sidebar.ts.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-16 (pc-1739): paneEmptyStateHtml in sessions-helpers.ts now embeds the What's new block; this spec asserts sidebar rows and Ctrl+N numbering, nothing it asserts changed, and it passes.
// Reviewed 2026-11-14 (pc-1740, the sidebar's project filter rail is removed): its 'no rail chip' test is dropped with the rail; the rest of this spec is unchanged.
// Reviewed 2026-11-12 (project main chat): the sidebar lists one Main chats row per project; this spec's rows have no project pointer, so every mode-on chat lists as before, and it passes.
// Reviewed 2026-11-12 (the /close quick-reply chip and the close-failed state are removed from the sessions list, hover card and chat chrome): nothing this spec asserts changed. It passes.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu (replacing Move to sidebar in the chat menu) and the effort battery colours change nothing this spec asserts; it passes.
// Reviewed 2026-11-08: view-more-menu.ts's live-chat ctx moved into chat-menu-ctx.ts (same fields, shared with the command palette); subs still have no row and this spec passed.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-11-05: sidebar-entries.ts and view-more-menu.ts: a chat with subs keeps its sub summary after the mode is turned off, and a sub's own menu drops "Use subchats"; subs still have no row and this spec passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
import { test, expect } from "@playwright/test";
import { mountSessionsList, sessionInstance } from "./harness";

// A hidden sub (Use subchats) owns no sidebar row and no Ctrl+N number, on
// desktop or at phone width. Its row stays in the
// instance list on purpose (remote lists keep it so a parked prompt is not
// orphaned), so the hiding is the client's job and this drives the real list
// build, not the helper alone.
//
// asserts: src/views/sessions/chat-heads.ts, src/views/sessions/sessions-helpers.ts, src/views/sessions/view-more-menu.ts, src/views/sessions/sidebar.ts

const PHONE = { width: 390, height: 780 };

const rows = () => [
  sessionInstance({ session_id: "main", name: "Main chat", cwd: "C:/Projects/alpha" }),
  sessionInstance({ session_id: "other", name: "Other chat", cwd: "C:/Projects/beta" }),
  sessionInstance({
    session_id: "sub-1", name: "Hidden sub", cwd: "C:/Projects/gamma", subchat_of: "main", busy: true,
  }),
];

async function expectSubHidden(page: import("@playwright/test").Page): Promise<void> {
  const list = page.locator("#sessions-list");
  await expect(list.locator('li[data-session-id="main"]')).toHaveCount(1);
  await expect(list.locator('li[data-session-id="other"]')).toHaveCount(1);
  await expect(list.locator('li[data-session-id="sub-1"]')).toHaveCount(0);
  await expect(list).not.toContainText("Hidden sub");
}

test("a sub has no sidebar row on desktop and takes no Ctrl+N number", async ({ page }) => {
  await mountSessionsList(page, rows());
  await expectSubHidden(page);
  const list = page.locator("#sessions-list");
  await page.keyboard.down("Control");
  await expect(list).toHaveClass(/kbd-hint-active/);
  const hints = await list.locator("li[data-kbd-hint]").evaluateAll(
    (els) => els.map((e) => e.getAttribute("data-kbd-hint")),
  );
  expect(hints.sort()).toEqual(["1", "2"]);
  await page.keyboard.up("Control");
});

test("a sub has no row at phone width either", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountSessionsList(page, rows());
  await expectSubHidden(page);
});
