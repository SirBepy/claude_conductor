// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// asserts: src/views/sessions/drafts-panel-render.ts, src/views/sessions/drafts-panel.ts, src/views/sessions/drafts-panel.css, src/views/sessions/session-header.ts, src/views/sessions/session-header.css, src/views/sessions/header-account-chip.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// Project groups, step 6: a group main chat's Drafts panel lists the drafts of every member
// repo with a repo chip (the daemon tags each draft), and its header names the account the
// chat bills. A plain chat's header and a plain project's drafts carry neither.

const NOW = new Date().toISOString();
const draft = (id: string, topic: string, extra: Record<string, unknown> = {}) => ({
  id, topic, brief: "", receipts: [], state: "needs-you", origin_session_id: "main", origin_label: "main",
  created_at: NOW, updated_at: NOW, seen_by_origin: true,
  variants: [{ recipient: "Lenar", handle_n: 1, current: 1, versions: [{ n: 1, body: "hi", author: "ai", note: "", created_at: NOW }] }],
  ...extra,
});

async function mountPanel(page: Page, drafts: unknown[]): Promise<void> {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(async (seed) => {
    const tauri = (window as any).__TAURI__;
    const passthrough = tauri.core.invoke;
    tauri.core.invoke = (cmd: string, args: unknown) =>
      cmd === "list_message_drafts" ? Promise.resolve({ drafts: seed }) : passthrough(cmd, args);
    const host = document.createElement("div");
    host.id = "gd-host";
    host.style.cssText = "position:fixed;left:0;top:0;width:360px;height:420px;overflow:auto;background:var(--color-background)";
    document.body.appendChild(host);
    const mod = await import("/views/sessions/drafts-panel.ts");
    mod.mountDraftsPanel(host).setSessionScope("main");
  }, drafts);
}

test.describe("view-harness / drafts in a project group", () => {
  test("a group main chat's list tags each draft with the repo that stores it", async ({ page }) => {
    await mountPanel(page, [
      draft("d1", "Reply to Lenar", { repo_id: "p1", repo_name: "zng-app" }),
      draft("d2", "API contract question", { repo_id: "p2", repo_name: "zng-api" }),
    ]);
    const cards = page.locator("#gd-host .dr-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: "Reply to Lenar" }).locator(".dr-repo")).toHaveText("zng-app");
    // A draft written in a sibling repo is in the merged list, chipped with its own repo.
    await expect(cards.filter({ hasText: "API contract question" }).locator(".dr-repo")).toHaveText("zng-api");
    await capture(page, "group-drafts-list");
  });

  test("a plain project's list has no repo chip", async ({ page }) => {
    await mountPanel(page, [draft("d1", "Reply to Lenar")]);
    await expect(page.locator("#gd-host .dr-card")).toHaveCount(1);
    await expect(page.locator("#gd-host .dr-repo")).toHaveCount(0);
  });
});

const ACCOUNT = {
  id: "acct-1", label: "zirtue max", colour: "#4c9eff", icon: "sparkle", config_dir: "", chrome_profile_dir: "",
  email: "joe@example.com", org_uuid: "o", subscription_tier: "claude_max", created_at: "2026-01-01T00:00:00Z",
  fleet_eligible: false, kind: "subscription",
};
const SECOND = { ...ACCOUNT, id: "acct-2", label: "personal", colour: "#d97757" };
const MAIN = sessionInstance({ session_id: "main", name: "Main", pid: 201, cwd: "C:/work/zng-app", project_id: "p1", account_id: "acct-1" });
const PLAIN = sessionInstance({ session_id: "plain", name: "Fix the footer", pid: 202, cwd: "C:/work/zng-app", project_id: "p1", account_id: "acct-1" });
const SESSIONS = [MAIN, PLAIN];
const GROUP = {
  id: "g1", name: "Zirtue", repos: ["p1", "p2"], home_repo_id: "p1", created_at: 1760000000,
  defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null },
};
const INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: SESSIONS, get_active_sessions: SESSIONS,
  list_accounts: [ACCOUNT],
  list_projects: [
    { id: "p1", path: "C:/work/zng-app", name: "zng-app", main_chat_id: "main" },
    { id: "p2", path: "C:/work/zng-api", name: "zng-api", main_chat_id: null },
  ],
  list_repo_groups: [GROUP],
  list_subchats_on: ["main"],
  get_project_icon: null,
  get_project_tech: null,
  load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
};

async function open(page: Page, id: string): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountView(page, { view: "sessions", invoke: INVOKE });
  await page.locator(`#sessions-list li[data-session-id="${id}"]`).click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
}

test.describe("view-harness / header of a group main chat", () => {
  test("shows the group name and the account the chat bills", async ({ page }) => {
    await open(page, "main");
    const header = page.locator("#session-pane .session-header");
    await expect(header).toHaveClass(/is-group-main/);
    await expect(header.locator(".meta-proj")).toHaveText("Zirtue");
    const chip = header.locator(".meta-acct .header-account-chip");
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("Zirtue max");
    await expect(chip).toHaveAttribute("title", "Billed to Zirtue max");
    await capture(page, "group-header-account");
  });

  // The statusline names the account once there are two to tell apart; the header's tag then
  // stands down. Counted over both places so "twice" and "nowhere" each fail.
  for (const width of [1280, 600]) {
    for (const [accounts, where] of [[[ACCOUNT, SECOND], ".session-statusbar .sb-account"], [[ACCOUNT], ".header-account-chip"]] as const) {
      test(`at ${width}px with ${accounts.length} account(s) the account shows once`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await mountView(page, { view: "sessions", invoke: { ...INVOKE, list_accounts: [...accounts] } });
        await page.locator(`#sessions-list li[data-session-id="main"]`).click();
        await page.locator("#session-pane .session-composer").waitFor();
        await waitForPaneSettled(page);
        // The phone-width main chat draws swipe pages with no header tag or statusline; pin the plain pane.
        await page.locator("#session-pane").evaluate((el) => el.closest(".session-pane")?.setAttribute("data-chat-view", "messages"));
        const pane = page.locator("#session-pane");
        await expect(pane.locator(where)).toBeVisible();
        await expect(pane.locator(".sb-account:visible, .header-account-chip:visible")).toHaveCount(1);
      });
    }
  }

  test("a plain chat's header has no account chip", async ({ page }) => {
    await open(page, "plain");
    await expect(page.locator("#session-pane .session-header .header-account-chip")).toHaveCount(0);
  });
});
