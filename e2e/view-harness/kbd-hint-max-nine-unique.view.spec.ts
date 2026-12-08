// Reviewed 2026-12-08 (each animated list keeps its own closing rows, and the chat list popover closes when the pill is rebuilt): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12 (project main chat): the sidebar lists one Main chats row per project; this spec's rows have no project pointer, so every mode-on chat lists as before, and it passes.
// Reviewed 2026-11-12 (the /close quick-reply chip and the close-failed state are removed from the sessions list, hover card and chat chrome): nothing this spec asserts changed. It passes.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu (replacing Move to sidebar in the chat menu) and the effort battery colours change nothing this spec asserts; it passes.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-11-05: sidebar-entries.ts now builds a chat's sub summary from "has subs" instead of the mode alone (the group still follows the mode); these rows have no subs, so their order and hints are unchanged and this spec passes.
// Reviewed 2026-11-05 (hidden subs): sidebar-entries.ts now drops a row with subchat_of before numbering; this spec's rows have none, so the Ctrl badge contract is unchanged and it passed after the change.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
import { test, expect } from "@playwright/test";
import { mountSessionsList, sessionInstance, fireEvent } from "./harness";

// Joe, 2026-10-20: holding Ctrl showed the same number (e.g. 9) on several
// rows. reconcileList keeps <li> nodes across renders and updateNode only
// ever added attributes, so a row that fell out of the top 9 kept its old
// data-kbd-hint. Only the first 9 rows may carry a badge, each value once.
//
// asserts: src/views/sessions/sidebar-anim.ts, src/views/sessions/chat-heads.ts

const ids = Array.from({ length: 12 }, (_, i) => `s${i}`);
const make = (cwdOf: (i: number) => string) =>
  ids.map((id, i) => sessionInstance({ session_id: id, cwd: cwdOf(i) }));

test("only 9 rows carry a unique Ctrl badge, even after the order reshuffles", async ({ page }) => {
  await mountSessionsList(page, make((i) => `C:/Projects/p${String(i).padStart(2, "0")}`));
  const list = page.locator("#sessions-list");
  await page.keyboard.down("Control");
  await expect(list).toHaveClass(/kbd-hint-active/);

  const hints = async () => list.locator("li[data-kbd-hint]").evaluateAll(
    (els) => els.map((e) => e.getAttribute("data-kbd-hint")),
  );
  expect((await hints()).sort()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);

  // Reverse the sort order so rows that held badges fall past the 9th.
  await page.evaluate((next) => {
    const w = window as unknown as {
      __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
    };
    const orig = w.__TAURI__.core.invoke;
    w.__TAURI__.core.invoke = (cmd, args) =>
      cmd === "list_instances" ? Promise.resolve(next) : orig(cmd, args);
  }, make((i) => `C:/Projects/p${String(99 - i).padStart(2, "0")}`));
  await fireEvent(page, "instances-changed", [null]);

  await expect.poll(async () => (await hints()).sort()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  await page.keyboard.up("Control");
});
