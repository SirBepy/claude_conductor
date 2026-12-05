// A close made before the boot reads landed still asks: until then a main chat looks like any
// other chat, and the PC would put it away with no question.

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let pcAnswers = false;
const invoke = vi.fn(async (cmd) => {
  if (cmd !== "list_projects" && cmd !== "list_subchats_on") return cmd === "clear_session" ? true : undefined;
  if (!pcAnswers) throw new Error("link down");
  return cmd === "list_projects" ? [{ id: "p1", path: "C:/proj", name: "proj", main_chat_id: "main" }] : ["main"];
});
vi.mock("../src/shared/ipc.ts", () => ({ invoke }));
const showToast = vi.fn();
vi.mock("../src/shared/toast.ts", () => ({ showToast }));

const { state } = await import("../src/views/sessions/state.ts");
const { closeChat, closeChatWithConfirm } = await import("../src/views/sessions/close-chat.ts");

const closes = () => invoke.mock.calls.filter(([cmd]) => cmd === "clear_session" || cmd === "cancel_turn");
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  invoke.mockClear();
  showToast.mockClear();
  state.sessions = [{
    session_id: "main", project_id: "p1", cwd: "C:/proj", kind: "interactive",
    started_at: "2026-12-05T00:00:00Z", ended_at: null, busy: true, name: "main",
  }];
});

afterEach(() => { document.body.innerHTML = ""; });

describe("a close before the page knows the main chats", () => {
  it("closes nothing while the PC does not answer, and says so", async () => {
    pcAnswers = false;
    expect(await closeChat("main", "row menu")).toBe(false);
    await closeChatWithConfirm("main", "close shortcut");
    expect(closes()).toEqual([]);
    expect(document.querySelector(".app-confirm")).toBeNull();
    expect(showToast.mock.calls[0][0]).toMatch(/^Not closed/);
  });

  it("reads them on the spot and asks the put-away question", async () => {
    pcAnswers = true;
    const done = closeChatWithConfirm("main", "close shortcut");
    await settle();
    expect(document.querySelector(".app-confirm-title").textContent).toBe("Put away proj's main chat?");
    document.querySelector(".app-confirm-cancel").click();
    await done;
    expect(closes()).toEqual([]);
  });
});
