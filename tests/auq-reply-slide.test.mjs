// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/question-ui.ts
//
// A question card that carries the chat's reply opens on it, as a slide of its own in front of
// question 1 (Joe, 2026-12-07). The slide is read, not answered: no answer box, its button only
// turns the page, and the answers sent are the same as without it.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn().mockResolvedValue([]) }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));

const { renderQuestionUI } = await import("../src/views/sessions/permission-modal/question-ui.ts");

const REPLY = { text: "## What happened\n\nThe merge **failed** on one file.", preview: "<p>diff picture</p>" };
const ONE = [{ question: "Retry it?", options: [{ label: "Yes" }, { label: "No" }] }];
const TWO = [...ONE, { question: "Tell the others?", options: [{ label: "Tell" }, { label: "Keep quiet" }] }];

function open(extra = {}) {
  const opts = {
    id: "p1",
    questions: ONE,
    cancelLabel: "Skip",
    submitLabel: "Submit",
    submitIcon: "ph-check",
    onCancel: vi.fn(),
    onSubmit: vi.fn(),
    ...extra,
  };
  renderQuestionUI(opts);
  return opts;
}

const $ = (sel) => document.querySelector(sel);
const primary = () => $('.prompt-card__footer [data-act="primary"]');
const activePanel = () => $(".prompt-panel.is-active")?.dataset.panel;
const box = () => $(".prompt-card__answer-bar textarea");
const prev = () => $('.prompt-pager [data-nav="-1"]');
const pickFromList = (tab) => { $(".prompt-num").click(); $(`.prompt-menu__row[data-go="${tab}"]`).click(); };
const ctrlEnter = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));

beforeEach(() => {
  document.body.innerHTML = "";
  // Reduced motion, so a minimize lands at once instead of after its exit animation.
  window.matchMedia = (q) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} });
});

describe("a question card with a reply", () => {
  it("opens on the reply, drawn as markdown with its picture", () => {
    open({ reply: REPLY });
    expect(activePanel()).toBe("-1");
    expect($(".prompt-panel--reply h2").textContent).toBe("What happened");
    expect($(".prompt-panel--reply strong").textContent).toBe("failed");
    expect($(".prompt-panel--reply .prompt-qpic__frame").getAttribute("srcdoc")).toContain("diff picture");
    // The question is the next panel, not squeezed under the reply.
    expect($(".prompt-panel--reply .prompt-q__opts")).toBeNull();
  });

  it("has Next and no answer box, and pages on to question 1", () => {
    const opts = open({ reply: REPLY });
    expect(box()).toBeNull();
    expect(primary().textContent.trim()).toBe("Next");
    expect(primary().disabled).toBe(false);
    expect(prev().disabled).toBe(true);
    primary().click();
    expect(activePanel()).toBe("0");
    expect(box()).not.toBeNull();
    expect(primary().textContent.trim()).toBe("Submit");
    expect(prev().disabled).toBe(false);
    expect(opts.onSubmit).not.toHaveBeenCalled();
    // The keyboard lands on the question, not on a button that just went away.
    expect(document.activeElement?.dataset.label).toBe("Yes");
  });

  it("never submits from the reply with Ctrl+Enter, even with one question", () => {
    const opts = open({ reply: REPLY });
    ctrlEnter();
    expect(opts.onSubmit).not.toHaveBeenCalled();
    expect(activePanel()).toBe("0");
  });

  it("sends the same answers as a card without it", () => {
    const opts = open({ reply: REPLY, questions: TWO });
    primary().click();
    $('.prompt-panel[data-panel="0"] input[data-label="Yes"]').click();
    $('.prompt-panel[data-panel="1"] input[data-label="Tell"]').click();
    pickFromList(2);
    primary().click();
    expect(opts.onSubmit.mock.calls[0][0]).toEqual({ "Retry it?": "Yes", "Tell the others?": "Tell" });
  });

  it("gives the reply its own step in the pager", () => {
    open({ reply: REPLY });
    expect($(".prompt-num").textContent).toBe("0/1");
    expect($(".prompt-who__type").textContent).toBe("Reply");
    $(".prompt-num").click();
    const rows = [...document.querySelectorAll(".prompt-menu__row")];
    expect(rows.map((r) => r.dataset.go)).toEqual(["-1", "0"]);
    expect(rows[0].classList.contains("is-current")).toBe(true);
  });

  it("collapses to a bar that names the reply and counts it as step 0", () => {
    open({ reply: REPLY });
    $('.prompt-card [data-act="minimize"]').click();
    expect($(".prompt-collapsed__q").textContent).toBe("What happened");
    expect($(".prompt-collapsed__step").textContent).toBe("0/1");
  });

  it("reopens where the draft left it", () => {
    open({ reply: REPLY, initialDraft: { promptId: "p1", freeText: new Map(), selections: new Map(), activeTab: 0, additionalMessage: "", attachments: [] } });
    expect(activePanel()).toBe("0");
  });

  it("without a reply the card is the one it was", () => {
    open();
    expect($(".prompt-panel--reply")).toBeNull();
    expect(activePanel()).toBe("0");
    expect($(".prompt-num")).toBeNull();
    expect(primary().textContent.trim()).toBe("Submit");
  });
});
