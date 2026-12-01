// The Backlog's filter: which todos the list shows. Everything is "shown unless
// hidden", so the default (nothing hidden) filters nothing and a group's repos
// the panel has never heard of are never lost. Pure rules; the popover that
// edits them is in backlog-render.ts, the state is held by backlog-panel.ts.

import type { AiBacklog, AiTodoEntry } from "../../../types/ipc.generated";
import { repoOfTodo } from "./backlog-group";

export type Difficulty = "EASY" | "MEDIUM" | "HARD" | "NONE";
export type Origin = "dev" | "ai";

export interface TodoFilters {
  /** Repo ids switched off (a project group's merged list only). */
  hiddenRepos: ReadonlySet<string>;
  /** Todos no chat has claimed. */
  hideNotStarted: boolean;
  /** Todos a chat is working on right now. */
  hideRunning: boolean;
  hiddenDifficulty: ReadonlySet<Difficulty>;
  hiddenOrigin: ReadonlySet<Origin>;
  /** A search also looks in `done/`. Only about search: the list itself never shows finished todos. */
  includeArchived: boolean;
}

export function emptyFilters(): TodoFilters {
  return { hiddenRepos: new Set(), hideNotStarted: false, hideRunning: false, hiddenDifficulty: new Set(), hiddenOrigin: new Set(), includeArchived: true };
}

/** A todo's difficulty as the filter groups it; a todo with none written is its own bucket. */
export function difficultyOf(t: AiTodoEntry): Difficulty {
  const c = (t.complexity ?? "").trim().toUpperCase();
  if (c.startsWith("E")) return "EASY";
  if (c.startsWith("M")) return "MEDIUM";
  if (c.startsWith("H")) return "HARD";
  return "NONE";
}

/** `set` with `v` flipped in or out; the original is untouched. */
export function toggled<T>(set: ReadonlySet<T>, v: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(v)) next.add(v);
  return next;
}

/** How many of the filter's groups differ from the default; the filter button's badge. */
export function activeFilterCount(f: TodoFilters): number {
  return (
    (f.hiddenRepos.size > 0 ? 1 : 0) +
    (f.hideNotStarted || f.hideRunning ? 1 : 0) +
    (f.hiddenDifficulty.size > 0 ? 1 : 0) +
    (f.hiddenOrigin.size > 0 ? 1 : 0) +
    (f.includeArchived ? 0 : 1)
  );
}

function keeps(t: AiTodoEntry, f: TodoFilters): boolean {
  const repoId = repoOfTodo(t)?.id;
  if (repoId && f.hiddenRepos.has(repoId)) return false;
  if (t.claimed ? f.hideRunning : f.hideNotStarted) return false;
  if (f.hiddenDifficulty.has(difficultyOf(t))) return false;
  if (f.hiddenOrigin.has(t.origin === "dev" ? "dev" : "ai")) return false;
  return true;
}

/** `b` without the todos the filter hides; `b` itself when nothing is hidden. */
export function filterTodos(b: AiBacklog, f: TodoFilters): AiBacklog {
  if (b.todos.every((t) => keeps(t, f))) return b;
  return { groups: b.groups, todos: b.todos.filter((t) => keeps(t, f)) };
}

/** Whether the filter would hide anything it is shown (it ignores `includeArchived`, which is about search). */
export function hidesTodos(f: TodoFilters): boolean {
  return f.hiddenRepos.size > 0 || f.hideNotStarted || f.hideRunning || f.hiddenDifficulty.size > 0 || f.hiddenOrigin.size > 0;
}
