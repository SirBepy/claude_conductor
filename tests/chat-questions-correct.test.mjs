// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/chat-questions-model.ts, src/views/sessions/question-correct.ts, src/views/sessions/permission-modal/question-submit.ts

// The Questions view's data, and correcting an answered card: the card opens again filled with what
// was answered, and what Joe changes goes to the asking chat as a new message. The stored answer is
// never edited.

import { describe, it, expect, beforeEach, vi } from "vitest";

const sent = vi.fn(async () => {});
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => sent(...a) }));

const { questionSlides, parseAnswer, noteBeside } = await import("../src/shared/chat/dashboard/chat-questions-model.ts");
const { draftFromAnswers, correctionBlocks, openCorrectionCard } = await import("../src/views/sessions/question-correct.ts");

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

  it("is read back from a ranking with its unmarked list", () => {
    expect(parseAnswer("1. Three, 2. Two, Unmarked: Four", options).picks).toEqual(["Three", "Two"]);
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

  it("writes the corrected answers as a new message that says it is a correction", () => {
    const blocks = correctionBlocks({ reachable: true, askerName: "builder" }, slide(), questions(), { "Which tabs?": "Three", "Anything else?": "ship it" }, none);
    const text = textOf(blocks);
    expect(text.startsWith("Correction to my earlier answer:")).toBe(true);
    expect(text).toContain("Which tabs?");
    expect(text).toContain("Three");
  });

  it("sends nothing when nothing changed", () => {
    expect(correctionBlocks({ reachable: true, askerName: "builder" }, slide(), questions(), { "Which tabs?": "Two", "Anything else?": "ship it" }, none)).toBeNull();
  });

  it("names the asking chat when the message has to go through the main chat", () => {
    const text = textOf(correctionBlocks({ reachable: false, askerName: "builder" }, slide(), questions(), { "Which tabs?": "Four", "Anything else?": "ship it" }, none));
    expect(text).toContain("builder");
    expect(text).toContain("Four");
  });

  it("opens a card backed by no prompt, and a real card of the same chat waits behind it", async () => {
    document.body.innerHTML = "";
    const { setSelectedSessionId } = await import("../src/views/sessions/permission-modal/gating.ts");
    const { isCorrectionOnScreen, dismissQuestionCard } = await import("../src/views/sessions/permission-modal/question-state.ts");
    setSelectedSessionId("s1");
    // The card's text box reads its command and file lists on mount: lists, all empty.
    sent.mockImplementation(async (cmd) => (cmd === "load_dashboard_digest" ? { events: [] } : []));
    await openCorrectionCard({ askerId: "s1", askerName: "builder", windowId: "s1", reachable: true, cwd: "." }, slide());
    expect(isCorrectionOnScreen()).toBe(true);
    dismissQuestionCard();
    expect(isCorrectionOnScreen()).toBe(false);
  });
});
