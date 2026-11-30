// The Backlog panel in a project group (docs/architecture/project-groups.md): the
// todos of every member repo in one list. Todos stay stored per repo, so every
// row remembers the repo it came from and every write goes to that repo's folder.
// Pure rules only (no DOM, no IPC), so they unit-test without a browser.

import type { AiBacklog, AiTodoEntry, ProjectConfig, RepoGroup } from "../../../types/ipc.generated";
import { reposOfGroup } from "../../../shared/repo-groups";

/** A member repo the merged list reads from. */
export interface GroupRepo {
  id: string;
  name: string;
  cwd: string;
}

export interface GroupScope {
  groupId: string;
  /** Home repo first, then the group's own order (`reposOfGroup`). */
  repos: GroupRepo[];
}

/** A todo as the merged list holds it. A todo id is only unique inside its repo
 *  (two repos on one PC both mint `pc-0001`), so these fields carry the repo. */
export type RepoTodo = AiTodoEntry & { repoId?: string; repoName?: string; repoCwd?: string };

const KEY_SEP = "::";

/** The row's identity in the panel. Equal to the plain id outside a group. */
export function todoKey(t: AiTodoEntry): string {
  const r = (t as RepoTodo).repoId;
  return r ? `${r}${KEY_SEP}${t.id}` : t.id;
}

/** `repo-id::pc-0001` -> its two halves; a plain id has no repo. */
export function splitTodoKey(key: string): { repoId: string | null; id: string } {
  const at = key.indexOf(KEY_SEP);
  return at < 0 ? { repoId: null, id: key } : { repoId: key.slice(0, at), id: key.slice(at + KEY_SEP.length) };
}

export const repoOfTodo = (t: AiTodoEntry): { id: string; name: string; cwd: string } | null => {
  const r = t as RepoTodo;
  return r.repoId && r.repoCwd ? { id: r.repoId, name: r.repoName ?? r.repoId, cwd: r.repoCwd } : null;
};

/** The group scope a chat reads the Backlog in, or null for a plain chat.
 *
 *  Only the group's main chat reads the merged list: a plain chat in a member
 *  repo keeps that repo's own Backlog (Joe, 2026-11-30: the group shows in the
 *  group main chat only). The group main chat lives in the home repo and is that
 *  project's `main_chat_id`. */
export function groupScopeFor(
  sessionId: string | null,
  groups: readonly RepoGroup[],
  projects: readonly ProjectConfig[],
): GroupScope | null {
  if (!sessionId) return null;
  for (const g of groups) {
    const home = projects.find((p) => p.id === g.home_repo_id);
    if (!home || home.main_chat_id !== sessionId) continue;
    const repos = reposOfGroup(g, projects).map((p) => ({ id: p.id, name: p.name, cwd: String(p.path) }));
    // A one-repo group has nothing to merge or filter.
    return repos.length > 1 ? { groupId: g.id, repos } : null;
  }
  return null;
}

/** Plan order inside a merged group is repo by repo (home first), each repo in its own PLAN.md order. */
const REPO_SPAN = 1_000_000;

/** The repos' backlogs as one. Plan groups with the same name join into one
 *  group, in the order they first appear. Each todo is a copy tagged with its repo. */
export function mergeBacklogs(parts: ReadonlyArray<{ repo: GroupRepo; backlog: AiBacklog }>): AiBacklog {
  const groups: string[] = [];
  const todos: RepoTodo[] = [];
  parts.forEach(({ repo, backlog }, i) => {
    for (const g of backlog.groups) if (!groups.includes(g)) groups.push(g);
    for (const t of backlog.todos) {
      todos.push({
        ...t,
        // Offset keeps the repos apart in the shared sort; nothing writes it back.
        plan_index: t.plan_index == null ? null : i * REPO_SPAN + t.plan_index,
        repoId: repo.id,
        repoName: repo.name,
        repoCwd: repo.cwd,
      });
    }
  });
  return { groups, todos };
}

/** `b` narrowed to one repo; null = all repos. */
export function filterByRepo(b: AiBacklog, repoId: string | null): AiBacklog {
  if (!repoId) return b;
  return { groups: b.groups, todos: b.todos.filter((t) => (t as RepoTodo).repoId === repoId) };
}

export interface RepoChip {
  /** null is the "All repos" chip. */
  repoId: string | null;
  label: string;
  count: number;
}

/** The filter chips: All repos first, then one per repo in the scope's order. */
export function repoChips(scope: GroupScope, b: AiBacklog): RepoChip[] {
  const counts = new Map<string, number>();
  for (const t of b.todos) {
    const id = (t as RepoTodo).repoId;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [
    { repoId: null, label: "All repos", count: b.todos.length },
    ...scope.repos.map((r) => ({ repoId: r.id, label: r.name, count: counts.get(r.id) ?? 0 })),
  ];
}

/** The Start button says which repo the chat will open in. */
export function startLabel(t: AiTodoEntry): string {
  const r = repoOfTodo(t);
  return r ? `Start a chat in ${r.name}` : "Start a chat on it";
}
