// asserts: src/views/sessions/project-picker/group-rows.ts, src/views/sessions/project-favorites.ts
// Repo groups in the Ctrl+N picker: which groups get a row, where it sits, what its repos line says,
// and how a group lives in a favourites slot.

import { describe, it, expect } from "vitest";
import {
  groupInfos,
  groupInfoForKey,
  groupNameOfRow,
  groupRow,
  placeGroupRows,
  repoLine,
  rowKey,
} from "../src/views/sessions/project-picker/group-rows.ts";
import {
  assignSlot,
  emptySlots,
  groupSlotKey,
  isGroupSlotKey,
  normalizeSlots,
  resolveFavoriteSlot,
  slotOf,
} from "../src/views/sessions/project-favorites.ts";

const row = (id, name, over = {}) => ({
  id, name, path: `C:/Projects/${name}`, parent_segment: null, avatar: { kind: "none" }, tokens_7d: 0, live: 0,
  any_automated: false, last_active_at: null, path_exists: true, worktrees: [],
  last_worktree_path: null, last_start_folder_rel: null, ...over,
});
const group = (over = {}) => ({
  id: "g1", name: "Zirtue", repos: ["api", "app", "admin"], home_repo_id: "app", created_at: "t",
  defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null }, ...over,
});
const NO_PROJECT = row(null, "No project", { path: "C:/Users/x/Documents/ObsidianVault" });
const projects = [row("api", "zng-api"), row("app", "zng-app"), row("admin", "zng-admin"), row("x", "fibo")];

describe("groupInfos", () => {
  it("lists a group with its repos home first", () => {
    const [i] = groupInfos([group()], projects);
    expect(i.home.name).toBe("zng-app");
    expect(i.repos.map((r) => r.name)).toEqual(["zng-app", "zng-api", "zng-admin"]);
  });

  it("skips a group whose home repo has no row or no folder", () => {
    expect(groupInfos([group({ home_repo_id: "gone", repos: ["gone"] })], projects)).toEqual([]);
    const missing = projects.map((p) => (p.id === "app" ? { ...p, path_exists: false } : p));
    expect(groupInfos([group()], missing)).toEqual([]);
  });

  it("leaves out a repo with no row from the repos line", () => {
    const [i] = groupInfos([group({ repos: ["app", "api", "ghost"] })], projects);
    expect(repoLine(i)).toBe("2 repos: zng-app, zng-api");
  });
});

describe("repoLine", () => {
  it("names up to four repos and ends with ... past that", () => {
    const many = ["a", "b", "c", "d", "e"].map((n) => row(n, n));
    const [i] = groupInfos([group({ repos: ["a", "b", "c", "d", "e"], home_repo_id: "a" })], many);
    expect(repoLine(i)).toBe("5 repos: a, b, c, d, ...");
  });
});

describe("placeGroupRows", () => {
  const infos = groupInfos([group()], projects);

  it("puts the group right before its first member repo", () => {
    const sorted = [projects[3], projects[0], projects[1]];
    const out = placeGroupRows(sorted, infos, "");
    expect(out.map((r) => r.name)).toEqual(["fibo", "Zirtue", "zng-api", "zng-app"]);
    expect(out[1].grp).toBeTruthy();
  });

  it("keeps No project first even when a member sits right after it", () => {
    const out = placeGroupRows([NO_PROJECT, projects[1]], infos, "");
    expect(out.map((r) => r.name)).toEqual(["No project", "Zirtue", "zng-app"]);
  });

  it("puts a group none of whose repos is listed at the top, below No project", () => {
    const out = placeGroupRows([NO_PROJECT, projects[3]], infos, "");
    expect(out.map((r) => r.name)).toEqual(["No project", "Zirtue", "fibo"]);
  });

  it("filters: the group's name or a member repo's name finds it, nothing else does", () => {
    expect(placeGroupRows([], infos, "zirt").map((r) => r.name)).toEqual(["Zirtue"]);
    expect(placeGroupRows([], infos, "admin").map((r) => r.name)).toEqual(["Zirtue"]);
    expect(placeGroupRows([projects[3]], infos, "fib").map((r) => r.name)).toEqual(["fibo"]);
  });
});

describe("group rows and keys", () => {
  const infos = groupInfos([group()], projects);

  it("a group row is its home repo's row with the group's name", () => {
    const r = groupRow(infos[0]);
    expect(r.path).toBe("C:/Projects/zng-app");
    expect(r.name).toBe("Zirtue");
  });

  it("a group's key is its slot key and a project's is its path", () => {
    expect(rowKey(groupRow(infos[0]))).toBe("group:g1");
    expect(rowKey(projects[3])).toBe("C:/Projects/fibo");
  });

  it("a member repo row gets its group's name, a stranger gets none", () => {
    expect(groupNameOfRow(infos, projects[0])).toBe("Zirtue");
    expect(groupNameOfRow(infos, projects[3])).toBeNull();
  });

  it("resolves a slot key back to the group, and not a path or a deleted group", () => {
    expect(groupInfoForKey("group:g1", [group()], projects)?.group.name).toBe("Zirtue");
    expect(groupInfoForKey("group:nope", [group()], projects)).toBeUndefined();
    expect(groupInfoForKey("C:/Projects/fibo", [group()], projects)).toBeUndefined();
  });
});

describe("a group in a favourites slot", () => {
  it("survives normalizeSlots and is found by its key", () => {
    const slots = assignSlot(emptySlots(), 2, groupSlotKey("g1"));
    expect(normalizeSlots(slots)[2]).toBe("group:g1");
    expect(slotOf(slots, "group:g1")).toBe(2);
    expect(isGroupSlotKey("group:g1")).toBe(true);
    expect(isGroupSlotKey("C:/Projects/fibo")).toBe(false);
  });

  it("resolves to a group tile, or an unresolved one once the group is gone", () => {
    const find = (p) => projects.find((x) => x.path === p);
    const g = (k) => (k === "group:g1" ? { name: "Zirtue" } : undefined);
    expect(resolveFavoriteSlot("group:g1", find, g)).toEqual({ kind: "group", key: "group:g1", name: "Zirtue" });
    expect(resolveFavoriteSlot("group:old", find, g)).toEqual({ kind: "unresolved", path: "group:old" });
    expect(resolveFavoriteSlot("group:g1", find)).toEqual({ kind: "unresolved", path: "group:g1" });
  });
});
