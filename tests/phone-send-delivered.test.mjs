// @vitest-environment jsdom
// asserts: src/shared/chat/failed-sends.ts, src/shared/http-transport.ts, src/shared/chat/event-store.ts, src/shared/chat/event-store-delivery.ts, src/shared/chat/event-store-pagination.ts, src/views/sessions/send-with-failure-recovery.ts

// The PC can receive a phone message and lose only the answer. The page then shows
// "Failed to send" for a message Claude already has, until it learns from the
// message's echo, or from asking the PC once the link is back, that its id was
// delivered.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock, stateStub } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  stateStub: { heldMessages: null, renderer: null, selectedId: null },
}));

let transport;
const OVER_THE_LINK = new Set(["send_message", "delivered_sends"]);
vi.mock("../src/shared/ipc.ts", () => ({
  invoke: (cmd, args) => (OVER_THE_LINK.has(cmd) ? transport.call(cmd, args) : invokeMock(cmd, args)),
}));
vi.mock("../src/shared/toast.ts", () => ({ showToast: vi.fn() }));
vi.mock("../src/views/sessions/state.ts", () => ({ state: stateStub }));

const { HttpTransport } = await import("../src/shared/http-transport.ts");
const { HeldMessages } = await import("../src/shared/chat/held-messages.ts");
const { sendWithFailureRecovery, sendAsNewBubble } = await import("../src/views/sessions/send-with-failure-recovery.ts");
const { sessionEvents } = await import("../src/shared/chat/event-store.ts");
const { failedSends, awaitsRetry, withFailedSends, confirmDeliveries } = await import("../src/shared/chat/failed-sends.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { showToast } = await import("../src/shared/toast.ts");

const OK = { ok: true, status: 200, json: async () => ({}), text: async () => "" };
const blocks = (text) => [{ type: "text", text }];
const userEvent = (text, timestamp = 0n) => ({ type: "user_message", content: blocks(text), timestamp });
const page = (events) => ({ events, oldest_seq: 0, newest_seq: events.length, has_more: false });

/** The PC: what it received, and whether its answers get back. */
let pc;
let live;

function typed(sessionId, text) {
  const event = userEvent(text, BigInt(Date.now()));
  sessionEvents.pushSynthetic(sessionId, event);
  return sendWithFailureRecovery(sessionId, ".", blocks(text), event);
}

const userTexts = (events) => events.filter((e) => e.type === "user_message").map((e) => e.content[0].text);

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  pc = { received: new Map(), answers: false, history: [], beforeAnswer: null, holdAsk: null };
  live = null;
  globalThis.fetch = vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/send")) {
      pc.received.set(body.client_msg_id, body.text);
      pc.beforeAnswer?.(body);
      if (!pc.answers) throw new TypeError("Failed to fetch");
      return OK;
    }
    if (String(url).endsWith("/delivered")) {
      if (pc.holdAsk) await pc.holdAsk;
      if (!pc.answers) throw new TypeError("Failed to fetch");
      return { ...OK, json: async () => ({ delivered: body.ids.filter((id) => pc.received.has(id)) }) };
    }
    return OK;
  });
  transport = new HttpTransport();
  resetTransportForTests();
  globalThis.window.__TAURI__ = {
    core: { invoke: async () => undefined },
    event: {
      listen: async (channel, fn) => {
        if (channel.startsWith("chat:")) live = (payload) => fn({ payload });
        return () => {};
      },
    },
  };
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd) => {
    if (cmd === "load_history_page") return page(pc.history);
    return { id: 1, held: [] };
  });
  stateStub.heldMessages = new HeldMessages();
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.window.__TAURI__;
});

describe("a message the PC received whose answer was lost", () => {
  it("shows once after a forced history rebuild, with no Retry left and the held list free", async () => {
    await sessionEvents.loadInitial("lost-rebuild");
    expect(await typed("lost-rebuild", "hello")).toBe(false);
    expect(failedSends("lost-rebuild")).toHaveLength(1);
    expect(awaitsRetry("lost-rebuild")).toBe(true);

    pc.answers = true;
    pc.history = [userEvent("hello")];
    const events = await sessionEvents.loadInitial("lost-rebuild", undefined, { force: true });

    expect(userTexts(withFailedSends("lost-rebuild", events))).toEqual(["hello"]);
    expect(failedSends("lost-rebuild")).toHaveLength(0);
    expect(awaitsRetry("lost-rebuild")).toBe(false);
    const sent = vi.fn(async () => {});
    stateStub.heldMessages.stageFor("lost-rebuild", blocks("next"));
    await stateStub.heldMessages.flushBackground("lost-rebuild", sent);
    expect(sent).toHaveBeenCalledWith(blocks("next"));
  });

  it("loses its Retry on the heartbeat's tail read and keeps its one bubble", async () => {
    await sessionEvents.loadInitial("lost-heartbeat");
    await typed("lost-heartbeat", "hello");

    pc.answers = true;
    pc.history = [userEvent("hello")];
    await sessionEvents.reconcileLatest("lost-heartbeat");

    expect(failedSends("lost-heartbeat")).toHaveLength(0);
    expect(userTexts(sessionEvents.events("lost-heartbeat"))).toEqual(["hello"]);
  });

  it("keeps the Retry of a message the PC never got", async () => {
    await sessionEvents.loadInitial("never-got");
    await typed("never-got", "hello");
    pc.received.clear();

    pc.answers = true;
    await sessionEvents.reconcileLatest("never-got");

    expect(failedSends("never-got")).toHaveLength(1);
  });

  it("is settled without a history read, for a chat nobody has open", async () => {
    await typed("lost-background", "hello");
    pc.answers = true;

    expect(await confirmDeliveries("lost-background")).toBe(true);

    expect(failedSends("lost-background")).toHaveLength(0);
  });

  it("is asked about even when an earlier ask was still running as it was lost", async () => {
    await typed("lost-twice", "one");
    let answer;
    pc.holdAsk = new Promise((r) => { answer = r; });
    const first = confirmDeliveries("lost-twice");
    await typed("lost-twice", "two");
    pc.answers = true;

    const second = confirmDeliveries("lost-twice");
    answer();
    await Promise.all([first, second]);

    expect(failedSends("lost-twice")).toHaveLength(0);
  });

  it("does not hold the chat's history back for an answer that does not come", async () => {
    await typed("lost-stalled", "hello");
    pc.answers = true;
    pc.holdAsk = new Promise(() => {});
    pc.history = [userEvent("old")];

    let loaded = false;
    void sessionEvents.loadInitial("lost-stalled").then(() => { loaded = true; });
    await vi.advanceTimersByTimeAsync(6_000);

    expect(loaded).toBe(true);
  });

  it("loses its Retry when its echo arrives afterwards", async () => {
    await sessionEvents.loadInitial("late-echo");
    await typed("late-echo", "hello");
    const [id] = pc.received.keys();

    live({ ...userEvent("hello", Date.now()), remote_echo: true, client_msg_id: id });

    expect(failedSends("late-echo")).toHaveLength(0);
    expect(userTexts(sessionEvents.events("late-echo"))).toEqual(["hello"]);
  });

  it("is not sent again from the box it was handed back to, once its echo arrived", async () => {
    await sessionEvents.loadInitial("handed-back");
    const send = () => {
      const event = userEvent("hello", BigInt(Date.now()));
      sessionEvents.pushSynthetic("handed-back", event);
      return sendWithFailureRecovery("handed-back", ".", blocks("hello"), event, { callerKeepsText: true });
    };
    await send();
    const [id] = pc.received.keys();
    live({ ...userEvent("hello", Date.now()), remote_echo: true, client_msg_id: id });
    pc.answers = true;
    pc.history = [userEvent("hello")];

    expect(await send()).toBe(true);

    expect(pc.received.size).toBe(1);
    await vi.waitFor(() => expect(userTexts(sessionEvents.events("handed-back"))).toEqual(["hello"]));
    expect(showToast).toHaveBeenCalledWith("Your PC already got that message");
    // The same words sent once more are a new message.
    await send();
    expect(pc.received.size).toBe(2);
  });

  it("goes out when another box sends the same words after the echo", async () => {
    await sessionEvents.loadInitial("other-box");
    await sendWithFailureRecovery("other-box", ".", blocks("go"), userEvent("go", 1n), { callerKeepsText: true });
    live({ ...userEvent("go", Date.now()), remote_echo: true, client_msg_id: [...pc.received.keys()][0] });
    pc.answers = true;
    await typed("other-box", "go");
    expect(pc.received.size).toBe(2);
    // The first box still holds its text, which the PC has.
    await sendWithFailureRecovery("other-box", ".", blocks("go"), userEvent("go", 2n), { callerKeepsText: true });
    expect(pc.received.size).toBe(2);
  });

  /** The transport's repeat finds the first copy still being written, so the
   *  message goes to the held list. Returns the id the PC got it under. */
  async function heldWhileLanding(sessionId, text) {
    await sessionEvents.loadInitial(sessionId);
    pc.answers = true;
    globalThis.fetch.mockImplementationOnce(async (url, init) => {
      pc.received.set(JSON.parse(init.body).client_msg_id, text);
      return { ...OK, ok: false, status: 409, text: async () => "SESSION_BUSY: the first copy of this message is still being sent" };
    });
    await typed(sessionId, text);
    return [...pc.received.keys()].at(-1);
  }

  const echo = (id, text) => live({ ...userEvent(text, Date.now()), remote_echo: true, client_msg_id: id });
  const flushHeld = (sessionId, before = () => {}) =>
    stateStub.heldMessages.flushBackground(sessionId, (held) => {
      before();
      return sendAsNewBubble(sessionId, ".", held);
    });

  it("leaves the held list once its echo arrives, and the same words typed later go out", async () => {
    echo(await heldWhileLanding("slow-first", "go"), "go");

    expect(stateStub.heldMessages.hasItemsFor("slow-first")).toBe(false);
    await typed("slow-first", "go");
    expect(pc.received.size).toBe(2);
  });

  it("is not put back by a read of the PC's list that still holds it", async () => {
    const copy = { id: 1, held: [{ id: 1, blocks: blocks("go") }] };
    invokeMock.mockImplementation(async (cmd) => (cmd === "load_history_page" ? page([]) : copy));
    echo(await heldWhileLanding("slow-back", "go"), "go");

    await stateStub.heldMessages.reconcile("slow-back");

    expect(stateStub.heldMessages.hasItemsFor("slow-back")).toBe(false);
    // A restarted PC numbers from 1 again, so the same copy later is a new message.
    await vi.advanceTimersByTimeAsync(61_000);
    await stateStub.heldMessages.reconcile("slow-back");
    expect(stateStub.heldMessages.hasItemsFor("slow-back")).toBe(true);
  });

  it("removes nothing on the PC when its own add never got there", async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "add_held_message") throw new Error("offline");
      return cmd === "load_history_page" ? page([]) : { held: [] };
    });
    echo(await heldWhileLanding("slow-unsynced", "go"), "go");

    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain("remove_held_message");
  });

  it("is not bundled into a later held message once its echo arrived", async () => {
    echo(await heldWhileLanding("slow-bundle", "go"), "go");
    stateStub.heldMessages.stageFor("slow-bundle", blocks("also"));

    await flushHeld("slow-bundle");

    expect([...pc.received.values()]).toEqual(["go", "also"]);
  });

  it("goes out from the held list under the same id while no echo has arrived", async () => {
    await heldWhileLanding("slow-silent", "go");

    await flushHeld("slow-silent");

    expect(pc.received.size).toBe(1);
  });

  it("is not posted when its echo arrives while the held list is sending it", async () => {
    const id = await heldWhileLanding("slow-race", "go");
    const posts = globalThis.fetch.mock.calls.length;

    await flushHeld("slow-race", () => echo(id, "go"));

    expect(globalThis.fetch.mock.calls.slice(posts).filter(([url]) => String(url).endsWith("/send"))).toEqual([]);
  });

  it("stays known to its box when the same words are held for another sender", async () => {
    await sessionEvents.loadInitial("two-owners");
    const fromBox = () => sendWithFailureRecovery("two-owners", ".", blocks("go"), userEvent("go", 1n), { callerKeepsText: true });
    await fromBox();
    echo([...pc.received.keys()][0], "go");
    await heldWhileLanding("two-owners", "go");

    await fromBox();
    await flushHeld("two-owners");

    expect(pc.received.size).toBe(2);
  });

  it("is never marked failed when its echo beat the lost answer", async () => {
    await sessionEvents.loadInitial("early-echo");
    pc.beforeAnswer = (body) => live({ ...userEvent("hello", Date.now()), remote_echo: true, client_msg_id: body.client_msg_id });

    expect(await typed("early-echo", "hello")).toBe(true);

    expect(failedSends("early-echo")).toHaveLength(0);
    expect(userTexts(sessionEvents.events("early-echo"))).toEqual(["hello"]);
  });
});
