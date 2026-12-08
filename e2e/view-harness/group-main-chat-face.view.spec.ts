// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-07 (the model and effort picker is a row of buttons, a popup on a phone): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-06 (a chat waiting to become a main chat reads as one at once): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (the phone's lone head in the header wears no ring at rest, and Back closes the chat's menu): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// asserts: src/views/sessions/chat-heads.ts, src/views/sessions/chat-heads.css, src/views/sessions/project-main-chats.ts, src/views/sessions/active-session-mount.ts, src/views/sessions/session-statusbar.css, src/views/sessions/group-git-resolve.ts
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// A repo group's main chat is the main chat of its home repo (project-groups.md, steps 2 and 4):
// its head in the sidemenu carries the group face and data-group, and its
// statusbar draws one combined git chip instead of the repo's own. A plain chat in a member
// repo, and the main chat of a repo outside any group, keep the ordinary head and chip.

const HOME = "C:/Projects/zng-app";
const API = "C:/Projects/zng-api";
const SOLO = "C:/Projects/solo";

const MAIN = sessionInstance({ session_id: "main-1", name: "Group work", pid: 101, cwd: HOME, project_id: "p-app", awaiting: "done" });
const MEMBER_MAIN = sessionInstance({ session_id: "api-main", name: "Api work", pid: 102, cwd: API, project_id: "p-api", awaiting: "done" });
const MEMBER_PLAIN = sessionInstance({ session_id: "app-plain", name: "Plain in app", pid: 103, cwd: HOME, project_id: "p-app", awaiting: "done" });
const SOLO_MAIN = sessionInstance({ session_id: "solo-main", name: "Solo work", pid: 104, cwd: SOLO, project_id: "p-solo", awaiting: "done" });

const PROJECTS = [
  { id: "p-app", path: HOME, name: "zng-app", default_model: null, default_effort: null, main_chat_id: "main-1" },
  { id: "p-api", path: API, name: "zng-api", default_model: null, default_effort: null, main_chat_id: "api-main" },
  { id: "p-solo", path: SOLO, name: "solo", default_model: null, default_effort: null, main_chat_id: "solo-main" },
];
const GROUP = {
  id: "g1", name: "Zirtue", repos: ["p-app", "p-api"], home_repo_id: "p-app", created_at: 1760000000,
  defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null },
};

async function open(page: Page, active: string): Promise<void> {
  const sessions = [MAIN, MEMBER_MAIN, MEMBER_PLAIN, SOLO_MAIN];
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: sessions,
      get_active_sessions: sessions,
      list_subchats_on: ["main-1", "api-main", "solo-main"],
      list_projects: PROJECTS,
      list_repo_groups: [GROUP],
      get_git_info: { branch: "main", ahead: 2, behind: 0, dirty: 0 },
      get_git_dirty: { dirty: 0 },
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator(`#sessions-list li[data-session-id="${active}"]`).waitFor();
}

const head = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]`);

test.describe("view-harness / a repo group's main chat in the heads rail", () => {
  test("only the home repo's pointed main chat draws the group face and name, with no corner badge", async ({ page }) => {
    await open(page, "main-1");
    await expect(head(page, "main-1")).toHaveAttribute("data-group", "Zirtue");
    await expect(head(page, "main-1").locator(".chat-head-portrait.is-group")).toHaveCount(1);
    await expect(head(page, "main-1").locator(".chat-head-group-badge, .chat-head-badge")).toHaveCount(0);
    await expect(head(page, "main-1")).toHaveAttribute("aria-label", /Zirtue group/);
    for (const id of ["api-main", "app-plain", "solo-main"]) {
      await expect(head(page, id)).not.toHaveAttribute("data-group", /.+/);
      await expect(head(page, id).locator(".chat-head-portrait.is-group")).toHaveCount(0);
    }
  });

  test("the group's main chat swaps the repo's git chip for one group chip, a member's chat keeps its own", async ({ page }) => {
    await open(page, "main-1");
    await head(page, "main-1").click();
    await expect(page.locator("#session-pane .sb-group-git-btn")).toBeVisible();
    await expect(page.locator("#session-pane .sb-group-git-btn")).toContainText("Zirtue");
    await head(page, "app-plain").click();
    await expect(page.locator("#session-pane .sb-git-btn")).toBeVisible();
    await expect(page.locator("#session-pane .sb-group-git-btn")).toHaveCount(0);
  });
});
