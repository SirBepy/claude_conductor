// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-14 (pc-1744, the palette's per-project New chat in rows and their startNewSessionInProject/startNewChatInProject helpers are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12 (honest sub states): subs gained queued/paused/usage-limit/stopped kinds with a dim ring and glyph, an avatar hover card, the Plan foot's sub counts and a glowing main-chat ring; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12: closeChat now resolves true or false instead of nothing and its callers ignore it; nothing this spec asserts changed (not run here).
// Reviewed 2026-11-10 (dash lane 3, code-check fixes): comment rewording, a transport case split and a deleted unused getter; nothing this spec asserts changed.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu (replacing Move to sidebar in the chat menu) and the effort battery colours change nothing this spec asserts; it passes.
// Reviewed 2026-11-09: chat-menu.ts gained buildRowMenuBlock for the sidebar row menu; the header menu this spec drives is unchanged and it passes.
// Reviewed 2026-11-08: session-controls.ts gained startNewChatInProject (the palette's New chat in <project>); leaving a sub is unchanged and this spec passed.
// Reviewed 2026-11-05: subchat-view.ts's sub list button now opens a new window instead of moving the sub; leaving a sub is unchanged and this spec passes.
// Reviewed 2026-11-05: subchat-view.ts lost the header "Move to sidebar" button (it is a chat-menu item now); leaving a sub is unchanged and this spec passes.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-11-05: subchat-view.ts names the tier in a sub's header line and hides Move to sidebar on a mirrored sub; the leave behaviour this spec drives is unchanged and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// asserts: src/views/sessions/session-controls.ts, src/views/sessions/subchat-view.ts, src/shared/chat/builtins/clear.ts, src/views/sessions/close-chat.ts, src/views/sessions/chat-menu.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, invokeCalls, mountView, runPaletteCommand, SESSIONS_BASE_INVOKE, sessionInstance, userMsg, assistantMsg } from "./harness";

// Leaving a sub's view must not end the sub. Ctrl+W goes back to the main chat and
// closes nothing, `/clear` is refused with a toast naming why (a sub's job is its
// brief), `/clear` on a main chat with a sub running starts no new chat under the
// daemon's close-approval card, and the header menu's Close still ends a sub on
// purpose. Drives the real sessions view at desktop and phone width.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 393, height: 852 };
const CWD = "C:/Projects/cv-site";

type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) => sessionInstance({ session_id: id, name, pid, cwd: CWD, ...over });
const MAIN = chat("main", "CV redesign", 101);
const FOOTER = chat("sub-footer", "Footer", 102, { subchat_of: "main", busy: false, awaiting: null });
const PLAIN = chat("plain", "Plain chat", 110);

function history(sessionId: string): unknown {
  const events = [userMsg(`ask for ${sessionId}`), assistantMsg(`${sessionId} says hello`)];
  return { events, oldest_seq: 0, newest_seq: events.length, has_more: false };
}

async function mount(page: Page, size: { width: number; height: number }, sessions: unknown[], clearResult: boolean): Promise<void> {
  await page.setViewportSize(size);
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: sessions,
      get_active_sessions: sessions,
      list_subchats_on: ["main"],
      list_pending_prompts: [],
      get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
      load_history_page: history("main"),
      context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
      list_slash_commands: [],
      list_auto_accept: [],
      confirm_question_rendered: null,
      send_message: null,
      cancel_turn: null,
      clear_session: clearResult,
    },
  });
  await page.evaluate((hist) => {
    const tauri = (window as unknown as { __TAURI__: any }).__TAURI__;
    const orig = tauri.core.invoke;
    tauri.core.invoke = (cmd: string, args: any) =>
      cmd === "load_history_page" ? Promise.resolve((hist as Record<string, unknown>)[args?.sessionId] ?? (hist as Record<string, unknown>).main) : orig(cmd, args);
  }, { main: history("main"), "sub-footer": history("sub-footer"), plain: history("plain") });
  await page.locator("#sessions-list li").first().waitFor();
  await page.waitForTimeout(250);
}

const row = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]`);
const title = (page: Page) => page.locator("#session-pane .session-header .title");
const backBtn = (page: Page) => page.locator("#session-pane .session-header .sub-back-btn");
const input = (page: Page) => page.locator(".session-composer .cc-typing-input");

async function openChat(page: Page, id: string, name: string): Promise<void> {
  await page.evaluate(() => document.querySelector(".view-sessions")?.setAttribute("data-mobile-pane", "list"));
  await row(page, id).click();
  await expect(title(page)).toHaveText(name);
  await input(page).waitFor({ state: "attached" });
}

async function openFooter(page: Page): Promise<void> {
  await openChat(page, "main", "cv-site");
  await page.locator("#session-pane .session-header .sub-count-btn").click();
  await page.locator('.sub-list-popover .sub-row[data-sub-id="sub-footer"]').click();
  await expect(backBtn(page)).toBeVisible();
  await expect(title(page)).toHaveText("Footer");
}

const calls = async (page: Page, cmd: string) => (await invokeCalls(page)).filter((c) => c.cmd === cmd);

for (const [label, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test.describe(`view-harness / leaving a sub's view (${label})`, () => {
    test("Ctrl+W goes back to the main chat and closes nothing", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER], false);
      await openFooter(page);
      await page.keyboard.press("Control+w");
      await expect(title(page)).toHaveText("cv-site");
      await expect(backBtn(page)).toHaveCount(0);
      // No confirm dialog, no close, and the sub is still a sub of the main chat.
      await expect(page.locator(".confirm-dialog, .cc-confirm, [role=dialog]")).toHaveCount(0);
      expect(await calls(page, "clear_session")).toEqual([]);
      expect(await calls(page, "cancel_turn")).toEqual([]);
      await capture(page, `sub-ctrl-w-back-${label}`);
    });

    test("Ctrl+W on an ordinary chat still asks to close it", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, PLAIN], false);
      await openChat(page, "plain", "Plain chat");
      await page.keyboard.press("Control+w");
      await expect(page.getByText("Close this chat?")).toBeVisible();
      expect(await calls(page, "clear_session")).toEqual([]);
    });

    test("/clear typed in a sub's view is refused with a toast and ends nothing", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER], false);
      await openFooter(page);
      await input(page).fill("/clear");
      await page.locator(".session-composer .composer-send").click();
      await expect(page.locator(".toast")).toContainText("defined by its brief");
      expect(await calls(page, "clear_session")).toEqual([]);
      expect(await calls(page, "start_session")).toEqual([]);
      // Still the sub, with its back arrow: nothing replaced the pane.
      await expect(title(page)).toHaveText("Footer");
      await expect(backBtn(page)).toBeVisible();
      await capture(page, `sub-clear-refused-${label}`);
    });

    test("/clear on a main chat whose sub is running starts no new chat while the daemon holds the close", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER], true);
      await openChat(page, "main", "cv-site");
      await input(page).fill("/clear");
      await page.locator(".session-composer .composer-send").click();
      await expect.poll(async () => (await calls(page, "clear_session")).length).toBe(1);
      await page.waitForTimeout(500);
      expect(await calls(page, "start_session")).toEqual([]);
      await expect(title(page)).toHaveText("cv-site");
      await expect(row(page, "main")).toHaveCount(1);
    });

    test("the header menu's Close still ends a sub on purpose", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER], false);
      await openFooter(page);
      // The open chat's own menu: the explicit way to close it.
      await runPaletteCommand(page, "Close session");
      await expect.poll(async () => (await calls(page, "clear_session")).length).toBe(1);
      expect((await calls(page, "clear_session"))[0]!.args).toMatchObject({ sessionId: "sub-footer" });
    });
  });
}
