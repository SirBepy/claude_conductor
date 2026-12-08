// Reviewed 2026-12-08 (each animated list keeps its own closing rows, and the chat list popover closes when the pill is rebuilt): nothing this spec asserts changed, run after it and passing.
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
// Reviewed 2026-12-04: a failed draft or held send keeps one copy of its text; what this spec asserts is unchanged.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-21 (the closed toggle's number no longer counts hidden chats): the last case asserts that now.
// asserts: src/views/sessions/chat-heads.ts, src/views/sessions/chat-heads.css, src/views/sessions/sidebar.ts, src/views/sessions/hidden-sessions-sync.ts, src/views/sessions/sidebar-anim.ts
import { test, expect, type Locator, type Page } from "@playwright/test";
import { capture, fireEvent, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The idle rule (docs/architecture/chat-dashboard.md, "Idle chats hide themselves") runs in the
// daemon: it puts an idle chat into the shared hidden list and broadcasts `hidden_chats_changed`.
// The heads only have to draw that like a hand-hide: the head leaves with the exit motion, the
// eye head's count grows, a hidden chat draws no number, and a chat that comes back enters again.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 800 };

type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) =>
  sessionInstance({ session_id: id, name, pid, cwd: `C:/Projects/${name.toLowerCase()}`, awaiting: "done", ...over });

const SESSIONS = [
  chat("a", "Alpha", 101, { busy: true, awaiting: null }),
  chat("b", "Bravo", 102),
  chat("c", "Charlie", 103),
];

const INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: SESSIONS, get_active_sessions: SESSIONS,
  get_project_icon: null,
  get_project_tech: null,
  get_hidden_chats: { sessions: [], projects: [] },
  update_hidden_chats: { sessions: [], projects: [] },
};

const head = (page: Page, id: string): Locator => page.locator(`#sessions-list li[data-session-id="${id}"]`);
const eye = (page: Page): Locator => page.locator("#sessions-list li[data-heads-hidden]");
const back = (page: Page): Locator => page.locator("#sessions-list li[data-heads-back]");

async function mount(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await mountView(page, { view: "sessions", invoke: INVOKE });
  await head(page, "b").waitFor();
}

/** The daemon's `hidden_chats_changed` push, as the transport hands it to the page. */
async function daemonHides(page: Page, ids: string[]): Promise<void> {
  await fireEvent(page, "hidden-chats-changed", [{ sessions: ids, projects: [] }]);
}

/** Records every head that ever carried `row-exiting` or `row-entering`, so a motion that is over
 *  by the time the test looks still counts. */
async function watchMotion(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __motion: Record<string, string[]> };
    w.__motion = {};
    new MutationObserver((records) => {
      for (const r of records) {
        const el = r.target as HTMLElement;
        const id = el.dataset?.sessionId;
        if (!id) continue;
        for (const cls of ["row-exiting", "row-entering"]) {
          if (el.classList.contains(cls)) (w.__motion[id] ??= []).includes(cls) || w.__motion[id].push(cls);
        }
      }
    }).observe(document.querySelector("#sessions-list")!, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true });
  });
}

const motionOf = (page: Page, id: string): Promise<string[]> =>
  page.evaluate((sid) => (window as unknown as { __motion: Record<string, string[]> }).__motion[sid] ?? [], id);

for (const [label, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test.describe(`view-harness / idle chats hide themselves (${label})`, () => {
    test("an idle chat the daemon hides leaves the stack with the exit motion and the eye head counts it", async ({ page }) => {
      await mount(page, size);
      await expect(eye(page)).toHaveCount(0);
      await watchMotion(page);

      await daemonHides(page, ["b"]);

      await expect(head(page, "b")).toHaveCount(0);
      await expect(head(page, "c")).toBeVisible();
      await expect(eye(page).locator(".chat-head-count")).toHaveText("1");
      expect(await motionOf(page, "b"), "it leaves the way a hand-hide does, not by popping out").toContain("row-exiting");
      await capture(page, `chat-heads-auto-hide-left-${label}`);
    });

    test("the hidden view lists it with no number, and a new turn brings it back with the enter motion", async ({ page }) => {
      await mount(page, size);
      await daemonHides(page, ["b"]);
      await eye(page).click();
      await expect(head(page, "b")).toBeVisible();
      await expect(head(page, "b").locator(".chat-head-tag .ht-n")).toHaveCount(0);
      await capture(page, `chat-heads-auto-hide-hidden-view-${label}`);

      await back(page).click();
      await watchMotion(page);
      await daemonHides(page, []);

      await expect(head(page, "b")).toBeVisible();
      await expect(eye(page)).toHaveCount(0);
      expect(await motionOf(page, "b")).toContain("row-entering");
    });

    test("a chat the daemon hid that then asks a question adds nothing to the toggle's red number", async ({ page }) => {
      await mount(page, size);
      await daemonHides(page, ["b"]);
      const asking = SESSIONS.map((s) => (s.session_id === "b" ? { ...s, awaiting: "question" } : s));
      await page.evaluate((list) => {
        const w = window as unknown as { __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } };
        const orig = w.__TAURI__.core.invoke;
        w.__TAURI__.core.invoke = (cmd, args) => (cmd === "list_instances" ? Promise.resolve(list) : orig(cmd, args));
      }, asking);
      await fireEvent(page, "instances-changed", [null]);
      // A hidden chat draws no number, so the closed toggle shows none for it either.
      await page.locator("#sessions-list li[data-heads-toggle]").click();
      await expect(page.locator("#sessions-list li[data-heads-toggle] .chat-head-count")).toHaveCount(0);
      await expect(head(page, "b")).toHaveCount(0);
    });
  });
}
