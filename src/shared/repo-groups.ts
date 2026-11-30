// Read side of repo groups (docs/architecture/project-groups.md): a module-level
// cache of `Settings.repo_groups` plus the pure lookups every surface needs, so a
// view never re-derives "which group is this repo in" or "is this setting its own
// or from the group". Type-only imports on purpose (like accounts-cache.ts): the
// loader pulls api.ts lazily so a node-env test can import the helpers alone.

import type { GroupDefaults, ProjectConfig, RepoGroup } from "../types/ipc.generated";

let cache: RepoGroup[] = [];
const listeners = new Set<() => void>();

export function setCachedRepoGroups(groups: RepoGroup[]): void {
  cache = groups;
  for (const l of listeners) l();
}

export function listCachedRepoGroups(): RepoGroup[] {
  return cache;
}

/** Calls `fn` after every cache replacement; returns the unsubscribe. */
export function onRepoGroupsChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Fetches the groups from the daemon into the cache. A failed read keeps the
 * cache as it was (an offline phone still shows what it last saw). */
export async function refreshRepoGroups(): Promise<RepoGroup[]> {
  try {
    const { api } = await import("./api");
    setCachedRepoGroups((await api.listRepoGroups()) ?? []);
  } catch (e) {
    console.error("list_repo_groups failed", e);
  }
  return cache;
}

/** The group a repo belongs to; a repo is in at most one. */
export function groupOfProject(groups: readonly RepoGroup[], projectId: string): RepoGroup | null {
  return groups.find((g) => g.repos.includes(projectId)) ?? null;
}

/** The group whose HOME repo is `projectId`. A group's one main chat is the main chat of its home
 * repo (`subchats/group.rs`), so this is the question "is this project's main chat a group's". */
export function groupHomedAt(groups: readonly RepoGroup[], projectId: string): RepoGroup | null {
  return groups.find((g) => g.home_repo_id === projectId) ?? null;
}

/** The group's member projects, home repo first, in the group's own order after
 * that. An id that names no project (deleted, or not on this machine) is skipped. */
export function reposOfGroup(group: RepoGroup, projects: readonly ProjectConfig[]): ProjectConfig[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const ordered = [group.home_repo_id, ...group.repos.filter((r) => r !== group.home_repo_id)];
  return ordered.flatMap((id) => {
    const p = byId.get(id);
    return p ? [p] : [];
  });
}

export function homeRepoOfGroup(group: RepoGroup, projects: readonly ProjectConfig[]): ProjectConfig | null {
  return projects.find((p) => p.id === group.home_repo_id) ?? null;
}

export type GroupDefaultField = keyof GroupDefaults;

export type DefaultSource = "own" | "group" | "none";

/** Where a repo's value for `field` comes from: "own" when the repo sets it, "group"
 * when it does not and the group does, else "none". Same emptiness rule the spawn
 * path uses: a null/absent value, or an empty server list, is "not set"; an empty
 * `broker_services` list is set (it binds nothing on purpose). */
export function defaultSource(
  project: Pick<ProjectConfig, GroupDefaultField>,
  group: RepoGroup | null,
  field: GroupDefaultField,
): DefaultSource {
  const isSet = (v: unknown): boolean => (Array.isArray(v) && field === "mcp_servers" ? v.length > 0 : v != null);
  if (isSet(project[field])) return "own";
  return group && isSet(group.defaults[field]) ? "group" : "none";
}
