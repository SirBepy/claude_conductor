// @vitest-environment jsdom

// A repo group's main chat swaps the merged git chip for ONE combined chip: the
// commits to push and pull summed over every repo, opening a per-repo table. A chat
// that is not a group's main chat keeps the chip it always had.

import { describe, it, expect, vi, beforeEach } from "vitest";

const ipcMock = { impl: async () => null };
vi.mock("../src/shared/ipc.ts", () => ({
  invoke: vi.fn((cmd, args) => ipcMock.impl(cmd, args)),
}));

const { SessionStatusbar } = await import("../src/views/sessions/session-statusbar.ts");
const { gitInfoCache } = await import("../src/views/sessions/session-statusbar-helpers.ts");
const { groupGitSpecFor } = await import("../src/views/sessions/group-git-resolve.ts");
const { setCachedRepoGroups } = await import("../src/shared/repo-groups.ts");

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 8; i++) await flush(); };

const REPOS = [
  { id: "p1", name: "zng-app", path: "C:\\Projects\\zng-app" },
  { id: "p2", name: "zng-api", path: "C:\\Projects\\zng-api" },
  { id: "p3", name: "zng-admin", path: "C:\\Projects\\zng-admin" },
];
const SPEC = { name: "Zirtue", repos: REPOS };

const GIT = {
  "C:\\Projects\\zng-app": { branch: "develop", repo: "zng-app", ahead: 2, behind: 0, sha: "a", insertions: null, deletions: null },
  "C:\\Projects\\zng-api": { branch: "main", repo: "zng-api", ahead: 1, behind: 1, sha: "b", insertions: null, deletions: null },
  "C:\\Projects\\zng-admin": { branch: "main", repo: "zng-admin", ahead: 0, behind: 0, sha: "c", insertions: null, deletions: null },
};
const DIRTY = { "C:\\Projects\\zng-app": ["a.ts", "b.ts"], "C:\\Projects\\zng-api": [], "C:\\Projects\\zng-admin": [] };

function wire(git = GIT) {
  ipcMock.impl = async (cmd, args) => {
    if (cmd === "get_git_info") return git[args.cwd] ?? null;
    if (cmd === "get_git_dirty") return DIRTY[args.cwd] ?? [];
    if (cmd === "session_live_cwd") return args.fallback;
    return null;
  };
}

function mount(groupGit) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const sb = new SessionStatusbar(el, null, [["git"]], { sessionId: "s", cwd: REPOS[0].path, groupGit });
  return sb;
}

beforeEach(() => {
  document.body.innerHTML = "";
  gitInfoCache.clear();
  wire();
});

describe("group git chip", () => {
  it("sums commits to push and pull over every repo into one chip", async () => {
    const sb = mount(SPEC);
    await settle();
    // Beside the model and effort chip every desktop bar carries.
    const chips = document.querySelectorAll(".sb-chip:not(.sb-model-effort)");
    expect(chips).toHaveLength(1);
    expect(chips[0].classList.contains("sb-group-git-btn")).toBe(true);
    const segs = [...document.querySelectorAll(".sb-git-seg")].map((s) => s.textContent.trim());
    expect(segs).toEqual(["Zirtue", "\u21913", "\u21931"]);
    // The repo's own branch chip is gone: none of its branch names shows in the bar.
    expect(document.querySelector(".sb-git-branch-seg")).toBeNull();
    sb.destroy();
  });

  it("says in sync when no repo has anything to push or pull", async () => {
    wire(Object.fromEntries(Object.entries(GIT).map(([k, v]) => [k, { ...v, ahead: 0, behind: 0 }])));
    const sb = mount(SPEC);
    await settle();
    expect(document.querySelector(".sb-group-git-sync")?.textContent.trim()).toBe("Zirtue in sync");
    sb.destroy();
  });

  it("opens a table with a row per repo: Repo, Branch, To push, To pull, Changed", async () => {
    const sb = mount(SPEC);
    await settle();
    document.querySelector(".sb-group-git-btn").click();
    const heads = [...document.querySelectorAll(".gg-tbl th")].map((h) => h.textContent);
    expect(heads).toEqual(["Repo", "Branch", "To push", "To pull", "Changed"]);
    const rows = [...document.querySelectorAll(".gg-tbl tbody tr")].map((r) => [...r.children].map((c) => c.textContent.trim()));
    expect(rows).toEqual([
      ["zng-app", "develop", "\u21912", "-", "2"],
      ["zng-api", "main", "\u21911", "\u21931", "-"],
      ["zng-admin", "main", "-", "-", "-"],
    ]);
    // The three number columns are centered; a repo with nothing to do is muted, not hidden.
    expect(document.querySelectorAll(".gg-tbl th.n")).toHaveLength(3);
    expect(document.querySelectorAll(".gg-row.is-clean")).toHaveLength(1);
    expect(document.querySelector(".gg-row.is-clean .gg-repo").textContent).toBe("zng-admin");
    // A second click closes it.
    document.querySelector(".sb-group-git-btn").click();
    expect(document.querySelector(".gg-popover")).toBeNull();
    sb.destroy();
  });

  it("leaves a chat that is not a group's main chat on the single-repo chip", async () => {
    const sb = mount(null);
    await settle();
    expect(document.querySelector(".sb-group-git-btn")).toBeNull();
    const segs = [...document.querySelectorAll(".sb-git-seg")].map((s) => s.textContent.trim());
    expect(segs).toEqual(["develop", "\u21912"]);
    sb.destroy();
  });

  it("a repo with no upstream adds nothing to the sums", async () => {
    wire({ ...GIT, "C:\\Projects\\zng-api": { ...GIT["C:\\Projects\\zng-api"], ahead: null, behind: null } });
    const sb = mount(SPEC);
    await settle();
    const segs = [...document.querySelectorAll(".sb-git-seg")].map((s) => s.textContent.trim());
    expect(segs).toEqual(["Zirtue", "\u21912"]);
    sb.destroy();
  });
});

describe("groupGitSpecFor", () => {
  const projects = REPOS.map((r) => ({ ...r }));
  const group = { id: "g1", name: "Zirtue", repos: ["p2", "p1", "p3"], home_repo_id: "p1", defaults: {}, created_at: "" };

  it("is the group's repos, home first, for a chat in the home repo", () => {
    setCachedRepoGroups([group]);
    const spec = groupGitSpecFor({ project_id: "p1" }, projects);
    expect(spec.name).toBe("Zirtue");
    expect(spec.repos.map((r) => r.name)).toEqual(["zng-app", "zng-api", "zng-admin"]);
  });

  it("is null for a chat in a member repo that is not the home, and for a project in no group", () => {
    setCachedRepoGroups([group]);
    expect(groupGitSpecFor({ project_id: "p2" }, projects)).toBeNull();
    expect(groupGitSpecFor({ project_id: "other" }, projects)).toBeNull();
  });

  it("is null once only one repo of the group is left", () => {
    setCachedRepoGroups([{ ...group, repos: ["p1"] }]);
    expect(groupGitSpecFor({ project_id: "p1" }, projects)).toBeNull();
  });
});
