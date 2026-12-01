// @vitest-environment jsdom
// asserts: src/shared/chat/chat-draft-card.ts
//
// Every mounted write_draft card used to re-read the whole draft store (up to
// 267KB) once per card per change, as a foreground read: 3,877 of about 4,600
// failed phone requests (2026-11-20..12-01) and the top cause of the "Waiting
// for your PC" strip. The cards now share one background read per chat and merge
// a burst of changes into one sweep.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("../src/shared/transport.ts", () => ({ getTransport: () => ({ listen: listenMock }) }));

const { renderDraftCardHtml, mountDraftCard, REFRESH_MERGE_MS } = await import("../src/shared/chat/chat-draft-card.ts");

function draft(id, body) {
  return {
    id,
    topic: `topic ${id}`,
    brief: "",
    receipts: [],
    variants: [{ recipient: "Bruno", handle_n: 2, current: 1, versions: [{ n: 1, body, author: "ai", note: "", created_at: "x" }] }],
    state: "needs-you",
    origin_session_id: "s1",
    origin_label: "chat",
    created_at: "x",
    updated_at: "x",
    seen_by_origin: true,
  };
}

/** The store, as list_message_drafts answers it; a test edits it between reads. */
let store;

function mountCard(id, sessionId) {
  const m = { draftAction: "add", draftTopic: `topic ${id}`, draftRecipient: "Bruno", draftBody: "snapshot", draftId: id, draftVersion: 1, text: "" };
  const el = document.createElement("div");
  el.className = "msg draft-card open";
  el.innerHTML = renderDraftCardHtml(m);
  document.body.appendChild(el);
  mountDraftCard(el, m, sessionId);
  return el;
}

const listCalls = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "list_message_drafts");

beforeEach(() => {
  document.body.innerHTML = "";
  invokeMock.mockReset();
  store = { s1: [draft("a", "one"), draft("b", "two")], s2: [draft("c", "three")] };
  invokeMock.mockImplementation(async (cmd, args) => (cmd === "list_message_drafts" ? { drafts: store[args.sessionId] ?? [] } : undefined));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("draft cards share one background read", () => {
  it("twelve cards of one chat mounted together cost one read, and it is a background read", async () => {
    const els = Array.from({ length: 12 }, (_, i) => mountCard(i % 2 ? "a" : "b", "s1"));
    await vi.waitFor(() => expect(els[11].querySelector(".dc-ver").textContent).toBe("v1"));
    expect(listCalls()).toHaveLength(1);
    expect(listCalls()[0][2]).toEqual({ background: true });
    expect(els[0].querySelector(".dc-body").textContent).toContain("two");
  });

  it("a burst of changes becomes one read per chat after the merge window, repainting every card", async () => {
    const s1 = [mountCard("a", "s1"), mountCard("b", "s1"), mountCard("a", "s1")];
    const s2 = mountCard("c", "s2");
    await vi.waitFor(() => expect(s2.querySelector(".dc-ver").textContent).toBe("v1"));
    await vi.waitFor(() => expect(listenMock).toHaveBeenCalled());
    const onChange = listenMock.mock.calls.find(([name]) => name === "message-drafts-changed")[1];
    invokeMock.mockClear();

    vi.useFakeTimers();
    store.s1 = [draft("a", "one, edited"), draft("b", "two")];
    for (let i = 0; i < 8; i++) onChange({ project_id: "p" });
    expect(listCalls(), "nothing is read inside the merge window").toHaveLength(0);
    await vi.advanceTimersByTimeAsync(REFRESH_MERGE_MS + 10);

    const reads = listCalls();
    expect(reads.map(([, args]) => args.sessionId).sort()).toEqual(["s1", "s2"]);
    expect(reads.every(([, , opts]) => opts?.background === true)).toBe(true);
    expect(s1[0].querySelector(".dc-body").textContent).toContain("edited");
    expect(s1[2].querySelector(".dc-body").textContent).toContain("edited");
    expect(s1[1].querySelector(".dc-body").textContent).toContain("two");
  });

  it("a change after a sweep arms the next one, so the cards never go stale", async () => {
    const el = mountCard("a", "s1");
    await vi.waitFor(() => expect(el.querySelector(".dc-ver").textContent).toBe("v1"));
    await vi.waitFor(() => expect(listenMock).toHaveBeenCalled());
    const onChange = listenMock.mock.calls.find(([name]) => name === "message-drafts-changed")[1];
    invokeMock.mockClear();

    vi.useFakeTimers();
    onChange({});
    await vi.advanceTimersByTimeAsync(REFRESH_MERGE_MS + 10);
    store.s1 = [draft("a", "second edit")];
    onChange({});
    await vi.advanceTimersByTimeAsync(REFRESH_MERGE_MS + 10);
    expect(listCalls()).toHaveLength(2);
    expect(el.querySelector(".dc-body").textContent).toContain("second edit");
  });

  it("an older read that answers after a newer one never paints over it", async () => {
    const el = mountCard("a", "s1");
    await vi.waitFor(() => expect(el.querySelector(".dc-ver").textContent).toBe("v1"));
    await vi.waitFor(() => expect(listenMock).toHaveBeenCalled());
    const onChange = listenMock.mock.calls.find(([name]) => name === "message-drafts-changed")[1];
    const answers = [];
    invokeMock.mockImplementation((cmd) => new Promise((resolve) => answers.push((drafts) => resolve({ drafts }))));

    vi.useFakeTimers();
    onChange({});
    await vi.advanceTimersByTimeAsync(REFRESH_MERGE_MS + 10);
    onChange({});
    await vi.advanceTimersByTimeAsync(REFRESH_MERGE_MS + 10);
    expect(answers).toHaveLength(2);
    answers[1]([draft("a", "newest")]);
    await vi.advanceTimersByTimeAsync(10);
    answers[0]([draft("a", "stale")]);
    await vi.advanceTimersByTimeAsync(10);
    expect(el.querySelector(".dc-body").textContent).toContain("newest");
  });

  it("a card whose read was overtaken is painted by the newer read, not stranded", async () => {
    const first = mountCard("a", "s1");
    await vi.waitFor(() => expect(first.querySelector(".dc-ver").textContent).toBe("v1"));
    const answers = [];
    invokeMock.mockImplementation(() => new Promise((resolve) => answers.push((drafts) => resolve({ drafts }))));
    // Two cards mount in different tasks: the second starts a newer read.
    const early = mountCard("a", "s1");
    await new Promise((r) => setTimeout(r, 5));
    const late = mountCard("a", "s1");
    expect(answers).toHaveLength(2);
    answers[1]([draft("a", "answer two")]);
    await vi.waitFor(() => expect(late.querySelector(".dc-body").textContent).toContain("answer two"));
    answers[0]([draft("a", "answer one")]);
    await new Promise((r) => setTimeout(r, 5));
    expect(early.querySelector(".dc-body").textContent, "the early card is painted by the first answer it gets").toContain("answer one");
    expect(late.querySelector(".dc-body").textContent, "a late old answer never repaints a card over a newer one").toContain("answer two");
  });

  it("a failed read leaves the cards as they were", async () => {
    const el = mountCard("a", "s1");
    await vi.waitFor(() => expect(el.querySelector(".dc-ver").textContent).toBe("v1"));
    await vi.waitFor(() => expect(listenMock).toHaveBeenCalled());
    const onChange = listenMock.mock.calls.find(([name]) => name === "message-drafts-changed")[1];
    invokeMock.mockRejectedValue(new Error("link down"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.useFakeTimers();
    onChange({});
    await vi.advanceTimersByTimeAsync(REFRESH_MERGE_MS + 10);
    expect(el.querySelector(".dc-body").textContent).toContain("one");
    expect(el.classList.contains("gone")).toBe(false);
    quiet.mockRestore();
  });
});
