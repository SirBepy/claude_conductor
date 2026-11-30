// asserts: src/shared/repo-groups.ts
// The read side of repo groups: which group a repo is in, the member list order
// (home first, dangling ids skipped) and whether a repo's setting is its own or
// inherited from the group.

import { describe, it, expect } from "vitest";
import {
  defaultSource,
  groupHomedAt,
  groupOfProject,
  homeRepoOfGroup,
  listCachedRepoGroups,
  onRepoGroupsChanged,
  reposOfGroup,
  setCachedRepoGroups,
} from "../src/shared/repo-groups.ts";

const proj = (id, over = {}) => ({
  id, name: id, path: `C:/x/${id}`, preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null, ...over,
});
const group = (over = {}) => ({
  id: "g1", name: "Zirtue", repos: ["api", "app", "admin"], home_repo_id: "app", created_at: "t",
  defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null }, ...over,
});

describe("groupOfProject", () => {
  it("finds the group a repo is in, and null for a repo in none", () => {
    expect(groupOfProject([group()], "api")?.id).toBe("g1");
    expect(groupOfProject([group()], "elsewhere")).toBeNull();
    expect(groupOfProject([], "api")).toBeNull();
  });
});

describe("groupHomedAt", () => {
  it("finds the group whose home repo it is, and null for a plain member or a stranger", () => {
    expect(groupHomedAt([group()], "app")?.id).toBe("g1");
    expect(groupHomedAt([group()], "api")).toBeNull();
    expect(groupHomedAt([group()], "elsewhere")).toBeNull();
    expect(groupHomedAt([], "app")).toBeNull();
  });
});

describe("reposOfGroup", () => {
  const projects = [proj("api"), proj("app"), proj("admin")];

  it("lists the home repo first, then the rest in the group's order", () => {
    expect(reposOfGroup(group(), projects).map((p) => p.id)).toEqual(["app", "api", "admin"]);
  });

  it("skips an id that names no project instead of throwing", () => {
    expect(reposOfGroup(group({ repos: ["app", "ghost"] }), projects).map((p) => p.id)).toEqual(["app"]);
  });

  it("names the home project, or null when it is not on this machine", () => {
    expect(homeRepoOfGroup(group(), projects)?.id).toBe("app");
    expect(homeRepoOfGroup(group({ home_repo_id: "ghost" }), projects)).toBeNull();
  });
});

describe("defaultSource", () => {
  const withDefaults = (defaults) => group({ defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null, ...defaults } });

  it("is 'own' when the repo sets the value, whatever the group says", () => {
    const g = withDefaults({ preferred_account_id: "g-acct" });
    expect(defaultSource(proj("a", { preferred_account_id: "mine" }), g, "preferred_account_id")).toBe("own");
  });

  it("is 'group' when only the group sets it, and 'none' when neither does", () => {
    const g = withDefaults({ preferred_account_id: "g-acct" });
    expect(defaultSource(proj("a"), g, "preferred_account_id")).toBe("group");
    expect(defaultSource(proj("a"), withDefaults({}), "preferred_account_id")).toBe("none");
    expect(defaultSource(proj("a"), null, "preferred_account_id")).toBe("none");
  });

  it("treats an empty MCP server list as unset but an empty broker list as a deliberate 'bind nothing'", () => {
    const g = withDefaults({ mcp_servers: [{ name: "s", url: "https://x.test/mcp", command: "", args: [] }], broker_services: ["figma"] });
    expect(defaultSource(proj("a"), g, "mcp_servers")).toBe("group");
    expect(defaultSource(proj("a", { mcp_servers: [{ name: "m" }] }), g, "mcp_servers")).toBe("own");
    expect(defaultSource(proj("a", { broker_services: [] }), g, "broker_services")).toBe("own");
    expect(defaultSource(proj("a"), g, "broker_services")).toBe("group");
  });
});

describe("the cache", () => {
  it("replaces its list and tells every subscriber, until one unsubscribes", () => {
    let calls = 0;
    const off = onRepoGroupsChanged(() => { calls += 1; });
    setCachedRepoGroups([group()]);
    expect(listCachedRepoGroups()).toHaveLength(1);
    off();
    setCachedRepoGroups([]);
    expect(calls).toBe(1);
    expect(listCachedRepoGroups()).toEqual([]);
  });
});
