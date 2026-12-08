// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (the phone's lone head in the header wears no ring at rest, and Back closes the chat's menu): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// asserts: src/views/history/history.ts, src/views/sessions/view-more-menu.ts, src/views/sessions/template.ts, src/views/sessions/project-dashboard/dash-history-modal.ts
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
import { test, expect, type Page } from "@playwright/test";
import { mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";
import { CONDUCTOR_CWD, LIST_ROWS, conductorHistory, conductorSnapshot } from "./project-dashboard-fixtures";

// pc-1583: on the phone (HttpTransport, real fetch routed at the network level)
// closed chats are reached from a project dashboard's History modal, never from
// an all-projects list. The Chats menu keeps Scheduled and Preview.

const LIVE = sessionInstance({ session_id: "s-live", pid: 202, name: "Phone chat", cwd: CONDUCTOR_CWD, awaiting: "done" });
const CLOSED = [0, 1, 2].map((i) => ({
  session_id: `h-${i}`, title: `Closed chat ${i}`, status: "ended", repo_cwd: CONDUCTOR_CWD, at_ms: Date.now() - (i + 1) * 600_000,
}));
const ENTRY = {
  session_id: "h-0", project_id: "-proj-conductor", cwd: CONDUCTOR_CWD, title: "Closed chat 0",
  started_at: 1_700_000_000, ended_at: 1_700_000_100, message_count: 4,
  last_kind: "interactive", last_status: "done", model: "claude-opus-5",
};

async function mount(page: Page, hash?: string): Promise<void> {
  await page.setViewportSize({ width: 390, height: 800 });
  await mountViewPhone(page, {
    view: hash ?? "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [LIVE],
      get_active_sessions: [LIVE],
      dashboard_list_targets: LIST_ROWS,
      dashboard_snapshot: conductorSnapshot(),
      dashboard_history: conductorHistory(),
      dashboard_closed_chats: CLOSED,
      list_history: [ENTRY],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false, continues_from: null },
    },
  });
}

test.describe("view-harness / phone closed chats (pc-1583)", () => {
  test("the chat list has no ⋮ and no History item; the page header's burger opens the side menu", async ({ page }) => {
    await mount(page);
    await page.locator("#sessions-list li[data-session-id]").first().waitFor();
    // The ⋮ belongs to an open chat (it opens that chat's sheet); the list has none.
    await expect(page.locator("#viewMoreBtn")).toBeHidden();
    await expect(page.locator("#historyBtn")).toHaveCount(0);
    await expect(page.locator(".msheet")).toHaveCount(0);
    await page.locator('[data-burger="true"]').first().click();
    await expect(page.locator("#sidemenu")).toHaveClass(/\bopen\b/);
  });

  test("the project dashboard's History modal lists closed chats over the phone transport", async ({ page }) => {
    await mount(page);
    await page.locator('#sessions-list li[data-session-id="s-live"]').click();
    await page.locator("#session-pane .session-header .meta-proj").click();
    await expect(page.locator(".pd-root.is-page")).toBeVisible();
    await page.locator("[data-pd-past-label] [data-pd-all-history]").click();
    const modal = page.locator(".pd-modal");
    await expect(modal.locator("h3")).toContainText("History");
    await expect(modal.locator(".pd-row")).toHaveCount(CLOSED.length);
    // Picking a row opens that chat read-only in the History view, beside only its own list.
    await modal.locator(".pd-row").first().click();
    await expect(page.locator('#history-list li[data-session-id="h-0"]')).toHaveClass(/active/);
  });

  test("History with no chat queued goes back to Chats instead of listing every project", async ({ page }) => {
    const listCalls: string[] = [];
    page.on("request", (r) => { if (r.url().endsWith("/api/rpc") && (r.postData() ?? "").includes('"list_history"')) listCalls.push(r.postData()!); });
    await mount(page, "history");
    await expect(page.locator("#sessions-list")).toBeVisible();
    await expect(page.locator("#history-list")).toHaveCount(0);
    expect(listCalls).toHaveLength(0);
  });
});
