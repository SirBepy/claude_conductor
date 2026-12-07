// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-01 (repo groups in the Ctrl+N picker): this spec has no repo group, so rows, slots and the shortcut path are unchanged; re-ran, still passes.
// Reviewed 2026-10-20 (Mac-mirrored project icon fix): project-picker.ts's row render now passes a machineId to renderAvatar - this spec never selects a peer machine, so it stays null and the markup is unchanged.
// Reviewed 2026-10-23 (peer project stats): project-picker.ts now reads row stats through statFor() and hides the worktree badge on peer rows - this spec only drives the local list, where both are unchanged.
import { test, expect, type Page } from "@playwright/test";
import { mountView, invokeCalls, delayInvokes } from "./harness";

// Adding a project, inline in the empty-results state (Joe's variant C,
// 2026-09-26). Replaces the footer's "New project…" / "Open in new folder…"
// pair: both said "folder", one said "new" while the other meant "existing",
// so neither label distinguished them. Typing a name that matches nothing now
// offers both routes with the name already filled in.
//
// The projects root shown in the Create row uses wording L2 - the path itself
// is the control, so there is no label to word ambiguously.
//
// asserts: src/views/sessions/project-picker.ts, src/views/sessions/project-picker/add-project.ts, src/views/sessions/projects-root.ts
//
// Search loosened to fuzzy (subsequence) matching on top of the existing
// exact/startsWith/includes tiers - checked: none of this spec's no-match
// queries ("side-quest", "../evil", "first-one") are a letter-subsequence of
// the fixture names/paths ("zng-app", "countoff") or apply when the list is empty.
//
// G8 touched project-picker.ts's listMachines() gate (now unconditional, not
// desktop-only) - a no-op here: this spec mounts via mountView (isTauri true,
// isRemote false), the branch that already ran listMachines() before G8.

const ROOT = "C:\\Users\\tecno\\Desktop\\Projects";

function proj(id: string, name: string, path: string) {
  return {
    id, path, name, parent_segment: null,
    avatar: { kind: "none" }, tokens_7d: 0, live: 0,
    any_automated: false, last_active_at: null,
    path_exists: true, worktrees: [],
    last_worktree_path: null, last_start_folder_rel: null,
  };
}

function baseInvoke(overrides: Record<string, unknown> = {}) {
  return {
    get_accounts_setup_prompt_state: { shouldShow: false },
    // Two projects under one parent, which is the minimum the inference
    // treats as a real signal rather than a coincidence.
    list_project_groups: [
      proj("p-zng", "zng-app", `${ROOT}\\zng-app`),
      proj("p-cnt", "countoff", `${ROOT}\\countoff`),
    ],
    project_last_activity_at: 0,
    count_ai_todos: 0,
    list_claude_md_scopes: [{ rel_path: "", label: "Repo root", nested: false }],
    list_worktree_details: [],
    get_settings: {},
    ...overrides,
  };
}

async function openPicker(page: Page, overrides: Record<string, unknown> = {}): Promise<void> {
  await mountView(page, { invoke: baseInvoke(overrides) });
  await page.evaluate((k) => localStorage.removeItem(k), "claude_companion_project_favorites");
  await page.evaluate(() => {
    void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession();
  });
  await page.waitForSelector(".project-picker-row");
}

test.describe("view-harness / add a project inline", () => {
  test("a search that matches nothing offers Create and Browse, not a dead 'No matches'", async ({ page }) => {
    await openPicker(page);

    await page.locator("#project-picker-search").fill("side-quest");

    await expect(page.locator(".pp-inline-actions")).toHaveCount(1);
    await expect(page.locator(".pp-act").first()).toContainText('Create "side-quest"');
    await expect(page.locator(".pp-act", { hasText: "Browse for a folder" })).toHaveCount(1);
    await expect(page.locator(".project-picker-empty")).toHaveCount(0);
  });

  // "Add a project from GitHub" (mockup approved 2026-11-05): a third action in
  // the same empty state. The daemon does the gh work, so the harness answers
  // the two RPCs and the spec drives the real rows and keys.
  test.describe("search GitHub", () => {
    const MINE = {
      status: "ok", failed_accounts: 0,
      items: [
        { full_name: "SirBepy/hubbub", description: "Group chat", private: false, account: "SirBepy", stars: null, on_disk: null },
        { full_name: "SirBepy/hubbub-api", description: "Backend", private: true, account: "SirBepy", stars: null, on_disk: "C:\\code\\hubbub-api" },
      ],
    };

    test("the third action row appears between Create and Browse for a searchable term", async ({ page }) => {
      await openPicker(page);
      await page.locator("#project-picker-search").fill("hub");

      await expect(page.locator(".pp-act")).toHaveCount(3);
      await expect(page.locator(".pp-act").nth(1)).toContainText('Search GitHub for "hub"');
    });

    test("an owner/repo term is searchable even though it is not a folder name", async ({ page }) => {
      await openPicker(page);
      await page.locator("#project-picker-search").fill("SirBepy/hubbub");

      await expect(page.locator(".pp-act", { hasText: "Search GitHub" })).toHaveCount(1);
      await expect(page.locator(".pp-act", { hasText: "Create" })).toHaveCount(0);
    });

    test("a path-shaped term offers no GitHub row", async ({ page }) => {
      await openPicker(page);
      await page.locator("#project-picker-search").fill("../evil");

      await expect(page.locator(".pp-act", { hasText: "Search GitHub" })).toHaveCount(0);
    });

    test("clicking the row lists the dev's repos, and Escape steps back to the actions", async ({ page }) => {
      await openPicker(page, { github_search_repos: MINE });
      await page.locator("#project-picker-search").fill("hub");

      await page.locator(".pp-act", { hasText: "Search GitHub" }).click();

      await expect(page.locator("[data-gh-row]")).toHaveCount(2);
      await expect(page.locator(".pp-gh-chip--disk")).toHaveCount(1);
      const calls = await invokeCalls(page);
      expect(calls.find((c) => c.cmd === "github_search_repos")!.args).toEqual({ query: "hub", scope: "mine" });

      await page.locator("#project-picker-search").press("Escape");
      await expect(page.locator(".project-picker-modal")).toHaveCount(1);
      await expect(page.locator(".pp-act", { hasText: "Search GitHub" })).toHaveCount(1);
    });

    test("Enter in the empty state searches, then Enter again clones the first repo and resolves the picker", async ({ page }) => {
      await openPicker(page, {
        github_search_repos: MINE,
        github_clone_repo: { path: "C:\\Users\\tecno\\Desktop\\Projects\\hubbub", name: "hubbub" },
      });
      const search = page.locator("#project-picker-search");
      await search.fill("hub");
      await search.press("Enter");
      await page.waitForSelector("[data-gh-row]");

      await search.press("Enter");

      await expect(page.locator(".project-picker-modal")).toHaveCount(0);
      const calls = await invokeCalls(page);
      expect(calls.find((c) => c.cmd === "github_clone_repo")!.args).toEqual({ fullName: "SirBepy/hubbub", account: "SirBepy" });
    });

    test("typing again drops the results instead of leaving a stale list", async ({ page }) => {
      await openPicker(page, { github_search_repos: MINE });
      const search = page.locator("#project-picker-search");
      await search.fill("hub");
      await page.locator(".pp-act", { hasText: "Search GitHub" }).click();
      await page.waitForSelector("[data-gh-row]");

      await search.fill("hubb");

      await expect(page.locator("[data-gh-row]")).toHaveCount(0);
      await expect(page.locator(".pp-act", { hasText: 'Search GitHub for "hubb"' })).toHaveCount(1);
    });

    // The daemon finishes a clone it started and the RPC cannot be cancelled,
    // so typing or Escape must not hide the one sign that it is running.
    test("typing or Escape while a clone runs keeps the cloning panel up", async ({ page }) => {
      await mountView(page, {
        invoke: baseInvoke({
          github_search_repos: MINE,
          github_clone_repo: { path: "C:\\Users\\tecno\\Desktop\\Projects\\hubbub", name: "hubbub" },
        }),
      });
      await delayInvokes(page, ["github_clone_repo"], 2500);
      await page.waitForFunction(() => typeof (window as unknown as { __startNewSession?: unknown }).__startNewSession === "function");
      await page.evaluate(() => localStorage.removeItem("claude_companion_project_favorites"));
      await page.evaluate(() => {
        void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession();
      });
      await page.waitForSelector(".project-picker-row");
      const search = page.locator("#project-picker-search");
      await search.fill("hub");
      await search.press("Enter");
      await page.waitForSelector("[data-gh-row]");
      await search.press("Enter");
      await expect(page.locator(".pp-gh-state")).toContainText("Cloning");

      await search.pressSequentially("x");
      await expect(page.locator(".pp-gh-state")).toContainText("Cloning");
      await expect(search).toHaveValue("hub");
      await search.press("Escape");
      await expect(page.locator(".pp-gh-state")).toContainText("Cloning");
      await expect(page.locator(".project-picker-modal")).toHaveCount(1);

      // The reply still resolves the picker once the clone answers.
      await expect(page.locator(".project-picker-modal")).toHaveCount(0, { timeout: 6000 });
    });

    test("gh not signed in explains how to fix it", async ({ page }) => {
      await openPicker(page, { github_search_repos: { status: "not_signed_in", items: [], failed_accounts: 0 } });
      await page.locator("#project-picker-search").fill("hub");
      await page.locator(".pp-act", { hasText: "Search GitHub" }).click();

      await expect(page.locator(".pp-gh-state")).toContainText("gh auth login");
    });
  });

  test("the Create row shows the inferred projects root, with no setting configured", async ({ page }) => {
    await openPicker(page);
    await page.locator("#project-picker-search").fill("side-quest");

    // get_settings returned {} - this path is derived from where the existing
    // projects already live, so it is right before anything is configured.
    await expect(page.locator(".pp-root-inline")).toContainText(ROOT);
  });

  test("an explicitly stored root beats the inference", async ({ page }) => {
    await openPicker(page, { get_settings: { newProjectLastParent: "D:\\elsewhere" } });
    await page.locator("#project-picker-search").fill("side-quest");

    await expect(page.locator(".pp-root-inline")).toContainText("D:\\elsewhere");
    await expect(page.locator(".pp-root-inline")).not.toContainText(ROOT);
  });

  test("Create makes the folder under the root and resolves the picker", async ({ page }) => {
    await openPicker(page, { create_folder: null });
    await page.locator("#project-picker-search").fill("side-quest");

    await page.locator(".pp-act", { hasText: "Create" }).click();

    await expect(page.locator(".project-picker-modal")).toHaveCount(0);
    const calls = await invokeCalls(page);
    const created = calls.find((c) => c.cmd === "create_folder");
    expect(created).toBeTruthy();
    expect((created!.args as { path: string }).path).toBe(`${ROOT}\\side-quest`);
  });

  test("clicking the path opens the folder picker WITHOUT firing Create", async ({ page }) => {
    await openPicker(page, { pick_folder: null });
    await page.locator("#project-picker-search").fill("side-quest");

    await page.locator(".pp-root-inline").click();

    // The nested control must not bubble into the row that contains it - the
    // whole reason that row is a role="button" div rather than a <button>.
    await expect(page.locator(".project-picker-modal")).toHaveCount(1);
    const calls = await invokeCalls(page);
    expect(calls.some((c) => c.cmd === "pick_folder")).toBe(true);
    expect(calls.some((c) => c.cmd === "create_folder")).toBe(false);
  });

  test("a typed term that is a path, not a name, offers Browse only", async ({ page }) => {
    await openPicker(page);

    await page.locator("#project-picker-search").fill("../evil");

    await expect(page.locator(".pp-act", { hasText: "Create" })).toHaveCount(0);
    await expect(page.locator(".pp-act", { hasText: "Browse" })).toHaveCount(1);
    await expect(page.locator(".pp-inline-hint")).toBeVisible();
  });

  test("clearing the search puts the normal list back", async ({ page }) => {
    await openPicker(page);
    const search = page.locator("#project-picker-search");

    await search.fill("side-quest");
    await expect(page.locator(".pp-inline-actions")).toHaveCount(1);

    await search.fill("");

    await expect(page.locator(".pp-inline-actions")).toHaveCount(0);
    await expect(page.locator(".project-picker-row")).toHaveCount(2);
  });

  test("with zero projects on a cold cache the picker stays open and offers Create and Browse", async ({ page }) => {
    await mountView(page, { invoke: baseInvoke({ list_project_groups: [], create_folder: null, pick_folder: null }) });
    // Boot warms the project cache, which would make this the warm path;
    // the delay keeps it cold when the picker opens.
    await delayInvokes(page, ["list_project_groups"], 1000);
    await page.waitForFunction(() => typeof (window as unknown as { __startNewSession?: unknown }).__startNewSession === "function");
    await page.evaluate(() => {
      void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession();
    });
    // project-picker's own cold-load skeleton, not the shared generic
    // .modal-card-loading spinner other chain steps use (project-picker.ts).
    await expect(page.locator(".project-picker-modal--loading")).toBeVisible();

    await expect(page.locator(".project-picker-modal")).toHaveCount(1);
    await expect(page.locator(".pp-inline-hint")).toContainText("No projects yet");
    await expect(page.locator(".pp-act", { hasText: "Browse" })).toHaveCount(1);

    await page.locator("#project-picker-search").fill("first-one");
    await expect(page.locator(".pp-act", { hasText: 'Create "first-one"' })).toHaveCount(1);
  });

  // NOT covered here: the remote/peer-machine branch, where Create is hidden
  // because a peer's filesystem is not ours to create folders on. Exercising
  // it needs a list_machines fixture with a live peer plus a chip click, which
  // machine-field.ts owns; asserting it from this spec without actually
  // selecting a machine would only prove the local case twice.
});
