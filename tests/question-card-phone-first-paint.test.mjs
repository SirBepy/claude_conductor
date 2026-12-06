// @vitest-environment jsdom

// Opening a chat with a waiting question on the phone: the card goes up from what the
// phone already holds, and the PC is asked afterwards. Neither the pending-prompt read
// nor the draft read, both a round trip on the phone's link, may hold the card back.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { link, setAuqDraft } = vi.hoisted(() => ({ link: { prompts: null, drafts: null }, setAuqDraft: vi.fn() }));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
vi.mock("../src/shared/ipc.ts", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));
vi.mock("../src/shared/chat/session-draft-sync.ts", () => ({
  getSessionDrafts: () => link.drafts.promise,
  setAuqDraft: (...a) => setAuqDraft(...a),
  clearAuqDraft: vi.fn().mockResolvedValue({ cleared: true }),
}));
vi.mock("../src/shared/transport.ts", async (importOriginal) => ({
  ...(await importOriginal()),
  isRemote: () => true,
  getTransport: () => ({
    call: (method) => (method === "list_pending_prompts" ? link.prompts.promise : Promise.resolve(undefined)),
    listen: () => Promise.resolve(() => {}),
  }),
}));

const { setSelectedSessionId } = await import("../src/views/sessions/permission-modal/index.ts");
const { replayPendingPrompt } = await import("../src/views/sessions/permission-modal/resurface.ts");
const { storePendingPrompt, clearPendingPrompt, peekPendingPrompt } =
  await import("../src/views/sessions/permission-modal/gating.ts");
const { setActiveCard, getActiveCardId, snapshotActiveCardDraft } =
  await import("../src/views/sessions/permission-modal/question-state.ts");
const { saveQuestionDraft } = await import("../src/views/sessions/permission-modal/draft-persistence.ts");
const { resetAuqSyncForTests } = await import("../src/views/sessions/permission-modal/auq-draft-sync.ts");
const { state } = await import("../src/views/sessions/state.ts");

const SESSION = "s1";
let seq = 0;
const freshId = () => `prompt-${++seq}`;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function payload(id) {
  return { id, session_id: SESSION, questions: [{ question: "Build it?", options: [{ label: "Yes" }, { label: "No" }] }] };
}

function park(id) {
  storePendingPrompt(SESSION, { kind: "question", payload: payload(id) });
}

function listed(...ids) {
  return ids.map((id) => ({ id, event: "question-requested", durable: true, payload: payload(id) }));
}

function daemonDraft(id, label, updatedAt) {
  return {
    composer: null,
    auq: { prompt_id: id, payload: { freeText: [], selections: [[0, label]], activeTab: 0 }, updated_at: updatedAt },
    held: [],
    held_updated_at: null,
  };
}

const picked = () => document.querySelector(".prompt-q__opts input:checked")?.dataset.label;
const pushDebounceOver = () => new Promise((resolve) => setTimeout(resolve, 700));

function keptOnPhone(id, label) {
  saveQuestionDraft(id, { freeText: new Map(), selections: new Map([[0, label]]), activeTab: 0 });
}

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  setActiveCard(null);
  resetAuqSyncForTests();
  clearPendingPrompt(SESSION);
  link.prompts = deferred();
  link.drafts = deferred();
  state.sessions = [{ session_id: SESSION }];
  state.selectedId = SESSION;
  state.pendingNewSession = null;
  state.renderer = null;
  setSelectedSessionId(SESSION);
  setAuqDraft.mockReset().mockResolvedValue({ updated_at: "t" });
});

describe("a parked question on the phone", () => {
  it("is on screen before the PC has answered either read", () => {
    const id = freshId();
    park(id);

    replayPendingPrompt(SESSION);

    expect(getActiveCardId()).toBe(id);
    expect(document.body.textContent).toContain("Build it?");
  });

  it("is taken down once the PC says it no longer waits for it", async () => {
    const id = freshId();
    park(id);

    replayPendingPrompt(SESSION);
    link.prompts.resolve([]);
    await flush();
    await flush();

    expect(getActiveCardId()).not.toBe(id);
    expect(peekPendingPrompt(SESSION)).toBeFalsy();
  });

  it("stays up when the PC still lists it", async () => {
    const id = freshId();
    park(id);

    replayPendingPrompt(SESSION);
    link.prompts.resolve(listed(id));
    await flush();

    expect(getActiveCardId()).toBe(id);
  });

  it("takes over the PC's draft when it lands after the card, over an older one kept on the phone", async () => {
    const id = freshId();
    keptOnPhone(id, "Yes");
    park(id);

    replayPendingPrompt(SESSION);
    expect(picked()).toBe("Yes");
    link.drafts.resolve(daemonDraft(id, "No", "2999-01-01T00:00:00.000Z"));
    await flush();

    expect(picked()).toBe("No");
  });

  it("keeps the phone's own draft when the PC's is older", async () => {
    const id = freshId();
    keptOnPhone(id, "Yes");
    park(id);

    replayPendingPrompt(SESSION);
    link.drafts.resolve(daemonDraft(id, "No", "2000-01-01T00:00:00.000Z"));
    await flush();

    expect(picked()).toBe("Yes");
  });

  // The card is up before the phone knows what was typed on the PC: opening it must
  // not send its own empty answers over that.
  it("sends the PC nothing just by being opened, however slow the PC's draft is", async () => {
    const id = freshId();
    park(id);

    replayPendingPrompt(SESSION);
    await pushDebounceOver();

    expect(setAuqDraft).not.toHaveBeenCalled();
    link.drafts.resolve(daemonDraft(id, "No", "2000-01-01T00:00:00.000Z"));
    await flush();
    expect(picked()).toBe("No");
  });

  it("sends an answer picked before the PC's draft landed, and keeps it", async () => {
    const id = freshId();
    park(id);

    replayPendingPrompt(SESSION);
    document.querySelector('.prompt-q__opts input[data-label="Yes"]').click();
    link.drafts.resolve(daemonDraft(id, "No", "2000-01-01T00:00:00.000Z"));
    await pushDebounceOver();

    expect(picked()).toBe("Yes");
    expect(setAuqDraft).toHaveBeenCalled();
  });

  it("has no draft to carry to another chat while it is untouched and still waiting", () => {
    const id = freshId();
    park(id);

    replayPendingPrompt(SESSION);

    expect(snapshotActiveCardDraft(SESSION, id)).toBeNull();
    document.querySelector('.prompt-q__opts input[data-label="Yes"]').click();
    expect(snapshotActiveCardDraft(SESSION, id)?.selections.get(0)).toBe("Yes");
  });
});
