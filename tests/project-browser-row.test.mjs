// @vitest-environment jsdom

// The project settings rail's Browser row: which of Joe's browser profiles the
// project's chats drive, with the default (or the group's) as the blank choice.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    browserStatus: vi.fn(),
    listProjects: vi.fn(),
    getSettings: vi.fn(),
    listRepoGroups: vi.fn(),
    ensureProject: vi.fn(),
    updateProject: vi.fn(async () => {}),
  },
}));
vi.mock("../src/shared/api.ts", () => ({ api: apiMock }));
vi.mock("../src/shared/toast.ts", () => ({ showToast: vi.fn() }));

const { renderBrowserRow } = await import("../src/views/sessions/project-dashboard/project-config/rows.ts");
const { refreshRepoGroups, inheritSummary } = await import("../src/shared/repo-groups.ts");

const BROWSERS = [
  { id: "brave/Profile 1", app: "brave", name: "Brave Tecnomon", browserName: "Brave Tecnomon", connected: true },
  { id: "brave/Profile 8", app: "brave", name: "Brave Cinnamon", browserName: "Brave Work", connected: false },
];
const CWD = "C:/x/barnahus";
const flush = () => new Promise((r) => setTimeout(r, 0));

async function draw({ project = {}, groups = [], browsers = BROWSERS } = {}) {
  apiMock.browserStatus.mockResolvedValue({ running: false, browsers });
  apiMock.listProjects.mockResolvedValue([{ id: "p1", path: CWD, ...project }]);
  apiMock.getSettings.mockResolvedValue({ claudeBrowserMineApp: "brave", claudeBrowserMineProfile: "Profile 1" });
  apiMock.listRepoGroups.mockResolvedValue(groups);
  await refreshRepoGroups();
  document.body.innerHTML = `<div id="browserField" hidden><span id="browserControl"></span></div>`;
  await renderBrowserRow(CWD);
  return {
    field: document.getElementById("browserField"),
    select: document.getElementById("projectBrowserSelect"),
    labels: () => [...document.querySelectorAll("#projectBrowserSelect option")].map((o) => o.textContent),
  };
}

beforeEach(() => vi.clearAllMocks());

describe("project Browser row", () => {
  it("offers the default by name and every browser", async () => {
    const { field, select, labels } = await draw();
    expect(field.hidden).toBe(false);
    expect(select.value).toBe("");
    expect(labels()).toEqual(["Default (Brave Tecnomon)", "Brave Tecnomon", "Brave Cinnamon"]);
  });

  it("saves the picked browser on the project, and the default as no value", async () => {
    const { select } = await draw();
    select.value = "brave/Profile 8";
    select.onchange();
    await flush();
    expect(apiMock.updateProject).toHaveBeenCalledWith("p1", { browser: "brave/Profile 8" });
    const again = document.getElementById("projectBrowserSelect");
    again.value = "";
    again.onchange();
    await flush();
    expect(apiMock.updateProject).toHaveBeenLastCalledWith("p1", { browser: null });
  });

  it("names the group's browser as the blank choice", async () => {
    const groups = [{ id: "g", name: "Zirtue", repos: ["p1"], defaults: { browser: "brave/Profile 8", mcp_servers: [] } }];
    const { labels } = await draw({ groups });
    expect(labels()[0]).toBe("Zirtue group (Brave Cinnamon)");
    expect(inheritSummary({ browser: "brave/Profile 1", mcp_servers: [] }, groups[0])).toBe("own browser");
  });

  it("still names the group's browser as the blank choice when the project has its own", async () => {
    const groups = [{ id: "g", name: "Zirtue", repos: ["p1"], defaults: { browser: "brave/Profile 8", mcp_servers: [] } }];
    const { labels } = await draw({ project: { browser: "brave/Profile 1" }, groups });
    expect(labels()[0]).toBe("Zirtue group (Brave Cinnamon)");
  });

  it("keeps showing a choice whose browser is gone", async () => {
    const { field, select } = await draw({ project: { browser: "brave/Profile 3" }, browsers: [] });
    expect(field.hidden).toBe(false);
    expect(select.value).toBe("brave/Profile 3");
    expect(select.selectedOptions[0].textContent).toBe("Brave Profile 3 (not found)");
  });

  it("stays away where the daemon cannot name any browser", async () => {
    const { field, select } = await draw({ browsers: [] });
    expect(field.hidden).toBe(true);
    expect(select).toBeNull();
  });
});
