// Repo groups in the Ctrl+N project picker (docs/architecture/project-groups.md, "The Ctrl+N row").
// Pure on purpose: the picker, the favourites strip and the Ctrl+Shift+N shortcut all need the same
// answer to "which row is this group, and where does picking it go", so none of them re-derives it.
//
// A group's row is its HOME repo's row dressed as the group: picking it is picking the home repo
// (the group's one main chat is the home repo's main chat, project-groups.md step 2), so the
// location step, the remembered worktree and the draft all work unchanged.

import type { ProjectGroup, RepoGroup } from "../../../types/ipc.generated";
import { fuzzyScore } from "../../../shared/chat/caret-popup/fuzzy-score";
import { isNoProjectPath } from "../../../shared/no-project";
import { groupSlotKey } from "../project-favorites";

export interface GroupRowInfo {
  group: RepoGroup;
  /** The home repo's own picker row: where picking the group goes. */
  home: ProjectGroup;
  /** Home first, then the group's order; a repo with no row (folder gone, not on this machine) is left out. */
  repos: ProjectGroup[];
}

/** A picker row: a project, or a group (`grp` set) whose project fields are its home repo's, with the
 *  group's name. */
export type PickerRow = ProjectGroup & { grp?: GroupRowInfo };

/** Groups that can be picked: the home repo has a row and its folder exists. A group whose home is
 *  gone is not offered, since picking it would have nowhere to start. */
export function groupInfos(groups: readonly RepoGroup[], projects: readonly ProjectGroup[]): GroupRowInfo[] {
  const byId = new Map<string, ProjectGroup>();
  for (const p of projects) if (p.id) byId.set(p.id, p);
  const out: GroupRowInfo[] = [];
  for (const group of groups) {
    const home = byId.get(group.home_repo_id);
    if (!home || home.path_exists === false) continue;
    const ids = [group.home_repo_id, ...group.repos.filter((r) => r !== group.home_repo_id)];
    const repos = ids.flatMap((id) => {
      const p = byId.get(id);
      return p ? [p] : [];
    });
    out.push({ group, home, repos });
  }
  return out;
}

export function groupRow(info: GroupRowInfo): PickerRow {
  return { ...info.home, name: info.group.name, grp: info };
}

/** The row's favourites key: a project's path, or the group's slot key. */
export function rowKey(p: PickerRow): string {
  return p.grp ? groupSlotKey(p.grp.group.id) : p.path;
}

/** The group a project row belongs to, for the small group chip on a member repo's row. */
export function groupNameOfRow(infos: readonly GroupRowInfo[], p: ProjectGroup): string | null {
  if (!p.id) return null;
  return infos.find((i) => i.group.repos.includes(p.id as string))?.group.name ?? null;
}

/** "4 repos: zng-app, zng-api, zng-admin, zng-infra"; past four names it ends "...". */
export function repoLine(info: GroupRowInfo): string {
  const names = info.repos.map((r) => r.name);
  const n = names.length;
  return `${n} ${n === 1 ? "repo" : "repos"}: ${names.slice(0, 4).join(", ")}${n > 4 ? ", ..." : ""}`;
}

/** Whether the search term finds the group: its name (fuzzy) or any member repo's name (substring,
 *  so typing a repo's name still surfaces the group it belongs to). */
export function groupMatches(info: GroupRowInfo, filter: string): boolean {
  if (!filter) return true;
  const n = info.group.name.toLowerCase();
  return fuzzyScore(n, filter) > 0 || info.repos.some((r) => r.name.toLowerCase().includes(filter));
}

/** Puts each matching group's row among the already sorted project rows: right before its first
 *  member repo, so the group reads as the head of its repos, or at the top (below "No project") when
 *  none of its repos is in the list. "No project" stays the first row. */
export function placeGroupRows(rows: readonly ProjectGroup[], infos: readonly GroupRowInfo[], filter: string): PickerRow[] {
  const out: PickerRow[] = rows.slice();
  for (const info of infos) {
    if (!groupMatches(info, filter)) continue;
    const at = out.findIndex((r) => !r.grp && r.id !== null && info.group.repos.includes(r.id));
    const top = out.length > 0 && isNoProjectPath(out[0]!.path) ? 1 : 0;
    out.splice(at >= 0 ? Math.max(at, top) : top, 0, groupRow(info));
  }
  return out;
}

/** The group a favourites key names, with its rows, or undefined when the key is not a group's, the
 *  group is gone or its home repo is not pickable. */
export function groupInfoForKey(
  key: string | null,
  groups: readonly RepoGroup[],
  projects: readonly ProjectGroup[],
): GroupRowInfo | undefined {
  if (!key) return undefined;
  return groupInfos(groups, projects).find((i) => groupSlotKey(i.group.id) === key);
}
