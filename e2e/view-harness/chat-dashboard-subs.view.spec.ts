// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a chat waiting to become a main chat reads as one at once): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view reads as a plain chat, rules scoped to .pf-chatview): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// asserts: src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/chat-card.ts, src/views/sessions/chat-dashboard/features-card.css, src/views/sessions/chat-dashboard/sub-composer.ts, src/views/sessions/chat-dashboard/sub-card-menu.ts, src/views/sessions/chat-menu-items.ts, src/views/sessions/close-chat.ts, src/views/sessions/chat-dashboard/subs-source.ts, src/views/sessions/chat-heads.ts, src/shared/chat/composer.ts, src/views/sessions/sessions.css
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (Turn into main chat): chat-menu-items.ts offers it where no main chat covers the project and keeps Use subchats only on a main chat; nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-03 (Joe's pause on Plan lines: a pause mark where the age was, and a queued sub Joe paused says so): what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-24: model and effort are words, not a battery glyph (effort-battery.css is gone): the effort-colour test now asserts no avatar or head draws a battery.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-23 (merged Plan card): SubCardItem gained an optional steps list read from the sub's plan and the Subchats card is dropped only on a main chat the new Plan card covers; the cases below drive the card as before and it passes (run of every dependent spec).
// Reviewed 2026-11-22 (Turn into a project, pc-1806 step 8): chat-menu-items.ts gained one menu item, shown only for a No project chat; nothing this spec asserts changed, and it passes in the run of every spec that depends on that file.
// Reviewed 2026-11-21 (opened sub view tabs): the peek's media row and image grid became an Attachments tab (the dashboard's own four-tab card for that sub) beside a Plan tab; the cases below that drove the old thumbnail, "+N" and grid were rewritten for it.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-19 (pc-1789, the lightbox steps through a group of images with arrows, buttons and a swipe): the peek still draws its grid the same way and only the image click now hands the lightbox a list; run after the change and it passes.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12: closeChat now resolves true or false instead of nothing and its callers ignore it; nothing this spec asserts changed (not run here).
// Reviewed 2026-11-12 (Compact now): the chat menu gained a Compact now item; the sub card menu and pinned-sub shortcut this spec drives are unchanged and it passes.
// Reviewed 2026-11-12 (project main chat): the sidebar lists one Main chats row per project and the sessions mount re-reads each project's main-chat pointer; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (dash lane 3, code-check fixes): comment rewording, a transport case split and a deleted unused getter; nothing this spec asserts changed.
import { test, expect, type Page } from "@playwright/test";
import { invokeCalls, mountView, SESSIONS_BASE_INVOKE, sessionInstance, userMsg } from "./harness";

// What a main chat's dashboard lets Joe do with one sub: its message box in the Plan card's chat
// card (the chat's own Composer), the right-click menu on its trail icon, and a pinned sub's
// sidebar row.

const CWD = "C:/Projects/cv-site";
const MIN = 60_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) => sessionInstance({ session_id: id, name, pid, cwd: CWD, ...over });
const sub = (id: string, name: string, pid: number, over: Over = {}) =>
  chat(id, name, pid, { subchat_of: "main", busy: false, awaiting: null, started_at: ago(12 * MIN), ...over });

const PLAN = [
  { text: "Read", status: "done" }, { text: "Write", status: "done" }, { text: "Render", status: "active" },
  { text: "Verify", status: "pending" },
] as const;

const MAIN = chat("main", "CV redesign", 101);
const WORK = sub("sub-work", "Footer", 102, { busy: true, effort: "max", progress: { plan: [...PLAN] as never, state_since: ago(2 * MIN) } });
const ASK = sub("sub-ask", "Header", 103, { awaiting: "question" });
// Idle with no finish reads "stopped": the one live kind whose message box sends at once instead of holding the message.
const STOP = sub("sub-stop", "Colours", 105, { effort: "low", progress: { plan: null, state_since: ago(10 * MIN) } });

const SLASH_ENTRIES = [
  { name: "close", args: null, description: "Session retrospective", source: { kind: "user-skill" } },
  { name: "commit", args: null, description: "Commit changes", source: { kind: "user-skill" } },
];
const HISTORY = [userMsg("build the new CV site")];

function invokeFor(sessions: unknown[], extra: Record<string, unknown> = {}) {
  return {
    ...SESSIONS_BASE_INVOKE,
    list_instances: sessions,
    get_active_sessions: sessions,
    list_subchats_on: ["main"],
    load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
    load_dashboard_digest: { events: [] },
    context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
    list_subchat_cards: [], list_session_images: { images: [] }, list_chat_questions: { questions: [] },
    list_done_history: { subs: [], total: 0 }, list_previews: [],
    get_sub_brief: { brief: null },
    set_sub_pinned: null, freeze_session: null, unfreeze_session: null, cancel_turn: null, send_message: null, detach_window: null,
    ...extra,
  };
}

async function openMain(page: Page, sessions: unknown[], extra: Record<string, unknown> = {}): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountView(page, { view: "sessions", chatView: "dashboard", invoke: invokeFor(sessions, extra) });
  await page.locator(`#sessions-list li[data-session-id="main"]`).click();
  await page.locator("#session-pane .cdash-plan .pf-tabs").waitFor();
}

const plan = (page: Page) => page.locator("#session-pane .cdash-plan");
const icon = (page: Page, id: string) => plan(page).locator(`.pf-ti[data-chat="${id}"]`);
const msg = (page: Page) => plan(page).locator(".pf-card .pf-msg");
const box = (page: Page) => msg(page).locator(".composer-textarea");

test.describe("chat dashboard / a sub's message box and menu", () => {
  test("the message box is the chat's composer and sends to that sub", async ({ page }) => {
    await openMain(page, [MAIN, WORK, STOP]);
    await icon(page, "sub-stop").click();
    const field = box(page);
    await expect(field).toBeVisible();
    // The real thing: the "+" in the field and the Send chip, not a bare input.
    await expect(msg(page).locator(".composer-send")).toBeVisible();
    await expect(msg(page).locator(".composer-plus-in")).toBeVisible();
    await field.fill("use the new logo");
    await field.press("Enter");
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "send_message").length).toBe(1);
    const call = (await invokeCalls(page)).find((c) => c.cmd === "send_message")!;
    expect(call.args).toMatchObject({ sessionId: "sub-stop", blocks: [{ type: "text", text: "use the new logo" }] });
    await expect(field).toHaveValue("");

    // The send button sends too.
    await field.fill("and the footer");
    await msg(page).locator(".composer-send").click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "send_message").length).toBe(2);
  });

  test("a message to a sub that is mid-turn is held for it instead of failing", async ({ page }) => {
    await openMain(page, [MAIN, WORK]);
    await icon(page, "sub-work").click();
    const field = box(page);
    await field.fill("when you get to it");
    await field.press("Enter");
    await expect(field).toHaveValue("");
    await expect(page.locator(".toast, #toast-host .toast").filter({ hasText: "Footer" })).toBeVisible();
    expect((await invokeCalls(page)).filter((c) => c.cmd === "send_message")).toHaveLength(0);
    // Held for that sub (the held controller files it with the daemon), where the idle sweep sends it when the turn ends.
    await expect.poll(async () => (await invokeCalls(page)).some((c) => c.cmd === "add_held_message" && (c.args as { sessionId?: string }).sessionId === "sub-work")).toBe(true);
  });

  test("typing / in the message box lists skills, and picking one inserts it", async ({ page }) => {
    await openMain(page, [MAIN, WORK, STOP], { list_slash_commands: SLASH_ENTRIES });
    await icon(page, "sub-stop").click();
    const field = box(page);
    const popup = page.locator(".caret-popup:not([hidden])");
    // The box is on screen before its skill list has loaded, and only a keystroke reads the list again.
    await expect(async () => {
      await field.fill("");
      await field.fill("/cl");
      await expect(popup).toBeVisible({ timeout: 500 });
    }).toPass();
    await expect(popup.locator(".row .head")).toHaveText("/close");
    // Not cut off by the dashboard's scrolling column it opens upward inside.
    const pop = (await popup.boundingBox())!;
    const col = (await page.locator("#session-pane .cdash-right").boundingBox())!;
    expect(pop.y).toBeGreaterThanOrEqual(col.y - 1);
    await popup.locator(".row").click();
    await expect(field).toHaveValue("/close ");
  });

  test("a pasted image attaches to the message and goes to the sub with it", async ({ page }) => {
    await openMain(page, [MAIN, WORK, STOP], { paste_attachment: "C:/tmp/pasted.png" });
    await icon(page, "sub-stop").click();
    const field = box(page);
    await field.focus();
    await page.evaluate(() => {
      const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
      const file = new File([png], "paste.png", { type: "image/png" });
      const evt = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(evt, "clipboardData", {
        value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }], files: [file], types: ["Files"], getData: () => "" },
      });
      document.querySelector("#session-pane .pf-card .pf-msg .composer-textarea")!.dispatchEvent(evt);
    });
    await expect(msg(page).locator(".composer-attachments img")).toBeVisible();
    await field.fill("see this");
    // Previewing the image edits THIS box's draft in the caption, not the chat composer's.
    await msg(page).locator(".composer-attachments img").click();
    await expect(page.locator(".lightbox-composer")).toHaveValue("see this");
    await page.keyboard.press("Escape");
    await expect(page.locator(".lightbox-composer")).toHaveCount(0);
    await expect(field).toHaveValue("see this");
    await field.press("Enter");
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "send_message").length).toBe(1);
    const call = (await invokeCalls(page)).find((c) => c.cmd === "send_message")!;
    const blocks = (call.args as { blocks: Array<{ text: string }> }).blocks;
    expect(call.args).toMatchObject({ sessionId: "sub-stop" });
    expect(blocks[0]!.text).toBe("see this");
    expect(blocks[1]!.text).toMatch(/^<file:C:\/tmp\/pasted\.png::/);
    // The upload is filed under the sub, so the image lands in its chat folder.
    const upload = (await invokeCalls(page)).find((c) => c.cmd === "paste_attachment")!;
    expect(upload.args).toMatchObject({ sessionId: "sub-stop" });
  });

  test("a keystroke aimed at nothing lands in the chat's own composer once, not in the sub's box", async ({ page }) => {
    await openMain(page, [MAIN, WORK]);
    await icon(page, "sub-work").click();
    // The chat's composer mounts again AFTER the sub's box exists (a reselect does this), so a
    // second type-anywhere relay on the sub's box would now run first and take the key.
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/active-session-composer.ts");
      mod.mountComposer(document.querySelector<HTMLElement>("#session-pane")!, { session_id: "main", cwd: "C:/Projects/cv-site" } as never, "main", false);
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await page.keyboard.press("q");
    const own = page.locator("#session-pane .session-composer .composer-textarea");
    await expect(own).toHaveValue("q");
    await expect(box(page)).toHaveValue("");
  });

  test("a redraw while a sub's chat card is open keeps what was typed", async ({ page }) => {
    await openMain(page, [MAIN, WORK]);
    await icon(page, "sub-work").click();
    await box(page).fill("half a thought");
    await page.evaluate(() => (window as unknown as { __ccListeners: Map<string, Set<(e: { payload: unknown }) => void>> }).__ccListeners.get("instances-changed")?.forEach((cb) => cb({ payload: [] })));
    await page.waitForTimeout(300);
    await expect(box(page)).toHaveValue("half a thought");
  });

  test("the right-click menu lists the eight actions and each one acts on that sub", async ({ page }) => {
    await openMain(page, [MAIN, WORK, STOP], { clear_session: false });
    await icon(page, "sub-work").click({ button: "right" });
    const menu = page.locator(".sx-menu");
    await expect(menu.locator(".smore-item")).toHaveText([
      "Open", "Open in new window", "Latest preview", "Pause", "Pin to sidemenu", "Stop this turn", "Change model", "Change effort", "Close",
    ]);
    await menu.locator(".smore-item", { hasText: "Pause" }).click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "freeze_session").length).toBe(1);
    expect((await invokeCalls(page)).find((c) => c.cmd === "freeze_session")!.args).toMatchObject({ sessionId: "sub-work" });

    await icon(page, "sub-work").click({ button: "right" });
    await page.locator(".sx-menu .smore-item", { hasText: "Pin to sidemenu" }).click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "set_sub_pinned").length).toBe(1);
    expect((await invokeCalls(page)).find((c) => c.cmd === "set_sub_pinned")!.args).toMatchObject({ sessionId: "sub-work", pinned: true });

    await icon(page, "sub-work").click({ button: "right" });
    await page.locator(".sx-menu .smore-item", { hasText: "Stop this turn" }).click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "cancel_turn").length).toBe(1);

    await icon(page, "sub-work").click({ button: "right" });
    await page.locator(".sx-menu .smore-item", { hasText: "Open in new window" }).click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "detach_window").length).toBe(1);

    // A busy sub would first ask to discard its turn; an idle one closes at once.
    await icon(page, "sub-stop").click({ button: "right" });
    await page.locator(".sx-menu .smore-item", { hasText: "Close" }).click();
    // Close ends the sub through the app's own close path; the sub is sent no message.
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "clear_session").length).toBe(1);
    expect((await invokeCalls(page)).find((c) => c.cmd === "clear_session")!.args).toMatchObject({ sessionId: "sub-stop" });
    expect((await invokeCalls(page)).filter((c) => c.cmd === "send_message")).toEqual([]);
  });

  test("a pinned sub gets a sidebar row; an unpinned one has none", async ({ page }) => {
    await openMain(page, [MAIN, { ...WORK, pinned_to_sidebar: true }, ASK]);
    await expect(page.locator(`#sessions-list li[data-session-id="sub-work"]`)).toHaveCount(1);
    await expect(page.locator(`#sessions-list li[data-session-id="sub-ask"]`)).toHaveCount(0);
    // The pinned one reads Unpin in its menu.
    await icon(page, "sub-work").click({ button: "right" });
    await expect(page.locator(".sx-menu .smore-item", { hasText: "Unpin from sidemenu" })).toBeVisible();
  });

  test("opening a sub's chat card does not focus the message box", async ({ page }) => {
    await openMain(page, [MAIN, WORK]);
    await icon(page, "sub-work").click();
    await expect(box(page)).not.toBeFocused();
  });

  test("a chat's head draws no model battery", async ({ page }) => {
    const plain = chat("plain", "Plain chat", 110, { effort: "xhigh" });
    await openMain(page, [MAIN, WORK, plain]);
    const row = page.locator(`#sessions-list li[data-session-id="plain"]`);
    await expect(row).toBeVisible();
    await expect(row.locator(".session-model-battery, .chat-head-battery")).toHaveCount(0);
  });

  test("Open on a sub's menu reads it in place", async ({ page }) => {
    await openMain(page, [MAIN, WORK]);
    await icon(page, "sub-work").click({ button: "right" });
    await page.locator(".sx-menu .smore-item", { hasText: /^Open$/ }).click();
    await expect(page.locator("#session-pane .session-header .sub-back-btn")).toBeVisible();
  });
});
