// @vitest-environment jsdom
// asserts: src/views/sessions/backlog-panel/backlog-panel.ts
// asserts: src/views/sessions/backlog-panel/backlog-render.ts
//
// The mounted Backlog panel in a project group's main chat: the todos of every
// member repo in one list with a repo tag on each row and filter chips, and every
// read and write (Start, Archive, Move, Undo) going to the todo's own repo.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const calls = [];
const env = { sessions: [], groups: [] };

const todo = (id, title, over = {}) => ({
  name: `${id}-x.md`, path: `C:\\r\\.claude\\todos\\${id}-x.md`, id, title, summary: null, origin: "dev", todo_type: "task",
  worth: null, complexity: null, claimed: false, group: null, plan_index: null, mtime_ms: 1, ...over,
});
// Both repos hold a pc-0001: ids only repeat-free inside one repo.
const backlogs = {
  "C:\\zng-app": { groups: ["Next"], todos: [todo("pc-0001", "App todo", { group: "Next", plan_index: 0 }), todo("pc-0002", "App second", { mtime_ms: 5 })] },
  "C:\\zng-admin": { groups: ["Soon"], todos: [todo("pc-0001", "Admin todo", { group: "Soon", plan_index: 0 })] },
  "C:\\zng-biller": { groups: [], todos: [] },
};
const projects = [
  { id: "a", name: "zng-app", path: "C:\\zng-app", main_chat_id: "main-1" },
  { id: "b", name: "zng-admin", path: "C:\\zng-admin", main_chat_id: null },
  { id: "c", name: "zng-biller", path: "C:\\zng-biller", main_chat_id: null },
];
const group = { id: "g1", name: "Zirtue", repos: ["a", "b", "c"], home_repo_id: "a", defaults: {}, created_at: "" };

vi.mock("../src/shared/ipc.ts", () => ({
  invoke: vi.fn(async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "list_ai_backlog") return backlogs[args.cwd] ?? { groups: [], todos: [] };
    if (cmd === "read_ai_todo") {
      const entry = backlogs[args.cwd].todos.find((t) => t.id === args.id);
      return { entry, why: null, sections: [{ heading: "Context", markdown: `ctx of ${args.cwd}` }] };
    }
    if (cmd === "ai_todo_start_chat") return "new-sess";
    if (cmd === "ai_todo_archive") return { id: args.id, done_path: "d", original_path: "o", original_content: "c", plan_line: null, plan_line_index: null };
    if (cmd === "search_ai_todos") return { live_ids: [], archived: [], archived_truncated: false };
    return null;
  }),
}));
vi.mock("../src/shared/transport.ts", () => ({ isRemote: () => false }));
vi.mock("../src/shared/open-file.ts", () => ({ openFileInApp: vi.fn() }));
vi.mock("../src/shared/chat/chat-transforms.ts", () => ({ renderMarkdown: (s) => `<p>${s}</p>` }));
vi.mock("../src/shared/chat/file-surface.ts", () => ({ markdownForDisplay: (s) => s }));
vi.mock("../src/shared/api.ts", () => ({ api: { listProjects: async () => projects, listRepoGroups: async () => env.groups } }));
vi.mock("../src/views/sessions/sidebar.ts", () => ({ refreshSessions: vi.fn(async () => {}) }));
vi.mock("../src/views/sessions/session-controls.ts", () => ({ openChatById: vi.fn() }));
vi.mock("../src/views/sessions/state.ts", () => ({ state: { get sessions() { return env.sessions; } } }));

const { mountBacklogPanel } = await import("../src/views/sessions/backlog-panel/backlog-panel.ts");
const { setCachedRepoGroups } = await import("../src/shared/repo-groups.ts");
const controls = await import("../src/views/sessions/session-controls.ts");

const mounted = [];
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

async function mount(sessionId = "main-1", cwd = "C:\\zng-app") {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const counts = [];
  const h = mountBacklogPanel(root, (n) => counts.push(n));
  mounted.push(h);
  h.setSessionScope(sessionId, cwd);
  await flush();
  return { root, h, counts };
}

const rows = (root) => [...root.querySelectorAll(".bl-row")].map((r) => r.querySelector(".bl-title").textContent);
const callsTo = (cmd) => calls.filter(([c]) => c === cmd).map(([, a]) => a);

beforeEach(() => {
  calls.length = 0;
  document.body.innerHTML = "";
  env.sessions = [{ session_id: "main-1" }, { session_id: "plain-1" }];
  env.groups = [group];
  setCachedRepoGroups([group]);
});

// A panel left alive keeps listening for focus and group changes and would answer in later tests.
afterEach(() => { for (const h of mounted.splice(0)) h.destroy(); });

describe("Backlog panel in a project group", () => {
  it("lists every repo's todos with a repo tag on each row, even when ids repeat", async () => {
    const { root, counts } = await mount();
    expect(rows(root)).toEqual(expect.arrayContaining(["App todo", "App second", "Admin todo"]));
    expect(rows(root)).toHaveLength(3);
    const tags = [...root.querySelectorAll(".bl-row")].map((r) => [r.querySelector(".bl-title").textContent, r.querySelector(".bl-repo").textContent]);
    expect(tags).toEqual(expect.arrayContaining([["App todo", "zng-app"], ["Admin todo", "zng-admin"]]));
    const keys = [...root.querySelectorAll(".bl-row")].map((r) => r.dataset.blId);
    expect(new Set(keys).size).toBe(3);
    expect(counts.at(-1)).toBe(3);
    expect(callsTo("list_ai_backlog").map((a) => a.cwd).sort()).toEqual(["C:\\zng-admin", "C:\\zng-app", "C:\\zng-biller"]);
  });

  it("offers an All repos chip and one chip per repo, and a chip narrows the list", async () => {
    const { root } = await mount();
    const chips = [...root.querySelectorAll(".bl-repo-chip")].map((c) => c.textContent);
    expect(chips).toEqual(["All repos3", "zng-app2", "zng-admin1", "zng-biller0"]);
    root.querySelector('[data-bl-repo="b"]').click();
    await flush();
    expect(rows(root)).toEqual(["Admin todo"]);
    expect(root.querySelector(".bl-repo-chip.is-on").textContent).toBe("zng-admin1");
    expect(root.querySelector(".bl-doc-title").textContent).toBe("Admin todo");
    root.querySelector('[data-bl-repo="c"]').click();
    await flush();
    expect(root.querySelector(".bl-nomatch").textContent).toContain("zng-biller");
    root.querySelector('[data-bl-repo=""]').click();
    await flush();
    expect(rows(root)).toHaveLength(3);
  });

  it("reads a todo from its own repo and the Start button names that repo", async () => {
    const { root } = await mount();
    const adminRow = [...root.querySelectorAll(".bl-row")].find((r) => r.querySelector(".bl-title").textContent === "Admin todo");
    adminRow.click();
    await flush();
    expect(callsTo("read_ai_todo").at(-1)).toEqual({ cwd: "C:\\zng-admin", id: "pc-0001" });
    expect(root.querySelector('[data-bl-act="start"]').textContent).toBe("Start a chat in zng-admin");
    expect(root.querySelector(".bl-tag-repo").textContent).toBe("zng-admin");
  });

  it("draws the repo tag with the branch icon and each reader section with a Phosphor caret", async () => {
    const { root } = await mount();
    expect(root.querySelector(".bl-row .bl-repo i.ph-git-branch")).not.toBeNull();
    [...root.querySelectorAll(".bl-row")].find((r) => r.querySelector(".bl-title").textContent === "Admin todo").click();
    await flush();
    const sec = root.querySelector(".bl-sec summary");
    expect(sec.querySelector("i.ph-caret-right.bl-sec-caret")).not.toBeNull();
    expect(sec.textContent).toBe("Context");
  });

  it("starts the chat in the todo's repo, so that repo's folder holds the claim", async () => {
    const { root } = await mount();
    [...root.querySelectorAll(".bl-row")].find((r) => r.querySelector(".bl-title").textContent === "Admin todo").click();
    await flush();
    root.querySelector('[data-bl-act="start"]').click();
    await flush();
    expect(callsTo("ai_todo_start_chat")).toEqual([{ cwd: "C:\\zng-admin", id: "pc-0001" }]);
    expect(controls.openChatById).toHaveBeenCalledWith("new-sess");
  });

  it("archives, undoes and moves in the todo's own repo, and the move offers that repo's plan groups", async () => {
    const { root } = await mount();
    [...root.querySelectorAll(".bl-row")].find((r) => r.querySelector(".bl-title").textContent === "Admin todo").click();
    await flush();
    expect([...root.querySelectorAll('[data-bl-act="move"] option')].map((o) => o.value)).toEqual(["Soon", ""]);
    const sel = root.querySelector('[data-bl-act="move"]');
    sel.value = "";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(callsTo("ai_todo_plan_move")).toEqual([{ cwd: "C:\\zng-admin", id: "pc-0001", group: null, index: 0 }]);

    root.querySelector('[data-bl-act="archive"]').click();
    root.querySelector('[data-bl-act="archive-go"]').click();
    await flush();
    expect(callsTo("ai_todo_archive")).toEqual([{ cwd: "C:\\zng-admin", id: "pc-0001", note: null }]);
    root.querySelector('[data-bl-act="undo"]').click();
    await flush();
    expect(callsTo("ai_todo_unarchive")[0].cwd).toBe("C:\\zng-admin");
  });

  it("has no drag grips: the merged list has no single PLAN.md to drop into", async () => {
    const { root } = await mount();
    expect(root.querySelector(".bl-grip")).toBeNull();
    expect(root.querySelector("[data-bl-group-grab]")).toBeNull();
  });

  it("searches every repo and keeps a body hit to its own repo's todo", async () => {
    const ipc = await import("../src/shared/ipc.ts");
    const base = ipc.invoke.getMockImplementation();
    ipc.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "search_ai_todos") {
        calls.push([cmd, args]);
        return { live_ids: args.cwd === "C:\\zng-admin" ? ["pc-0001"] : [], archived: [], archived_truncated: false };
      }
      return base(cmd, args);
    });
    try {
      const { root } = await mount();
      const input = root.querySelector(".bl-search-input");
      input.value = "flux";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 260));
      await flush();
      expect(rows(root)).toEqual(["Admin todo"]);
      expect(callsTo("search_ai_todos").map((a) => a.cwd).sort()).toEqual(["C:\\zng-admin", "C:\\zng-app", "C:\\zng-biller"]);
    } finally {
      ipc.invoke.mockImplementation(base);
    }
  });
});

describe("Backlog panel outside a group's main chat", () => {
  it("a plain chat in a member repo keeps that repo's own backlog, with no tags or chips", async () => {
    const { root } = await mount("plain-1", "C:\\zng-admin");
    expect(rows(root)).toEqual(["Admin todo"]);
    expect(root.querySelector(".bl-repo")).toBeNull();
    expect(root.querySelector(".bl-repo-chip")).toBeNull();
    expect(root.querySelector('[data-bl-act="start"]').textContent).toBe("Start a chat on it");
    expect(callsTo("list_ai_backlog")).toEqual([{ cwd: "C:\\zng-admin" }]);
  });

  it("the main chat of a repo in no group is unchanged", async () => {
    env.groups = [];
    setCachedRepoGroups([]);
    const { root } = await mount("main-1", "C:\\zng-app");
    expect(rows(root)).toHaveLength(2);
    expect(root.querySelector(".bl-repo-chip")).toBeNull();
  });

  it("switches to the merged list when the groups arrive after the panel opened", async () => {
    env.groups = [];
    setCachedRepoGroups([]);
    const { root } = await mount("main-1", "C:\\zng-app");
    expect(rows(root)).toHaveLength(2);
    env.groups = [group];
    setCachedRepoGroups([group]);
    await flush();
    expect(rows(root)).toHaveLength(3);
    expect(root.querySelector(".bl-repo-chip")).not.toBeNull();
  });
});
