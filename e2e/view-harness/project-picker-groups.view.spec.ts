import { test, expect, type Page } from "@playwright/test";
import { mountView } from "./harness";

// Repo groups in the Ctrl+N picker (docs/architecture/project-groups.md, "The Ctrl+N row"): a group
// is one normal-size row with a stack avatar and an "N repos: a, b, c" line, sits before its first
// member repo, member repos keep their row and gain a small group chip, picking it goes to the home
// repo (the group's one main chat), and it drags into a favourites slot as `group:<id>`.
//
// asserts: src/views/sessions/project-picker.ts, src/views/sessions/project-picker/group-rows.ts, src/views/sessions/project-picker/favorites-rail.ts, src/views/sessions/project-favorites.ts, src/views/sessions/favorites-strip.ts, src/views/sessions/pending-flow.ts

const FAVORITES_KEY = "claude_companion_project_favorites";

function proj(id: string, name: string, path: string, extra: Record<string, unknown> = {}) {
  return {
    id, path, name, parent_segment: null,
    avatar: { kind: "none" }, tokens_7d: 0, live: 0,
    any_automated: false, last_active_at: null,
    path_exists: true, worktrees: [],
    last_worktree_path: null, last_start_folder_rel: null,
    ...extra,
  };
}

const PROJECTS = [
  proj("p-app", "zng-app", "C:/Projects/zirtue/zng-app"),
  proj("p-api", "zng-api", "C:/Projects/zirtue/zng-api"),
  proj("p-adm", "zng-admin", "C:/Projects/zirtue/zng-admin"),
  proj("p-inf", "zng-infra", "C:/Projects/zirtue/zng-infra"),
  proj("p-cnt", "countoff", "C:/Projects/countoff"),
];

const GROUP = {
  id: "g-zirtue", name: "Zirtue", repos: ["p-app", "p-api", "p-adm", "p-inf"], home_repo_id: "p-app", created_at: "t",
  defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null },
};

const BASE_INVOKE = {
  get_accounts_setup_prompt_state: { shouldShow: false },
  list_project_groups: PROJECTS,
  list_repo_groups: [GROUP],
  project_last_activity_at: 0,
  count_ai_todos: 0,
  list_claude_md_scopes: [
    { rel_path: "", label: "Repo root", nested: false },
    { rel_path: "packages/app", label: "packages/app", nested: true },
  ],
  list_worktree_details: [],
  get_settings: {},
};

async function openPicker(page: Page, seed?: (string | null)[], invoke: Record<string, unknown> = {}): Promise<void> {
  await mountView(page, { invoke: { ...BASE_INVOKE, ...invoke } });
  await page.evaluate(([k, v]) => {
    if (v) localStorage.setItem(k, JSON.stringify(v)); else localStorage.removeItem(k);
  }, [FAVORITES_KEY, seed ?? null] as const);
  await page.evaluate(() => {
    void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession();
  });
  await page.waitForSelector(".pp-fav-slot");
  await page.waitForSelector(".pp-group-row");
}

// The group row's repos line names its repos, so a plain hasText on a repo name would match it too.
const projectRow = (page: Page, name: string) => page.locator(".project-picker-row:not(.pp-group-row)", { hasText: name });
const groupRow = (page: Page) => page.locator(".project-picker-row.pp-group-row");

test.describe("view-harness / project picker repo groups", () => {
  test("a group is one row with the stack avatar and a repos line, before its first member", async ({ page }) => {
    await openPicker(page);

    await expect(groupRow(page)).toHaveCount(1);
    // The stack avatar alone marks a group: no "Group" word and no second icon by the name.
    await expect(groupRow(page).locator(".project-picker-avatar .ph-stack-simple")).toHaveCount(1);
    await expect(groupRow(page).locator(".ph-stack-simple")).toHaveCount(1);
    await expect(groupRow(page).locator(".project-picker-name")).toHaveText("Zirtue");
    await expect(groupRow(page).locator(".project-picker-path"))
      .toHaveText("4 repos: zng-app, zng-api, zng-admin, zng-infra");

    // A normal-size row: the same height as a project's row, no tint box of its own.
    const g = await groupRow(page).boundingBox();
    const p = await projectRow(page, "countoff").boundingBox();
    expect(Math.abs(g!.height - p!.height)).toBeLessThan(4);

    // Right above the first of its repos in the (A-Z) list.
    const names = await page.locator(".project-picker-row .project-picker-name").evaluateAll(
      (els) => els.map((e) => Array.from(e.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim()),
    );
    expect(names.indexOf("Zirtue")).toBe(names.indexOf("zng-admin") - 1);
  });

  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>').toString("base64");
  const SLOTS = ["group:g-zirtue", null, null, null, null, null, null, null, null];

  test("the group's row and favourite tile wear the home repo's icon", async ({ page }) => {
    await openPicker(page, SLOTS, { get_project_icon: { mime: "image/svg+xml", base64: SVG } });

    await expect(groupRow(page).locator(".project-picker-avatar img")).toHaveCount(1);
    await expect(page.locator('[data-slot="0"] .pp-fav-group img')).toHaveCount(1);
  });

  test("a home repo with no icon leaves the stack icon, not its tech logo or a folder", async ({ page }) => {
    await openPicker(page, SLOTS, { get_project_icon: null, get_project_tech: "rust" });

    // The member rows hydrating to the tech logo shows the pass has run.
    await expect(projectRow(page, "countoff").locator(".devicon-rust-plain")).toHaveCount(1);
    await expect(groupRow(page).locator(".project-picker-avatar .ph-stack-simple")).toHaveCount(1);
    await expect(page.locator('[data-slot="0"] .pp-fav-group .ph-stack-simple')).toHaveCount(1);
  });

  test("a member repo keeps its row and gains only a small group chip", async ({ page }) => {
    await openPicker(page);

    const member = projectRow(page, "zng-api");
    await expect(member.locator(".pp-group-chip")).toHaveText("Zirtue");
    await expect(projectRow(page, "countoff").locator(".pp-group-chip")).toHaveCount(0);
  });

  test("searching a member repo's name still finds the group", async ({ page }) => {
    await openPicker(page);

    await page.locator("#project-picker-search").fill("infra");
    await expect(groupRow(page)).toHaveCount(1);
    await page.locator("#project-picker-search").fill("countoff");
    await expect(groupRow(page)).toHaveCount(0);
  });

  test("picking the group goes to its home repo's Location step", async ({ page }) => {
    await openPicker(page);

    await groupRow(page).click();
    await expect(page.locator('[data-picker-step="location"]')).toHaveCount(1);
    await expect(page.locator('[data-picker-step="location"]')).toContainText("zng-app");
  });

  test("dragging the group onto a slot stores group:<id>, and the tile shows the group", async ({ page }) => {
    await openPicker(page);

    const a = (await groupRow(page).boundingBox())!;
    const b = (await page.locator('[data-slot="1"]').boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await expect(page.locator(".pp-drag-ghost")).toContainText("Zirtue");
    await page.mouse.up();

    const slots = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), FAVORITES_KEY);
    expect(slots[1]).toBe("group:g-zirtue");
    await expect(page.locator('[data-slot="1"] .pp-fav-group')).toHaveCount(1);
    await expect(page.locator('[data-slot="1"]')).toHaveAttribute("title", /Zirtue \(group\)/);
    // Its row carries the favourite dot, keyed on the group, not on the home repo.
    await expect(groupRow(page).locator(".pp-row-fav-dot")).toHaveCount(1);
    await expect(projectRow(page, "zng-app").locator(".pp-row-fav-dot")).toHaveCount(0);
  });

  test("ctrl+number on a group's slot opens its home repo, skipping the Location step", async ({ page }) => {
    await openPicker(page, [null, "group:g-zirtue", null, null, null, null, null, null, null]);

    await page.locator("#project-picker-search").press("Control+2");
    await expect(page.locator(".project-picker-modal")).toHaveCount(0);
    await expect(page.locator(".loc-picker-modal, .loc-field")).toHaveCount(0);
  });

  test("a slot whose group was deleted keeps its number and goes quiet", async ({ page }) => {
    await openPicker(page, [null, "group:g-gone", null, null, null, null, null, null, null]);

    await expect(page.locator('[data-slot="1"]')).toHaveClass(/is-unresolved/);
    await page.locator("#project-picker-search").press("Control+2");
    await expect(page.locator(".project-picker-modal")).toHaveCount(1);
  });
});
