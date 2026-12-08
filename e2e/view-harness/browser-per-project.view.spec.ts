import { test, expect, type Page } from "@playwright/test";
import { capture, invokeCalls, mountView } from "./harness";

// asserts: src/views/settings/subviews/browser/browser.ts, src/views/settings/subviews/browser/browser-section.ts, src/views/settings/subviews/browser/browser.css, src/views/sessions/project-dashboard/project-config/rows.ts, src/views/sessions/project-dashboard/project-config/project-settings.ts, src/views/sessions/project-dashboard/project-config/project-settings.css, src/views/sessions/project-dashboard/project-config/group-source.ts, src/shared/browsers.ts

// Picking a browser per project: Settings > Claude's browser lists the browser
// profiles with their names and the default one, and the project's settings
// rail picks another for that project.

const CWD = "C:/work/barnahus";
const BROWSERS = [
  { id: "brave/Profile 1", app: "brave", name: "Brave Tecnomon", browserName: "Brave Tecnomon", connected: true },
  { id: "brave/Profile 8", app: "brave", name: "Brave Cinnamon", browserName: "Brave Work", connected: true },
];
const SETTINGS = {
  theme: "void",
  claudeBrowserEnabled: true,
  claudeBrowserMode: "mine",
  claudeBrowserMineApp: "brave",
  claudeBrowserMineProfile: "Profile 1",
  claudeBrowserNames: { "brave/Profile 8": "Brave Cinnamon" },
};

async function mountSettings(page: Page): Promise<void> {
  await page.setViewportSize({ width: 460, height: 900 });
  await mountView(page, {
    view: "settings-browser",
    invoke: {
      get_settings: SETTINGS,
      browser_status: { running: false, browsers: BROWSERS, extensionDir: "C:/app/browser-extension" },
    },
  });
  await page.locator(".cd-browser").first().waitFor();
}

async function mountRail(page: Page, project: Record<string, unknown>, groups: unknown[] = []): Promise<void> {
  await page.setViewportSize({ width: 460, height: 900 });
  await mountView(page, {
    view: "settings-appearance",
    invoke: {
      list_accounts: [],
      resolve_project_account: null,
      get_ticket_tracker: null,
      list_repo_groups: groups,
      list_projects: [{ id: "p1", path: CWD, name: "barnahus-journeys-app", ...project }],
      get_settings: SETTINGS,
      browser_status: { running: false, browsers: BROWSERS, extensionDir: null },
      update_project: null,
      ensure_project: { id: "p1", path: CWD },
    },
  });
  await page.locator(".kit-row").first().waitFor();
  await page.evaluate(async (cwd) => {
    await import("/views/sessions/project-dashboard/pd-cards.css");
    const { renderProjectSettings } = await import("/views/sessions/project-dashboard/project-config/project-settings.ts");
    const host = document.createElement("div");
    host.id = "rail";
    host.style.cssText = "width:270px;padding:16px;position:absolute;top:0;left:0;background:var(--color-background)";
    document.body.appendChild(host);
    await renderProjectSettings(host, cwd);
  }, CWD);
}

const style = (page: Page, selector: string, prop: string) =>
  page.locator(selector).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

test.describe("view-harness / browser per project", () => {
  test("settings lists the browser profiles by name, with the default picked", async ({ page }) => {
    await mountSettings(page);
    await expect(page.locator(".cd-browser")).toHaveCount(2);
    await expect(page.locator(".cd-browser-sub").nth(1)).toHaveText("Connected · Brave Work");
    await expect(page.locator('[data-browser-name="brave/Profile 8"]')).toHaveValue("Brave Cinnamon");
    await expect(page.locator("#chatDefaultsBrowserDefault")).toHaveValue("brave/Profile 1");
    // The rows arrive with the app's motion and answer to hover and focus.
    expect(await style(page, ".cd-browser", "transition-duration")).toContain("0.2s");
    const resting = await style(page, ".cd-browser", "background-color");
    await page.locator(".cd-browser").first().hover();
    await expect.poll(() => style(page, ".cd-browser", "background-color")).not.toBe(resting);
    const border = await style(page, ".cd-browser", "border-top-color");
    await page.locator(".cd-name-input").first().focus();
    await expect.poll(() => style(page, ".cd-browser", "border-top-color")).not.toBe(border);
    await page.locator(".cd-name-input").first().blur();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await capture(page.locator(".view-settings-browser"), "browser-settings");
    // The row is the field: the app's boxed text input must not draw inside it.
    await page.locator(".cd-name-input").first().focus();
    expect(await style(page, ".cd-name-input", "box-shadow")).toBe("none");
  });

  test("a project picks its own browser, and the blank choice names the default", async ({ page }) => {
    await mountRail(page, {});
    const select = page.locator("#rail #projectBrowserSelect");
    await expect(select).toHaveValue("");
    await expect(select.locator("option").first()).toHaveText("Default (Brave Tecnomon)");
    expect(await style(page, "#rail #browserField", "transition-duration")).toContain("0.2s");
    await select.selectOption("brave/Profile 8");
    await expect
      .poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "update_project").at(-1)?.args)
      .toEqual({ id: "p1", patch: { browser: "brave/Profile 8" } });
  });

  test("a grouped repo shows the group's browser and marks its own", async ({ page }) => {
    const group = { id: "g", name: "Zirtue", repos: ["p1"], home_repo_id: "p1", created_at: "t", defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null, browser: "brave/Profile 8" } };
    await mountRail(page, {}, [group]);
    await expect(page.locator("#rail #projectBrowserSelect option").first()).toHaveText("Zirtue group (Brave Cinnamon)");
    await expect(page.locator('#rail [data-src="browser"]')).toHaveText("from group");
    await page.waitForTimeout(300);
    await capture(page.locator("#rail .ps-group").first(), "browser-rail-group");
  });
});
