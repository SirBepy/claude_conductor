// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/chat-questions-model.ts, src/shared/chat/dashboard/sent-corrections.ts, src/views/sessions/question-correct.ts, src/views/sessions/permission-modal/question-submit.ts, src/views/sessions/permission-modal/question-state.ts, src/views/sessions/permission-modal/index.ts, src/views/sessions/chat-dashboard/chat-card.ts, src/views/sessions/chat-dashboard/chat-card-html.ts

// The Questions view's data, and correcting an answered card: the card opens again filled with what
// was answered, and what Joe changes goes to the asking chat as a new message. The stored answer is
// never edited.

import { describe, it, expect, beforeEach, vi } from "vitest";

const sent = vi.fn(async () => {});
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => sent(...a) }));
/** What the daemon lists as pending: nothing, so any prompt id the window "knows" counts as resolved. */
vi.mock("../src/shared/transport.ts", async (original) => ({ ...(await original()), getTransport: () => ({ call: async () => [], listen: async () => () => {} }) }));

const { questionSlides, parseAnswer, noteBeside } = await import("../src/shared/chat/dashboard/chat-questions-model.ts");
const { noteCorrection, withCorrections } = await import("../src/shared/chat/dashboard/sent-corrections.ts");
const { draftFromAnswers, buildCorrection, openCorrectionCard } = await import("../src/views/sessions/question-correct.ts");
const gating = await import("../src/views/sessions/permission-modal/gating.ts");
const cards = await import("../src/views/sessions/permission-modal/question-state.ts");
const modal = await import("../src/views/sessions/permission-modal/index.ts");
const { ChatCard } = await import("../src/views/sessions/chat-dashboard/chat-card.ts");
const { LIGHTBOX_OVERLAY_CLASS } = await import("../src/shared/chat/lightbox.ts");

const asked = (over = {}) => ({ card_id: "k1", question: "Which tabs?", header: "Tabs", options: ["Two", "Three", "Four"], answer: "Two", note: null, state: "answered", asked_at_ms: 100, ...over });

describe("a stored answer", () => {
  const options = ["Two", "Three", "Four"];

  it("is read back as the options picked, the notes beside them and Joe's own words", () => {
    expect(parseAnswer("Two", options)).toMatchObject({ picks: ["Two"], own: "" });
    expect(parseAnswer("Two, Three", options).picks).toEqual(["Two", "Three"]);
    const noted = parseAnswer("Two (note: keep it small)", options);
    expect(noted.picks).toEqual(["Two"]);
    expect(noteBeside("Two (note: keep it small)", "Two")).toBe("keep it small");
    expect(parseAnswer("none of those, one tab", options)).toMatchObject({ picks: [] });
    expect(parseAnswer("none of those, one tab", options).own).toContain("one tab");
  });

  it("is read back from a ranking with its unmarked list and what was typed after it", () => {
    expect(parseAnswer("1. Three, 2. Two, Unmarked: Four", options)).toMatchObject({ picks: ["Three", "Two"], own: "" });
    expect(parseAnswer("1. Three, Unmarked: Two, Four, keep it flat", options)).toMatchObject({ picks: ["Three"], own: "keep it flat" });
    expect(parseAnswer("Unmarked: Two, Three, Four", options)).toMatchObject({ picks: [], own: "" });
  });
});

describe("the question slides", () => {
  it("put one card per slide, the waiting ones first, then the newest", () => {
    const slides = questionSlides([
      asked({ card_id: "old", asked_at_ms: 1 }),
      asked({ card_id: "new", asked_at_ms: 300 }),
      asked({ card_id: "new", question: "And colours?", asked_at_ms: 300 }),
      asked({ card_id: "wait", answer: null, state: "open", asked_at_ms: 2 }),
    ]);
    expect(slides.map((s) => [s.cardId, s.waiting, s.questions.length])).toEqual([["wait", true, 1], ["new", false, 2], ["old", false, 1]]);
  });
});

describe("correcting an answered card", () => {
  const slide = () => questionSlides([asked(), asked({ question: "Anything else?", header: "More", options: [], answer: "ship it" })])[0];
  const questions = () => slide().questions.map((q) => ({ question: q.question, header: q.header, options: (q.options ?? []).map((label) => ({ label })) }));

  it("opens the card filled with what was answered", () => {
    const draft = draftFromAnswers(questions(), slide().questions);
    expect(draft.selections.get(0)).toBe("Two");
    expect(draft.freeText.get(1)).toBe("ship it");
  });

  const none = { additionalMessage: "", attachments: [] };
  const textOf = (blocks) => blocks.map((b) => b.text ?? "").join("\n");

  const build = (answers, over = {}, extras = none, on = slide()) =>
    buildCorrection({ reachable: true, askerName: "builder", ...over }, on, questions(), answers, extras);
  const unchanged = { "Which tabs?": "Two", "Anything else?": "ship it" };

  it("writes only the changed answers, under a heading the added words stay above", () => {
    const c = build({ ...unchanged, "Which tabs?": "Three" }, {}, { additionalMessage: "no rush", attachments: [] });
    expect(textOf(c.blocks)).toBe("no rush\n\nCorrection to my earlier answer:\nQ: Which tabs?\nA: Three\nEnd of correction.");
    expect(c.answers).toEqual({ "Which tabs?": "Three" });
    expect(c.previous).toEqual({ "Which tabs?": "Two" });
  });

  it("names an older card whose question was asked again", () => {
    const [newer, older] = questionSlides([asked({ card_id: "k2", asked_at_ms: 200 }), asked()]);
    expect([newer.askedAgain, older.askedAgain]).toEqual([false, true]);
    const c = buildCorrection({ reachable: true, askerName: "builder" }, older, questions().slice(0, 1), { "Which tabs?": "Four" }, none);
    expect(textOf(c.blocks)).toContain("Correction to my earlier answer:\nEarlier card: k1\nQ: Which tabs?");
  });

  it("names an emptied answer as what it replaces, so its log entry can be closed", () => {
    const empty = questionSlides([asked({ answer: "(No answer provided)" })])[0];
    const c = build({ "Which tabs?": "Four" }, {}, none, empty);
    expect(c.previous["Which tabs?"]).toBe("(No answer provided)");
  });

  it("sends nothing when nothing changed, an untouched skipped question included", () => {
    expect(build(unchanged)).toBeNull();
    const skipped = questionSlides([asked({ answer: null, state: "skipped" }), asked({ question: "Anything else?", options: [], answer: "ship it" })])[0];
    expect(build({ "Which tabs?": "(No answer provided)", "Anything else?": "ship it" }, {}, none, skipped)).toBeNull();
  });

  it("says an emptied answer is empty rather than leaving it out", () => {
    const c = build({ ...unchanged, "Which tabs?": [] });
    expect(c.answers).toEqual({ "Which tabs?": "(No answer provided)" });
  });

  it("sends added words alone without claiming a correction", () => {
    const c = build(unchanged, {}, { additionalMessage: "thanks", attachments: [] });
    expect(textOf(c.blocks)).toBe("> Re: Which tabs?\n\nthanks");
    expect(c.answers).toEqual({});
  });

  it("names the asking chat when the message goes through the main chat, under another heading", () => {
    const text = textOf(build({ ...unchanged, "Which tabs?": "Four" }, { reachable: false }).blocks);
    expect(text).toContain("builder");
    expect(text).toContain("Four");
    expect(text).not.toContain("Correction to my earlier answer:");
  });
});

describe("a correction that went out", () => {
  it("shows in the list until the read says the same", () => {
    const stale = asked({ card_id: "ov", state: "skipped", answer: null });
    noteCorrection("s9", "ov", { "Which tabs?": "Four" });
    expect(withCorrections("s9", [stale])[0]).toMatchObject({ answer: "Four", state: "answered", corrected: true });
    expect(withCorrections("other", [stale])[0]).toBe(stale);
    expect(withCorrections("s9", [asked({ card_id: "ov", answer: "Four" })])[0].corrected).toBe(true);
    // Caught up: a later word from the transcript is no longer laid over.
    expect(withCorrections("s9", [asked({ card_id: "ov", answer: "Three" })])[0].answer).toBe("Three");
  });

  it("keeps old answers that name no card apart by when they were asked", () => {
    const slides = questionSlides([asked({ card_id: "", asked_at_ms: 5 }), asked({ card_id: "", asked_at_ms: 5, question: "B?" }), asked({ card_id: "", asked_at_ms: 6 })]);
    expect(slides.map((s) => [s.key, s.questions.length])).toEqual([["t6", 1], ["t5", 2]]);
  });
});

describe("the correction card among the real ones", () => {
  const slide = () => questionSlides([asked()])[0];
  const target = { askerId: "s1", askerName: "builder", windowId: "s1", reachable: true, cwd: "." };
  const settle = () => new Promise((done) => setTimeout(done, 20));
  const pick = (label) => [...document.querySelectorAll("#prompt-card-host label, #prompt-card-host button")].find((el) => el.textContent.trim().startsWith(label)).click();
  const submit = () => {
    const primary = document.querySelector('.prompt-card__footer [data-act="primary"]');
    if (!primary) throw new Error(`no primary button: ${document.body.innerHTML.slice(0, 3000)}`);
    primary.click();
  };
  const open = async (on = slide()) => {
    await openCorrectionCard(target, on);
    expect(cards.isCorrectionOnScreen()).toBe(true);
  };
  /** Commands the card's own box reads on mount answer with empty lists, and the project has no
   *  ticket tracker. */
  const daemon = (send) => sent.mockImplementation(async (cmd, args) => (cmd === "load_dashboard_digest" ? { events: [] } : cmd === "send_message" ? send(args) : cmd === "get_ticket_tracker" ? null : []));

  beforeEach(() => {
    cards.dismissQuestionCard();
    document.body.innerHTML = "";
    gating.setSelectedSessionId("s1");
    daemon(async () => {});
  });

  it("stays up through a reconcile, being no prompt of the daemon's", async () => {
    await open();
    await modal.reconcileKnownPrompts();
    expect(cards.isCorrectionOnScreen()).toBe(true);
  });

  it("keeps what was typed apart from the prompts' slots when the chat is left", async () => {
    await open(questionSlides([asked({ card_id: "leave" })])[0]);
    pick("Three");
    expect(cards.snapshotActiveCardDraftIn("s1")).toBeNull();
    cards.dismissQuestionCard();
    expect(cards.keptCorrectionDraft("correct:s1:leave").selections.get(0)).toBe("Three");
  });

  it("makes a permission wait even when its chat's slot is already taken", async () => {
    await open(questionSlides([asked({ card_id: "perm" })])[0]);
    const question = { id: "q-held", session_id: "s1", input: { questions: [{ question: "Real?" }] } };
    gating.storePendingPrompt("s1", { kind: "question", payload: question });
    modal.handlePermissionRequested({ id: "p1", session_id: "s1", tool_name: "Bash", input: { command: "ls" } });
    await settle();
    expect(cards.isCorrectionOnScreen()).toBe(true);
    expect(gating.peekPendingPrompt("s1").payload.id).toBe("p1");
    expect(modal.queuedQuestionsFor("s1").map((q) => q.id)).toContain("q-held");
    gating.clearPendingPromptById("p1");
  });

  it("comes back with what was written when the send fails", async () => {
    daemon(async () => { throw new Error("pipe gone"); });
    await open(questionSlides([asked({ card_id: "fail" })])[0]);
    pick("Four");
    const typed = document.querySelector("#prompt-card-host textarea");
    typed.value = "one more thing";
    typed.dispatchEvent(new Event("input", { bubbles: true }));
    const before = cards.keptCorrectionDraft("correct:s1:fail");
    submit();
    await settle();
    expect(cards.isCorrectionOnScreen()).toBe(true);
    const kept = cards.keptCorrectionDraft("correct:s1:fail");
    expect(kept.selections.get(0)).toBe("Four");
    expect([...kept.freeText.values(), kept.additionalMessage]).toContain("one more thing");
    expect(kept.freeText).toEqual(before.freeText);
  });

  it("logs the correction with what it replaced once the message is through", async () => {
    await open(questionSlides([asked({ card_id: "ok" })])[0]);
    pick("Four");
    submit();
    await settle();
    const logged = sent.mock.calls.filter(([cmd]) => cmd === "correct_card_answer").at(-1)[1];
    expect(logged).toMatchObject({ askerId: "s1", answers: { "Which tabs?": "Four" }, previous: { "Which tabs?": "Two" } });
    expect(cards.keptCorrectionDraft("correct:s1:ok")).toBeUndefined();
    expect(withCorrections("s1", [asked({ card_id: "ok" })])[0].answer).toBe("Four");
  });
});

describe("the chat card's reads", () => {
  const mount = () => {
    document.body.innerHTML = `<div id="card"><div class="pf-hd"></div><div class="pf-in"></div><div class="pf-foot"></div></div>`;
    return document.getElementById("card");
  };
  const card = () => new ChatCard({ cwd: () => ".", instance: () => undefined, previews: () => [], openChat() {}, answer() {}, correct() {} });

  it("says a plan could not be read instead of claiming there is none", async () => {
    sent.mockImplementation(async () => { throw new Error("offline"); });
    const c = card();
    const root = mount();
    c.show(root, { id: "d1", name: "builder", kind: "build", state: "done", why: "", steps: null, item: { progress: "" }, gone: false });
    await new Promise((done) => setTimeout(done, 20));
    expect(root.querySelector(".pf-in").textContent).toBe("Could not read the plan.");
    c.dispose();
  });

  it("opens a picture from the clicked slide even when its bytes left the cache", () => {
    document.body.innerHTML = "";
    const button = document.createElement("button");
    button.dataset.image = "evicted";
    button.innerHTML = `<img src="data:image/png;base64,AAAA">`;
    card().act("pf-image", button);
    expect(document.querySelector(`.${LIGHTBOX_OVERLAY_CLASS}`)).not.toBeNull();
  });
});
