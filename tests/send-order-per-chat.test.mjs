// @vitest-environment jsdom
// asserts: src/shared/send-lane.ts, src/shared/http-transport.ts, src/shared/chat/held-draft-sync.ts, src/shared/chat/composer.ts, src/shared/chat/failed-sends.ts, src/shared/chat/held-messages.ts, src/shared/chat/event-store-delivery.ts, src/views/sessions/send-with-failure-recovery.ts

// Over a dropped phone link a send does not fail, it waits, and several waiting
// requests of one chat reach the PC in no fixed order. Messages must reach Claude
// in the order they were typed: one send per chat unanswered at a time, a mid-turn
// refusal queues everything typed behind it, a send the link swallowed fails
// everything behind it too, and the held list is written to the PC one entry at a
// time.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mountComposer, destroyMounted, tauriMock } from "./helpers/composer-mount.mjs";

const { invokeMock, stateStub, busyMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  stateStub: { heldMessages: null, renderer: null, selectedId: null },
  busyMock: vi.fn(() => false),
}));

let transport;
vi.mock("../src/shared/ipc.ts", () => ({
  invoke: (cmd, args) => (cmd === "send_message" ? transport.call(cmd, args) : invokeMock(cmd, args)),
}));
vi.mock("../src/shared/toast.ts", () => ({ showToast: vi.fn() }));
vi.mock("../src/views/sessions/state.ts", () => ({ state: stateStub }));
vi.mock("../src/views/sessions/session-thinking-bar.ts", () => ({ isCurrentSessionBusy: () => busyMock() }));

const { HttpTransport } = await import("../src/shared/http-transport.ts");
const { HeldMessages } = await import("../src/shared/chat/held-messages.ts");
const { sendWithFailureRecovery, sendAsNewBubble } = await import("../src/views/sessions/send-with-failure-recovery.ts");
const { sessionEvents } = await import("../src/shared/chat/event-store.ts");
const { failedSends, retryFailedSend } = await import("../src/shared/chat/failed-sends.ts");
const { sendOrStage } = await import("../src/views/sessions/send-or-stage.ts");
const { mountSubComposer } = await import("../src/views/sessions/chat-dashboard/sub-composer.ts");

// The first composer mount imports the whole composer, which outlasts the default.
vi.setConfig({ testTimeout: 30000 });

/** Every request the page made to the send route, each waiting for the test to answer it. */
let posts;
/** The same for the requests that wake a frozen chat. */
let wakes;
const OK = { ok: true, status: 200, json: async () => ({}), text: async () => "" };
const refusal = (status, body) => ({ ok: false, status, text: async () => body });
const BUSY = refusal(409, "SESSION_BUSY: session s1 is mid-turn - hold this message until the turn ends");

const tick = () => new Promise((r) => setTimeout(r, 0));
const sentTexts = () => posts.map((p) => p.text);
const blocks = (text) => [{ type: "text", text }];
const send = (sessionId, text) => transport.call("send_message", { sessionId, blocks: blocks(text), clientMsgId: `id-${text}` });

beforeEach(() => {
  localStorage.clear();
  posts = [];
  wakes = [];
  globalThis.fetch = vi.fn((url, init) => {
    if (String(init?.body).includes("unfreeze_session")) return new Promise((answer) => wakes.push({ answer }));
    if (!String(url).endsWith("/send")) return Promise.resolve(OK);
    return new Promise((answer, fail) => posts.push({ url: String(url), text: JSON.parse(init.body).text, answer, fail }));
  });
  transport = new HttpTransport();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue({ id: 1, held: [] });
  busyMock.mockReturnValue(false);
  stateStub.heldMessages = new HeldMessages();
  stateStub.selectedId = null;
});

afterEach(() => {
  destroyMounted();
  delete globalThis.window.__TAURI__;
});

describe("one unanswered send per chat", () => {
  it("a later message waits for the earlier one's answer", async () => {
    const first = send("s1", "m1");
    const second = send("s1", "m2");
    await tick();
    expect(sentTexts()).toEqual(["m1"]);

    posts[0].answer(OK);
    await first;
    await tick();
    expect(sentTexts()).toEqual(["m1", "m2"]);
    posts[1].answer(OK);
    await second;
  });

  it("a send that hangs does not hold another chat's message", async () => {
    void send("hang", "m1");
    void send("other", "m2");
    await tick();
    expect(sentTexts()).toEqual(["m1", "m2"]);
    posts.forEach((p) => p.answer(OK));
  });

  it("a message behind a failed send still goes out", async () => {
    const first = send("s2", "m1").catch((e) => String(e));
    const second = send("s2", "m2");
    await tick();
    posts[0].answer(refusal(500, "daemon fell over"));
    expect(await first).toContain("daemon fell over");
    await tick();
    expect(sentTexts()).toEqual(["m1", "m2"]);
    posts[1].answer(OK);
    await second;
  });

  it("a mid-turn refusal queues everything behind it in typed order, untried", async () => {
    const sends = ["m1", "m2", "m3"].map((t) =>
      sendWithFailureRecovery("s3", "/x", blocks(t), { type: "user_message", content: blocks(t), timestamp: BigInt(1) }));
    await tick();
    posts[0].answer(BUSY);
    await Promise.all(sends);

    expect(sentTexts()).toEqual(["m1"]);
    expect(stateStub.heldMessages.map.get("s3").map((i) => i.blocks[0].text)).toEqual(["m1", "m2", "m3"]);
    // The chat is free again: a new send is tried, not refused on the old answer.
    const later = send("s3", "m4");
    await tick();
    expect(sentTexts()).toEqual(["m1", "m4"]);
    posts[1].answer(OK);
    await later;
  });
});

describe("a send the link swallows", () => {
  const typed = (sessionId, text) =>
    sendWithFailureRecovery(sessionId, "/x", blocks(text), { type: "user_message", content: blocks(text), timestamp: BigInt(1) });
  const waitingTexts = (sessionId) => failedSends(sessionId).map((s) => s.event.content[0].text);
  const heldTexts = (sessionId) => (stateStub.heldMessages.map.get(sessionId) ?? []).map((i) => i.blocks[0].text);

  /** Fail the unanswered request and the one retry the transport gives it. */
  async function dropLink() {
    const tries = posts.length;
    posts.at(-1).fail(new TypeError("Failed to fetch"));
    await vi.waitFor(() => expect(posts).toHaveLength(tries + 1));
    posts.at(-1).fail(new TypeError("Failed to fetch"));
  }

  async function failThree(sessionId) {
    const sends = ["m1", "m2", "m3"].map((t) => typed(sessionId, t));
    await tick();
    await dropLink();
    const results = await Promise.all(sends);
    await tick();
    return results;
  }

  it("is not overtaken: the ones behind it fail untried, each waiting for a Retry", async () => {
    expect(await failThree("l1")).toEqual([false, false, false]);
    expect(sentTexts()).toEqual(["m1", "m1"]);
    expect(waitingTexts("l1")).toEqual(["m1", "m2", "m3"]);
  });

  it("Retry on the last one sends the failed ones above it first, in typed order", async () => {
    await failThree("l2");
    const before = posts.length;
    retryFailedSend("l2", failedSends("l2")[2]);
    for (const [i, text] of ["m1", "m2", "m3"].entries()) {
      await vi.waitFor(() => expect(posts).toHaveLength(before + i + 1));
      expect(posts.at(-1).text).toBe(text);
      posts.at(-1).answer(OK);
    }
    await vi.waitFor(() => expect(failedSends("l2")).toHaveLength(0));
  });

  it("Retry on the first one sends only it", async () => {
    await failThree("l3");
    retryFailedSend("l3", failedSends("l3")[0]);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    posts[2].answer(OK);
    await vi.waitFor(() => expect(waitingTexts("l3")).toEqual(["m2", "m3"]));
    expect(sentTexts()).toEqual(["m1", "m1", "m1"]);
  });

  it("a Retry the link swallows again keeps all of them, in order", async () => {
    await failThree("l4");
    retryFailedSend("l4", failedSends("l4")[2]);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    await dropLink();
    await vi.waitFor(() => expect(failedSends("l4").every((s) => !s.retrying)).toBe(true));
    expect(waitingTexts("l4")).toEqual(["m1", "m2", "m3"]);
    expect(sentTexts()).toEqual(["m1", "m1", "m1", "m1"]);
  });

  it("a Retry that starts a turn queues the rest on the held list, in order", async () => {
    await failThree("l5");
    retryFailedSend("l5", failedSends("l5")[2]);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    posts[2].answer(OK);
    await vi.waitFor(() => expect(posts).toHaveLength(4));
    posts[3].answer(BUSY);
    await vi.waitFor(() => expect(heldTexts("l5")).toEqual(["m2", "m3"]));
    expect(failedSends("l5")).toHaveLength(0);
  });

  it("keeps the held list from flushing itself ahead of the failed message", async () => {
    const heldSend = vi.fn(async () => {});
    const held = stateStub.heldMessages;
    held.attach({
      sessionId: "l6", chipSlot: document.createElement("div"), anchor: document.createElement("div"),
      send: heldSend, interrupt: () => {}, getDraftBlocks: () => [], isDraftEmpty: () => true,
      isComposing: () => false, clearComposer: () => {}, getIsBusy: () => false, onChange: () => {},
    });
    const failing = typed("l6", "m1");
    await tick();
    await dropLink();
    await failing;
    held.stageFor("l6", blocks("held one"));

    held.onCompletion("l6", false);
    await tick();
    expect(heldSend).not.toHaveBeenCalled();
    expect(heldTexts("l6")).toEqual(["held one"]);

    retryFailedSend("l6", failedSends("l6")[0]);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    posts[2].answer(OK);
    await vi.waitFor(() => expect(failedSends("l6")).toHaveLength(0));
    held.onCompletion("l6", false);
    await vi.waitFor(() => expect(heldSend).toHaveBeenCalledTimes(1));
  });

  it("keeps a backgrounded chat's held list waiting too", async () => {
    const failing = typed("l7", "m1");
    await tick();
    await dropLink();
    await failing;
    stateStub.heldMessages.stageFor("l7", blocks("held one"));
    const background = vi.fn(async () => {});

    await stateStub.heldMessages.flushBackground("l7", background);
    expect(background).not.toHaveBeenCalled();
    expect(heldTexts("l7")).toEqual(["held one"]);
  });

  const background = (sessionId) => stateStub.heldMessages.flushBackground(sessionId, async (bundle) => {
    await sendAsNewBubble(sessionId, "/x", bundle);
  });
  const attachIdle = (sessionId, heldSend) => stateStub.heldMessages.attach({
    sessionId, chipSlot: document.createElement("div"), anchor: document.createElement("div"),
    send: heldSend, interrupt: () => {}, getDraftBlocks: () => [], isDraftEmpty: () => true,
    isComposing: () => false, clearComposer: () => {}, getIsBusy: () => false, onChange: () => {},
  });

  it("a held flush waiting behind it becomes a message waiting for its own Retry", async () => {
    const first = typed("l8", "m1");
    stateStub.heldMessages.stageFor("l8", blocks("held one"));
    const flushed = background("l8");
    await tick();
    expect(sentTexts()).toEqual(["m1"]);

    await dropLink();
    await Promise.all([first, flushed]);
    await tick();
    expect(sentTexts()).toEqual(["m1", "m1"]);
    expect(waitingTexts("l8")).toEqual(["m1", "held one"]);
    expect(heldTexts("l8")).toEqual([]);
  });

  it("a swallowed background flush keeps its place ahead of what was typed behind it", async () => {
    stateStub.heldMessages.stageFor("l9", blocks("held one"));
    const flushed = background("l9");
    await tick();
    const behind = [typed("l9", "m2"), typed("l9", "m3")];
    await tick();
    expect(sentTexts()).toEqual(["held one"]);

    await dropLink();
    await Promise.all([flushed, ...behind]);
    await tick();
    expect(waitingTexts("l9")).toEqual(["held one", "m2", "m3"]);
    // Nothing goes out again by itself.
    await background("l9");
    expect(posts).toHaveLength(2);

    retryFailedSend("l9", failedSends("l9")[2]);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2].text).toBe("held one");
    posts[2].answer(OK);
    await vi.waitFor(() => expect(posts).toHaveLength(4));
    expect(posts[3].text).toBe("m2");
  });

  it("a Retry in the middle lets the message it queued go out before those still waiting", async () => {
    await failThree("l10");
    const heldSend = vi.fn(async () => {});
    attachIdle("l10", heldSend);

    retryFailedSend("l10", failedSends("l10")[1]);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    posts[2].answer(OK);
    await vi.waitFor(() => expect(posts).toHaveLength(4));
    posts[3].answer(BUSY);
    await vi.waitFor(() => expect(heldTexts("l10")).toEqual(["m2"]));
    expect(waitingTexts("l10")).toEqual(["m3"]);

    stateStub.heldMessages.onCompletion("l10", false);
    await vi.waitFor(() => expect(heldSend).toHaveBeenCalledWith(blocks("m2")));
    await tick();

    // That one is gone, so what is staged now waits behind m3 again.
    stateStub.heldMessages.stageFor("l10", blocks("typed later"));
    stateStub.heldMessages.onCompletion("l10", false);
    await tick();
    expect(heldSend).toHaveBeenCalledTimes(1);
    stateStub.heldMessages.popLastForActive();

    // Once nothing waits any more, the next failure holds the list back again.
    retryFailedSend("l10", failedSends("l10")[0]);
    await vi.waitFor(() => expect(posts).toHaveLength(5));
    posts[4].answer(OK);
    await vi.waitFor(() => expect(failedSends("l10")).toHaveLength(0));
    const again = typed("l10", "m4");
    await tick();
    await dropLink();
    await again;
    stateStub.heldMessages.stageFor("l10", blocks("held two"));
    stateStub.heldMessages.onCompletion("l10", false);
    await tick();
    expect(heldSend).toHaveBeenCalledTimes(1);
  });

  it("leaves no bubble behind for a caller that keeps the text itself", async () => {
    const event = { type: "user_message", content: blocks("draft"), timestamp: BigInt(1) };
    sessionEvents.pushSynthetic("l11", event);
    const sent = sendWithFailureRecovery("l11", "/x", blocks("draft"), event, { callerKeepsText: true });
    await tick();
    await dropLink();
    expect(await sent).toBe(false);
    expect(failedSends("l11")).toHaveLength(0);
  });

  it("rolling back a repeat leaves the unsent message's echo token alone", () => {
    const make = () => ({ type: "user_message", content: blocks("again"), timestamp: BigInt(Date.now()) });
    const unsent = make();
    sessionEvents.pushSynthetic("l13", unsent);
    sessionEvents.restoreSynthetic("l13", unsent);
    const refused = make();
    sessionEvents.pushSynthetic("l13", refused);
    sessionEvents.removeSynthetic("l13", refused);
    // Past the short cross-channel window, where only the tokens decide.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    sessionEvents.pushSynthetic("l13", make());
    clock.mockRestore();
    expect(sessionEvents.cache.get("l13").events).toHaveLength(2);
  });

  it("draws an unsent message typed again", async () => {
    const draw = () => {
      const event = { type: "user_message", content: blocks("continue"), timestamp: BigInt(Date.now()) };
      sessionEvents.pushSynthetic("l12", event);
      return sendWithFailureRecovery("l12", "/x", blocks("continue"), event);
    };
    const first = draw();
    await tick();
    await dropLink();
    await first;
    // Past the short cross-channel window, where only the first one's echo token is left.
    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    const second = draw();
    clock.mockRestore();
    expect(failedSends("l12")).toHaveLength(1);
    await tick();
    await dropLink();
    await second;
    const drawn = sessionEvents.cache.get("l12").events.filter((e) => e.type === "user_message");
    expect(drawn).toHaveLength(2);
  });
});

describe("two messages to a frozen chat", () => {
  it("wake it one at a time and keep their order", async () => {
    const woken = () => new Response('{"ok":true}', { status: 200 });
    const wakeAndSend = (text) => transport.call("unfreeze_session", { sessionId: "s7" }).then(() => send("s7", text));
    const both = Promise.all([wakeAndSend("m1"), wakeAndSend("m2")]);
    await tick();
    expect(wakes).toHaveLength(1);

    wakes[0].answer(woken());
    await vi.waitFor(() => expect(wakes).toHaveLength(2));
    wakes[1].answer(woken());
    await vi.waitFor(() => expect(sentTexts()).toEqual(["m1"]));
    posts[0].answer(OK);
    await vi.waitFor(() => expect(sentTexts()).toEqual(["m1", "m2"]));
    posts[1].answer(OK);
    await both;
  });

  it("a wake waiting behind a refused send is not a failure: the chat is mid-turn, so awake", async () => {
    const first = send("s10", "m1").catch((e) => String(e));
    const wake = transport.call("unfreeze_session", { sessionId: "s10" }).then(() => "awake", (e) => String(e));
    await tick();
    posts[0].answer(BUSY);
    expect(await first).toContain("SESSION_BUSY");
    await vi.waitFor(() => expect(wakes).toHaveLength(1));
    wakes[0].answer(new Response('{"ok":true}', { status: 200 }));
    expect(await wake).toBe("awake");
  });
});

describe("the held list is written to the PC in order", () => {
  it("clears a flushed queue on the PC before the message carrying it goes out", async () => {
    const calls = [];
    invokeMock.mockImplementation((cmd) => new Promise((answer) => calls.push({ cmd, answer })));
    const held = stateStub.heldMessages;
    held.stageFor("s8", blocks("m1"));
    const flushed = held.flushBackground("s8", (bundle) => send("s8", bundle[0].text));
    await tick();
    expect(sentTexts()).toEqual([]);

    calls[0].answer({ id: 21 });
    await tick();
    expect(calls.map((c) => c.cmd)).toEqual(["add_held_message", "clear_held_messages"]);
    expect(sentTexts()).toEqual([]);
    calls[1].answer({ removed_ids: [21] });
    await vi.waitFor(() => expect(sentTexts()).toEqual(["m1"]));
    posts[0].answer(OK);
    await flushed;
  });

  it("keeps a message whose save failed when the PC's list is read again", async () => {
    invokeMock.mockImplementation((cmd) => cmd === "add_held_message"
      ? Promise.reject(new Error("link down"))
      : Promise.resolve({ held: [{ id: 1, blocks: blocks("from the PC") }] }));
    const held = stateStub.heldMessages;
    held.stageFor("s9", blocks("never saved"));
    await held.reconcile("s9");

    const items = held.map.get("s9");
    expect(items.map((i) => i.blocks[0].text)).toEqual(["from the PC", "never saved"]);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
  });

  it("keeps a message whose save failed ahead of one typed after it", async () => {
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd !== "add_held_message") return Promise.resolve({ held: [{ id: 5, blocks: blocks("m2") }] });
      return args.blocks[0].text === "m1" ? Promise.reject(new Error("link down")) : Promise.resolve({ id: 5 });
    });
    const held = stateStub.heldMessages;
    held.stageFor("s11", blocks("m1"));
    held.stageFor("s11", blocks("m2"));
    await held.reconcile("s11");

    expect(held.map.get("s11").map((i) => i.blocks[0].text)).toEqual(["m1", "m2"]);
  });

  it("keeps the second of two equal messages when only the first was saved", async () => {
    let adds = 0;
    invokeMock.mockImplementation((cmd) => {
      if (cmd !== "add_held_message") return Promise.resolve({ held: [{ id: 7, blocks: blocks("continue") }] });
      return ++adds === 1 ? Promise.resolve({ id: 7 }) : Promise.reject(new Error("link down"));
    });
    const held = stateStub.heldMessages;
    held.stageFor("s12", blocks("continue"));
    held.stageFor("s12", blocks("continue"));
    await held.reconcile("s12");

    expect(held.map.get("s12")).toHaveLength(2);
  });

  it("keeps a message staged while the PC's list is being read", async () => {
    let answerList;
    invokeMock.mockImplementation((cmd) => new Promise((answer) => { if (cmd !== "add_held_message") answerList = answer; }));
    const held = stateStub.heldMessages;
    const read = held.reconcile("s14");
    held.stageFor("s14", blocks("typed meanwhile"));
    await vi.waitFor(() => expect(answerList).toBeTypeOf("function"));
    // The PC numbers each chat's items from 1.
    answerList({ held: [{ id: 1, blocks: blocks("from the PC") }] });
    await read;

    expect(held.map.get("s14").map((i) => i.blocks[0].text)).toEqual(["from the PC", "typed meanwhile"]);
  });

  it("sends one add at a time, and a clear only after the adds before it", async () => {
    const calls = [];
    invokeMock.mockImplementation((cmd, args) => new Promise((answer) => calls.push({ cmd, args, answer })));
    const held = stateStub.heldMessages;
    held.stageFor("s4", blocks("m1"));
    held.stageFor("s4", blocks("m2"));
    const names = () => calls.map((c) => `${c.cmd} ${c.args.blocks?.[0].text ?? ""}`.trim());
    expect(names()).toEqual(["add_held_message m1"]);

    const flushed = held.flushBackground("s4", async () => {});
    await tick();
    expect(names()).toEqual(["add_held_message m1"]);

    calls[0].answer({ id: 11 });
    await tick();
    expect(names()).toEqual(["add_held_message m1", "add_held_message m2"]);
    calls[1].answer({ id: 12 });
    await tick();
    expect(names()).toEqual(["add_held_message m1", "add_held_message m2", "clear_held_messages"]);
    calls[2].answer({ removed_ids: [11, 12] });
    await flushed;
  });
});

describe("a message typed while a send is unanswered", () => {
  function typeAndEnter(textarea, value) {
    textarea.value = value;
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  }

  it("goes behind it from the composer, not ahead of it onto the held list", async () => {
    tauriMock();
    const onSend = vi.fn(async () => {});
    const onStage = vi.fn(() => true);
    let pending = true;
    const { textarea } = await mountComposer({ onSend, onStage, isBusy: () => true, isSendPending: () => pending });
    typeAndEnter(textarea, "behind");
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onStage).not.toHaveBeenCalled();

    pending = false;
    typeAndEnter(textarea, "held");
    await vi.waitFor(() => expect(onStage).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("is queued, not sent with the held list, while the chat is busy and something is already held", async () => {
    tauriMock();
    const onStage = vi.fn(() => true);
    const flushHeldWithDraft = vi.fn(async () => true);
    const { textarea } = await mountComposer({
      onStage, flushHeldWithDraft, isBusy: () => true, isSendPending: () => true, hasHeld: () => true,
    });
    typeAndEnter(textarea, "after the held one");
    await vi.waitFor(() => expect(onStage).toHaveBeenCalledTimes(1));
    expect(flushHeldWithDraft).not.toHaveBeenCalled();

    stateStub.selectedId = "s13";
    busyMock.mockReturnValue(true);
    stateStub.heldMessages = { hasItemsForActive: () => true, stage: vi.fn(), flushHeldWithDraft: vi.fn(async () => true) };
    const first = send("s13", "m1");
    expect(await sendOrStage(blocks("m2"), async () => {})).toBe("staged");
    posts[0].answer(OK);
    await first;
  });

  it("is queued from a sub's message box too while the sub already has something held", async () => {
    tauriMock();
    const root = document.body.appendChild(document.createElement("div"));
    const first = send("sub1", "m1");
    stateStub.heldMessages = { hasItemsFor: () => true, stageFor: vi.fn(() => true) };
    const composer = mountSubComposer(root, "sub1", {
      instance: () => ({ busy: true, cwd: "/x" }), cwd: () => "/x", name: () => "sub", offlineLabel: () => null,
    });
    typeAndEnter(root.querySelector("textarea"), "after the held one");
    await vi.waitFor(() => expect(stateStub.heldMessages.stageFor).toHaveBeenCalledTimes(1));
    posts[0].answer(OK);
    await first;
    composer.destroy();
    root.remove();
  });

  it("goes behind it from the side senders too", async () => {
    stateStub.selectedId = "s5";
    busyMock.mockReturnValue(true);
    const first = send("s5", "m1");
    const side = vi.fn(async () => {});
    expect(await sendOrStage(blocks("m2"), side)).toBe("sent");
    expect(side).toHaveBeenCalledTimes(1);

    posts[0].answer(OK);
    await first;
    expect(await sendOrStage(blocks("m3"), side)).toBe("staged");
  });
});
