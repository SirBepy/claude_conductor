// @vitest-environment jsdom
//
// A "Turn into main chat" confirmed while the chat still works (Joe, 2026-12-06: it reads as a
// main chat at once, the switch happens after the turn): what the chat says while it waits. The
// daemon half is in src-tauri/src/daemon/subchats/pending_main/tests.rs.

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

const { hasCoveringMain, pendingSwitch, waitingLine, workingLine } = await import("../src/views/sessions/turn-into-main-model.ts");
const { syncTurningMainNote } = await import("../src/views/sessions/turning-main-note.ts");
const { loadProjectMainChats } = await import("../src/views/sessions/project-main-chats.ts");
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

  it("covers that project, so the menu offers nobody else its main chat", () => {
    const other = chat("other", { cwd: "C:/Projects/shop-site", project_id: "p-shop" });
    expect(hasCoveringMain(other, [other, state.sessions[0]], () => false, [])).toBe(true);
    const failed = chat("mover", { turning_main: move({ failed: "no" }) });
    expect(hasCoveringMain(other, [other, failed], () => false, [])).toBe(false);
  });

  it("is not offered the move a second time", () => {
    const item = buildChatItems({
      kind: "live", sessionId: "mover", cwd: VAULT, pid: 1, readOnly: false, autoAcceptOn: false,
      subchatsOn: true, isHidden: false,
    }).find((i) => i.label === "Turn into a project");
    expect(item).toMatchObject({ run: undefined, disabledReason: "Already switching once its work ends" });
  });
});

describe("what is said while it waits", () => {
  it("names what happens once the chat is free, and that nothing is stopped", () => {
    expect(waitingLine(move())).toBe("Once its current work ends, a new main chat in shop-site carries it on. Nothing is stopped.");
    expect(waitingLine(move({ hand_off: true }))).toContain("a fresh main chat in shop-site takes over");
    expect(waitingLine(move({ folder: null, hand_off: true }))).toContain("it writes a hand-off");
    expect(waitingLine(move({ folder: null }))).toContain("restarts with the main chat's setup");
    expect(workingLine(null, true)).toContain("It is a main chat right away");
  });

  it("is a note above the composer that is patched in place and leaves when the switch is done", async () => {
    const pane = document.createElement("div");
    pane.innerHTML = `<div class="turning-main-slot"></div>`;
    syncTurningMainNote(pane, state.sessions[0]);
    const note = pane.querySelector(".turning-main");
    expect(note.textContent).toContain("shop-site");

    syncTurningMainNote(pane, chat("mover", { turning_main: move({ hand_off: true }) }));
    expect(pane.querySelector(".turning-main")).toBe(note);
    expect(note.textContent).toContain("takes over");

    syncTurningMainNote(pane, chat("mover"));
    await new Promise((r) => setTimeout(r, 500));
    expect(pane.querySelector(".turning-main")).toBeNull();
  });

  it("says nothing for a switch that failed: the daemon's card does", () => {
    expect(pendingSwitch(chat("mover", { turning_main: move({ failed: "no" }) }))).toBeNull();
    const pane = document.createElement("div");
    pane.innerHTML = `<div class="turning-main-slot"></div>`;
    syncTurningMainNote(pane, chat("mover", { turning_main: move({ failed: "no" }) }));
    expect(pane.querySelector(".turning-main")).toBeNull();
  });
});
