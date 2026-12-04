// @vitest-environment jsdom
// asserts: src/views/sessions/sessions.ts
//
// A detached window is its own realm: unless it reads the projects' main-chat pointers
// itself, a main chat there is called by its own chat name instead of its project.

import { describe, it, expect, vi } from "vitest";

const { invoke, titles } = vi.hoisted(() => ({
  invoke: vi.fn(async (cmd) => {
    if (cmd === "list_projects") return [{ id: "p", path: "C:/Projects/rodge", name: "rodge", main_chat_id: "main" }];
    return null;
  }),
  titles: [],
}));
vi.mock("../src/shared/ipc", () => ({ invoke }));

const chat = {
  session_id: "main", name: "CV redesign", cwd: "C:/Projects/rodge", project_id: "p", kind: "interactive",
  model: "claude-sonnet-4-5", effort: "medium", busy: false, started_at: "2026-11-05T10:00:00Z",
};

vi.mock("../src/views/sessions/sidebar.ts", async (original) => ({
  ...(await original()),
  refreshSessions: async () => {
    const { state } = await import("../src/views/sessions/state.ts");
    state.sessions = [chat];
    return state.sessions;
  },
}));
vi.mock("../src/views/sessions/active-session.ts", async (original) => ({
  ...(await original()),
  // What the pane header is titled with is read the moment the real one would build it.
  selectSession: async () => {
    const { sessionSubtitle } = await import("../src/views/sessions/sessions-helpers.ts");
    titles.push(sessionSubtitle(chat));
  },
}));
vi.mock("../src/views/sessions/sessions-wiring.ts", async (original) => ({
  ...(await original()),
  wireChatRecoveryHeartbeat: () => () => {},
}));

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };
window.__TAURI__ = { core: { invoke: async () => null }, event: { listen: async () => () => {} } };

const { renderDetachedSession } = await import("../src/views/sessions/sessions.ts");
const { adoptSubchatsOn } = await import("../src/views/sessions/permission-modal/gating.ts");

describe("a detached window on a main chat", () => {
  it("is titled with the chat's project", async () => {
    adoptSubchatsOn("main");
    const root = document.createElement("div");
    document.body.appendChild(root);
    const teardown = await renderDetachedSession(root, "main");
    expect(titles).toEqual(["rodge"]);
    teardown();
  });
});
