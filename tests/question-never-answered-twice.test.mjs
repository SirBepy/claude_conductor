// @vitest-environment jsdom
// Phone: a card can be older than the PC's state (shown from storage, or before the
// check on it came back). An answer to a question the PC no longer holds is never sent
// on, and one for a restored question the PC could not be asked about is not queued.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { LinkError } from "../src/shared/link-error.ts";
import { PromptClosedError } from "../src/shared/prompt-closed-error.ts";
import { fakeCacheStorage } from "./helpers/fake-cache-storage.mjs";

const { invokeMock, rendered, toasts } = vi.hoisted(() => ({ invokeMock: vi.fn(), rendered: [], toasts: [] }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));
vi.mock("../src/shared/toast.ts", () => ({ showToast: (message) => toasts.push(message) }));
vi.mock("../src/shared/transport.ts", async (importOriginal) => ({
  ...(await importOriginal()),
  isRemote: () => true,
  getTransport: () => ({ call: () => Promise.resolve([]), listen: () => Promise.resolve(() => {}) }),
}));
vi.mock("../src/views/sessions/permission-modal/question-ui.ts", async (importOriginal) => ({
  ...(await importOriginal()),
  renderQuestionUI: (opts) => rendered.push(opts),
  confirmQuestionRendered: () => {},
}));

const { showQuestionCard, setSelectedSessionId } = await import("../src/views/sessions/permission-modal/index.ts");
const { clearPendingPrompt } = await import("../src/views/sessions/permission-modal/gating.ts");
const { keepQuestion, loadKeptQuestions } = await import("../src/views/sessions/permission-modal/question-store.ts");
const { state } = await import("../src/views/sessions/state.ts");

const SESSION = "s1";
let seq = 0;
const freshId = () => `toolu_${++seq}`;
const payload = (id, extra = {}) => ({ id, session_id: SESSION, questions: [{ question: "Build it?", options: [{ label: "Yes" }] }], ...extra });
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const sent = () => invokeMock.mock.calls.filter((c) => c[0] === "send_message");
const answers = () => invokeMock.mock.calls.filter((c) => c[0] === "respond_question");

/** The PC's reply to `respond_question`; every other command succeeds. */
function pcAnswers(reply) {
  invokeMock.mockImplementation((cmd) => (cmd === "respond_question" ? reply() : Promise.resolve(undefined)));
}

async function restoredFromStorage(id) {
  await keepQuestion(payload(id));
  await loadKeptQuestions();
}

async function submit(card) {
  await card.onSubmit({ "Build it?": "Yes" }, { additionalMessage: "", attachments: [] });
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("caches", fakeCacheStorage());
  localStorage.clear();
  document.body.innerHTML = "";
  rendered.length = 0;
  toasts.length = 0;
  invokeMock.mockReset();
  clearPendingPrompt(SESSION);
  state.sessions = [{ session_id: SESSION }];
  state.selectedId = SESSION;
  state.pendingNewSession = null;
  state.renderer = null;
  state.heldMessages = null;
  setSelectedSessionId(SESSION);
});

describe("answering from a card the PC may have moved past", () => {
  it("asks the PC to refuse an answer to a question it no longer holds", async () => {
    pcAnswers(() => Promise.resolve(false));
    await showQuestionCard(payload(freshId()));

    await submit(rendered[0]);

    expect(answers()[0][1].requireOpen).toBe(true);
  });

  it("sends nothing on, and says so, when the question was already closed", async () => {
    pcAnswers(() => Promise.reject(new PromptClosedError()));
    await showQuestionCard(payload(freshId()));

    await submit(rendered[0]);

    expect(sent()).toEqual([]);
    expect(toasts.join(" ")).toContain("already closed");
  });

  it("does not tell a sub about a Skip of a question that was already closed", async () => {
    pcAnswers(() => Promise.reject(new PromptClosedError()));
    await showQuestionCard(payload(freshId(), { session_id: SESSION, display_session_id: "main" }));
    state.selectedId = "main";
    setSelectedSessionId("main");
    await showQuestionCard(payload(freshId(), { display_session_id: "main" }));

    await rendered.at(-1).onCancel();
    await settle();

    expect(sent()).toEqual([]);
  });

  it("queues nothing for a restored question the PC could not be asked about, and shows it again", async () => {
    const id = freshId();
    await restoredFromStorage(id);
    pcAnswers(() => Promise.reject(new LinkError("tunnel down")));
    await showQuestionCard(payload(id));

    await submit(rendered[0]);

    expect(sent()).toEqual([]);
    expect(rendered).toHaveLength(2);
    expect(rendered[1].id).toBe(id);
    expect((await loadKeptQuestions()).map((q) => q.payload.id)).toEqual([id]);
  });

  it("still sends the answer on for a card that was live when the link dropped", async () => {
    pcAnswers(() => Promise.reject(new LinkError("tunnel down")));
    await showQuestionCard(payload(freshId()));

    await submit(rendered[0]);

    expect(sent()).toHaveLength(1);
  });

  it("answers a card rebuilt from the transcript, which the PC need not hold", async () => {
    pcAnswers(() => Promise.resolve(false));
    await showQuestionCard(payload(freshId(), { from_transcript: true }));

    await submit(rendered[0]);

    expect(answers()[0][1].requireOpen).toBe(false);
    expect(sent()).toHaveLength(1);
  });

  it("keeps an answered question off the phone before the PC's next snapshot", async () => {
    const id = freshId();
    await keepQuestion(payload(id));
    pcAnswers(() => Promise.resolve(true));
    await showQuestionCard(payload(id));

    await submit(rendered[0]);

    expect(await loadKeptQuestions()).toEqual([]);
  });
});
