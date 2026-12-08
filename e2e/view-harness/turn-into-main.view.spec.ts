// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// asserts: src/views/sessions/turn-into-main.ts, src/views/sessions/turn-into-main-model.ts, src/views/sessions/turn-into-main.css, src/views/sessions/chat-menu-items.ts, src/views/command-palette/sources.ts, src/views/sessions/move-into-main.ts, src/views/sessions/project-main-chats.ts, src/views/sessions/session-header.ts, src/views/sessions/chat-heads.ts, src/views/sessions/subchat-view.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, fireEvent, invokeCalls, mountView, mountViewPhone, openPaletteFor, paletteRow, SESSIONS_BASE_INVOKE, sessionInstance, userMsg, assistantMsg } from "./harness";

// "Turn into main chat": offered only where no main chat covers the project. A project chat turns
// in place (or hands off); a No project chat picks a new project, an existing one or No project,
// and a move calls promote_to_project. The daemon's answers are canned here.

const VAULT = "C:/Users/joe/Documents/ObsidianVault";
const SCRATCH = sessionInstance({ session_id: "scratch", name: "Shop idea", pid: 101, cwd: VAULT, project_id: "vault" });
const PLAIN = sessionInstance({ session_id: "proj", name: "CV chat", pid: 102, cwd: "C:/Projects/cv-site", project_id: "p1" });
const MAIN = sessionInstance({ session_id: "main2", name: "Blog main", pid: 103, cwd: "C:/Projects/blog", project_id: "p2" });
const SIDE = sessionInstance({ session_id: "side", name: "Typo fix", pid: 104, cwd: "C:/Projects/blog", project_id: "p2" });

const preview = (over: Record<string, unknown> = {}) => ({
  project_name: "cv-site", no_project: false, context_pct: 18, forks: true,
  moved: { subs: 0, remote_subs: 0, cards: 0 }, stays_behind: [], projects: [], projects_root: "C:/Projects", ...over,
});

const SCRATCH_PREVIEW = preview({
  project_name: "ObsidianVault", no_project: true, context_pct: 62, moved: { subs: 2, remote_subs: 0, cards: 1 },
  projects: [{ name: "portfolio", path: "C:/Projects/portfolio" }],
});

async function mountChat(page: Page, openId: string, turnPreview: Record<string, unknown>, chatView?: "dashboard"): Promise<void> {
  const sessions = [SCRATCH, PLAIN, MAIN, SIDE];
  await page.setViewportSize({ width: 1280, height: 800 });
  const events = [userMsg("an idea"), assistantMsg("a reply")];
  await mountView(page, {
    view: "sessions",
    chatView,
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: sessions,
      get_active_sessions: sessions,
      list_subchats_on: ["main2"],
      list_pending_prompts: [],
      get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
      load_history_page: { events, oldest_seq: 0, newest_seq: events.length, has_more: false },
      context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
      list_slash_commands: [],
      list_auto_accept: [],
      confirm_question_rendered: null,
      turn_main_preview: turnPreview,
      turn_into_main: { ok: true },
      pick_folder: "D:/Work",
      promote_to_project: {
        ok: true,
        result: { project_id: "p9", project_path: "C:/Projects/shop-site", successor_id: "new", forked: true, moved: { subs: 2, remote_subs: 0, cards: 1 }, stays_behind: [] },
      },
    },
  });
  await page.locator("#sessions-list li").first().waitFor();
  await page.locator(`#sessions-list li[data-session-id="${openId}"]`).click();
  await page.locator(".session-composer .cc-typing-input").waitFor({ state: "attached" });
}

const dialog = (page: Page) => page.locator("[data-turn-into-main]");
const go = (page: Page) => dialog(page).locator("[data-tim-go]");
const handOff = (page: Page) => dialog(page).locator("[data-tim-handoff]");
const line = (page: Page) => dialog(page).locator("[data-tim-handoff-line]");
const calls = async (page: Page, cmd: string) => (await invokeCalls(page)).filter((c) => c.cmd === cmd).map((c) => c.args);
/** The switch's input is visually hidden behind its slider. */
const flip = (page: Page) => dialog(page).locator(".tim-switch-row .slider").click();

async function open(page: Page, label = "Turn into main chat"): Promise<void> {
  await openPaletteFor(page, label);
  await paletteRow(page, label).click();
  await expect(dialog(page)).toBeVisible();
}

test("a project chat with little context turns into its main chat in place", async ({ page }) => {
  await mountChat(page, "proj", preview());
  await open(page);
  await expect(dialog(page).locator(".tim-lead")).toContainText("Makes this chat the main chat of cv-site");
  await expect(dialog(page).locator("[data-tim-target]")).toHaveCount(0);
  await expect(handOff(page)).not.toBeChecked();
  await expect(line(page)).toHaveText("18% context used: this chat stays");
  await page.waitForTimeout(400);
  await capture(page, "turn-into-main-project-chat");
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "turn_into_main")).toEqual([{ sessionId: "proj", handOff: false }]);
  // The daemon's next push: the open pane's header takes the project's face without being rebuilt.
  await page.locator(".session-messages").evaluate((el) => el.setAttribute("data-same-pane", ""));
  await fireEvent(page, "instances-changed", [{}]);
  await expect(page.locator(".session-header.is-project-main .meta-proj")).toHaveText("cv-site");
  await expect(page.locator(".session-messages[data-same-pane]")).toHaveCount(1);
});

test("high context starts the hand-off switch on, and the switch overrides it", async ({ page }) => {
  await mountChat(page, "proj", preview({ context_pct: 71 }));
  await open(page);
  await expect(handOff(page)).toBeChecked();
  await expect(line(page)).toHaveText("71% context used: this chat writes it, then closes into History");
  await expect(dialog(page).locator(".tim-lead")).toContainText("Makes a fresh chat the main chat of cv-site");
  await page.waitForTimeout(400);
  await capture(page, "turn-into-main-project-hand-off");
  await flip(page);
  await expect(handOff(page)).not.toBeChecked();
  await flip(page);
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "turn_into_main")).toEqual([{ sessionId: "proj", handOff: true }]);
});

test("a chat whose project has a main chat is not offered it", async ({ page }) => {
  await mountChat(page, "side", preview());
  await openPaletteFor(page, "Move into main chat");
  await expect(paletteRow(page, "Move into main chat")).toHaveCount(1);
  // Ctrl+Shift+P would close the open palette, so the second search reuses its box.
  await page.locator(".cp-overlay .cp-input").fill("Turn into main chat");
  await expect(paletteRow(page, "Move into main chat")).toHaveCount(0);
  await expect(paletteRow(page, "Turn into main chat")).toHaveCount(0);
});

test("a No project chat creates a new project once it has a name", async ({ page }) => {
  await mountChat(page, "scratch", SCRATCH_PREVIEW);
  await open(page);
  await expect(go(page)).toHaveText("Create project and main chat");
  await expect(go(page)).toBeDisabled();
  await expect(handOff(page)).toBeChecked();
  await expect(dialog(page).locator("[data-tim-moves]")).toContainText("Moves with it: 2 subs, 1 sub card");
  await dialog(page).locator("[data-tim-name]").fill("a/b");
  await expect(dialog(page).locator("[data-tim-parent]")).toContainText("cannot be a folder name");
  await expect(go(page)).toBeDisabled();
  await dialog(page).locator("[data-tim-name]").fill("shop-site");
  await expect(dialog(page).locator("[data-tim-parent]")).toContainText("Created in C:/Projects");
  await expect(go(page)).toBeEnabled();
  await page.waitForTimeout(400);
  await capture(page, "turn-into-main-new-project");
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "promote_to_project")).toEqual([{ sessionId: "scratch", path: "C:/Projects/shop-site", handOff: true }]);
});

test("another parent folder can be chosen for the new project", async ({ page }) => {
  await mountChat(page, "scratch", SCRATCH_PREVIEW);
  await open(page);
  await dialog(page).locator("[data-tim-name]").fill("shop-site");
  await dialog(page).locator("[data-tim-choose]").click();
  await expect(dialog(page).locator("[data-tim-parent]")).toContainText("Created in D:/Work");
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "promote_to_project")).toEqual([{ sessionId: "scratch", path: "D:/Work/shop-site", handOff: true }]);
});

test("a No project chat can join an existing project that has no main chat", async ({ page }) => {
  await mountChat(page, "scratch", SCRATCH_PREVIEW);
  await open(page);
  await dialog(page).locator("[data-tim-target]").selectOption({ label: "Existing: portfolio" });
  await expect(dialog(page).locator("[data-tim-new]")).toHaveAttribute("inert", "");
  await expect(go(page)).toHaveText("Make main chat in portfolio");
  await page.waitForTimeout(400);
  await capture(page, "turn-into-main-existing-project");
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "promote_to_project")).toEqual([{ sessionId: "scratch", path: "C:/Projects/portfolio", handOff: true }]);
});

test("a No project chat can stay where it is", async ({ page }) => {
  await mountChat(page, "scratch", SCRATCH_PREVIEW);
  await open(page);
  await dialog(page).locator("[data-tim-target]").selectOption({ label: "No project (stays here)" });
  await expect(dialog(page).locator("[data-tim-moves]")).toHaveAttribute("inert", "");
  await expect(line(page)).toHaveText("62% context used: this chat writes it, then closes into History");
  await expect(go(page)).toHaveText("Turn into main chat");
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "turn_into_main")).toEqual([{ sessionId: "scratch", handOff: true }]);
});

test("a refusal from the daemon stays in the dialog, which stays open", async ({ page }) => {
  await mountChat(page, "proj", preview());
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (c: string, a?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const original = core.invoke;
    core.invoke = (cmd, args) => (cmd === "turn_into_main" ? Promise.reject(new Error("This project already has a main chat")) : original(cmd, args));
  });
  await open(page);
  await go(page).click();
  await expect(dialog(page).locator("[data-tim-error]")).toContainText("This project already has a main chat");
  await expect(go(page)).toBeEnabled();
  await page.waitForTimeout(300);
  await capture(page, "turn-into-main-refused");
});

const WAITING_MOVE = {
  folder: "C:/Projects/shop-site", project_id: "p9", project_name: "shop-site", hand_off: false, was_main: false, failed: null,
};

/** What the daemon pushes when a chat's row and the set of mode-on chats change. */
async function push(page: Page, chat: typeof SCRATCH, mainIds: string[]): Promise<void> {
  await page.evaluate(({ rows, ids }) => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (c: string, a?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const original = core.invoke;
    core.invoke = (cmd, args) => {
      if (cmd === "list_instances" || cmd === "get_active_sessions") return Promise.resolve(rows);
      if (cmd === "list_subchats_on") return Promise.resolve(ids);
      return original(cmd, args);
    };
  }, { rows: [chat, PLAIN, MAIN, SIDE], ids: mainIds });
  await fireEvent(page, "subchats-on-changed", [{}]);
  await fireEvent(page, "instances-changed", [{}]);
}

test("confirming on a working chat reads like a finished switch", async ({ page }) => {
  await mountChat(page, "scratch", SCRATCH_PREVIEW);
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (c: string, a?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const original = core.invoke;
    core.invoke = (cmd, args) =>
      cmd === "promote_to_project" ? Promise.resolve({ ok: true, pending: true, project_path: "C:/Projects/shop-site" }) : original(cmd, args);
  });
  await open(page);
  await dialog(page).locator("[data-tim-name]").fill("shop-site");
  await expect(dialog(page)).not.toContainText("still working");
  await go(page).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveText('Now the project "shop-site". A hand-off is being written for a fresh main chat.');

  // The daemon's next push: the open chat reads as that project's main chat, in the same pane.
  await page.locator(".session-composer .cc-typing-input").fill("half a thought");
  await page.locator(".session-messages").evaluate((el) => el.setAttribute("data-same-pane", ""));
  await push(page, { ...SCRATCH, busy: true, turning_main: WAITING_MOVE }, ["main2", "scratch"]);
  await expect(page.locator(".session-header.is-project-main .meta-proj")).toHaveText("shop-site");
  await expect(page.locator(".session-header [data-proj-face]")).toHaveAttribute("data-proj-face", "C:/Projects/shop-site");
  await expect(page.locator('#sessions-list li[data-session-id="scratch"] [data-proj-face]')).toHaveAttribute("data-proj-face", "C:/Projects/shop-site");
  await expect(page.locator("body")).not.toContainText(/once its work ends|still working|switching/i);
  await expect(page.locator(".toast")).toHaveCount(0, { timeout: 8000 });
  await capture(page, "turn-into-main-looks-switched");

  // A switch that fails stops looking like one; what Joe had typed stays throughout.
  await push(page, { ...SCRATCH, turning_main: { ...WAITING_MOVE, failed: "no" } } as typeof SCRATCH, ["main2"]);
  await expect(page.locator(".session-header .meta-proj")).toHaveText("No project");
  await expect(page.locator(".session-header.is-project-main")).toHaveCount(0);
  await expect(page.locator(".session-composer .cc-typing-input")).toHaveValue("half a thought");
  await expect(page.locator(".session-messages[data-same-pane]")).toHaveCount(1);
});

test("a chat with a waiting switch opens as the project's dashboard, like any main chat", async ({ page }) => {
  await mountChat(page, "scratch", SCRATCH_PREVIEW, "dashboard");
  await expect(page.locator(".cdash")).toBeVisible();
  await push(page, { ...SCRATCH, busy: true, turning_main: WAITING_MOVE }, ["main2", "scratch"]);
  await expect(page.locator(".session-header.is-project-main .meta-proj")).toHaveText("shop-site");
  await expect(page.locator(".cdash")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/once its work ends|still working|switching/i);
  await page.mouse.move(700, 500);
  await page.waitForTimeout(600);
  await capture(page, "turn-into-main-looks-switched-dashboard");
});

test("on the phone a chat with a waiting switch reads as the project's main chat", async ({ page }) => {
  const waiting = { ...PLAIN, busy: true, turning_main: { folder: null, project_id: "p1", project_name: "cv-site", hand_off: true, was_main: false, failed: null } };
  const events = [userMsg("an idea"), assistantMsg("a reply")];
  await page.setViewportSize({ width: 390, height: 844 });
  await mountViewPhone(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [waiting],
      get_active_sessions: [waiting],
      list_subchats_on: ["proj"],
      list_pending_prompts: [],
      get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
      load_history_page: { events, oldest_seq: 0, newest_seq: events.length, has_more: false },
      list_slash_commands: [],
      list_auto_accept: [],
    },
  });
  await page.locator('#sessions-list li[data-session-id="proj"]').click();
  await expect(page.locator(".session-header.is-project-main .meta-proj")).toHaveText("cv-site");
  await expect(page.locator("body")).not.toContainText(/once its work ends|still working|switching/i);
  await page.waitForTimeout(400);
  await capture(page, "turn-into-main-looks-switched-phone");
});
