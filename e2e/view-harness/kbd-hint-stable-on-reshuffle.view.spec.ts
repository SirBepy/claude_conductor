// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-16 (chat heads, pc-1769): the stack orders by age instead of sorting by segment and sidebar.ts owns the entering class; the reshuffle test now swaps ages and counts animationstart events.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-13 (chat view toggle): shortcuts.ts gains an unbound toggle-chat-view def (palette row "Toggle Dashboard / Messages", desktop-only, registered in sessions-dom-wiring.ts) and chat-defaults saves the Chat view through chat-view-pref's saveChatView; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (the /close quick-reply chip and the close-failed state are removed from the sessions list, hover card and chat chrome): nothing this spec asserts changed. It passes.
// Reviewed 2026-11-11 (embedded Composer option for the Subchats card's message box, `:is(.composer-shell, .sx-msg)` field rules in sessions.css): a chat's own composer renders and registers exactly as before; nothing this spec asserts changed.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-09: sessions-dom-wiring.ts only wires the three-dots button when it exists (phone only now); this spec drives the Ctrl-held hints and passed.
// Reviewed 2026-11-08: sessions-dom-wiring.ts routes the desktop three-dots button to the command palette; the Ctrl chat-number hint this spec drives is unchanged and it passed.
// Reviewed 2026-11-02: the working line is now --control-h-sm tall (--control-h on a phone); nothing this spec drives changed and it passes.
// Reviewed 2026-11-01: sessions.css's working strip lost its card and became a bare line (earlier the same day it gained a --control-h min-height); nothing this spec drives changed and it passes.
// Reviewed 2026-10-25 (desktop split): sessions-dom-wiring.ts only had wirePreviewPanel's doc comment reworded for the desktop split; nothing this spec drives changed.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-22: sessions.css's .composer-shell field overrides now skip #prompt-card-host (the phone question page's Preview reply bar) - no change for the main composer this spec drives, and it passes.
// Reviewed 2026-10-22: sessions-dom-wiring.ts passes the FAB a Code-mode opener; this spec asserts keyboard hints only, so its contract is unaffected.
import { test, expect } from "@playwright/test";
import { mountSessionsList, sessionInstance, fireEvent } from "./harness";

// Joe, 2026-10-19: Ctrl+N correctly jumps chats, but the sidebar's held-Ctrl
// chat-number badges used to replay their stagger-in entrance every time a
// jump reshuffled which row got which number (selecting a session can move
// it between sidebar segments, re-sorting the list, which every render
// does). sessions-dom-wiring.ts now plays the
// entrance only once per Ctrl keydown (the transient kbd-hint-entering
// class, auto-cleared after KBD_HINT_ENTER_MS) while the always-on
// kbd-hint-active class just displays the badges with no animation property
// at all - so a reshuffled badge updates its number in place instead of
// re-animating, for as long as Ctrl stays held.
//
// asserts: src/views/sessions/sessions-dom-wiring.ts, src/views/sessions/sessions.css
// (close-chat row-removal fix touched wireDocumentListeners's cc:session-closed
// handler only - unrelated to the Ctrl+N hint-badge wiring this spec covers)
// (sessions.css's .sessions-empty-row centering rules are unrelated to kbd-hint badges)

const S1 = sessionInstance({ session_id: "s1", cwd: "C:/Projects/aaa", started_at: "2026-08-01T10:00:00Z" });
const S2 = sessionInstance({ session_id: "s2", cwd: "C:/Projects/zzz", started_at: "2026-08-01T11:00:00Z" });

test("a reshuffled badge number doesn't replay the entrance while Ctrl stays held", async ({ page }) => {
  await mountSessionsList(page, [S1, S2]);
  const list = page.locator("#sessions-list");

  await page.keyboard.down("Control");
  // The entrance class lives 300ms from the moment the numbers appear (a hold needs
  // ~400ms to show them), so poll tightly to see it.
  await expect.poll(() => list.evaluate((el) => el.className), { intervals: [20] }).toMatch(/kbd-hint-active kbd-hint-entering|kbd-hint-entering kbd-hint-active/);
  await expect(list.locator('li[data-kbd-hint="1"]')).toHaveAttribute("data-session-id", "s1");
  // Past KBD_HINT_ENTER_MS (300ms, sidebar.ts): the one-shot entrance window has
  // closed, but the badges stay up.
  await page.waitForTimeout(350);
  await expect(list).not.toHaveClass(/kbd-hint-entering/);
  await expect(list).toHaveClass(/kbd-hint-active/);
  // Count every keycap transition that starts from here on: a reshuffle must add none. (Installed after
  // the entrance window, so the entrance's own transitionrun events, delivered a frame late, are not counted.)
  await page.evaluate(() => {
    const w = window as unknown as { __hintStarts: number };
    w.__hintStarts = 0;
    document.querySelector("#sessions-list")!.addEventListener("transitionrun", (e) => {
      if ((e as TransitionEvent).pseudoElement === "::after") w.__hintStarts++;
    });
  });


  // Simulate the reshuffle: the next list_instances answer swaps which session is
  // older, handing badge "1" to the OTHER session - on the same, still-mounted <li>
  // nodes (reconcileList keeps them; see sidebar-anim.ts's updateNode).
  await page.evaluate(([s1, s2]) => {
    const w = window as unknown as {
      __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
    };
    const orig = w.__TAURI__.core.invoke;
    w.__TAURI__.core.invoke = (cmd: string, args?: Record<string, unknown>) =>
      cmd === "list_instances"
        ? Promise.resolve([{ ...s1, started_at: "2026-08-01T12:00:00Z" }, { ...s2 }])
        : orig(cmd, args);
  }, [S1, S2]);
  await fireEvent(page, "instances-changed", [null]);

  const firstHint = list.locator('li[data-kbd-hint="1"]');
  await expect(firstHint).toHaveAttribute("data-session-id", "s2");
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => (window as unknown as { __hintStarts: number }).__hintStarts)).toBe(0);

  await page.keyboard.up("Control");
  await expect(list).not.toHaveClass(/kbd-hint-active/);
});
