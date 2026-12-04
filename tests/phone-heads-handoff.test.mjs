// @vitest-environment jsdom
// asserts: src/views/sessions/chat-heads.ts
// On the phone a change of chat folds the head fan; a hand-off of the open chat
// to its successor is not a change of chat.
import { describe, expect, it, vi } from "vitest";

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };

vi.mock("../src/shared/transport", async (original) => ({ ...(await original()), isRemote: () => true }));
vi.mock("../src/shared/mobile-viewport", async (original) => ({ ...(await original()), isMobileViewport: () => true }));

const { buildHeadEntries, headsUi } = await import("../src/views/sessions/chat-heads.ts");
const { state } = await import("../src/views/sessions/state.ts");

const inst = (session_id, over = {}) => ({
  session_id, pid: 1, cwd: "C:/Projects/zng-app", project_id: "app", kind: "interactive", is_remote: false,
  started_at: "2026-11-12T10:00:00Z", transcript_path: null, name: session_id, ended_at: null, end_reason: null,
  busy: false, awaiting: null, closing: false, subchat_of: null, subchat_finished: false, progress: { plan: null, state_since: null },
  ...over,
});
const draw = (selected, sessions) => {
  state.sessions = sessions;
  state.selectedId = selected;
  state.filter = "";
  state.pendingNewSession = null;
  state.parkedDrafts = [];
  return buildHeadEntries(new Map(), new Set(), () => {});
};

describe("the phone's head fan", () => {
  it("stays as Joe set it across a hand-off and folds on a real chat switch", () => {
    draw("a", [inst("a"), inst("b")]);
    expect(headsUi.open).toBe(false);
    headsUi.open = true;

    draw("a2", [inst("a"), inst("a2", { successor_of: "a" }), inst("b")]);
    expect(headsUi.open).toBe(true);

    draw("b", [inst("a2", { successor_of: "a" }), inst("b")]);
    expect(headsUi.open).toBe(false);
  });
});
