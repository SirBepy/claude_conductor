// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/index.ts
// asserts: src/views/sessions/permission-modal/remote-prompt-poll.ts

// A question answered on one surface (the phone, the PC) must leave the other
// without a refresh. Two ways it stayed:
//  1. A question queued behind another card of its chat held no slot, so the
//     resolve found nothing to drop and the queue later promoted the dead card.
//  2. The desktop's Rust poll forgets what it announced when the daemon link
//     comes back, so a question answered while the link was down never got its
//     `prompt-resolved`; the page now reads the daemon's set on reconnect.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock, transportCall, tauriHandlers } = vi.hoisted(() => ({
  invokeMock: vi.fn(() => Promise.resolve(undefined)),
  transportCall: vi.fn(() => Promise.resolve([])),
  tauriHandlers: new Map(),
}));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));
vi.mock("../src/shared/transport.ts", () => ({
  getTransport: () => ({ call: (...a) => transportCall(...a), listen: vi.fn(() => Promise.resolve(() => {})) }),
  isRemote: () => false,
}));
const { renderCalls } = vi.hoisted(() => ({ renderCalls: [] }));
vi.mock("../src/views/sessions/permission-modal/question-ui.ts", () => ({
  extractQuestions: () => null,
  confirmQuestionRendered: () => {},
  dismissQuestionCard: () => {},
  snapshotActiveCardDraft: () => null,
  renderQuestionUI: (opts) => { renderCalls.push(opts); },
}));

window.__TAURI__ = {
  event: { listen: (name, cb) => { tauriHandlers.set(name, cb); return Promise.resolve(() => {}); } },
};

const {
  handleQuestionRequested,
  handlePromptResolved,
  installPermissionModalListener,
  pendingPromptSessionIds,
} = await import("../src/views/sessions/permission-modal/index.ts");
const { peekPendingPrompt } = await import("../src/views/sessions/permission-modal/gating.ts");

let n = 0;
const nextSid = () => `s-elsewhere-${++n}`;
const q = (sid, id, seq) => ({ id, session_id: sid, seq, questions: [{ question: `Question ${id}?` }] });
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  renderCalls.length = 0;
  transportCall.mockReset().mockResolvedValue([]);
});

describe("a question queued behind another card, answered on another surface", () => {
  it("is not promoted into the slot once the card in front resolves", () => {
    const sid = nextSid();
    handleQuestionRequested(q(sid, "front", 1));
    handleQuestionRequested(q(sid, "behind", 2));

    // Answered on the phone while it waited: the daemon dropped it, the poll said so.
    handlePromptResolved("behind", true);
    handlePromptResolved("front", true);

    expect(peekPendingPrompt(sid)).toBeNull();
    expect(pendingPromptSessionIds().has(sid)).toBe(false);
  });
});

describe("the daemon link coming back", () => {
  it("takes down a parked and a queued question the phone answered while it was down", async () => {
    installPermissionModalListener();
    const onStatus = tauriHandlers.get("daemon-status-changed");
    expect(onStatus).toBeTypeOf("function");

    const sid = nextSid();
    handleQuestionRequested(q(sid, "gone-front", 1));
    handleQuestionRequested(q(sid, "gone-behind", 2));
    handleQuestionRequested(q(sid, "still-open", 3));
    // Only the third is still open on the daemon.
    transportCall.mockResolvedValue([{ id: "still-open", event: "question-requested", payload: q(sid, "still-open", 3), durable: true }]);

    onStatus({ payload: { connected: true } });
    await flush();
    await flush();

    expect(transportCall).toHaveBeenCalledWith("list_pending_prompts");
    // The front slot passed to the one still open, and nothing dead is left behind it.
    expect(peekPendingPrompt(sid)?.payload.id).toBe("still-open");
    handlePromptResolved("still-open", true);
    expect(peekPendingPrompt(sid)).toBeNull();
  });

  it("reads nothing while the link is reported down", async () => {
    const onStatus = tauriHandlers.get("daemon-status-changed");
    const sid = nextSid();
    handleQuestionRequested(q(sid, "kept", 1));

    onStatus({ payload: { connected: false } });
    await flush();

    expect(transportCall).not.toHaveBeenCalled();
    expect(peekPendingPrompt(sid)?.payload.id).toBe("kept");
  });
});
