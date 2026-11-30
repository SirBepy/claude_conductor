// The combined git chip of a repo group's main chat (docs/architecture/project-groups.md).
// One chip sums the commits to push and pull over every repo of the group; its
// popover lists each repo. The reads are the single chip's own: `get_git_info` per
// repo through `fetchGitInfo` (cached, one call in flight per folder) and
// `get_git_dirty` for the Changed column, so a remount paints from cache while the
// refresh runs behind it.

import { invoke } from "../../shared/ipc";
import { RemoteUnavailableError } from "../../shared/http-transport";
import type { GitInfo } from "../../types/ipc.generated";
import { afterChatOpen } from "../../shared/chat/history-prefetch";
import { fetchGitInfo, gitInfoCache } from "./session-statusbar-helpers";

export interface GroupGitRepo {
  id: string;
  name: string;
  path: string;
}

export interface GroupGitSpec {
  name: string;
  repos: GroupGitRepo[];
}

/** One repo's last known state; `info` / `dirty` stay null until their read lands. */
export interface GroupGitRow extends GroupGitRepo {
  info: GitInfo | null;
  dirty: number | null;
}

export interface GroupGitView {
  name: string;
  rows: GroupGitRow[];
  /** True once every repo's git info is known, so the chip never shows a partial sum. */
  loaded: boolean;
}

const dirtyCache = new Map<string, number>();
const dirtyInflight = new Map<string, Promise<number>>();

function fetchDirtyCount(path: string): Promise<number> {
  let p = dirtyInflight.get(path);
  if (!p) {
    p = invoke<string[]>("get_git_dirty", { cwd: path })
      .then((files) => { dirtyCache.set(path, files.length); dirtyInflight.delete(path); return files.length; })
      .catch((e) => { dirtyInflight.delete(path); throw e; });
    dirtyInflight.set(path, p);
  }
  return p;
}

function rowFromCache(r: GroupGitRepo): GroupGitRow {
  return { ...r, info: gitInfoCache.get(r.path) ?? null, dirty: dirtyCache.get(r.path) ?? null };
}

/** What the caches know now, for the first paint of a mount. */
export function cachedGroupGit(spec: GroupGitSpec): GroupGitView {
  return viewOf(spec, spec.repos.map(rowFromCache));
}

function viewOf(spec: GroupGitSpec, rows: GroupGitRow[]): GroupGitView {
  return { name: spec.name, rows, loaded: rows.every((r) => r.info !== null) };
}

/** Reads every repo of the group. A repo whose read fails keeps its cached state
 *  (null when it never had one), so one unreadable folder never blanks the chip. */
export async function loadGroupGit(spec: GroupGitSpec): Promise<GroupGitView> {
  await afterChatOpen();
  const rows = await Promise.all(spec.repos.map(async (r): Promise<GroupGitRow> => {
    const [info, dirty] = await Promise.all([
      fetchGitInfo(r.path).catch((e) => { if (!(e instanceof RemoteUnavailableError)) console.warn("[group-git] info failed", r.path, e); return null; }),
      fetchDirtyCount(r.path).catch(() => null),
    ]);
    const cached = rowFromCache(r);
    return { ...r, info: info ?? cached.info, dirty: dirty ?? cached.dirty };
  }));
  return viewOf(spec, rows);
}

/** Commits to push and to pull summed over the group. A repo with no upstream
 *  (null counts) has nothing to push or pull, so it adds 0. */
export function groupGitTotals(rows: readonly GroupGitRow[]): { up: number; down: number } {
  let up = 0, down = 0;
  for (const r of rows) {
    up += r.info?.ahead ?? 0;
    down += r.info?.behind ?? 0;
  }
  return { up, down };
}

/** A repo "has changes" when it has commits to push or pull or uncommitted files; the others are listed muted. */
export function repoHasChanges(r: GroupGitRow): boolean {
  return (r.info?.ahead ?? 0) > 0 || (r.info?.behind ?? 0) > 0 || (r.dirty ?? 0) > 0;
}
