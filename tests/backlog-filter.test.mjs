// asserts: src/views/sessions/backlog-panel/backlog-filter.ts
//
// The Backlog's filter: everything is shown unless switched off, so the default
// filters nothing, and the popover's repo, status, difficulty and origin rows
// each hide one slice of the list.

import { describe, it, expect } from "vitest";
import {
  activeFilterCount, difficultyOf, emptyFilters, filterTodos, hidesTodos, toggled,
} from "../src/views/sessions/backlog-panel/backlog-filter.ts";
import { mergeBacklogs, todoKey } from "../src/views/sessions/backlog-panel/backlog-group.ts";

function todo(id, over = {}) {
  return {
    name: `${id}-x.md`, path: `C:\\p\\${id}-x.md`, id, title: `Todo ${id}`, summary: null, origin: "ai",
    todo_type: "task", worth: null, complexity: null, claimed: false, group: null, plan_index: null, mtime_ms: 0, ...over,
  };
}

const backlog = mergeBacklogs([
  { repo: { id: "a", name: "zng-app", cwd: "C:\\a" }, backlog: { groups: [], todos: [todo("pc-0001", { complexity: "EASY" }), todo("pc-0002", { claimed: true, origin: "dev", complexity: "HARD" })] } },
  { repo: { id: "b", name: "zng-admin", cwd: "C:\\b" }, backlog: { groups: [], todos: [todo("pc-0001", { complexity: "MEDIUM (a day)" }), todo("pc-0003")] } },
]);
const keys = (f) => filterTodos(backlog, f).todos.map(todoKey);

describe("filterTodos", () => {
  it("hands back the same backlog when nothing is hidden", () => {
    expect(filterTodos(backlog, emptyFilters())).toBe(backlog);
    expect(hidesTodos(emptyFilters())).toBe(false);
    expect(activeFilterCount(emptyFilters())).toBe(0);
  });

  it("hides a repo by id, not by todo id, so the same id in another repo stays", () => {
    const f = { ...emptyFilters(), hiddenRepos: new Set(["a"]) };
    expect(keys(f)).toEqual(["b::pc-0001", "b::pc-0003"]);
    expect(hidesTodos(f)).toBe(true);
  });

  it("hides todos a chat is on, or the ones no chat has started", () => {
    expect(keys({ ...emptyFilters(), hideRunning: true })).toEqual(["a::pc-0001", "b::pc-0001", "b::pc-0003"]);
    expect(keys({ ...emptyFilters(), hideNotStarted: true })).toEqual(["a::pc-0002"]);
  });

  it("hides by difficulty, with a todo that has none its own bucket", () => {
    expect(difficultyOf(todo("x", { complexity: "medium (a day)" }))).toBe("MEDIUM");
    expect(difficultyOf(todo("x"))).toBe("NONE");
    expect(keys({ ...emptyFilters(), hiddenDifficulty: new Set(["EASY", "HARD"]) })).toEqual(["b::pc-0001", "b::pc-0003"]);
    expect(keys({ ...emptyFilters(), hiddenDifficulty: new Set(["NONE"]) })).toEqual(["a::pc-0001", "a::pc-0002", "b::pc-0001"]);
  });

  it("hides by who wrote it", () => {
    expect(keys({ ...emptyFilters(), hiddenOrigin: new Set(["dev"]) })).toEqual(["a::pc-0001", "b::pc-0001", "b::pc-0003"]);
    expect(keys({ ...emptyFilters(), hiddenOrigin: new Set(["ai"]) })).toEqual(["a::pc-0002"]);
  });

  it("combines every switch", () => {
    const f = { ...emptyFilters(), hiddenRepos: new Set(["b"]), hideRunning: true };
    expect(keys(f)).toEqual(["a::pc-0001"]);
  });
});

describe("activeFilterCount", () => {
  it("counts a group of switches once, and the archived search switch only when it is off", () => {
    expect(activeFilterCount({ ...emptyFilters(), hideRunning: true, hideNotStarted: true })).toBe(1);
    expect(activeFilterCount({ ...emptyFilters(), hiddenRepos: new Set(["a", "b"]), hiddenOrigin: new Set(["ai"]) })).toBe(2);
    expect(activeFilterCount({ ...emptyFilters(), includeArchived: false })).toBe(1);
    expect(hidesTodos({ ...emptyFilters(), includeArchived: false })).toBe(false);
  });
});

describe("toggled", () => {
  it("flips a value in or out without touching the original", () => {
    const s = new Set(["a"]);
    expect([...toggled(s, "b")]).toEqual(["a", "b"]);
    expect([...toggled(s, "a")]).toEqual([]);
    expect([...s]).toEqual(["a"]);
  });
});
