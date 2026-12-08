// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08: boot.ts only added the when-done cards wiring; nothing asserted here changes.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-01 (repo groups in the Ctrl+N picker): this spec has no repo group, so rows, slots and the shortcut path are unchanged; re-ran, still passes.
// Reviewed 2026-11-16 (chat heads, pc-1769): the numbers over the heads animate in with chat-head-number-in; everything else this spec asserts is unchanged.
// Reviewed 2026-11-13 (chat view toggle): shortcuts.ts gains an unbound toggle-chat-view def (palette row "Toggle Dashboard / Messages", desktop-only, registered in sessions-dom-wiring.ts) and chat-defaults saves the Chat view through chat-view-pref's saveChatView; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-09: sessions-dom-wiring.ts only wires the three-dots button when it exists (phone only now); this spec drives the Ctrl-held hints and passed.
// Reviewed 2026-11-08: sessions-dom-wiring.ts routes the desktop three-dots button to the command palette; the Ctrl+Shift favourites strip this spec drives is unchanged and it passed.
// Reviewed 2026-11-08: shortcuts.ts gained the command-palette def (Ctrl+Shift+P) and hasHandler/fire; the Ctrl+Shift hold hint this spec drives is unchanged and it passed.
// Reviewed 2026-10-27 (shortcuts.ts sets an Alt-held model hint on keydown): this spec drives the Ctrl/Ctrl+Shift hints only and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-25 (desktop split): sessions-dom-wiring.ts only had wirePreviewPanel's doc comment reworded for the desktop split; nothing this spec drives changed.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-22: sessions-dom-wiring.ts passes the FAB a Code-mode opener; this spec asserts the favorites strip only, so its contract is unaffected.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, capture } from "./harness";

// Holding Ctrl+Shift in a chat swaps the sidebar's chat numbers for the
// favourite project slots (Joe, 2026-10-05), floating just above the composer
// box with no hold delay (Joe, 2026-10-07), and on screens with no composer.
// The hold timing and strip markup are unit-tested in
// tests/modifier-hint.test.mjs and tests/favorites-strip.test.mjs; this covers
// what only a browser can: real key events reaching the body-level strip
// through the booted app, on a live chat and with no chat selected.
//
// asserts: src/shared/boot.ts, src/shared/shortcuts.ts, src/shared/modifier-hint.ts, src/views/sessions/sessions-dom-wiring.ts, src/views/sessions/favorites-strip.ts, src/views/sessions/project-favorites.ts
// (ctrl+w's label/description changed in shortcuts.ts for todo-driven close-chat confirm work; unrelated to the favourites strip this spec covers)
// Reviewed 2026-10-25: shortcuts.ts gained range helpers (setRangeFromCombo etc.) for the Settings > Shortcuts page; the default ctrl+shift+1-9 bindings this spec covers are unchanged.
// (new-chat's suppressInInput flipped to false so Ctrl+N fires from inside an
// input/textarea too; unrelated to the Ctrl+Shift favourites strip this spec covers)
// (sessions-dom-wiring.ts split kbd-hint-active into an always-on display
// class plus a one-shot kbd-hint-entering class for the stagger-in keyframe,
// so a Ctrl+N jump mid-hold doesn't replay the entrance - this spec's
// Control-down check still sees the animation on the rising edge, unaffected)
// (close-chat row-removal fix touched wireDocumentListeners's cc:session-closed
// handler only - unrelated to the Ctrl+Shift favourites strip this spec covers)

const FAVORITES_KEY = "claude_companion_project_favorites";

function proj(name: string, emoji: string) {
  return {
    id: name, path: `C:/Projects/${name}`, name, parent_segment: null,
    avatar: { kind: "emoji", value: emoji }, tokens_7d: 0, live: 0,
    any_automated: false, last_active_at: null,
    path_exists: true, worktrees: [], last_worktree_path: null, last_start_folder_rel: null,
  };
}

const PROJECTS = [proj("zng-app", "⚡"), proj("countoff", "⏱️"), proj("fibo", "🌀")];
const STRIP = "body > .favorites-strip";

async function mountChat(page: Page, favorites: (string | null)[]): Promise<void> {
  await page.addInitScript(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [FAVORITES_KEY, favorites] as const);
  const instance = sessionInstance();
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_project_groups: PROJECTS,
      list_instances: [instance],
      get_active_sessions: [instance],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  await page.locator("#session-pane .session-composer").waitFor();
}

const SEEDED = ["C:/Projects/zng-app", null, "C:/Projects/countoff", "C:/Projects/fibo", null, null, null, null, null];

test("a still Ctrl+Shift hold hides the chat numbers and shows the favourites in the composer", async ({ page }) => {
  await page.setViewportSize({ width: 1359, height: 900 });
  await mountChat(page, SEEDED);
  const list = page.locator("#sessions-list");
  const shellHeight = (await page.locator("#session-pane .composer-shell").boundingBox())!.height;

  await page.keyboard.down("Control");
  // The chat numbers ease in as keycaps beside the heads rather than popping (Joe, 2026-10-07,
  // 2026-11-17): the keycap is a ::after that transitions its opacity, and it ends up shown.
  await expect(list).toHaveClass(/kbd-hint-active/);
  const keycap = list.locator("li[data-kbd-hint]").first();
  await expect.poll(() => keycap.evaluate((li) => getComputedStyle(li, "::after").transitionProperty)).toContain("opacity");
  await expect.poll(() => keycap.evaluate((li) => getComputedStyle(li, "::after").opacity)).toBe("1");

  await page.keyboard.down("Shift");
  await expect(list).not.toHaveClass(/kbd-hint-active/);

  const strip = page.locator(STRIP);
  await expect(strip).toBeVisible();
  const tiles = strip.locator(".pp-fav-slot");
  await expect(tiles).toHaveCount(9);
  await expect(tiles.nth(0).locator(".favorites-strip-name")).toHaveText("zng-app");
  await expect(tiles.nth(1)).toHaveClass(/is-empty/);

  // Floats above the composer box at its width, and never pushes it: the
  // shell keeps the height it had before the strip opened.
  const shell = page.locator("#session-pane .composer-shell");
  const stripBox = (await strip.boundingBox())!;
  const shellBox = (await shell.boundingBox())!;
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(shellBox.y + 1);
  expect(Math.abs(stripBox.width - shellBox.width)).toBeLessThan(3);
  expect(shellBox.height).toBeCloseTo(shellHeight, 0);
  await page.waitForTimeout(400);
  await capture(page.locator("#session-pane"), "favorites-strip-held");

  await page.keyboard.up("Shift");
  await expect(page.locator(STRIP)).toHaveCount(0);
  await expect(list).toHaveClass(/kbd-hint-active/);
  await page.keyboard.up("Control");
  await expect(list).not.toHaveClass(/kbd-hint-active/);
});

test("Ctrl+Shift+Arrow word selection never shows the strip", async ({ page }) => {
  await mountChat(page, SEEDED);
  await page.locator("#session-pane .session-composer .composer-textarea").fill("one two three");
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(700);
  await expect(page.locator(STRIP)).toHaveCount(0);
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
});

test("the strip shows with no chat selected, where there is no composer to sit above", async ({ page }) => {
  await page.addInitScript(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [FAVORITES_KEY, SEEDED] as const);
  await mountView(page, {
    view: "sessions",
    invoke: { ...SESSIONS_BASE_INVOKE, list_project_groups: PROJECTS, list_instances: [], get_active_sessions: [] },
  });
  await expect(page.locator("#session-pane .composer-shell")).toHaveCount(0);
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await expect(page.locator(STRIP)).toBeVisible();
  await expect(page.locator(`${STRIP} .pp-fav-slot`)).toHaveCount(9);
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
});

test("no favourites set means no strip at all", async ({ page }) => {
  await mountChat(page, [null, null, null, null, null, null, null, null, null]);
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.waitForTimeout(700);
  await expect(page.locator(STRIP)).toHaveCount(0);
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
});
