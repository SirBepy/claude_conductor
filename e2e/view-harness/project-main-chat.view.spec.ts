// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a chat waiting to become a main chat reads as one at once): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04: a failed draft or held send keeps one copy of its text; what this spec asserts is unchanged.
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-23 (the No project dashboard door lists every main chat there, put-away ones too, and the Open main chat button passes its element on): a project's single door is unchanged and passes.
// Reviewed 2026-11-23 (No project main chats each stand alone): only a draft in the No project (vault) folder and its own main chats changed (covered in scratch-main-chat.view.spec.ts); nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-21 (scratch main chat, pc-1806 step 7): only a draft in the No project (vault) folder changed (plain by default, its own switch, covered in scratch-main-chat.view.spec.ts); these drafts are in a project folder, so nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-16 (chat heads, pc-1769): the Main chats group is the head kind "main"; the pointer logic these tests assert is unchanged.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-13 (project settings lost the Check a sub's work row, Connectors became 'claude.ai connectors' with a hint, a group's divider skips hidden groups, a draft's rail holds only This chat): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-13: sessions-wiring now wires the rate-limit banner to changeAccountForSession (setOnSwitchAccount) instead of setOnMoved; nothing this spec drives changed.
// Reviewed 2026-11-13 (suggestion rows hide while the box holds text or an attachment: composer-typing.ts, draft chip row `data-typing`): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (the /close quick-reply chip and the close-failed state are removed from the sessions list, hover card and chat chrome; a sub card's Close calls closeChat): nothing this spec asserts changed. It passes.
// asserts: src/views/sessions/draft-subchats.ts, src/views/sessions/project-main-chats.ts, src/views/sessions/pending-pane-composer.ts, src/views/sessions/chat-heads.ts, src/views/sessions/sessions-wiring.ts, src/views/sessions/sessions-initial-load.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, invokeCalls, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// A project knows its main chat (D1): a new chat in a project that has a live main
// chat shows "Goes to <title>, <project>'s main chat" where Use subchats sits, with a
// Plain chat instead switch; sending goes to that main chat. The sidebar's Main chats
// group lists one row per project.

const CWD = "C:/Projects/alpha";
const OTHER_CWD = "C:/Projects/beta";

const MAIN = sessionInstance({ session_id: "main-1", name: "CV redesign", pid: 101, cwd: CWD, project_id: "p-alpha", busy: false, awaiting: "done" });
const OLDER_MAIN = sessionInstance({ session_id: "main-0", name: "Older main", pid: 100, cwd: CWD, project_id: "p-alpha", busy: false, awaiting: "done" });
const BETA_MAIN = sessionInstance({ session_id: "beta-main", name: "Beta work", pid: 102, cwd: OTHER_CWD, project_id: "p-beta", busy: false, awaiting: "done" });
const PLAIN = sessionInstance({ session_id: "plain", name: "Plain chat", pid: 103, cwd: CWD, project_id: "p-alpha", busy: false, awaiting: "done" });

const PROJECTS = [
  { id: "p-alpha", path: CWD, name: "alpha", default_model: null, default_effort: null, main_chat_id: "main-1" },
  { id: "p-beta", path: OTHER_CWD, name: "beta", default_model: null, default_effort: null, main_chat_id: "beta-main" },
];

function invoke(sessions: unknown[], on: string[], projects: unknown[] = PROJECTS) {
  return {
    ...SESSIONS_BASE_INVOKE,
    list_instances: sessions,
    get_active_sessions: sessions,
    list_subchats_on: on,
    list_projects: projects,
    // A group's dashboard has no settings rail, so the slot is the row above the box.
    dashboard_list_targets: [{
      target: { kind: "group", id: "g-alpha", name: "alpha", repos: [{ cwd: CWD, name: "alpha", project_id: null }] },
      last_active_ms: 0, live_count: 0, question_count: 0, working_count: 0,
    }],
    start_session: "real-new",
    send_message: null,
    set_auto_accept: null,
    set_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" },
    clear_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" },
    get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
    load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    context_status: null,
    list_slash_commands: [],
    list_auto_accept: [],
  };
}

async function openDraft(page: Page, sessions: unknown[], on: string[], projects?: unknown[]): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountView(page, { view: "sessions", invoke: invoke(sessions, on, projects) });
  await page.waitForFunction(() => typeof (window as unknown as { __launchDraftForTest?: unknown }).__launchDraftForTest === "function");
  await page.evaluate(() => {
    (window as unknown as { __launchDraftForTest: (p: { path: string; name: string }, c: Record<string, unknown>) => void })
      .__launchDraftForTest({ path: "C:/Projects/alpha", name: "alpha" }, { model: "sonnet", effort: "low", accountId: "acc1", subchatsOn: true });
  });
  await page.locator("#session-pane .session-composer .composer-textarea").waitFor();
}

const route = (page: Page) => page.locator("#session-pane .draft-main-route");
const useRow = (page: Page) => page.locator("#session-pane .draft-subchats");
const plainSwitch = (page: Page) => route(page).locator(".slider");
const send = async (page: Page, text: string): Promise<void> => {
  await page.locator("#session-pane .session-composer .composer-textarea").fill(text);
  await page.locator("#session-pane .session-composer .composer-send").click();
};

test.describe("view-harness / a new chat goes to the project's main chat", () => {
  test("the draft shows where it goes in place of Use subchats", async ({ page }) => {
    await openDraft(page, [MAIN, PLAIN], ["main-1"]);
    await expect(route(page)).toBeVisible();
    await expect(route(page).locator(".dmr-line")).toHaveText("Goes to alpha's main chat");
    await expect(route(page).locator("input")).not.toBeChecked();
    await expect(useRow(page)).toBeHidden();
    await capture(page.locator("#session-pane"), "draft-goes-to-main-chat");
  });

  test("sending goes to the main chat, starts nothing, and opens that chat", async ({ page }) => {
    await openDraft(page, [MAIN, PLAIN], ["main-1"]);
    await send(page, "add a contact form");
    await expect.poll(async () => (await invokeCalls(page)).some((c) => c.cmd === "send_message")).toBe(true);
    const calls = await invokeCalls(page);
    expect(calls.some((c) => c.cmd === "start_session")).toBe(false);
    const sent = calls.find((c) => c.cmd === "send_message")!.args as { sessionId: string };
    expect(sent.sessionId).toBe("main-1");
    // The draft is gone and the main chat is the open pane.
    await expect(page.locator("#session-pane .draft-main-route")).toHaveCount(0);
    await expect(page.locator('#sessions-list li[data-session-id="main-1"]')).toHaveClass(/active/);
  });

  test("a frozen main chat is woken before the message goes to it", async ({ page }) => {
    await openDraft(page, [{ ...MAIN, frozen: true }, PLAIN], ["main-1"]);
    await page.evaluate(() => {
      const w = window as unknown as { __ccInvokeCalls: unknown[]; __TAURI__: { core: { invoke: (c: string, a?: unknown) => Promise<unknown> } } };
      const core = w.__TAURI__.core;
      const orig = core.invoke;
      core.invoke = (cmd, args) => {
        if (cmd !== "unfreeze_session") return orig(cmd, args);
        w.__ccInvokeCalls.push({ cmd, args });
        return Promise.resolve(null);
      };
    });
    await send(page, "wake up and add a footer");
    await expect.poll(async () => (await invokeCalls(page)).some((c) => c.cmd === "send_message")).toBe(true);
    const cmds = (await invokeCalls(page)).map((c) => c.cmd);
    expect(cmds.indexOf("unfreeze_session")).toBeGreaterThanOrEqual(0);
    expect(cmds.indexOf("unfreeze_session")).toBeLessThan(cmds.indexOf("send_message"));
  });

  test("Plain chat instead starts a chat of its own with the mode off", async ({ page }) => {
    await openDraft(page, [MAIN, PLAIN], ["main-1"]);
    await plainSwitch(page).click();
    await expect(route(page).locator("input")).toBeChecked();
    await expect(route(page).locator(".dmr-line")).toHaveText("A plain chat, not alpha's main chat");
    await capture(page.locator("#session-pane"), "draft-plain-chat-instead");
    await send(page, "quick question");
    await expect.poll(async () => (await invokeCalls(page)).some((c) => c.cmd === "start_session")).toBe(true);
    const calls = await invokeCalls(page);
    expect(calls.some((c) => c.cmd === "send_message")).toBe(false);
    expect(calls.find((c) => c.cmd === "start_session")!.args).toMatchObject({ subchatsOn: false });
  });

  test("a project with no main chat keeps the Use subchats switch and starts its own chat", async ({ page }) => {
    await openDraft(page, [PLAIN], [], [{ ...PROJECTS[0], main_chat_id: null }]);
    await expect(useRow(page)).toBeVisible();
    await expect(route(page)).toBeHidden();
    await send(page, "build the site");
    await expect.poll(async () => (await invokeCalls(page)).some((c) => c.cmd === "start_session")).toBe(true);
    expect((await invokeCalls(page)).some((c) => c.cmd === "send_message")).toBe(false);
  });

  test("a draft opened with its own message (a card chat, /pickup) starts a fresh chat, not a message to the main chat", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, { view: "sessions", invoke: invoke([MAIN, PLAIN], ["main-1"]) });
    await page.waitForFunction(() => typeof (window as unknown as { __launchDraftForTest?: unknown }).__launchDraftForTest === "function");
    await page.evaluate(() => {
      (window as unknown as { __launchDraftForTest: (p: { path: string; name: string }, c: Record<string, unknown>) => void })
        .__launchDraftForTest({ path: "C:/Projects/alpha", name: "alpha" }, { model: "sonnet", effort: "low", accountId: "acc1", subchatsOn: true, autoAccept: false, initialMessage: "/pickup" });
    });
    await expect.poll(async () => (await invokeCalls(page)).some((c) => c.cmd === "start_session")).toBe(true);
    expect((await invokeCalls(page)).some((c) => c.cmd === "send_message")).toBe(false);
  });

  test("a pointer to a chat that closed is ignored", async ({ page }) => {
    const closed = { ...MAIN, ended_at: "2026-11-12T10:00:00Z" };
    await openDraft(page, [closed, PLAIN], ["main-1"]);
    await expect(useRow(page)).toBeVisible();
    await expect(route(page)).toBeHidden();
  });
});

test.describe("view-harness / the stack lists one main head per project", () => {
  // The Main chats group is a head kind now: data-head-kind="main" on the head.
  const kindOf = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]`).getAttribute("data-head-kind");

  test("only the chat a project points at is a main head; a second mode-on chat in it is a plain head", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, { view: "sessions", invoke: invoke([MAIN, OLDER_MAIN, BETA_MAIN, PLAIN], ["main-1", "main-0", "beta-main"]) });
    await page.locator("#sessions-list li").first().waitFor();
    // The pointers hydrate after boot and redraw the list.
    await expect.poll(() => kindOf(page, "main-0")).not.toBe("main");
    expect(await kindOf(page, "main-1")).toBe("main");
    expect(await kindOf(page, "beta-main")).toBe("main");
    const mains = await page.locator('#sessions-list li[data-head-kind="main"]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.sessionId!));
    expect(mains.sort()).toEqual(["beta-main", "main-1"]);
    await capture(page.locator("#sessions-list"), "main-chats-one-row-per-project");
  });

  test("with no pointers loaded, every mode-on chat is still a main head", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, { view: "sessions", invoke: invoke([MAIN, OLDER_MAIN, PLAIN], ["main-1", "main-0"], []) });
    await page.locator("#sessions-list li").first().waitFor();
    await page.waitForTimeout(300);
    expect(await kindOf(page, "main-1")).toBe("main");
    expect(await kindOf(page, "main-0")).toBe("main");
  });
});
