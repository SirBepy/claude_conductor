// @vitest-environment jsdom
// asserts: src/views/sessions/project-main-chats.ts
// asserts: src/views/sessions/chat-heads.ts
// asserts: src/views/sessions/session-header.ts
// asserts: src/shared/repo-groups.ts
//
// A group's main chat is the main chat of its home repo (docs/architecture/project-groups.md): the
// sidemenu draws that one head with the group's face and the header names the group. Every other
// head, the repo's plain chats and the other members' main chats included, stays as it was.

import { describe, it, expect, beforeEach, vi } from "vitest";

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };

const listProjects = vi.fn();
const listRepoGroups = vi.fn();
vi.mock("../src/shared/api.ts", () => ({
  api: { listProjects: (...a) => listProjects(...a), listRepoGroups: (...a) => listRepoGroups(...a) },
}));

const { adoptSubchatsOn } = await import("../src/views/sessions/permission-modal/gating.ts");
const { groupOfMainChat, loadProjectMainChats, setProjectMainChatsForTest, onProjectMainChatsChange } =
  await import("../src/views/sessions/project-main-chats.ts");
const { setCachedRepoGroups } = await import("../src/shared/repo-groups.ts");
const { buildHeadEntries } = await import("../src/views/sessions/chat-heads.ts");
const { SessionHeader } = await import("../src/views/sessions/session-header.ts");
const { state } = await import("../src/views/sessions/state.ts");

const inst = (over = {}) => ({
  session_id: "s", pid: 1, cwd: "C:/Projects/zng-app", project_id: "app", kind: "interactive", is_remote: false,
  started_at: "2026-11-12T10:00:00Z", transcript_path: null, name: "chat", ended_at: null, end_reason: null,
  busy: false, awaiting: null, closing: false, subchat_of: null, subchat_finished: false, progress: { plan: null, state_since: null },
  ...over,
});
const GROUP = {
  id: "g1", name: "Zirtue", repos: ["app", "api"], home_repo_id: "app", created_at: "t",
  defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null },
};
const PROJECTS = [
  { id: "app", path: "C:/Projects/zng-app", name: "zng-app", mainChatId: "zirtue-main" },
  { id: "api", path: "C:/Projects/zng-api", name: "zng-api", mainChatId: "api-main" },
];

beforeEach(() => {
  setProjectMainChatsForTest(PROJECTS);
  setCachedRepoGroups([GROUP]);
  adoptSubchatsOn("zirtue-main");
  adoptSubchatsOn("api-main");
});

describe("groupOfMainChat", () => {
  const zirtue = inst({ session_id: "zirtue-main" });
  const api = inst({ session_id: "api-main", project_id: "api", cwd: "C:/Projects/zng-api" });
  const plain = inst({ session_id: "plain" });

  it("names the group for the home repo's pointed main chat", () => {
    expect(groupOfMainChat(zirtue, [zirtue, plain])?.name).toBe("Zirtue");
  });

  it("is null for a plain chat of the home repo and for another member's main chat", () => {
    expect(groupOfMainChat(plain, [zirtue, plain])).toBeNull();
    expect(groupOfMainChat(api, [zirtue, api])).toBeNull();
  });

  it("is null for a second main chat of the home repo the pointer does not name", () => {
    const second = inst({ session_id: "second-main", started_at: "2026-11-12T12:00:00Z" });
    adoptSubchatsOn("second-main");
    expect(groupOfMainChat(second, [zirtue, second])).toBeNull();
  });

  it("is null once the group is gone, or the chat closed, and never for a chat on a paired machine", () => {
    setCachedRepoGroups([]);
    expect(groupOfMainChat(zirtue, [zirtue])).toBeNull();
    setCachedRepoGroups([GROUP]);
    const closed = inst({ session_id: "zirtue-main", ended_at: "2026-11-12T13:00:00Z" });
    expect(groupOfMainChat(closed, [closed])).toBeNull();
    const peer = inst({ session_id: "zirtue-main", machine: { id: "mac", name: "Mac", online: true } });
    expect(groupOfMainChat(peer, [peer])).toBeNull();
  });
});

describe("loading", () => {
  it("reads the groups with the pointers and repaints when the groups arrive", async () => {
    setCachedRepoGroups([]);
    listProjects.mockResolvedValue([{ id: "app", path: "C:/Projects/zng-app", name: "zng-app", main_chat_id: "zirtue-main" }]);
    listRepoGroups.mockResolvedValue([GROUP]);
    const repaint = vi.fn();
    const off = onProjectMainChatsChange(repaint);
    await loadProjectMainChats();
    await vi.waitFor(() => expect(groupOfMainChat(inst({ session_id: "zirtue-main" }), [inst({ session_id: "zirtue-main" })])?.name).toBe("Zirtue"));
    // Once for the pointers, once more when the groups landed: the heads redraw with the group face.
    expect(repaint.mock.calls.length).toBeGreaterThanOrEqual(2);
    off();
  });
});

describe("the sidemenu head", () => {
  const heads = () => {
    state.sessions = [
      inst({ session_id: "zirtue-main", name: "Zirtue main" }),
      inst({ session_id: "plain", name: "paging bug" }),
      inst({ session_id: "api-main", project_id: "api", cwd: "C:/Projects/zng-api", name: "api main" }),
    ];
    state.filter = "";
    state.pendingNewSession = null;
    state.parkedDrafts = [];
    const html = Object.fromEntries(buildHeadEntries(new Map(), new Set(), () => {}).entries.map((e) => [e.key, e.html]));
    return Object.values(html).join("\n");
  };
  const headOf = (all, id) => all.split("</li>").find((h) => h.includes(`data-session-id="${id}"`)) ?? "";

  it("gives only the group's main chat the group face, badge and name", () => {
    const all = heads();
    const group = headOf(all, "zirtue-main");
    expect(group).toContain("is-group");
    expect(group).toContain("chat-head-group-badge");
    expect(group).toContain('data-group="Zirtue"');
    expect(group).not.toContain("chat-head-badge");
    expect(group).toContain("Zirtue group");
    const api = headOf(all, "api-main");
    expect(api).not.toContain("is-group");
    expect(api).not.toContain("chat-head-group-badge");
    const plain = headOf(all, "plain");
    expect(plain).not.toContain("is-group");
    expect(plain).toContain("chat-head-badge");
  });

  it("draws no per-repo head or bracket for the group's other repos", () => {
    const all = heads();
    expect((all.match(/chat-head-group-badge/g) ?? []).length).toBe(1);
    expect(all).not.toContain("gx-");
  });
});

describe("the header", () => {
  it("shows the group's face and name for the group's main chat, the repo's for its other main chats", () => {
    state.sessions = [inst({ session_id: "zirtue-main" }), inst({ session_id: "api-main", project_id: "api", cwd: "C:/Projects/zng-api" })];
    const group = new SessionHeader({ title: "Zirtue main", meta: "zng-app" });
    group.bindSession({ sessionId: "zirtue-main", cwd: "C:/Projects/zng-app" });
    expect(group.el.classList.contains("is-group-main")).toBe(true);
    expect(group.el.querySelector(".meta-proj").textContent).toBe("Zirtue");
    expect(group.el.querySelector(".session-header-project-face .proj-face.is-group")).not.toBeNull();
    expect(group.el.textContent).not.toMatch(/group|3 repos|runs in/i);
    const api = new SessionHeader({ title: "api main", meta: "zng-api" });
    api.bindSession({ sessionId: "api-main", cwd: "C:/Projects/zng-api" });
    expect(api.el.classList.contains("is-group-main")).toBe(false);
    expect(api.el.querySelector(".meta-proj").textContent).toBe("zng-api");
  });

  it("follows the group list: a group that arrives after the bind, or goes away under it, redraws the open header", () => {
    state.sessions = [inst({ session_id: "zirtue-main" })];
    setCachedRepoGroups([]);
    const h = new SessionHeader({ title: "Zirtue main", meta: "zng-app" });
    document.body.appendChild(h.el);
    h.bindSession({ sessionId: "zirtue-main", cwd: "C:/Projects/zng-app" });
    expect(h.el.querySelector(".meta-proj").textContent).toBe("zng-app");
    expect(h.el.classList.contains("is-group-main")).toBe(false);
    setCachedRepoGroups([GROUP]);
    expect(h.el.querySelector(".meta-proj").textContent).toBe("Zirtue");
    expect(h.el.classList.contains("is-group-main")).toBe(true);
    setCachedRepoGroups([]);
    expect(h.el.querySelector(".meta-proj").textContent).toBe("zng-app");
    expect(h.el.classList.contains("is-group-main")).toBe(false);
    expect(h.el.querySelector(".proj-face.is-group")).toBeNull();
    h.el.remove();
  });

  it("keeps the group's name over a later setMeta and gives the project's back when the group goes", () => {
    state.sessions = [inst({ session_id: "zirtue-main" })];
    const h = new SessionHeader({ title: "Zirtue main", meta: "zng-app" });
    document.body.appendChild(h.el);
    h.bindSession({ sessionId: "zirtue-main", cwd: "C:/Projects/zng-app" });
    expect(h.el.querySelector(".meta-proj").textContent).toBe("Zirtue");
    h.setMeta("zng-app renamed");
    expect(h.el.querySelector(".meta-proj").textContent).toBe("Zirtue");
    setCachedRepoGroups([]);
    expect(h.el.querySelector(".meta-proj").textContent).toBe("zng-app renamed");
    h.el.remove();
  });

  it("drops the group's face once the chat is no longer the project's main chat", () => {
    state.sessions = [inst({ session_id: "zirtue-main" })];
    const h = new SessionHeader({ title: "Zirtue main", meta: "zng-app" });
    document.body.appendChild(h.el);
    h.bindSession({ sessionId: "zirtue-main", cwd: "C:/Projects/zng-app" });
    expect(h.el.classList.contains("is-group-main")).toBe(true);
    setProjectMainChatsForTest([{ ...PROJECTS[0], mainChatId: "someone-else" }, PROJECTS[1]]);
    expect(h.el.classList.contains("is-group-main")).toBe(false);
    expect(h.el.querySelector(".proj-face.is-group")).toBeNull();
    h.el.remove();
  });
});
