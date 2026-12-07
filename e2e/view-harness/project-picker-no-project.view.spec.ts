// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-01 (repo groups in the Ctrl+N picker): this spec has no repo group, so rows, slots and the shortcut path are unchanged; re-ran, still passes.
// Reviewed 2026-10-23 (peer project stats): project-picker.ts now reads row stats through statFor() and hides the worktree badge on peer rows - this spec only drives the local list, where both are unchanged.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

// asserts: src/views/sessions/project-picker.ts, src/views/sessions/new-session-cache.ts, src/shared/no-project.ts
// Reviewed 2026-10-20 (Mac-mirrored project icon fix): project-picker.ts's row render now passes a machineId to renderAvatar - this spec never selects a peer machine, so it stays null and the markup is unchanged.
//
// G8 touched project-picker.ts's listMachines() gate (now unconditional, not
// desktop-only) - a no-op here: this spec mounts via mountView (isTauri true,
// isRemote false), the branch that already ran listMachines() before G8.
//
// Search loosened to fuzzy (subsequence) matching on top of the existing
// exact/startsWith/includes tiers - a no-op here, this spec never searches.
//
// Reviewed against project-picker.ts's new cold-load skeleton + row entrance
// animation - re-ran this file after that change, all tests still pass.

// "No project" is a real folder (the Obsidian vault) that must read as no
// project at all: renamed, pinned first whatever the sort, its path hidden,
// and picking it skips the worktree/start-folder step.

function proj(name: string, path: string) {
  return {
    id: `id-${name}`, path, name, parent_segment: null,
    avatar: { kind: "none" }, tokens_7d: 0, live: 0,
    any_automated: false, last_active_at: null,
    path_exists: true, worktrees: [],
    last_worktree_path: null, last_start_folder_rel: null,
  };
}

const VAULT = "C:\\Users\\joe\\Documents\\ObsidianVault";

const BASE_INVOKE = {
  get_accounts_setup_prompt_state: { shouldShow: false },
  list_project_groups: [
    proj("countoff", "C:\\Projects\\countoff"),
    proj("ObsidianVault", VAULT),
    proj("zng-app", "C:\\Projects\\zng-app"),
  ],
  project_last_activity_at: 0,
  count_ai_todos: 0,
  list_claude_md_scopes: [
    { rel_path: "", label: "Repo root", nested: false },
    { rel_path: "notes", label: "notes", nested: true },
  ],
  list_worktree_details: [],
};

async function openPicker(page: import("@playwright/test").Page): Promise<void> {
  await mountView(page, { invoke: BASE_INVOKE });
  await page.evaluate(() => {
    void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession();
  });
  await page.waitForSelector(".project-picker-row");
}

test.describe("view-harness / project picker No project row", () => {
  test("the vault renders as No project, first, without its path", async ({ page }) => {
    await openPicker(page);

    const names = await page.locator(".project-picker-name").allTextContents();
    expect(names).toEqual(["No project", "countoff", "zng-app"]);
    const first = page.locator(".project-picker-row").first();
    await expect(first.locator(".project-picker-path")).not.toContainText("ObsidianVault");
    await expect(first.locator(".project-picker-avatar .ph-circle-dashed")).toHaveCount(1);
  });

  test("picking No project skips the location step", async ({ page }) => {
    await openPicker(page);

    await page.locator(".project-picker-row").first().click();

    await expect(page.locator('[data-picker-step="project"]')).toHaveCount(0);
    await expect(page.locator('[data-picker-step="location"]')).toHaveCount(0);
  });
});
