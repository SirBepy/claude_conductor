// @vitest-environment jsdom
// asserts: src/views/sessions/private-ask.ts, src/views/sessions/question-ask.ts, src/views/sessions/permission-modal/question-ui-templates.ts

// A question card's Ask is switched off (src/views/sessions/private-ask.ts): the card
// draws no Ask button, and an ask event nothing listens for is never taken, so a card
// never hides for nothing. The thread surface it used to open went with the dashboard's
// Answers card; the code stays for the ask chat's return as a regular subchat. This file
// never sets the override, so it sees the app's real default.

import { describe, it, expect } from "vitest";

const { askAboutQuestion, questionAsk, QUESTION_ASK_EVENT } = await import("../src/views/sessions/question-ask.ts");
const { privateAskEnabled } = await import("../src/views/sessions/private-ask.ts");
const { questionZonesHtml } = await import("../src/views/sessions/permission-modal/question-ui-templates.ts");

const QUESTION = {
  question: "Keys sit next to Shortcut's today. Where should the Trello API key live?",
  options: [
    { label: "Key modal", description: "In ~/.claude/.env." },
    { label: "Project settings" },
  ],
};

describe("questionAsk", () => {
  it("titles the ask with the final question and gives it the whole question and its options", () => {
    const a = questionAsk(QUESTION, "q-7", 1);
    expect(a.title).toBe("Where should the Trello API key live?");
    expect(a.about).toBe(`${QUESTION.question}\n\n- **Key modal**: In ~/.claude/.env.\n- **Project settings**`);
    expect(a.card).toBe("q-7#1");
    expect(questionAsk(QUESTION).card, "no prompt id: the words stand for the card").toBe(a.about);
  });
});

describe("a question card's Ask is off", () => {
  it("is off by default", () => {
    expect(privateAskEnabled()).toBe(false);
  });

  it("draws no Ask button, and a stray ask event is not taken", () => {
    expect(questionZonesHtml(QUESTION)).not.toContain('data-act="ask-inline"');
    expect(askAboutQuestion(QUESTION, "q-1"), "nothing takes it, so the card never hides").toBe(false);
    const ev = new CustomEvent(QUESTION_ASK_EVENT, { detail: { card: "q-1#0", title: "t", about: "a" }, cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});
