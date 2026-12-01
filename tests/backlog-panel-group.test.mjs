// @vitest-environment jsdom
// asserts: src/views/sessions/backlog-panel/backlog-panel.ts
// asserts: src/views/sessions/backlog-panel/backlog-render.ts
//
// The mounted Backlog panel in a project group's main chat: the todos of every
// member repo in one list with the repo's name on each row, a filter dialog with
// one switch per repo, and every read and write (Start, Archive, Move, Undo,
// reached from the right-click menu) going to the todo's own repo.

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
const rowOf = (root, title) => [...root.querySelectorAll(".bl-row")].find((r) => r.querySelector(".bl-title").textContent === title);
/** Right-clicks a row, as the user would, and lets the reader load. */
async function menuOn(root, title) {
  rowOf(root, title).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  await flush();
  return root.querySelector(".bl-menu");
}
/** The filter is a dialog in the shared modal host, outside the panel's own root. */
const dialog = () => document.querySelector(".bl-fmodal");
async function openFilter(root) {
  root.querySelector('[data-bl-act="filter"]').click();
  await flush();
}
const filterRow = (_root, act, v) => dialog().querySelector(`[data-bl-act="${act}"]${v == null ? "" : `[data-bl-v="${v}"]`}`);
// The host card collapses for 150ms before it leaves the page.
const afterClose = () => new Promise((r) => setTimeout(r, 220));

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
  it("lists every repo's todos with the repo's name on each row, even when ids repeat", async () => {
    const { root, counts } = await mount();
    expect(rows(root)).toEqual(expect.arrayContaining(["App todo", "App second", "Admin todo"]));
    expect(rows(root)).toHaveLength(3);
    const tags = [...root.querySelectorAll(".bl-row")].map((r) => [r.querySelector(".bl-title").textContent, r.querySelector(".bl-sub .bl-repo").textContent]);
    expect(tags).toEqual(expect.arrayContaining([["App todo", "zng-app"], ["Admin todo", "zng-admin"]]));
    const keys = [...root.querySelectorAll(".bl-row")].map((r) => r.dataset.blId);
    expect(new Set(keys).size).toBe(3);
    expect(counts.at(-1)).toBe(3);
    expect(callsTo("list_ai_backlog").map((a) => a.cwd).sort()).toEqual(["C:\\zng-admin", "C:\\zng-app", "C:\\zng-biller"]);
  });

  it("filters by repo with one tag per repo, in the filter dialog; a repo's todos leave the list when its tag is off", async () => {
    const { root } = await mount();
    expect(dialog()).toBeNull();
    await openFilter(root);
    const repoRows = [...dialog().querySelectorAll('[data-bl-act="f-repo"]')];
    expect(repoRows.map((i) => i.textContent)).toEqual(["zng-app2", "zng-admin1", "zng-biller0"]);
    expect(repoRows.every((i) => i.getAttribute("aria-pressed") === "true" && i.classList.contains("is-on"))).toBe(true);
    filterRow(root, "f-repo", "a").click();
    await flush();
    expect(rows(root)).toEqual(["Admin todo"]);
    expect(filterRow(root, "f-repo", "a").getAttribute("aria-pressed")).toBe("false");
    expect(root.querySelector(".bl-fbtn").classList.contains("has")).toBe(true);
    // The reader follows: the open todo was hidden, so the first shown one opens.
    expect(root.querySelector(".bl-doc-title").textContent).toBe("Admin todo");
    filterRow(root, "f-repo", "b").click();
    await flush();
    expect(root.querySelector(".bl-nomatch").textContent).toContain("No todos match the filter");
    filterRow(root, "f-reset").click();
    await flush();
    expect(rows(root)).toHaveLength(3);
    expect(root.querySelector(".bl-fbtn").classList.contains("has")).toBe(false);
  });

  it("closes the filter dialog on Escape, on Done and on the backdrop, and hands the keyboard back to its button", async () => {
    const { root } = await mount();
    await openFilter(root);
    expect(dialog()).not.toBeNull();
    expect(root.querySelector(".bl-fbtn").getAttribute("aria-expanded")).toBe("true");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector(".bl-fbtn").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(root.querySelector(".bl-fbtn"));
    await afterClose();
    expect(dialog()).toBeNull();
    await openFilter(root);
    dialog().querySelector('[data-bl-act="f-done"]').click();
    await afterClose();
    expect(dialog()).toBeNull();
    await openFilter(root);
    document.querySelector("#modal-host .modal-backdrop").click();
    await afterClose();
    expect(dialog()).toBeNull();
    expect(root.querySelector(".bl-fbtn").getAttribute("aria-expanded")).toBe("false");
  });

  it("a filter dialog reopened inside the host's collapse window answers each press once", async () => {
    const { root } = await mount();
    await openFilter(root);
    dialog().querySelector('[data-bl-act="f-done"]').click();
    // The host still holds the closed card for 150ms and reuses it; its old listeners must be gone.
    await openFilter(root);
    filterRow(root, "f-repo", "a").click();
    await flush();
    expect(rows(root)).toEqual(["Admin todo"]);
    expect(filterRow(root, "f-repo", "a").getAttribute("aria-pressed")).toBe("false");
  });

  it("reads a todo from its own repo; the repo and id are the faint line above the title, not in the menu", async () => {
    const { root } = await mount();
    rowOf(root, "Admin todo").click();
    await flush();
    expect(callsTo("read_ai_todo").at(-1)).toEqual({ cwd: "C:\\zng-admin", id: "pc-0001" });
    expect(root.querySelector(".bl-doc-meta")).toBeNull();
    expect(root.querySelector(".bl-doc-head .bl-doc-info .bl-repo").textContent).toBe("zng-admin");
    expect(root.querySelector(".bl-doc-head .bl-doc-info .bl-id").textContent).toBe("pc-0001");
    root.querySelector('.bl-rtop [data-bl-act="menu"]').click();
    expect(root.querySelector(".bl-menu .bl-id")).toBeNull();
    expect(root.querySelector(".bl-actions")).toBeNull();
  });

  it("draws each reader section with a Phosphor caret", async () => {
    const { root } = await mount();
    rowOf(root, "Admin todo").click();
    await flush();
    const sec = root.querySelector(".bl-sec summary");
    expect(sec.querySelector("i.ph-caret-right.bl-sec-caret")).not.toBeNull();
    expect(sec.textContent).toBe("Context");
  });

  it("a right-click opens that todo's menu: Start, Move to and Archive, with no 'Open the file'", async () => {
    const { root } = await mount();
    const menu = await menuOn(root, "Admin todo");
    // Start never names a repo: the chat opens in the todo's own one.
    expect(menu.querySelector('[data-bl-act="start"]').textContent).toBe("Start working on this");
    expect(menu.querySelector('[data-bl-act="archive"]')).not.toBeNull();
    expect(menu.textContent).not.toContain("Open");
    expect(root.querySelector(".bl-doc-title").textContent).toBe("Admin todo");
  });

  it("starts the chat in the todo's repo, so that repo's folder holds the claim", async () => {
    const { root } = await mount();
    const menu = await menuOn(root, "Admin todo");
    menu.querySelector('[data-bl-act="start"]').click();
    await flush();
    expect(callsTo("ai_todo_start_chat")).toEqual([{ cwd: "C:\\zng-admin", id: "pc-0001" }]);
    expect(controls.openChatById).toHaveBeenCalledWith("new-sess");
    expect(root.querySelector(".bl-menu")).toBeNull();
  });

  it("archives, undoes and moves in the todo's own repo, and Move to offers that repo's plan groups", async () => {
    const { root } = await mount();
    let menu = await menuOn(root, "Admin todo");
    // The menu stays short: the groups open as a second menu beside the Move to... row.
    expect(menu.querySelector('[data-bl-act="move-to"]')).toBeNull();
    expect(root.querySelector(".bl-submenu")).toBeNull();
    menu.querySelector('[data-bl-act="move-open"]').click();
    const sub = root.querySelector(".bl-submenu");
    expect(root.querySelector(".bl-menu:not(.bl-submenu)")).not.toBeNull();
    expect([...sub.querySelectorAll('[data-bl-act="move-to"]')].map((b) => b.dataset.blGroup)).toEqual(["Soon", ""]);
    // The todo's own group is ticked, and pressing it writes nothing.
    expect(sub.querySelector(".bl-mi.is-on").dataset.blGroup).toBe("Soon");
    sub.querySelector('[data-bl-act="move-to"][data-bl-group="Soon"]').click();
    await flush();
    expect(callsTo("ai_todo_plan_move")).toEqual([]);
    expect(root.querySelector(".bl-menu")).toBeNull();
    menu = await menuOn(root, "Admin todo");
    menu.querySelector('[data-bl-act="move-open"]').click();
    root.querySelector('.bl-submenu [data-bl-act="move-to"][data-bl-group=""]').click();
    await flush();
    expect(callsTo("ai_todo_plan_move")).toEqual([{ cwd: "C:\\zng-admin", id: "pc-0001", group: null, index: 0 }]);
    expect(root.querySelector(".bl-menu")).toBeNull();

    menu = await menuOn(root, "Admin todo");
    menu.querySelector('[data-bl-act="archive"]').click();
    root.querySelector('[data-bl-act="archive-go"]').click();
    await flush();
    expect(callsTo("ai_todo_archive")).toEqual([{ cwd: "C:\\zng-admin", id: "pc-0001", note: null }]);
    root.querySelector('[data-bl-act="undo"]').click();
    await flush();
    expect(callsTo("ai_todo_unarchive")[0].cwd).toBe("C:\\zng-admin");
  });

  it("hovering Move to... opens the groups beside the menu and hovering another item closes them", async () => {
    const { root } = await mount();
    const menu = await menuOn(root, "Admin todo");
    const over = (el) => el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    over(menu.querySelector('[data-bl-act="move-open"]'));
    expect(root.querySelector(".bl-submenu")).not.toBeNull();
    expect(menu.querySelector('[data-bl-act="move-open"]').getAttribute("aria-expanded")).toBe("true");
    over(menu.querySelector('[data-bl-act="start"]'));
    expect(root.querySelector(".bl-submenu")).toBeNull();
    expect(menu.querySelector('[data-bl-act="move-open"]').getAttribute("aria-expanded")).toBe("false");
    // A touch has no hover: only a press opens it.
    menu.querySelector('[data-bl-act="move-open"]').dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "touch" }));
    expect(root.querySelector(".bl-submenu")).toBeNull();
  });

  it("a pointer moving to another item while the keyboard is in the groups keeps focus in the menu", async () => {
    const { root } = await mount();
    const menu = await menuOn(root, "Admin todo");
    menu.querySelector('[data-bl-act="move-open"]').click();
    expect(root.querySelector(".bl-submenu").contains(document.activeElement)).toBe(true);
    menu.querySelector('[data-bl-act="start"]').dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    expect(root.querySelector(".bl-submenu")).toBeNull();
    expect(document.activeElement.dataset.blAct).toBe("move-open");
  });

  it("Escape steps back from the groups to the menu, the next one closes the menu, and the panel stays open", async () => {
    const { root } = await mount();
    const menu = await menuOn(root, "Admin todo");
    menu.querySelector('[data-bl-act="move-open"]').click();
    expect(root.querySelector(".bl-submenu")).not.toBeNull();
    // A click puts the keyboard on the todo's own group.
    expect(document.activeElement.dataset.blGroup).toBe("Soon");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector(".bl-submenu")).toBeNull();
    expect(root.querySelector(".bl-menu")).not.toBeNull();
    expect(document.activeElement.dataset.blAct).toBe("move-open");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector(".bl-menu")).toBeNull();
    expect(callsTo("ai_todo_plan_move")).toEqual([]);
    expect(root.querySelector(".bl-panel")).not.toBeNull();
  });

  it("ArrowRight on Move to... opens the groups and ArrowLeft leaves them", async () => {
    const { root } = await mount();
    const menu = await menuOn(root, "Admin todo");
    const row = menu.querySelector('[data-bl-act="move-open"]');
    row.focus();
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(root.querySelector(".bl-submenu")).not.toBeNull();
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    expect(root.querySelector(".bl-submenu")).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it("the reader's ... button opens the same menu for the open todo", async () => {
    const { root } = await mount();
    rowOf(root, "Admin todo").click();
    await flush();
    root.querySelector('.bl-rtop [data-bl-act="menu"]').click();
    expect(root.querySelector(".bl-menu [data-bl-act=\"start\"]")).not.toBeNull();
    root.querySelector('.bl-rtop [data-bl-act="menu"]').click();
    expect(root.querySelector(".bl-menu")).toBeNull();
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
  it("a plain chat in a member repo keeps that repo's own backlog, with no repo names or repo switches", async () => {
    const { root } = await mount("plain-1", "C:\\zng-admin");
    expect(rows(root)).toEqual(["Admin todo"]);
    expect(root.querySelector(".bl-repo")).toBeNull();
    await openFilter(root);
    expect(dialog().querySelector('[data-bl-act="f-repo"]')).toBeNull();
    expect(dialog().querySelector('[data-bl-act="f-status"]')).not.toBeNull();
    const menu = await menuOn(root, "Admin todo");
    expect(menu.querySelector('[data-bl-act="start"]').textContent).toBe("Start working on this");
    expect(callsTo("list_ai_backlog")).toEqual([{ cwd: "C:\\zng-admin" }]);
  });

  it("the main chat of a repo in no group is unchanged", async () => {
    env.groups = [];
    setCachedRepoGroups([]);
    const { root } = await mount("main-1", "C:\\zng-app");
    expect(rows(root)).toHaveLength(2);
    await openFilter(root);
    expect(dialog().querySelector('[data-bl-act="f-repo"]')).toBeNull();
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
    expect(root.querySelector(".bl-sub .bl-repo")).not.toBeNull();
  });
});
