// Reviewed 2026-12-06 (the Shown badly note box is drawn by the shared confirm dialog): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (an Endpoint account's provider balance and counted tokens now show in the Change account picker and the overlay): this spec has no Endpoint account, so nothing it asserts changed, and it passes.
// Reviewed 2026-11-23: Endpoint accounts and the Models & providers page do not change what this spec asserts.
// Reviewed 2026-11-15: the account picker rows gained a trailing limit status (change-account-modal.ts); picking, key trapping and the sole-account path this spec drives are unchanged, and it passes.
// Reviewed 2026-11-13: change-account-modal gained an optional subs switch row; the key trap on its overlay is unchanged.
import { expect, test, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// Todo 834: mechanizes the one remaining acceptance item, "with each of the
// nine modals open, typing plain characters leaves the composer unchanged" -
// previously a live/manual check only. Five share the modal-host
// (src/shared/modal.ts); five own-backdrop, guarded via modal-input-lock.ts.
// Todo 982 dropped new-project-modal (orphaned from the product, deleted)
// from the original ten - the count/name here follow that removal.
// Todo 1043 added api-key-modal.ts as a sixth own-backdrop modal; a later
// pass rebuilt it onto the shared modal-host (matching characters.ts's
// openNewCharacterModal shell), moving it into the shared-host group below
// and bringing that group's count to five. Todo 1069 retired pr-review-modal
// (Code mode replaced it; code-mode.view.spec.ts covers its typing guard),
// leaving four own-backdrop modals. The model-effort modal left the shared-host
// group when the New session dialog was removed (new chats open the draft
// pane directly).

const MARKER = "MARKER";

const PROJECT = {
  id: "proj1", path: "C:/repo", name: "repo", parent_segment: null,
  avatar: { kind: "none" }, tokens_7d: 0, live: 0,
  any_automated: false, last_active_at: null, path_exists: true,
  worktrees: [{ path: "C:/repo/wt-a", name: "wt-a", tokens_7d: 0, live: 0, last_active_at: null, path_exists: true }],
  last_worktree_path: null, last_start_folder_rel: null,
};

const WORKTREE_DETAILS = [
  { path: "C:/repo/wt-a", name: "wt-a", branch: "feature-a", last_commit_at: null, stale: false, stale_reason: null },
  { path: "C:/repo/wt-b", name: "wt-b", branch: "old-branch", last_commit_at: null, stale: true, stale_reason: "branch deleted upstream" },
];

const ACCOUNT = {
  id: "acc1", label: "Fleet-3", colour: "#57b894", icon: "robot",
  config_dir: "", chrome_profile_dir: "", email: "", org_uuid: "",
  subscription_tier: "", created_at: "", fleet_eligible: false,
  kind: "subscription" as const,
};

const SESSION = sessionInstance({ busy: false, awaiting: "done" });

const BASE_INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: [SESSION],
  get_active_sessions: [SESSION],
  list_project_groups: [PROJECT],
  project_last_activity_at: 0,
  count_ai_todos: 0,
  list_claude_md_scopes: [{ rel_path: "", label: "Repo root", nested: false }],
  list_worktree_details: WORKTREE_DETAILS,
  list_accounts: [ACCOUNT],
  list_api_keys: [{
    env_name: "SHORTCUT_API_TOKEN", label: "Shortcut API token",
    purpose: "Ticket hover cards", used_by: "Ticket hover cards",
    create_url: "https://app.shortcut.com/settings/account/api-tokens",
    is_set: false, save_path: "C:/Users/tecno/.claude/.env",
  }],
};

/** Mounts the sessions view, opens the one session's pane, and marks the
 * composer with a fixed value - stands in for "the currently active chat". */
async function mountWithComposer(page: Page) {
  await mountView(page, { view: "sessions", invoke: BASE_INVOKE });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  const composer = page.locator("#session-pane .session-composer .composer-textarea");
  await composer.waitFor();
  await composer.fill(MARKER);
  return composer;
}

/** Presses one plain printable key and asserts the marked composer never saw it. */
async function assertKeySwallowed(page: Page, composer: ReturnType<Page["locator"]>) {
  await page.keyboard.press("2");
  await expect(composer).toHaveValue(MARKER);
}

// ── the four shared-host (src/shared/modal.ts) call sites ─────────────────

async function openProjectPicker(page: Page): Promise<void> {
  await page.evaluate(() => {
    void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession();
  });
  await page.locator(".project-picker-row").waitFor();
}

async function openLocationPicker(page: Page): Promise<void> {
  await openProjectPicker(page);
  await page.locator(".project-picker-row").click();
  await page.locator(".loc-chip").waitFor();
}

async function openWorktreePicker(page: Page): Promise<void> {
  await openLocationPicker(page);
  await page.locator(".loc-chip").click();
  await page.locator(".wt-picker-choice", { hasText: "Existing worktree" }).waitFor();
}

async function openApiKeyModal(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/shared/api-key-modal.ts");
    void mod.openApiKeyModal("SHORTCUT_API_TOKEN");
  });
  await page.locator(".aikm-modal-card").waitFor();
}

// ── the four own-backdrop call sites (lockInputToHost directly) ───────────

/** Isolated, not chained through the picker flow - askConfirm's own guard is
 * the thing under test, and its `cancelBtn.focus()` is what surfaces the
 * finding below regardless of what's underneath it. (confirm.ts gained an
 * opt-in `focusConfirm` option for the Ctrl+W close-chat dialog; this call
 * site passes no options, so cancel is still focused here, unaffected.) */
async function openConfirm(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/shared/confirm.ts");
    void mod.askConfirm("Remove this?");
  });
  await page.locator(".app-confirm-overlay").waitFor();
}

async function openChangeAccountModal(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/shared/change-account-modal.ts");
    void mod.openChangeAccountModal({ currentId: "acc1" });
  });
  await page.locator(".cam-modal-card").waitFor();
}

async function openChangeCharacterModal(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/shared/change-character-modal.ts");
    void mod.openChangeCharacterModal({ projectId: "proj1", currentId: null });
  });
  await page.locator(".cc-modal-card").waitFor();
}

async function openEditAccountModal(page: Page): Promise<void> {
  await page.evaluate(async (account) => {
    const mod = await import("/views/settings/subviews/accounts/edit-account-modal.ts");
    void mod.openEditAccountModal(account);
  }, ACCOUNT);
  await page.locator(".aem-modal").waitFor();
}

test.describe("view-harness / modal-open must swallow every keystroke (every call site)", () => {
  test("shared-host: project-picker", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openProjectPicker(page);
    await assertKeySwallowed(page, composer);
  });

  test("shared-host: location-picker", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openLocationPicker(page);
    await assertKeySwallowed(page, composer);
  });

  test("shared-host: worktree-picker", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openWorktreePicker(page);
    await assertKeySwallowed(page, composer);
  });

  test("shared-host: api-key-modal", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openApiKeyModal(page);
    await assertKeySwallowed(page, composer);
  });

  // The regression guard: confirm's focused cancel button is non-editable, so
  // modal-input-lock lets its keydown through by design, and only
  // Composer._globalKeydown's isAnyModalOpen check stops it landing in the composer.
  test("own-backdrop: confirm", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openConfirm(page);
    await assertKeySwallowed(page, composer);
  });

  test("own-backdrop: change-account-modal", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openChangeAccountModal(page);
    await assertKeySwallowed(page, composer);
  });

  test("own-backdrop: change-character-modal", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openChangeCharacterModal(page);
    await assertKeySwallowed(page, composer);
  });

  test("own-backdrop: edit-account-modal", async ({ page }) => {
    const composer = await mountWithComposer(page);
    await openEditAccountModal(page);
    await assertKeySwallowed(page, composer);
  });
});
