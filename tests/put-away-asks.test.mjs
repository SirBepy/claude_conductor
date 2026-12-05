// Every put-away asks first: it takes a project's main chat off every list, and one stray press
// did that with nothing on screen to say so (2026-12-05).

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invoke = vi.fn(async (cmd) => (cmd === "clear_session" ? true : undefined));
vi.mock("../src/shared/ipc.ts", () => ({ invoke }));

const { state } = await import("../src/views/sessions/state.ts");
const { closeChat, closeChatWithConfirm } = await import("../src/views/sessions/close-chat.ts");
const { clearSession } = await import("../src/shared/chat/builtins/clear.ts");
const { setProjectMainChatsForTest } = await import("../src/views/sessions/project-main-chats.ts");
const { adoptSubchatsOn } = await import("../src/views/sessions/permission-modal/gating.ts");

const row = (id, extra = {}) => ({
  session_id: id, project_id: "p1", cwd: "C:/proj", kind: "interactive", started_at: "2026-12-05T00:00:00Z",
  ended_at: null, busy: false, name: id, ...extra,
});

const dialog = () => document.querySelector(".app-confirm");
const closes = () => invoke.mock.calls.filter(([cmd]) => cmd === "clear_session" || cmd === "cancel_turn");
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  invoke.mockClear();
  state.sessions = [row("main"), row("sub", { subchat_of: "main" }), row("done", { subchat_of: "main", subchat_finished: true })];
  adoptSubchatsOn("main");
  setProjectMainChatsForTest([{ id: "p1", path: "C:/proj", name: "proj", mainChatId: "main" }]);
});

afterEach(() => { document.body.innerHTML = ""; });

describe("putting a main chat away", () => {
  const gestures = {
    "the close shortcut": () => closeChatWithConfirm("main", "close shortcut"),
    "a menu": () => closeChat("main", "row menu"),
    "/clear": () => clearSession({}, { sessionId: "main", projectDir: "C:/proj", pane: document.body }),
  };

  for (const [gesture, run] of Object.entries(gestures)) {
    it(`asks first from ${gesture}, and "Keep it open" sends nothing`, async () => {
      const done = run();
      await settle();
      expect(dialog().querySelector(".app-confirm-title").textContent).toBe("Put away proj's main chat?");
      expect(dialog().querySelector(".app-confirm-text").textContent)
        .toBe("The chat leaves your list and its 1 sub is paused. Nothing is deleted.");
      const keep = dialog().querySelector(".app-confirm-cancel");
      expect(keep.textContent).toBe("Keep it open");
      expect(document.activeElement).toBe(keep);
      keep.click();
      await done;
      expect(closes()).toEqual([]);
    });
  }

  it('puts it away after "Put away"', async () => {
    const done = closeChatWithConfirm("main", "close shortcut");
    await settle();
    dialog().querySelector(".app-confirm-ok").click();
    await done;
    expect(closes()).toEqual([["clear_session", { sessionId: "main", via: "close shortcut" }]]);
  });
});
