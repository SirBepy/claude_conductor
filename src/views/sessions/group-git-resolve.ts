// Which chats get a repo group's combined git chip (group-git.ts), decided off the
// critical path of a chat open: the groups and the project list are read after the
// statusbar is up, and the chip swaps in when they land.

import { api } from "../../shared/api";
import { isRemote } from "../../shared/transport";
import { groupOfProject, listCachedRepoGroups, refreshRepoGroups, reposOfGroup } from "../../shared/repo-groups";
import type { Instance, ProjectConfig } from "../../types/ipc.generated";
import type { GroupGitSpec } from "./group-git";
import { isPointedMainChat } from "./project-main-chats";

/** The spec for `sess` when it is the main chat of a group's home repo, else null. A plain
 *  chat in a member repo keeps its own repo's chip, since it only touches that repo; the
 *  group's repos come home first. */
export function groupGitSpecFor(sess: Pick<Instance, "project_id">, projects: readonly ProjectConfig[]): GroupGitSpec | null {
  const group = groupOfProject(listCachedRepoGroups(), sess.project_id);
  if (!group || group.home_repo_id !== sess.project_id) return null;
  const repos = reposOfGroup(group, projects).map((p) => ({ id: p.id, name: p.name, path: String(p.path) }));
  // One repo left is a plain project again: its own chip says the same thing.
  return repos.length < 2 ? null : { name: group.name, repos };
}

let groupsLoaded: Promise<unknown> | null = null;

/** Reads the groups into the shared cache once per app run; whoever edits a group
 *  pushes the new list into the cache after that. */
function ensureRepoGroupsLoaded(): Promise<unknown> {
  groupsLoaded ??= refreshRepoGroups();
  return groupsLoaded;
}

/** Test seam: forgets that the groups were read. */
export function resetGroupGitResolveForTest(): void {
  groupsLoaded = null;
}

/** The chip's spec for the chat on screen. Null for a chat on a paired machine (its disk is
 *  not this one's), on the phone (its transport has no group read yet), or that is not the
 *  pointed main chat of a group's home repo; the cheap checks come first so a plain chat
 *  reads nothing. */
export async function resolveGroupGit(sess: Instance, sessions: readonly Instance[]): Promise<GroupGitSpec | null> {
  if (isRemote() || sess.machine || !isPointedMainChat(sess, sessions)) return null;
  try {
    await ensureRepoGroupsLoaded();
    if (!groupOfProject(listCachedRepoGroups(), sess.project_id)) return null;
    // api.ts types a project loosely (id and path only); the generated type is what the list really is.
    return groupGitSpecFor(sess, (await api.listProjects()) as unknown as ProjectConfig[]);
  } catch (e) {
    console.warn("[group-git] resolve failed", e);
    return null;
  }
}
