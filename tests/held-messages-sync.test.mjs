import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";

const { addHeldMessage, updateHeldMessage, removeHeldMessage, clearHeldMessages, getSessionDrafts } = vi.hoisted(() => ({
  addHeldMessage: vi.fn(),
  updateHeldMessage: vi.fn(),
  removeHeldMessage: vi.fn(),
  clearHeldMessages: vi.fn(),
  getSessionDrafts: vi.fn(),
}));

vi.mock("../src/shared/chat/session-draft-sync.ts", () => ({
  addHeldMessage: (...a) => addHeldMessage(...a),
  updateHeldMessage: (...a) => updateHeldMessage(...a),
  removeHeldMessage: (...a) => removeHeldMessage(...a),
  clearHeldMessages: (...a) => clearHeldMessages(...a),
  getSessionDrafts: (...a) => getSessionDrafts(...a),
}));

const { HeldMessages } = await import("../src/shared/chat/held-messages.ts");

function textBlocks(s) {
  return [{ type: "text", text: s }];
}

function makeHarness() {
  const anchor = document.createElement("div");
  anchor.className = "session-thinking";
  const chipSlot = document.createElement("span");
  chipSlot.className = "held-chip-slot";
  anchor.appendChild(chipSlot);
  document.body.appendChild(anchor);

  const send = vi.fn(async () => {});
  const state = { busy: true };
  // sendNow waits for the turn to actually end (todo 873), so the interrupt
  // has to clear busy here or the poll never resolves.
  const interrupt = vi.fn(async () => {
    state.busy = false;
  });
  const held = new HeldMessages();
  const attach = {
    sessionId: "sess-A",
    chipSlot,
    anchor,
    send,
    interrupt,
    getDraftBlocks: () => [],
    isDraftEmpty: () => true,
    isComposing: () => false,
    clearComposer: vi.fn(),
    getIsBusy: () => state.busy,
    onChange: () => held.renderChip(),
  };
  held.attach(attach);
  return { held, attach, send, interrupt, state };
}

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  addHeldMessage.mockReset().mockResolvedValue({ id: 1, updated_at: "t" });
  updateHeldMessage.mockReset().mockResolvedValue({ updated_at: "t" });
  removeHeldMessage.mockReset().mockResolvedValue({ updated_at: "t" });
  clearHeldMessages.mockReset().mockResolvedValue({ updated_at: "t" });
  // attach() always kicks off a reconcile - default to "nothing on the
  // daemon yet" so it never races a test's own stage() with a wipe.
  getSessionDrafts.mockReset().mockResolvedValue({ composer: null, auq: null, held: [], held_updated_at: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("HeldMessages - server-assigned ids", () => {
  it("stage() adds locally with a temp id, then swaps to the server id on success", async () => {
    addHeldMessage.mockResolvedValue({ id: 999, updated_at: "t" });
    const { held } = makeHarness();

    held.stage(textBlocks("one"));
    const [localItem] = held.itemsForActive();
    expect(localItem.id).not.toBe(999);
    expect(addHeldMessage).toHaveBeenCalledWith("sess-A", textBlocks("one"));

    await vi.waitFor(() => expect(held.itemsForActive()[0]?.id).toBe(999));
  });

  it("keeps the local id when add_held_message fails (offline fallback)", async () => {
    addHeldMessage.mockRejectedValue(new Error("offline"));
    const { held } = makeHarness();

    held.stage(textBlocks("one"));
    const localId = held.itemsForActive()[0].id;

    await new Promise((r) => setTimeout(r, 10));
    expect(held.itemsForActive()[0]?.id).toBe(localId);
    expect(held.hasItemsForActive()).toBe(true);
  });
});

describe("HeldMessages - edit/remove push through to the daemon", () => {
  it("removeItem calls remove_held_message with the server id once the pending add resolves", async () => {
    addHeldMessage.mockResolvedValue({ id: 42, updated_at: "t" });
    const { held } = makeHarness();
    held.stage(textBlocks("one"));
    const localId = held.itemsForActive()[0].id;

    held.removeItem(localId);
    expect(held.hasItemsForActive()).toBe(false); // local removal is synchronous

    await vi.waitFor(() => expect(removeHeldMessage).toHaveBeenCalledWith("sess-A", 42));
  });

  it("editItem debounces update_held_message, and flushEditPush bypasses the wait", async () => {
    addHeldMessage.mockResolvedValue({ id: 7, updated_at: "t" });
    const { held } = makeHarness();
    held.stage(textBlocks("orig"));
    await vi.waitFor(() => expect(held.itemsForActive()[0]?.id).toBe(7));

    vi.useFakeTimers();
    held.editItem(7, "ed");
    held.editItem(7, "edi");
    held.editItem(7, "edit");
    expect(updateHeldMessage).not.toHaveBeenCalled();

    held.flushEditPush(7);
    expect(updateHeldMessage).toHaveBeenCalledTimes(1);
    expect(updateHeldMessage).toHaveBeenCalledWith("sess-A", 7, textBlocks("edit"));
  });
});

describe("HeldMessages - clear on flush", () => {
  it("sendNow clears the daemon's held list for the session", async () => {
    const { held } = makeHarness();
    held.stage(textBlocks("queued"));
    await held.sendNow();
    expect(clearHeldMessages).toHaveBeenCalledWith("sess-A");
  });
});

describe("HeldMessages - sendNow claims the daemon list before interrupting", () => {
  it("skips the interrupt and sends nothing when the daemon says the item was already injected mid-turn", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(held.hasItemsForActive()).toBe(false);
  });

  it("matches removed_ids against the server id the add swapped in, even when sendNow races the add", async () => {
    let resolveAdd;
    addHeldMessage.mockReturnValue(new Promise((r) => { resolveAdd = r; }));
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [77] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    const pending = held.sendNow();
    resolveAdd({ id: 77, updated_at: "t" });
    await expect(pending).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });

  it("interrupts then sends an item the daemon still held (removed_ids lists it)", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });

  const auqAnswer = () => textBlocks('<auq-answer id="card-1"/>Q: pick\nA: yes');

  it("a rescue that finds the turn working leaves the daemon's list alone, so a message staged meanwhile is not doubled (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValueOnce({ id: 41, updated_at: "t" }).mockResolvedValue({ id: 42, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, send, interrupt } = makeHarness();
    interrupt.mockImplementation(async () => {
      held.stage(textBlocks("typed while the daemon answers"));
      return false;
    });
    // After attach's own reconcile, which reads an empty list.
    await vi.advanceTimersByTimeAsync(0);
    getSessionDrafts.mockResolvedValue({
      composer: null, auq: null, held_updated_at: "t",
      held: [
        { id: 41, blocks: auqAnswer(), updated_at: "t" },
        { id: 42, blocks: textBlocks("typed while the daemon answers"), updated_at: "t" },
      ],
    });
    held.stage(auqAnswer());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(interrupt).toHaveBeenCalledWith({ onlyIfStalled: true });
    expect(clearHeldMessages).not.toHaveBeenCalled();
    expect(addHeldMessage).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(held.itemsForActive()).toHaveLength(2);
  });

  it("a rescue that interrupts a stalled turn does not resend an answer the daemon says was already injected (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, send, state } = makeHarness();
    // The turn's end lands before the claim has answered.
    clearHeldMessages.mockImplementation(async () => {
      held.onCompletion("sess-A", false);
      return { updated_at: "t", removed_ids: [], injected_ids: [41] };
    });
    held.stage(auqAnswer());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(state.busy).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(held.hasItemsForActive()).toBe(false);
  });

  it("a rescue sends the held answer and leaves what is being typed in the box (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, attach, send } = makeHarness();
    held.attach({ ...attach, isDraftEmpty: () => false, getDraftBlocks: () => textBlocks("half a sen") });
    held.stage(auqAnswer());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(send).toHaveBeenCalledWith(auqAnswer());
    expect(attach.clearComposer).not.toHaveBeenCalled();
  });

  it("a turn that ends while the daemon refuses the rescue still gets the answer (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, send, interrupt, state } = makeHarness();
    interrupt.mockImplementation(async () => {
      state.busy = false;
      held.onCompletion("sess-A", false);
      return false;
    });
    held.stage(auqAnswer());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(auqAnswer());
  });

  it("a turn end that lands while the rescue waits for it is left to the rescue's own send (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, send, interrupt, state } = makeHarness();
    interrupt.mockImplementation(async () => true);
    held.stage(auqAnswer());
    await vi.advanceTimersByTimeAsync(60_000);

    held.onCompletion("sess-A", false);
    expect(send).not.toHaveBeenCalled();
    state.busy = false;
    await vi.advanceTimersByTimeAsync(200);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a rescue whose turn ignores the interrupt does not re-add a message staged during the wait (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValueOnce({ id: 41, updated_at: "t" }).mockResolvedValue({ id: 42, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, interrupt } = makeHarness();
    interrupt.mockImplementation(async () => true);
    held.stage(auqAnswer());
    await vi.advanceTimersByTimeAsync(60_000);

    held.stage(textBlocks("typed during the wait"));
    await vi.advanceTimersByTimeAsync(21_000);

    expect(addHeldMessage.mock.calls.map((c) => c[1])).toEqual([auqAnswer(), textBlocks("typed during the wait"), auqAnswer()]);
  });

  it("the background sweep leaves a set alone while a rescue switched away from is still claiming it (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, attach, state } = makeHarness();
    const sweep = vi.fn(async () => {});
    clearHeldMessages.mockImplementation(async () => {
      held.attach({ ...attach, sessionId: "sess-B" });
      await held.flushBackground("sess-A", sweep);
      return { updated_at: "t", removed_ids: [], injected_ids: [41] };
    });
    held.stage(auqAnswer());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(state.busy).toBe(false);
    expect(sweep).not.toHaveBeenCalled();
    expect(held.hasItemsFor("sess-A")).toBe(false);
  });

  it("a deferred flush does not go out while the rescue is still claiming (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, attach, send } = makeHarness();
    let composing = true;
    held.attach({ ...attach, isComposing: () => composing });
    clearHeldMessages.mockImplementationOnce(async () => {
      composing = false;
      held.notifyDraftActivity();
      return { updated_at: "t", removed_ids: [], injected_ids: [41] };
    });
    held.stage(auqAnswer());
    held.onCompletion("sess-A", false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("a view teardown while the rescue waits on the daemon leaves no fuse behind (pc-1913)", async () => {
    vi.useFakeTimers();
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, interrupt } = makeHarness();
    interrupt.mockImplementation(async () => {
      held.cancelPendingRescue();
      return false;
    });
    // After attach's own reconcile, which reads an empty list. The daemon keeps
    // the answer afterwards, so only the teardown can stop the next fuse.
    await vi.advanceTimersByTimeAsync(0);
    getSessionDrafts.mockResolvedValue({ composer: null, auq: null, held: [{ id: 41, blocks: auqAnswer(), updated_at: "t" }], held_updated_at: "t" });
    held.stage(auqAnswer());

    await vi.advanceTimersByTimeAsync(180_000);

    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  // pc-1479 (Joe, 2026-10-29): interrupting would kill the turn that just
  // received the injected item, so the rest waits for the turn to end instead.
  it("with one item injected and one still held, skips the interrupt and keeps the rest held for turn end", async () => {
    addHeldMessage.mockResolvedValueOnce({ id: 41, updated_at: "t" }).mockResolvedValueOnce({ id: 42, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [42], injected_ids: [41] });
    const { held, send, interrupt } = makeHarness();
    // Once the survivor is re-pushed, the daemon's list (which sendNow re-reads on settling) holds it.
    getSessionDrafts.mockResolvedValue({ composer: null, auq: null, held: [{ id: 42, blocks: textBlocks("still-held"), updated_at: "t" }], held_updated_at: "t" });
    held.stage(textBlocks("already-in"));
    held.stage(textBlocks("still-held"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("still-held")]);
    // The claim emptied the daemon's list, so the survivor is pushed back to it.
    await vi.waitFor(() => expect(addHeldMessage).toHaveBeenLastCalledWith("sess-A", textBlocks("still-held")));

    held.onCompletion("sess-A", false);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(textBlocks("still-held")));
  });

  it("flushes the rest right away when the turn ended while the claim was awaiting", async () => {
    addHeldMessage.mockResolvedValueOnce({ id: 41, updated_at: "t" }).mockResolvedValueOnce({ id: 42, updated_at: "t" });
    const { held, send, interrupt, state } = makeHarness();
    // The turn's completion lands during the claim round trip, before the branch runs.
    clearHeldMessages.mockImplementation(async () => {
      state.busy = false;
      return { updated_at: "t", removed_ids: [42], injected_ids: [41] };
    });
    held.stage(textBlocks("already-in"));
    held.stage(textBlocks("still-held"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(textBlocks("still-held")));
    expect(held.hasItemsForActive()).toBe(false);
  });

  it("with an item injected and a non-empty draft, skips the interrupt and holds the draft for turn end", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [41] });
    const { held, attach, send, interrupt } = makeHarness();
    held.attach({ ...attach, isDraftEmpty: () => false, getDraftBlocks: () => textBlocks("typed draft") });
    // The staged draft reaches the daemon, whose list sendNow re-reads on settling.
    getSessionDrafts.mockResolvedValue({ composer: null, auq: null, held: [{ id: 41, blocks: textBlocks("typed draft"), updated_at: "t" }], held_updated_at: "t" });
    held.stage(textBlocks("already-in"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("typed draft")]);
    expect(attach.clearComposer).toHaveBeenCalledTimes(1);
  });

  it("still interrupts when the daemon reports nothing injected", async () => {
    addHeldMessage.mockResolvedValue({ id: 42, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [42], injected_ids: [] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("still-held"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("still-held"));
  });

  it("a send-now that sends the typed draft clears the box quietly, so the quick-reply strip stays hidden until the daemon answers", async () => {
    addHeldMessage.mockResolvedValue({ id: 42, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [42], injected_ids: [] });
    const { held, attach, send } = makeHarness();
    held.attach({ ...attach, isDraftEmpty: () => false, getDraftBlocks: () => textBlocks("typed draft") });
    held.stage(textBlocks("still-held"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(send).toHaveBeenCalled();
    expect(attach.clearComposer).toHaveBeenCalledWith(false);
  });

  it("with injected_ids reported, skips the interrupt only for a confirmed injection", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [41] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("sends an item the daemon neither removed nor injected (its held list was lost to a restart)", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });

  it("treats an item whose add failed as not injected: it is sent", async () => {
    addHeldMessage.mockRejectedValue(new Error("offline"));
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [] });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("never-reached-daemon"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("never-reached-daemon"));
  });

  it("falls back to interrupt-then-flush when an older daemon returns no removed_ids", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t" });
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });

  it("falls back to the legacy path when clear_held_messages fails", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockRejectedValue(new Error("down"));
    const { held, send, interrupt } = makeHarness();
    held.stage(textBlocks("queued"));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });
});

describe("HeldMessages - a failed add's unsynced mark stays with the item it describes", () => {
  // The mark is read in sendNow to mean "never reached the daemon, so it cannot
  // have been injected". A stale mark that matches a later item's id would make
  // that item look un-injected and send it a second time.
  it("does not carry a failed add in one session over to an injected item with the same id in another", async () => {
    const { held, attach, send, interrupt } = makeHarness();
    addHeldMessage.mockRejectedValueOnce(new Error("offline"));
    held.stage(textBlocks("never-reached-daemon"));
    const failedId = held.itemsForActive()[0].id;
    await new Promise((r) => setTimeout(r, 10));

    held.attach({ ...attach, sessionId: "sess-B" });
    addHeldMessage.mockResolvedValue({ id: failedId, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [failedId] });
    held.stage(textBlocks("injected-in-B"));
    await new Promise((r) => setTimeout(r, 10));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  // pc-1483: the mark follows the item object, so a later item that the daemon
  // numbers with the failed item's local id is not mistaken for the failed one.
  it("does not mistake a later item whose server id equals a failed item's local id for the failed item", async () => {
    const { held, send, interrupt } = makeHarness();
    addHeldMessage.mockRejectedValueOnce(new Error("offline"));
    held.stage(textBlocks("never-reached-daemon"));
    const failedId = held.itemsForActive()[0].id;
    await new Promise((r) => setTimeout(r, 10));

    addHeldMessage.mockResolvedValue({ id: failedId, updated_at: "t" });
    held.stage(textBlocks("injected"));
    await new Promise((r) => setTimeout(r, 10));
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [failedId] });

    await expect(held.sendNow()).resolves.toBe(true);

    // "injected" was delivered to the running turn, so no interrupt; the failed
    // item never reached the daemon and still waits for the turn to end.
    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("never-reached-daemon")]);
  });

  it("forgets a failed add once its item is removed", async () => {
    const { held, send, interrupt } = makeHarness();
    addHeldMessage.mockRejectedValueOnce(new Error("offline"));
    held.stage(textBlocks("dropped"));
    const failedId = held.itemsForActive()[0].id;
    await new Promise((r) => setTimeout(r, 10));
    held.removeItem(failedId);

    addHeldMessage.mockResolvedValue({ id: failedId, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [failedId] });
    held.stage(textBlocks("injected"));
    await new Promise((r) => setTimeout(r, 10));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("forgets a failed add once the session's held list is flushed", async () => {
    const { held, send, interrupt, state } = makeHarness();
    addHeldMessage.mockRejectedValueOnce(new Error("offline"));
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [] });
    held.stage(textBlocks("flushed"));
    const failedId = held.itemsForActive()[0].id;
    await new Promise((r) => setTimeout(r, 10));
    await expect(held.sendNow()).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);

    state.busy = true;
    interrupt.mockClear();
    send.mockClear();
    addHeldMessage.mockResolvedValue({ id: failedId, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [failedId] });
    held.stage(textBlocks("injected"));
    await new Promise((r) => setTimeout(r, 10));

    await expect(held.sendNow()).resolves.toBe(true);

    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("HeldMessages - reconcile during sendNow", () => {
  it("does not wipe the local set when the chat is re-attached while sendNow waits for the turn to end", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, attach, send, state } = makeHarness();
    // The turn ignores the interrupt until released, so sendNow sits in its poll.
    attach.interrupt.mockImplementation(async () => {});
    held.stage(textBlocks("queued"));

    const pending = held.sendNow();
    await new Promise((r) => setTimeout(r, 20));
    // The daemon's list is empty after the claim; attach() reconciles against it.
    held.attach({ ...attach });
    await new Promise((r) => setTimeout(r, 20));
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("queued")]);

    state.busy = false;
    await expect(pending).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });

  it("shows a held message added on the daemon during the wait once sendNow settles", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, attach, state } = makeHarness();
    attach.interrupt.mockImplementation(async () => {});
    held.stage(textBlocks("queued"));

    const pending = held.sendNow();
    await new Promise((r) => setTimeout(r, 20));
    // Another surface stages a message mid-wait; this reconcile is suppressed.
    getSessionDrafts.mockResolvedValue({
      composer: null,
      auq: null,
      held: [{ id: 99, blocks: textBlocks("from phone"), updated_at: "t" }],
      held_updated_at: "t",
    });
    held.attach({ ...attach });
    await new Promise((r) => setTimeout(r, 20));
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("queued")]);

    state.busy = false;
    await expect(pending).resolves.toBe(true);
    await vi.waitFor(() => expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("from phone")]));
  });

  it("keeps reconcile suppressed when the session is renamed during the wait", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    const { held, attach, send, state } = makeHarness();
    attach.interrupt.mockImplementation(async () => {});
    held.stage(textBlocks("queued"));

    const pending = held.sendNow();
    await new Promise((r) => setTimeout(r, 20));
    held.renameSession("sess-A", "sess-B");
    // The daemon's list for the new id is empty after the claim; attach() reconciles against it.
    held.attach({ ...attach, sessionId: "sess-B" });
    await new Promise((r) => setTimeout(r, 20));
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("queued")]);

    state.busy = false;
    await expect(pending).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(textBlocks("queued"));
  });
});

describe("HeldMessages - a background flush after the PC sent for a sleeping page", () => {
  async function sleptThrough(claim) {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockImplementation(claim);
    const { held } = makeHarness();
    held.stageFor("sess-B", textBlocks("the answer"));
    await held.sync.addsSettled();
    const send = vi.fn(async () => {});
    const flush = () => held.flushBackground("sess-B", send, { pcSendsToo: true });
    return { held, send, flush };
  }

  it("keeps a Send now's messages when the chat is switched away mid-wait", async () => {
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [1], injected_ids: [] });
    const { held, attach, send, interrupt, state } = makeHarness();
    held.stage(textBlocks("queued"));
    interrupt.mockImplementation(async () => {
      held.attach({ ...attach, sessionId: "sess-B" });
      held.stageFor("sess-B", textBlocks("other"));
      held.renameSession("sess-A", "sess-C");
    });
    const run = held.sendNow();
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalled());
    await held.flushBackground("sess-C", send, { pcSendsToo: true });
    expect(clearHeldMessages).toHaveBeenCalledTimes(1);
    state.busy = false;
    await expect(run).resolves.toBe(false);
    await vi.waitFor(() => expect(addHeldMessage).toHaveBeenLastCalledWith("sess-C", textBlocks("queued")));
    expect(send).not.toHaveBeenCalled();
  });

  it("holds the rest behind a waiting Retry when the PC sent the message that went first", async () => {
    const { addFailedSend, movedToHeld } = await import("../src/shared/chat/failed-sends.ts");
    const failed = (event) => ({ event, clientMsgId: "c", detail: "", linkDown: true, attempt: async () => {} });
    const [first, waiting] = [{}, {}];
    addFailedSend("sess-R", failed(first));
    addFailedSend("sess-R", failed(waiting));
    movedToHeld("sess-R", first);
    addHeldMessage.mockResolvedValueOnce({ id: 41, updated_at: "t" }).mockResolvedValueOnce({ id: 42, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [42], injected_ids: [41] });
    const { held } = makeHarness();
    held.stageFor("sess-R", textBlocks("first"));
    held.keepFirst("sess-R");
    held.stageFor("sess-R", textBlocks("later"));
    await held.sync.addsSettled();
    const send = vi.fn(async () => {});
    await held.flushBackground("sess-R", send, { pcSendsToo: true });
    expect(send).not.toHaveBeenCalled();
    expect(held.map.get("sess-R").map((i) => i.blocks)).toEqual([textBlocks("later")]);
  });

  it("leaves a put-back message to a Send now tapped while the PC is being asked", async () => {
    let answer;
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages
      .mockImplementationOnce(() => new Promise((r) => { answer = r; }))
      .mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [41] });
    const { held, attach, send, state } = makeHarness();
    held.stageFor("sess-B", textBlocks("put back"));
    await held.sync.addsSettled();
    const flushing = held.flushBackground("sess-B", vi.fn(), { pcSendsToo: true });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    held.attach({ ...attach, sessionId: "sess-B" });
    const run = held.sendNow();
    answer({ updated_at: "t", removed_ids: [41], injected_ids: [41] });
    await flushing;
    state.busy = false;
    await expect(run).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(textBlocks("put back"));
  });

  it("does not send again what the PC reports as sent", async () => {
    const { held, send, flush } = await sleptThrough(async () => ({ updated_at: "t", removed_ids: [], injected_ids: [41] }));
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(held.hasItemsFor("sess-B")).toBe(false);
  });

  it("sends what is back in the PC's list after a send that failed", async () => {
    const { held, send, flush } = await sleptThrough(async () => ({ updated_at: "t", removed_ids: [41], injected_ids: [41] }));
    await flush();
    expect(send).toHaveBeenCalledWith(textBlocks("the answer"));
    expect(held.hasItemsFor("sess-B")).toBe(false);
  });

  it("keeps the message held while the PC cannot be asked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { held, send, flush } = await sleptThrough(async () => {
      throw new Error("link down");
    });
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(held.hasItemsFor("sess-B")).toBe(true);
  });

  it("does not send a row deleted from the opened chat while the PC is being asked", async () => {
    let answer;
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockImplementation(() => new Promise((r) => { answer = r; }));
    const { held, attach } = makeHarness();
    held.stageFor("sess-B", textBlocks("never mind"));
    await held.sync.addsSettled();
    const send = vi.fn(async () => {});
    const flushing = held.flushBackground("sess-B", send, { pcSendsToo: true });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    held.attach({ ...attach, sessionId: "sess-B" });
    held.popLastForActive();
    answer({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    await flushing;
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["composer", "row"])("waits for typing in the %s of a chat opened while the PC is asked", async (where) => {
    let answer;
    let typing = true;
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const { held, attach, state } = makeHarness();
    held.stageFor("sess-B", textBlocks("not yet"));
    await held.sync.addsSettled();
    const send = vi.fn(async () => {});
    const flushing = held.flushBackground("sess-B", send, { pcSendsToo: true });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    // The opened chat's own reconcile answers after the claim, when the PC holds nothing.
    getSessionDrafts.mockImplementation(() => new Promise((r) => setTimeout(r, 20, { held: [] })));
    if (where === "row") held.render.isEditingRow = () => typing;
    held.attach({ ...attach, sessionId: "sess-B", isComposing: () => where === "composer" && typing });
    answer({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    await flushing;
    // Idle but still typed in, across one retry of the deferred send.
    state.busy = false;
    await new Promise((r) => setTimeout(r, 2_300));
    expect(send).not.toHaveBeenCalled();
    expect(attach.send).not.toHaveBeenCalled();
    expect(held.itemsForActive().map((i) => i.blocks)).toEqual([textBlocks("not yet")]);
    expect(addHeldMessage).toHaveBeenCalledTimes(1);
    typing = false;
    await vi.waitFor(() => expect(attach.send).toHaveBeenCalledWith(textBlocks("not yet")), { timeout: 4000 });
  });

  it("gives the PC back a message staged while it was being asked", async () => {
    let added;
    addHeldMessage
      .mockReturnValueOnce(new Promise((r) => { added = r; }))
      .mockResolvedValueOnce({ id: 42, updated_at: "t" })
      .mockResolvedValue({ id: 43, updated_at: "t" });
    clearHeldMessages.mockResolvedValue({ updated_at: "t", removed_ids: [41, 42], injected_ids: [] });
    const { held } = makeHarness();
    held.stageFor("sess-B", textBlocks("first"));
    const send = vi.fn(async () => {});
    const flushing = held.flushBackground("sess-B", send, { pcSendsToo: true });
    held.stageFor("sess-B", textBlocks("second"));
    await vi.waitFor(() => expect(added).toBeTypeOf("function"));
    added({ id: 41, updated_at: "t" });
    await flushing;
    expect(send).toHaveBeenCalledWith(textBlocks("first"));
    await vi.waitFor(() => expect(addHeldMessage).toHaveBeenCalledTimes(3));
    expect(addHeldMessage).toHaveBeenLastCalledWith("sess-B", textBlocks("second"));
    expect(held.hasItemsFor("sess-B")).toBe(true);
  });

  it("keeps touching the PC's copy while a held row is being edited", async () => {
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, state } = makeHarness();
    held.stage(textBlocks("half"));
    await held.sync.addsSettled();
    await vi.waitFor(() => expect(held.itemsForActive()[0].id).toBe(41));
    vi.useFakeTimers();
    state.busy = false;
    held.render.isEditingRow = () => true;
    held.onCompletion("sess-A", false);
    await vi.advanceTimersByTimeAsync(2_700);
    expect(updateHeldMessage).toHaveBeenCalledWith("sess-A", 41, textBlocks("half"));
  });

  it("sends once when a second sweep lands while the PC is being asked", async () => {
    let answer;
    const { send, flush } = await sleptThrough(() => new Promise((r) => { answer = r; }));
    const first = flush();
    const second = flush();
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    answer({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    await Promise.all([first, second]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("HeldMessages - a message only the page holds survives a reload", () => {
  beforeEach(() => {
    const stored = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, String(v)),
      removeItem: (k) => stored.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** A fresh controller from storage, reconciled against a PC that holds nothing. */
  async function afterReload(attach, sessionId) {
    const reloaded = new HeldMessages();
    reloaded.attach({ ...attach, sessionId });
    await reloaded.reconcile(sessionId);
    return reloaded.itemsForActive().map((i) => i.blocks);
  }

  it.each(["typing", "Send now"])("keeps what a background flush claimed and left for %s", async (why) => {
    let answer;
    addHeldMessage.mockResolvedValue({ id: 41, updated_at: "t" });
    clearHeldMessages
      .mockImplementationOnce(() => new Promise((r) => { answer = r; }))
      .mockResolvedValue({ updated_at: "t", removed_ids: [], injected_ids: [41] });
    const { held, attach, interrupt, state } = makeHarness();
    // The turn outlives the interrupt, so a Send now is still waiting at the reload.
    interrupt.mockImplementation(async () => {});
    held.stageFor("sess-B", textBlocks("not yet"));
    await held.sync.addsSettled();
    const flushing = held.flushBackground("sess-B", vi.fn(), { pcSendsToo: true });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    // A real read answers a round trip after the claim, never between its microtasks.
    getSessionDrafts.mockImplementation(() => new Promise((r) => setTimeout(r, 20, { held: [] })));
    held.attach({ ...attach, sessionId: "sess-B", isComposing: () => why === "typing" });
    const run =why === "Send now" ? held.sendNow() : null;
    answer({ updated_at: "t", removed_ids: [41], injected_ids: [] });
    await flushing;
    // Drops the old page's deferred-send timer.
    held.attach(attach);

    expect(await afterReload(attach, "sess-B")).toEqual([textBlocks("not yet")]);
    state.busy = false;
    await run;
  });

  it("keeps a message whose add never reached the PC", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    addHeldMessage.mockRejectedValue(new Error("offline"));
    const { held, attach } = makeHarness();
    held.stage(textBlocks("offline"));
    await held.sync.addsSettled();

    expect(await afterReload(attach, "sess-A")).toEqual([textBlocks("offline")]);
  });

  it("drops a message the PC took back and has sent since", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    addHeldMessage.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ id: 41, updated_at: "t" });
    const { held, attach } = makeHarness();
    held.stage(textBlocks("sent by the PC"));
    await held.sync.addsSettled();
    held.repushHeld("sess-A", () => true);
    await held.sync.addsSettled();

    expect(await afterReload(attach, "sess-A")).toEqual([]);
  });
});

describe("HeldMessages - reconcile on attach", () => {
  it("replaces the local held set with the daemon's copy on attach", async () => {
    getSessionDrafts.mockResolvedValue({
      composer: null,
      auq: null,
      held: [{ id: 55, blocks: textBlocks("from another surface"), updated_at: "t" }],
      held_updated_at: "t",
    });
    const { held } = makeHarness();
    expect(held.hasItemsForActive()).toBe(false); // nothing locally yet

    await vi.waitFor(() => expect(held.hasItemsForActive()).toBe(true));
    expect(held.itemsForActive()).toEqual([{ id: 55, blocks: textBlocks("from another surface") }]);
  });

  it("degrades to the existing local set when get_session_drafts fails", async () => {
    getSessionDrafts.mockRejectedValue(new Error("command not found"));
    const { held } = makeHarness();
    held.stage(textBlocks("local only"));
    await new Promise((r) => setTimeout(r, 10));
    expect(held.hasItemsForActive()).toBe(true);
  });
});

describe("HeldMessages - sendNow's trailing reconcile", () => {
  it("logs a failed wait for the re-pushed adds instead of leaving an unhandled rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { held } = makeHarness();
    held.sync.addsSettled = () => Promise.reject(new Error("adds wait broke"));

    await held.sendNow();
    await new Promise((r) => setTimeout(r, 10));

    expect(warn).toHaveBeenCalledWith("[held] post-restage reconcile failed:", expect.any(Error));
    warn.mockRestore();
  });
});
