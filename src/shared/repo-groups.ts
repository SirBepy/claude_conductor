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
  if (isFieldSet(field, project[field])) return "own";
  return group && isFieldSet(field, group.defaults[field]) ? "group" : "none";
}

function isFieldSet(field: GroupDefaultField, v: unknown): boolean {
  return Array.isArray(v) && field === "mcp_servers" ? v.length > 0 : v != null;
}

/** Whether the group sets a default for `field` (else a repo has nothing to inherit or override). */
export function groupSetsField(group: RepoGroup, field: GroupDefaultField): boolean {
  return isFieldSet(field, group.defaults[field]);
}

/** The settings a repo can override, in the order a repo row names them. */
export const GROUP_DEFAULT_FIELDS: readonly GroupDefaultField[] = [
  "preferred_account_id",
  "tracker",
  "mcp_servers",
  "broker_services",
  "browser",
];

const OVERRIDE_NAME: Record<GroupDefaultField, string> = {
  preferred_account_id: "account",
  tracker: "tickets",
  mcp_servers: "MCP servers",
  broker_services: "broker services",
  browser: "browser",
};

/** The short line a repo row in the group editor shows: "inherits all", or what the
 * repo overrides ("own account, MCP servers"). A field the group sets nothing for is
 * not an override, so it never reads as one. */
export function inheritSummary(project: Pick<ProjectConfig, GroupDefaultField>, group: RepoGroup): string {
  const over = GROUP_DEFAULT_FIELDS.filter(
    (f) => isFieldSet(f, project[f]) && isFieldSet(f, group.defaults[f]),
  );
  return over.length === 0 ? "inherits all" : `own ${over.map((f) => OVERRIDE_NAME[f]).join(", ")}`;
}

/** The projects a group may take: every project in no group, plus the ones this group
 * already holds (`exceptGroupId`), since a repo is in at most one group. */
export function eligibleRepos<P extends Pick<ProjectConfig, "id">>(
  projects: readonly P[],
  groups: readonly RepoGroup[],
  exceptGroupId: string | null = null,
): P[] {
  const taken = new Set(groups.filter((g) => g.id !== exceptGroupId).flatMap((g) => g.repos));
  return projects.filter((p) => !taken.has(p.id));
}

/** Why a group form cannot be saved yet, or null. The daemon checks it again. */
export function groupFormError(name: string, repos: readonly string[], home: string): string | null {
  if (!name.trim()) return "Give the group a name.";
  if (repos.length === 0) return "Pick at least one repo.";
  if (!repos.includes(home)) return "The main chat needs a home repo from the group.";
  return null;
}

/** The services a project or group can bind (`daemon/broker/services.rs` `Service::ALL`). */
export const BROKER_SERVICES: readonly { id: string; label: string }[] = [
  { id: "figma", label: "Figma" },
  { id: "shortcut", label: "Shortcut" },
  { id: "linear", label: "Linear" },
  { id: "trello", label: "Trello" },
  { id: "clockify", label: "Clockify" },
  { id: "hubstaff", label: "Hubstaff" },
];
