// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/question-defer.ts, src/views/sessions/permission-modal/question-submit.ts, src/views/sessions/permission-modal/index.ts

// A question card that arrives while Joe is writing a message mounts as its bar
// and opens when he sends, after 10 s with no keystroke, or when he clicks it.
// Not typing: it opens at once, as before. renderQuestionUI is stubbed with a card
// that registers itself like the real one (startMinimized -> collapsed).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn((cmd) => {
    if (cmd === "get_session_drafts") {
      return Promise.resolve({ composer: null, auq: null, held: [], held_updated_at: null });
    }
    if (cmd === "respond_question") return Promise.resolve(false);
    return Promise.resolve(undefined);
  }),
}));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));
vi.mock("../src/shared/transport.ts", () => ({
  getTransport: () => ({ call: vi.fn().mockResolvedValue([]), listen: vi.fn() }),
  isRemote: () => false,
}));
vi.mock("../src/shared/chat/session-draft-sync.ts", () => ({
  getSessionDrafts: vi.fn().mockResolvedValue({ composer: null, auq: null, held: [], held_updated_at: null }),
  setAuqDraft: vi.fn().mockResolvedValue({ updated_at: "t" }),
  clearAuqDraft: vi.fn().mockResolvedValue({ cleared: true }),
}));

const { renderCalls } = vi.hoisted(() => ({ renderCalls: [] }));
import * as qs from "../src/views/sessions/permission-modal/question-state.ts";
vi.mock("../src/views/sessions/permission-modal/question-ui.ts", () => ({
  extractQuestions: (...a) => qs.extractQuestions(...a),
  formatAnswersAsMessage: (...a) => qs.formatAnswersAsMessage(...a),
  dismissQuestionCard: (...a) => qs.dismissQuestionCard(...a),
  snapshotActiveCardDraft: (...a) => qs.snapshotActiveCardDraft(...a),
  isQuestionAnswered: (...a) => qs.isQuestionAnswered(...a),
  confirmQuestionRendered: (id, sessionId) => invokeMock("confirm_question_rendered", { id, sessionId }),
  renderQuestionUI: (opts) => {
    let minimized = opts.startMinimized === true;
    const card = { opts, expand: vi.fn(() => { const was = minimized; minimized = false; return was; }) };
    renderCalls.push(card);
    qs.setActiveCard({
      id: opts.id,
      sessionId: opts.sessionId,
      displayId: opts.sessionId,
      teardown: () => {},
      getDraft: () => ({ selections: new Map(), freeText: new Map(), activeTab: 0, attachments: [], notes: new Map() }),
      expand: card.expand,
      isMinimized: () => minimized,
    });
  },
}));
vi.mock("../src/views/sessions/permission-modal/permission-card.ts", () => ({
  showPermissionCard: () => {},
  showQuestionReplay: () => {},
}));

const idx = await import("../src/views/sessions/permission-modal/index.ts");
const gating = await import("../src/views/sessions/permission-modal/gating.ts");
const { state } = await import("../src/views/sessions/state.ts");

let n = 0;
const fresh = (p) => `${p}-${++n}`;
const questions = [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }];

let snap;
let main;

async function arrive() {
  const id = fresh("card");
  idx.handleQuestionRequested({ id, session_id: main, seq: ++n, questions });
  await vi.advanceTimersByTimeAsync(0);
  return { id, card: renderCalls.at(-1) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T10:00:00Z"));
  renderCalls.length = 0;
  invokeMock.mockClear();
  qs.setActiveCard(null);
  main = fresh("main");
  state.sessions = [{ session_id: main }];
  state.selectedId = main;
  gating.setSelectedSessionId(main);
  snap = { writing: false, lastKeyAt: 0, lastClearAt: 0 };
  state.composer = { typingSnapshot: () => snap };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a question card arriving while Joe types", () => {
  it("opens at once when he is not typing", async () => {
    const { card } = await arrive();
    expect(card.opts.startMinimized).toBe(false);
    expect(card.expand).not.toHaveBeenCalled();
  });

  it("opens at once when his last keystroke is older than 10 s and the box is not focused", async () => {
    snap.lastKeyAt = Date.now() - 10_001;
    const { card } = await arrive();
    expect(card.opts.startMinimized).toBe(false);
  });

  it("opens at once when the message he was writing was just sent", async () => {
    snap.lastKeyAt = Date.now() - 2_000;
    snap.lastClearAt = Date.now() - 1_000;
    const { card } = await arrive();
    expect(card.opts.startMinimized).toBe(false);
  });

  it("mounts as its bar while a message is being written, then opens after 10 s without a keystroke", async () => {
    snap.lastKeyAt = Date.now() - 1_000;
    const { card } = await arrive();
    expect(card.opts.startMinimized).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(card.expand).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(card.expand).toHaveBeenCalledTimes(1);
  });

  it("restarts the 10 s from the latest keystroke", async () => {
    snap.writing = true;
    snap.lastKeyAt = Date.now();
    const { card } = await arrive();
    await vi.advanceTimersByTimeAsync(9_000);
    snap.lastKeyAt = Date.now();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(card.expand).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(card.expand).toHaveBeenCalledTimes(1);
  });

  it("opens the moment he sends the message", async () => {
    snap.writing = true;
    snap.lastKeyAt = Date.now();
    const { card } = await arrive();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(card.expand).not.toHaveBeenCalled();
    snap.writing = false;
    snap.lastClearAt = Date.now();
    await vi.advanceTimersByTimeAsync(500);
    expect(card.expand).toHaveBeenCalledTimes(1);
  });

  it("is not opened by the daemon announcing the same card again", async () => {
    snap.writing = true;
    snap.lastKeyAt = Date.now();
    const { id, card } = await arrive();
    idx.handleQuestionRequested({ id, session_id: main, seq: ++n, questions });
    await vi.advanceTimersByTimeAsync(0);
    expect(card.expand).not.toHaveBeenCalled();
  });

  it("stops waiting once he opens it by hand, and never touches the open card again", async () => {
    snap.writing = true;
    snap.lastKeyAt = Date.now();
    const { card } = await arrive();
    card.expand();
    card.expand.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(card.expand).not.toHaveBeenCalled();
  });

  it("leaves the typed text alone: nothing is sent, staged or cleared by holding or opening", async () => {
    snap.writing = true;
    snap.lastKeyAt = Date.now();
    const clear = vi.fn();
    state.composer = { typingSnapshot: () => snap, clearComposer: clear, sendText: vi.fn() };
    const { card } = await arrive();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(card.expand).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    expect(state.composer.sendText).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("send_message", expect.anything());
  });
});
