// @vitest-environment jsdom
// asserts: src/shared/chat/composer-field.ts, src/shared/chat/held-messages.ts, src/shared/chat/held-messages-rescue.ts, src/shared/chat/failed-sends.ts, src/shared/chat/event-store-pagination.ts, src/views/sessions/send-with-failure-recovery.ts

// Edges of failed, held and re-read messages: each of these either reordered what
// was typed or showed it twice.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mountComposer, destroyMounted, tauriMock } from "./helpers/composer-mount.mjs";

const { invokeMock, stateStub } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  stateStub: { heldMessages: null, renderer: null, selectedId: null },
}));

vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("../src/shared/toast.ts", () => ({ showToast: vi.fn() }));
vi.mock("../src/views/sessions/state.ts", () => ({ state: stateStub }));

const { LinkError } = await import("../src/shared/link-error.ts");
const { inSendLane } = await import("../src/shared/send-lane.ts");
const { HeldMessages } = await import("../src/shared/chat/held-messages.ts");
const { sendWithFailureRecovery } = await import("../src/views/sessions/send-with-failure-recovery.ts");
const { sessionEvents } = await import("../src/shared/chat/event-store.ts");
const { failedSends, retryFailedSend, awaitsRetry } = await import("../src/shared/chat/failed-sends.ts");
const { PutBack } = await import("../src/shared/chat/restore-order.ts");

vi.setConfig({ testTimeout: 30000 });

const blocks = (text) => [{ type: "text", text }];
const userEvent = (text, timestamp = 0n) => ({ type: "user_message", content: blocks(text), timestamp });
const page = (events) => ({ events, oldest_seq: 0, newest_seq: events.length, has_more: false });
const userTexts = (events) => events.filter((e) => e.type === "user_message").map((e) => e.content[0].text);
const tick = () => new Promise((r) => setTimeout(r, 0));
const lost = () => new LinkError("send: the PC did not answer");
const busy = () => new Error("SESSION_BUSY: session is mid-turn");

function typed(sessionId, text, opts) {
  const event = userEvent(text, BigInt(Date.now()));
  sessionEvents.pushSynthetic(sessionId, event);
  return sendWithFailureRecovery(sessionId, ".", blocks(text), event, opts);
}

function attach(sessionId, over = {}) {
  const opts = {
    sessionId, chipSlot: document.createElement("div"), anchor: document.createElement("div"),
    send: vi.fn(async () => {}), interrupt: vi.fn(), getDraftBlocks: () => [], isDraftEmpty: () => true,
    isComposing: () => false, clearComposer: () => {}, focusComposer: () => {}, getIsBusy: () => false,
    onChange: () => {}, ...over,
  };
  stateStub.heldMessages.attach(opts);
  return opts;
}

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue({ id: 1, held: [] });
  stateStub.heldMessages = new HeldMessages();
  stateStub.renderer = null;
});

afterEach(() => {
  vi.useRealTimers();
  destroyMounted();
  delete globalThis.window.__TAURI__;
});

describe("a box that takes its own text back", () => {
  it("keeps two refused messages in the order they were typed", async () => {
    tauriMock();
    invokeMock.mockImplementation(async (cmd) => (cmd.startsWith("list_") ? [] : {}));
    let dropLink;
    const first = () => new Promise((_, fail) => { dropLink = () => fail(lost()); });
    let sends = 0;
    const onSend = vi.fn(() => inSendLane("order", sends++ === 0 ? first : async () => {}));
    const { textarea } = await mountComposer({ onSend }, "order");
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalled());
    const send = (value) => {
      textarea.value = value;
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    };

    send("A");
    send("B");
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    textarea.value = "typed since";
    dropLink();

    await vi.waitFor(() => expect(textarea.value).toBe("A\n\nB\n\ntyped since"));
  });

  it("keeps no second copy as a failed bubble in the chat on screen", async () => {
    const loadFromStore = vi.fn(async () => {});
    stateStub.renderer = { currentSessionId: () => "own-text", loadFromStore };
    invokeMock.mockRejectedValue(lost());

    expect(await typed("own-text", "draft", { callerKeepsText: true })).toBe(false);

    expect(failedSends("own-text")).toHaveLength(0);
    expect(userTexts(sessionEvents.events("own-text"))).toEqual([]);
    expect(loadFromStore).toHaveBeenCalled();
  });

  it("goes out under the same id when the text it got back is sent again", async () => {
    const ids = [];
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd !== "send_message") return { id: 1, held: [] };
      ids.push(args.clientMsgId);
      throw lost();
    });

    await typed("same-id", "draft", { callerKeepsText: true });
    await typed("same-id", "draft", { callerKeepsText: true });
    await typed("same-id", "another", { callerKeepsText: true });

    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("is a new message when the same words are sent long afterwards", async () => {
    const ids = [];
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd !== "send_message") return { id: 1, held: [] };
      ids.push(args.clientMsgId);
      throw lost();
    });
    vi.useFakeTimers({ toFake: ["Date"] });

    await typed("later", "status?", { callerKeepsText: true });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await typed("later", "status?", { callerKeepsText: true });

    expect(ids[1]).not.toBe(ids[0]);
  });

  const box = (text, attachments = []) => ({ text, attachments, pasted: [] });

  it("keeps an edit made to a restored message with that message", () => {
    const putBack = new PutBack();
    putBack.merge(1, box("fix the bug"), box(""));
    expect(putBack.merge(2, box("second"), box("fix the bug please")).text).toBe("fix the bug please\n\nsecond");
  });

  it("does not bring back an attachment removed from a restored message", () => {
    const putBack = new PutBack();
    putBack.merge(1, box("one", ["image"]), box(""));
    expect(putBack.merge(2, box("two"), box("one")).attachments).toEqual([]);
  });
});

describe("the held list behind a failed message", () => {
  it("is not sent by the rescue fuse before the failed message's Retry", async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "send_message") throw lost();
      return { id: 1, held: [] };
    });
    await typed("fuse", "first");
    vi.useFakeTimers();
    let isBusy = true;
    const a = attach("fuse", { getIsBusy: () => isBusy, interrupt: vi.fn(() => { isBusy = false; }) });
    stateStub.heldMessages.stageFor("fuse", blocks("<auq-answer/>yes"));

    await vi.advanceTimersByTimeAsync(61_000);

    expect(a.interrupt).not.toHaveBeenCalled();
    expect(a.send).not.toHaveBeenCalled();

    // Once nothing waits for a Retry the fuse still rescues the stuck turn.
    invokeMock.mockResolvedValue({ id: 1, held: [] });
    retryFailedSend("fuse", failedSends("fuse")[0]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.interrupt).toHaveBeenCalled();
    expect(a.send).toHaveBeenCalled();
  });

  /** "first" and "second" are lost; first's Retry finds the chat mid-turn, so it
   *  moves to the held list and has to go out ahead of "second". */
  async function movedToHeldList(sessionId, stagedBefore = []) {
    let answer = lost;
    // The PC gives every held item its own id.
    let heldId = 0;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "send_message") throw answer();
      return { id: cmd === "add_held_message" ? ++heldId : 0, held: [] };
    });
    await typed(sessionId, "first");
    await typed(sessionId, "second");
    const attached = attach(sessionId);
    for (const text of stagedBefore) stateStub.heldMessages.stageFor(sessionId, blocks(text));
    answer = busy;
    retryFailedSend(sessionId, failedSends(sessionId)[0]);
    await vi.waitFor(() => expect(failedSends(sessionId)).toHaveLength(1));
    expect(awaitsRetry(sessionId)).toBe(false);
    return attached;
  }

  const heldItems = () => stateStub.heldMessages.itemsForActive();

  it("waits again once the moved message is removed", async () => {
    await movedToHeldList("removed");
    stateStub.heldMessages.removeItem(heldItems()[0].id);
    expect(awaitsRetry("removed")).toBe(true);
  });

  it("waits again once the moved message is popped back into the box", async () => {
    await movedToHeldList("popped", ["staged before"]);
    stateStub.heldMessages.popLastForActive();
    expect(awaitsRetry("popped")).toBe(true);
  });

  it.each(["meanwhile", "first"])("waits again once the moved message went out, though %j was staged meanwhile", async (text) => {
    const sid = `sent ${text}`;
    const attached = await movedToHeldList(sid);
    attached.send = vi.fn(async () => { stateStub.heldMessages.stageFor(sid, blocks(text)); });

    stateStub.heldMessages.onCompletion(sid, false);

    await vi.waitFor(() => expect(awaitsRetry(sid)).toBe(true));
  });

  it("keeps the moved message going first when a flush that includes a question answer is refused", async () => {
    const attached = await movedToHeldList("mixed");
    stateStub.heldMessages.stageFor("mixed", blocks("<auq-answer/>yes"));
    attached.send = vi.fn(async (bundle) => { stateStub.heldMessages.stageFor("mixed", bundle); });

    stateStub.heldMessages.onCompletion("mixed", false);
    await tick();

    expect(heldItems()).toHaveLength(1);
    expect(awaitsRetry("mixed")).toBe(false);
  });

  it.each([
    ["refused as mid-turn", async (sid, bundle) => { stateStub.heldMessages.stageFor(sid, bundle); }],
    ["failed", async () => { throw new Error("boom"); }],
  ])("keeps the moved message going first when its flush is %s", async (how, send) => {
    const sid = `restaged ${how}`;
    const attached = await movedToHeldList(sid);
    attached.send = vi.fn((bundle) => send(sid, bundle));

    stateStub.heldMessages.onCompletion(sid, false);
    await tick();

    expect(heldItems()).toHaveLength(1);
    stateStub.heldMessages.stageFor(sid, blocks("newer"));
    expect(awaitsRetry(sid)).toBe(false);
    stateStub.heldMessages.removeItem(heldItems()[0].id);
    expect(awaitsRetry(sid)).toBe(true);
  });

  it("keeps going first while the moved message is still on it", async () => {
    await movedToHeldList("kept", ["staged before"]);
    stateStub.heldMessages.removeItem(heldItems()[0].id);
    expect(awaitsRetry("kept")).toBe(false);
  });
});

describe("a tail re-read beside a full history load", () => {
  /** Each page request, waiting for the test to answer it. */
  let pages;
  beforeEach(() => {
    pages = [];
    invokeMock.mockImplementation((cmd) => (cmd === "load_history_page"
      ? new Promise((answer) => pages.push(answer))
      : Promise.resolve({ id: 1, held: [] })));
    tauriMock();
  });

  async function loaded(sessionId) {
    const first = sessionEvents.loadInitial(sessionId);
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    pages.shift()(page([userEvent("old")]));
    await first;
  }

  /** Answers every page request until both calls are done. `take` picks which
   *  waiting request is answered next. */
  async function answerAll(calls, take) {
    let done = false;
    void Promise.all(calls).then(() => { done = true; });
    for (let i = 0; i < 20 && !done; i++) {
      await tick();
      (take === "newest" ? pages.pop() : pages.shift())?.(page([userEvent("old"), userEvent("missed")]));
    }
    await Promise.all(calls);
  }

  it("shows a recovered message once when it starts during the load", async () => {
    await loaded("during");
    const load = sessionEvents.loadInitial("during", undefined, { force: true });
    await tick();
    const reread = sessionEvents.reconcileLatest("during");
    await answerAll([load, reread], "newest");
    expect(userTexts(sessionEvents.events("during"))).toEqual(["old", "missed"]);
  });

  it("shows a recovered message once when the load starts during it", async () => {
    await loaded("overtaken");
    const reread = sessionEvents.reconcileLatest("overtaken");
    await tick();
    const load = sessionEvents.loadInitial("overtaken", undefined, { force: true });
    await answerAll([load, reread], "oldest");
    expect(userTexts(sessionEvents.events("overtaken"))).toEqual(["old", "missed"]);
  });
});
