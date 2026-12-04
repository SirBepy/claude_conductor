// Reviewed 2026-12-04: a failed draft or held send keeps one copy of its text; what this spec asserts is unchanged.
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-11-23 (No project main chats each stand alone): only a draft in the No project (vault) folder and its own main chats changed (covered in scratch-main-chat.view.spec.ts); nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-21 (scratch main chat, pc-1806 step 7): resolveNewChatConfig now opens a draft in the No project (vault) folder plain; these drafts are in a project folder, so nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-13 (suggestion rows hide while the box holds text or an attachment: composer-typing.ts, draft chip row `data-typing`): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (project main chat): the draft's first send goes to the project's main chat only when the project points at one; these drafts have no pointer, so the account checks and start_session run as before, and it passes.
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-09: the desktop header no longer renders the three-dots (#viewMoreBtn, phone only now); this spec waits on the header and opens things with the keyboard instead.
// asserts: src/views/sessions/new-chat-config.ts, src/views/sessions/pending-pane-composer.ts, src/views/sessions/account-picker-logic.ts
import { test, expect, type Page } from "@playwright/test";
import { mountView, invokeCalls, SESSIONS_BASE_INVOKE } from "./harness";

// There is no new-chat dialog: every entry point opens the draft chat pane
// directly, on account = project binding > default account > none. The draft's
// statusbar chip shows the resolved account; with accounts registered but none
// resolved, the FIRST SEND is refused with a toast and the account picker
// opens (pending-pane-composer.ts). Frontend half of the mobile account-sharing
// fix (ai_todo 241): list_accounts must feed the draft or the picker is empty.

const PROJECT = {
  id: "proj1", path: "C:/repo", name: "repo", parent_segment: null,
  avatar: { kind: "none" }, tokens_7d: 0, live: 0,
  any_automated: false, last_active_at: null, path_exists: true,
  worktrees: [], last_worktree_path: null, last_start_folder_rel: null,
};
const WORK = { id: "acc1", label: "work", icon: "briefcase", colour: "#8b5cf6" };
const HOME = { id: "acc2", label: "home", icon: "house", colour: "#10b981" };

async function openDraft(page: Page, extra: Record<string, unknown>): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [], get_active_sessions: [],
      list_project_groups: [PROJECT], list_projects: [],
      resolve_project_account: null, project_last_activity_at: 0, count_ai_todos: 0,
      list_claude_md_scopes: [{ rel_path: "", label: "Repo root", nested: false }],
      get_history: [],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      ...extra,
    },
  });
  await page.locator(".view-sessions .view-header").waitFor();
  await page.keyboard.press("Control+n");
  await page.locator(".project-picker-row").click();
  await page.locator("#session-pane .session-composer .composer-textarea").waitFor();
}

test.describe("view-harness / new-chat account resolution in the draft", () => {
  test("default account is preselected: the draft's account chip names it", async ({ page }) => {
    await openDraft(page, {
      list_accounts: [WORK, HOME],
      get_settings: { theme: "void", default_account_id: "acc2" },
    });
    await expect(page.locator("#session-pane .sb-account")).toHaveAttribute("aria-label", "Home");
  });

  test("project binding beats the default account", async ({ page }) => {
    await openDraft(page, {
      list_accounts: [WORK, HOME],
      get_settings: { theme: "void", default_account_id: "acc2" },
      resolve_project_account: "acc1",
    });
    await expect(page.locator("#session-pane .sb-account")).toHaveAttribute("aria-label", "Work");
  });

  test("no default and two accounts: first send is refused with a toast and opens the account picker", async ({ page }) => {
    await openDraft(page, { list_accounts: [WORK, HOME] });
    // The unbound draft shows a "Pick account" prompt chip (statusbar-chips.ts)
    // rather than no chip, so the picker is reachable before the first send.
    const chip = page.locator("#session-pane .sb-account");
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveClass(/sb-account-none/);
    await expect(chip).toHaveAttribute("aria-label", "Pick account");

    const ta = page.locator("#session-pane .session-composer .composer-textarea");
    await ta.fill("hello");
    await ta.press("Enter");

    await expect(page.getByText("Pick an account for this chat first")).toBeVisible();
    const modal = page.locator(".cam-modal-card");
    await expect(modal).toBeVisible();
    await expect(modal.locator(".account-chip")).toHaveCount(2);
    await expect(modal.locator(".account-chip.sel")).toHaveCount(0);
    // The refused text goes back into the composer.
    await expect(ta).toHaveValue("hello");
  });

  test("no default and two accounts: scheduling is refused, opens the picker, keeps the text and creates nothing", async ({ page }) => {
    await openDraft(page, { list_accounts: [WORK, HOME], schedule_create: { fire_at: new Date().toISOString() } });

    const ta = page.locator("#session-pane .session-composer .composer-textarea");
    await ta.fill("hello later");
    await page.locator("#session-pane .session-composer > .composer-row .composer-plus-in").click();
    await page.getByRole("button", { name: "Schedule message" }).click();
    await page.locator(".schedule-picker-popover [data-preset]").first().click();

    await expect(page.getByText("Pick an account for this chat first")).toBeVisible();
    await expect(page.locator(".cam-modal-card")).toBeVisible();
    await expect(ta).toHaveValue("hello later");
    await expect(page.locator("#session-pane .composer-notice")).toBeHidden();
    expect((await invokeCalls(page)).filter((c) => c.cmd === "schedule_create")).toHaveLength(0);
  });

  test("no accounts registered: first send says to add one in Settings, keeps the text and spawns nothing", async ({ page }) => {
    await openDraft(page, { list_accounts: [], start_session: "sess-1" });

    const ta = page.locator("#session-pane .session-composer .composer-textarea");
    await ta.fill("hello");
    await ta.press("Enter");

    await expect(page.getByText("Add an account in Settings first")).toBeVisible();
    await expect(page.locator(".cam-modal-card")).toHaveCount(0);
    await expect(ta).toHaveValue("hello");
    expect((await invokeCalls(page)).filter((c) => c.cmd === "start_session")).toHaveLength(0);
  });

  test("no accounts registered: scheduling says to add one in Settings, keeps the text and creates nothing", async ({ page }) => {
    await openDraft(page, { list_accounts: [], schedule_create: { fire_at: new Date().toISOString() } });

    const ta = page.locator("#session-pane .session-composer .composer-textarea");
    await ta.fill("hello later");
    await page.locator("#session-pane .session-composer > .composer-row .composer-plus-in").click();
    await page.getByRole("button", { name: "Schedule message" }).click();
    await page.locator(".schedule-picker-popover [data-preset]").first().click();

    await expect(page.getByText("Add an account in Settings first")).toBeVisible();
    await expect(ta).toHaveValue("hello later");
    await expect(page.locator("#session-pane .composer-notice")).toBeHidden();
    expect((await invokeCalls(page)).filter((c) => c.cmd === "schedule_create")).toHaveLength(0);
  });
});
