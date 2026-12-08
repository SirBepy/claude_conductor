// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// asserts: src/views/settings/subviews/project-groups/project-groups.ts, src/views/settings/subviews/project-groups/new-group-modal.ts, src/views/settings/subviews/project-groups/group-defaults.ts, src/views/settings/subviews/project-groups/project-groups.css, src/views/sessions/project-dashboard/project-config/group-source.ts, src/views/sessions/project-dashboard/project-config/broker-row.ts, src/views/sessions/project-dashboard/project-config/mcp-servers-row.ts, src/shared/repo-groups.ts
// Rechecked with the project Browser setting (2026-12-08): this contract is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { capture, invokeCalls, mountView } from "./harness";

// Settings > Project groups in the browser harness: the list, a group's page (repos,
// home, defaults, Delete group), the New group dialog, and the "from group" / "own"
// tags a grouped repo's settings rail shows.

const SUB = {
  id: "acct-sub", label: "Claude personal", colour: "#d97757", icon: "sparkle", config_dir: "", chrome_profile_dir: "",
  email: "joe@example.com", org_uuid: "org-1", subscription_tier: "claude_max", created_at: "2026-01-01T00:00:00Z",
  fleet_eligible: false, kind: "subscription",
};
const WORK = { ...SUB, id: "acct-work", label: "Claude work", colour: "#4c9eff" };
const EMPTY_DEFAULTS = { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null };
const GROUP = {
  id: "g1", name: "Zirtue", repos: ["p1", "p2"], home_repo_id: "p1", created_at: 1760000000,
  defaults: { ...EMPTY_DEFAULTS, preferred_account_id: "acct-sub", tracker: { kind: "linear", workspace: "zirtue" } },
};
const PROJECTS = [
  { id: "p1", path: "C:/work/zng-app", name: "zng-app" },
  { id: "p2", path: "C:/work/zng-api", name: "zng-api", preferred_account_id: "acct-work" },
  { id: "p3", path: "C:/work/zng-admin", name: "zng-admin" },
  { id: "p4", path: "C:/work/solo", name: "solo" },
];
const INVOKE = {
  list_accounts: [SUB, WORK],
  list_projects: PROJECTS,
  list_repo_groups: [GROUP],
  update_repo_group: GROUP,
  delete_repo_group: true,
  create_repo_group: { ...GROUP, id: "g2", name: "Acme", repos: ["p4", "p3"], home_repo_id: "p3" },
  update_project: null,
  resolve_project_account: null,
  get_ticket_tracker: null,
  get_settings: {},
};

async function mount(page: Page): Promise<void> {
  await page.setViewportSize({ width: 900, height: 1200 });
  await mountView(page, { view: "settings-project-groups", invoke: INVOKE });
  await page.locator(".view-settings-project-groups").waitFor();
}

async function calls(page: Page, cmd: string): Promise<Array<Record<string, unknown>>> {
  return (await invokeCalls(page)).filter((c) => c.cmd === cmd).map((c) => c.args as Record<string, unknown>);
}

async function openGroup(page: Page): Promise<void> {
  await mount(page);
  await page.locator(".pg-group-row", { hasText: "Zirtue" }).click();
  await page.locator(".pg-head").waitFor();
  await page.locator("#groupAccountSelect").waitFor();
}

test.describe("view-harness / project groups", () => {
  test("the list shows each group with its repo count and opens its page", async ({ page }) => {
    await mount(page);
    const row = page.locator(".pg-group-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Zirtue");
    await expect(row).toContainText("2 repos");
    await capture(page, "pg-list");
    await row.click();
    await expect(page.locator(".pg-head h2")).toContainText("Zirtue");
    // The header card's stack icon marks the group; the title carries no "Group" word.
    await expect(page.locator(".pg-icon .ph-stack-simple")).toHaveCount(1);
    await expect(page.locator(".pg-head h2")).toHaveText("Zirtue");
  });

  test("a home repo with no icon leaves the stack icon on the page head", async ({ page }) => {
    await openGroup(page);
    await expect(page.locator(".pg-icon .ph-stack-simple")).toHaveCount(1);
  });

  test("the list and the page head wear the home repo's icon", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 1200 });
    const base64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>').toString("base64");
    await mountView(page, { view: "settings-project-groups", invoke: { ...INVOKE, get_project_icon: { mime: "image/svg+xml", base64 } } });
    await expect(page.locator(".pg-row-face img")).toHaveCount(1);
    await page.locator(".pg-group-row").click();
    await expect(page.locator(".pg-icon img")).toHaveCount(1);
  });

  test("a group's page marks the home repo, says what each repo keeps its own and saves the defaults", async ({ page }) => {
    await openGroup(page);
    await expect(page.locator(".pg-rrow")).toHaveCount(2);
    const app = page.locator('.pg-rrow[data-repo="p1"]');
    const api = page.locator('.pg-rrow[data-repo="p2"]');
    await expect(app).toContainText("home");
    await expect(app).toContainText("inherits all");
    await expect(api).toContainText("own account");
    await expect(page.locator("#groupAccountSelect")).toHaveValue("acct-sub");
    await expect(page.locator("#groupTrackerKind")).toHaveValue("linear");
    await capture(page, "pg-editor", { fullPage: true });

    await api.locator(".pg-make-home").click();
    await expect.poll(async () => (await calls(page, "update_repo_group")).at(-1)?.["patch"]).toEqual({ home_repo_id: "p2" });

    await page.locator("#groupAccountSelect").selectOption("acct-work");
    await expect
      .poll(async () => ((await calls(page, "update_repo_group")).at(-1)?.["patch"] as { defaults?: { preferred_account_id?: string } })?.defaults?.preferred_account_id)
      .toBe("acct-work");
  });

  test("adding and removing a repo sends the new list, and the last repo cannot be removed", async ({ page }) => {
    await openGroup(page);
    await page.locator(".pg-add-select").selectOption("p3");
    await expect.poll(async () => (await calls(page, "update_repo_group")).at(-1)?.["patch"]).toEqual({ repos: ["p1", "p2", "p3"] });
    await page.locator('.pg-rrow[data-repo="p1"] .pg-remove').click();
    await expect
      .poll(async () => (await calls(page, "update_repo_group")).at(-1)?.["patch"])
      .toEqual({ repos: ["p2"], home_repo_id: "p2" });
  });

  test("Delete group asks first, then deletes only the group", async ({ page }) => {
    await openGroup(page);
    await expect(page.locator(".pg-danger")).toContainText("Deleting the group keeps every repo, its chats and its settings.");
    await page.locator(".pg-delete").click();
    await expect(page.locator(".pg-danger.is-confirming")).toContainText("Its repos, chats and files stay as they are.");
    expect(await calls(page, "delete_repo_group")).toEqual([]);
    await capture(page.locator(".pg-danger"), "pg-delete-confirm");
    await page.locator(".pg-delete-cancel").click();
    expect(await calls(page, "delete_repo_group")).toEqual([]);
    await page.locator(".pg-delete").click();
    await page.locator(".pg-delete-yes").click();
    await expect.poll(async () => await calls(page, "delete_repo_group")).toEqual([{ id: "g1" }]);
    expect(await calls(page, "update_project")).toEqual([]);
    await expect(page.locator(".pg-group-row")).toHaveCount(1);
  });

  test("New group needs a name and a repo, offers only repos in no group and sends the home choice", async ({ page }) => {
    await mount(page);
    await page.locator(".pg-new").click();
    const modal = page.locator(".modal-card.pg-modal");
    await modal.waitFor();
    await expect(modal.locator(".ng-row")).toHaveCount(2);
    await expect(modal.locator(".ng-row", { hasText: "zng-app" })).toHaveCount(0);
    const create = modal.locator(".ng-create");
    await expect(create).toBeDisabled();

    await modal.locator("#ngName").fill("Acme");
    await expect(create).toBeDisabled();
    await modal.locator('.ng-row[data-id="p4"] .slider').click();
    await modal.locator('.ng-row[data-id="p3"] .slider').click();
    await expect(modal.locator("#ngHome")).toHaveValue("p4");
    await modal.locator("#ngHome").selectOption("p3");
    await expect(create).toBeEnabled();
    await capture(modal, "pg-new-group");

    await create.click();
    await expect
      .poll(async () => (await calls(page, "create_repo_group")).at(-1))
      .toEqual({ name: "Acme", repos: ["p4", "p3"], homeRepoId: "p3" });
    await expect(modal).toHaveCount(0);
  });

  test("a grouped repo's settings tag what it takes from the group and what it overrides, with a reset", async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 1300 });
    await mountView(page, { view: "settings-appearance", invoke: INVOKE });
    await page.locator(".kit-row").first().waitFor();
    const draw = async (cwd: string): Promise<void> => {
      await page.evaluate(async (path) => {
        await import("/views/sessions/project-dashboard/pd-cards.css");
        const { renderProjectSettings } = await import("/views/sessions/project-dashboard/project-config/project-settings.ts");
        document.getElementById("rail")?.remove();
        const host = document.createElement("div");
        host.id = "rail";
        host.style.cssText = "width:290px;padding:16px;position:absolute;top:0;left:0;background:var(--color-background)";
        document.body.appendChild(host);
        await renderProjectSettings(host, path);
      }, cwd);
      await page.locator("#rail #groupNote:not([hidden])").waitFor();
      await page.locator("#rail [data-src] .ps-src-chip").first().waitFor();
    };

    await draw("C:/work/zng-app");
    await expect(page.locator("#groupNote")).toContainText("In the Zirtue group.");
    await expect(page.locator('[data-src="preferred_account_id"] .ps-src-chip')).toHaveText("from group");
    await expect(page.locator('[data-src="tracker"] .ps-src-chip')).toHaveText("from group");
    await expect(page.locator("#projectAccountSelect option:checked")).toContainText("Zirtue group");
    await capture(page.locator("#rail"), "pg-rail-from-group");

    await draw("C:/work/zng-api");
    const own = page.locator('[data-src="preferred_account_id"]');
    await expect(own.locator(".ps-src-chip")).toHaveText("own");
    await own.locator(".ps-src-reset").click();
    await expect
      .poll(async () => (await calls(page, "update_project")).at(-1))
      .toEqual({ id: "p2", patch: { preferred_account_id: null } });
    await capture(page.locator("#rail"), "pg-rail-own");
  });
});
