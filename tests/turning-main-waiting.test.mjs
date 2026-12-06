// @vitest-environment jsdom
//
// A "Turn into main chat" confirmed while the chat still works (Joe, 2026-12-06: it looks like a
// main chat at once and nothing says it is not one yet). The daemon lists it as mode-on; this is
// what the client does with the pending record. The daemon half is in
// src-tauri/src/daemon/subchats/pending_main/tests.rs.

import { describe, it, expect, beforeAll, vi } from "vitest";

const VAULT = "C:/Users/joe/Documents/ObsidianVault";

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (cmd) => {
    if (cmd === "list_projects") return [{ id: "vault", path: "C:/Users/joe/Documents/ObsidianVault", name: "ObsidianVault", main_chat_id: null }];
    return null;
  }),
}));
vi.mock("../src/shared/ipc", () => ({ invoke }));

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };

const { hasCoveringMain, pendingSwitch, turnOffer } = await import("../src/views/sessions/turn-into-main-model.ts");
const { isPointedMainChat, loadProjectMainChats } = await import("../src/views/sessions/project-main-chats.ts");
const { mainChatCandidates } = await import("../src/views/sessions/move-into-main.ts");
const { sessionSubtitle } = await import("../src/views/sessions/sessions-helpers.ts");
const { buildChatItems } = await import("../src/views/sessions/chat-menu-items.ts");
const { state } = await import("../src/views/sessions/state.ts");
const { adoptSubchatsOn } = await import("../src/views/sessions/permission-modal/gating.ts");

const move = (over = {}) => ({
  folder: "C:/Projects/shop-site", project_id: "p-shop", project_name: "shop-site",
  hand_off: false, was_main: false, failed: null, ...over,
});

const chat = (session_id, over = {}) => ({
  session_id, name: "Shop idea", cwd: VAULT, project_id: "vault", kind: "interactive", model: "claude-sonnet-4-5",
  effort: "high", busy: true, started_at: "2026-12-06T10:00:00Z", ended_at: null, subchat_of: null,
  progress: { plan: null, state_since: null }, turning_main: null, ...over,
});

beforeAll(async () => {
  window.__TAURI__ = {};
  state.sessions = [chat("mover", { turning_main: move() })];
  adoptSubchatsOn("mover");
  await loadProjectMainChats();
});

describe("a chat waiting to move into a project", () => {
  it("already goes by that project's name", () => {
    expect(sessionSubtitle(state.sessions[0])).toBe("shop-site");
  });

  it("covers that project, as does one waiting in the project's own folder", () => {
    const other = chat("other", { cwd: "C:/Projects/shop-site", project_id: "p-shop" });
    expect(hasCoveringMain(other, [other, state.sessions[0]], () => false, [])).toBe(true);
    const here = chat("here", { cwd: "C:/Projects/shop-site", project_id: "p-shop", turning_main: move({ folder: null }) });
    expect(hasCoveringMain(other, [other, here], () => false, [])).toBe(true);
    const failed = chat("mover", { turning_main: move({ failed: "no" }) });
    expect(pendingSwitch(failed)).toBeNull();
    expect(hasCoveringMain(other, [other, failed], () => false, [])).toBe(false);
  });

  it("offers what that project's main chat offers: no move, and no word about waiting", () => {
    const items = buildChatItems({
      kind: "live", sessionId: "mover", cwd: VAULT, pid: 1, readOnly: false, autoAcceptOn: false,
      subchatsOn: true, isHidden: false,
    });
    expect(items.find((i) => i.label === "Turn into a project")).toBeUndefined();
    expect(turnOffer(chat("settled"), VAULT, true, false)).toBe("project");
  });

  it("is not offered anything the daemon would refuse before the switch", () => {
    // Closing it closes it: "Put away" belongs to a chat the daemon has switched.
    expect(isPointedMainChat(state.sessions[0], state.sessions)).toBe(false);
    expect(mainChatCandidates(state.sessions, "other", () => true)).toEqual([]);
    const already = chat("mover", { turning_main: move({ was_main: true }) });
    expect(mainChatCandidates([already], "other", () => true)).toHaveLength(1);
  });
});
