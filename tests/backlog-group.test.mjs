// asserts: src/views/sessions/backlog-panel/backlog-group.ts
//
// The Backlog panel's group rules: which chat reads a project group's merged
// list, how the member repos' backlogs merge (ids repeat across repos), the
// filter chips and the Start button's label.

import { describe, it, expect } from "vitest";
import {
  filterByRepo, groupScopeFor, mergeBacklogs, repoChips, repoOfTodo, splitTodoKey, startLabel, todoKey,
} from "../src/views/sessions/backlog-panel/backlog-group.ts";
import { archivedRows, buildListGroups, filterBacklog } from "../src/views/sessions/backlog-panel/backlog-model.ts";

function todo(id, over = {}) {
  return {
    name: `${id}-x.md`, path: `C:\\p\\.claude\\todos\\${id}-x.md`, id, title: `Todo ${id}`, summary: null, origin: "ai",
    todo_type: "task", worth: null, complexity: null, claimed: false, group: null, plan_index: null, mtime_ms: 0, ...over,
  };
}

const project = (id, name, over = {}) => ({ id, name, path: `C:\\${name}`, main_chat_id: null, ...over });
const group = (over = {}) => ({ id: "g1", name: "Zirtue", repos: ["a", "b", "c"], home_repo_id: "a", defaults: {}, created_at: "", ...over });
const projects = [project("a", "zng-app", { main_chat_id: "main-1" }), project("b", "zng-admin"), project("c", "zng-biller")];

describe("groupScopeFor", () => {
  it("is the group's repos, home first, for the home repo's main chat", () => {
    const s = groupScopeFor("main-1", [group({ repos: ["b", "a", "c"] })], projects);
    expect(s.groupId).toBe("g1");
    expect(s.repos.map((r) => r.name)).toEqual(["zng-app", "zng-admin", "zng-biller"]);
    expect(s.repos[0].cwd).toBe("C:\\zng-app");
  });

  it("is null for any other chat: a plain chat in a member repo keeps its own backlog", () => {
    expect(groupScopeFor("plain-chat", [group()], projects)).toBeNull();
    expect(groupScopeFor(null, [group()], projects)).toBeNull();
  });

  it("is null for a main chat of a repo outside every group, and for a one-repo group", () => {
    expect(groupScopeFor("main-1", [], projects)).toBeNull();
    expect(groupScopeFor("main-1", [group({ repos: ["a"] })], projects)).toBeNull();
    expect(groupScopeFor("main-2", [group()], [project("a", "zng-app", { main_chat_id: "main-1" }), project("b", "x", { main_chat_id: "main-2" })])).toBeNull();
  });

  it("skips a repo that names no project on this machine", () => {
    const s = groupScopeFor("main-1", [group({ repos: ["a", "ghost", "b"] })], projects);
    expect(s.repos.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("mergeBacklogs", () => {
  const app = { repo: { id: "a", name: "zng-app", cwd: "C:\\zng-app" }, backlog: { groups: ["Next", "Later"], todos: [todo("pc-0001", { group: "Next", plan_index: 0 }), todo("pc-0002", { group: "Later", plan_index: 1 })] } };
  const admin = { repo: { id: "b", name: "zng-admin", cwd: "C:\\zng-admin" }, backlog: { groups: ["Next"], todos: [todo("pc-0001", { group: "Next", plan_index: 0 }), todo("pc-0007", { mtime_ms: 50 })] } };

  it("keeps two todos with the same id apart and tags each with its repo", () => {
    const m = mergeBacklogs([app, admin]);
    const keys = m.todos.map(todoKey);
    expect(keys).toEqual(["a::pc-0001", "a::pc-0002", "b::pc-0001", "b::pc-0007"]);
    expect(new Set(keys).size).toBe(4);
    expect(repoOfTodo(m.todos[2])).toEqual({ id: "b", name: "zng-admin", cwd: "C:\\zng-admin" });
  });

  it("joins plan groups of the same name, home repo's rows first, and leaves the sources untouched", () => {
    const m = mergeBacklogs([app, admin]);
    expect(m.groups).toEqual(["Next", "Later"]);
    const g = buildListGroups(m);
    expect(g[0].items.map(todoKey)).toEqual(["a::pc-0001", "b::pc-0001"]);
    expect(app.backlog.todos[0].repoId).toBeUndefined();
    expect(app.backlog.todos[0].plan_index).toBe(0);
  });

  it("filters to one repo, and chips count each repo's todos", () => {
    const m = mergeBacklogs([app, admin]);
    expect(filterByRepo(m, "b").todos.map(todoKey)).toEqual(["b::pc-0001", "b::pc-0007"]);
    expect(filterByRepo(m, null)).toBe(m);
    const scope = { groupId: "g1", repos: [app.repo, admin.repo, { id: "c", name: "zng-biller", cwd: "C:\\zng-biller" }] };
    expect(repoChips(scope, m)).toEqual([
      { repoId: null, label: "All repos", count: 4 },
      { repoId: "a", label: "zng-app", count: 2 },
      { repoId: "b", label: "zng-admin", count: 2 },
      { repoId: "c", label: "zng-biller", count: 0 },
    ]);
  });

  it("matches a body-search hit by key, so the same id in another repo is not pulled in", () => {
    const m = mergeBacklogs([app, admin]);
    const hit = filterBacklog(m, "zzz", new Set(["b::pc-0001"]));
    expect(hit.todos.map(todoKey)).toEqual(["b::pc-0001"]);
  });

  it("an archived hit is hidden only by a live todo of its own repo", () => {
    const m = mergeBacklogs([app, admin]);
    const tagged = (repoId) => ({ entry: { ...todo("pc-0002"), repoId, repoName: repoId, repoCwd: `C:\\${repoId}` }, why: null, sections: [] });
    expect(archivedRows([tagged("a")], m)).toEqual([]);
    expect(archivedRows([tagged("b")], m).map(todoKey)).toEqual(["b::pc-0002"]);
  });
});

describe("keys and labels", () => {
  it("a plain todo's key is its id", () => {
    expect(todoKey(todo("pc-0001"))).toBe("pc-0001");
    expect(splitTodoKey("pc-0001")).toEqual({ repoId: null, id: "pc-0001" });
    expect(splitTodoKey("a::pc-0001")).toEqual({ repoId: "a", id: "pc-0001" });
  });

  it("the Start button names the repo the chat opens in, and says nothing extra outside a group", () => {
    const m = mergeBacklogs([{ repo: { id: "b", name: "zng-admin", cwd: "C:\\zng-admin" }, backlog: { groups: [], todos: [todo("pc-0001")] } }]);
    expect(startLabel(m.todos[0])).toBe("Start a chat in zng-admin");
    expect(startLabel(todo("pc-0001"))).toBe("Start a chat on it");
  });
});
