// @vitest-environment jsdom
//
// A question's fullscreen preview carries the card's own written-answer box
// (Joe, 2026-12-07): the one box, moved there, so text and attachments are the
// same in both places and its keys do what they do on the card.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
};
window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });

const { renderQuestionUI } = await import("../src/views/sessions/permission-modal/question-ui.ts");
const { dismissQuestionCard } = await import("../src/views/sessions/permission-modal/question-state.ts");
const { ComposerStrayInput } = await import("../src/shared/chat/composer-stray-input.ts");

const pic = (label) => `<div>${label}</div>`;
const optionQuestion = (name, extra = {}) => ({
  question: `${name}?`, header: name,
  options: ["A", "B"].map((label) => ({ label, preview: pic(label) })),
  ...extra,
});
const pictureQuestion = (name) => ({
  question: `${name}?`, header: name, preview: pic(name), options: [{ label: "Good" }, { label: "Change" }],
});

// A card is only registered, and so torn down between tests, when it has an id.
let cardId = 0;

function open(questions, extra = {}) {
  const opts = {
    id: `card-${++cardId}`, questions, cancelLabel: "Skip", submitLabel: "Submit", submitIcon: "ph-check",
    supportsExtras: true, onCancel: vi.fn(), onSubmit: vi.fn(), ...extra,
  };
  renderQuestionUI(opts);
  return opts;
}

const overlay = () => document.querySelector(".auq-fs");
const previewBox = () => document.querySelector(".auq-fs .prompt-q__other-input");
const cardBox = () => document.querySelector("#prompt-card-host .prompt-q__other-input");
const fsLabel = () => document.querySelector(".auq-fs__label").textContent;
const openOption = () => document.querySelector(".prompt-panel.is-active .prompt-opt__expand").click();
const openPicture = (qi) => document.querySelector(`.prompt-qpic[data-qpic="${qi}"]`).click();
const closePreview = () => document.querySelector('.auq-fs [data-fs="close"]').click();

function type(box, value) {
  box.focus();
  box.value = value;
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

function press(target, key, init = {}) {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd) => (cmd === "paste_attachment" ? "C:/tmp/note.txt" : []));
  document.body.innerHTML = "";
});

afterEach(() => {
  dismissQuestionCard();
});

describe("AUQ preview answer box", () => {
  it("an option's preview holds the card's one box, and the text is the same in both", () => {
    const opts = open([optionQuestion("Layout")]);
    type(cardBox(), "started on the card");
    openOption();
    expect(previewBox().value).toBe("started on the card");
    expect(document.querySelectorAll(".prompt-q__other-input")).toHaveLength(1);

    type(previewBox(), "finished in the preview");
    closePreview();
    expect(cardBox().value).toBe("finished in the preview");
    expect(document.querySelectorAll(".prompt-q__other-input")).toHaveLength(1);
    expect(opts.onSubmit).not.toHaveBeenCalled();
  });

  it("a question's own preview answers that question, and the text survives paging", () => {
    const opts = open([optionQuestion("Layout"), pictureQuestion("Empty")]);
    document.querySelector('.prompt-dot[data-dot="1"]').click();
    openPicture(1);
    type(previewBox(), "make it smaller");
    closePreview();
    document.querySelector('.prompt-dot[data-dot="0"]').click();
    expect(cardBox().value).toBe("");
    document.querySelector('.prompt-dot[data-dot="1"]').click();
    expect(cardBox().value).toBe("make it smaller");

    document.querySelector('.prompt-dot[data-dot="2"]').click();
    document.querySelector(".prompt-card__answer-bar .composer-send").click();
    expect(opts.onSubmit.mock.calls[0][0]["Empty?"]).toBe("make it smaller");
  });

  it("a file attached in the preview shows on the card too", async () => {
    open([optionQuestion("Layout")], { sessionId: "s1" });
    openOption();
    const input = document.querySelector(".auq-fs .composer-file-input");
    Object.defineProperty(input, "files", { value: [new File(["hi"], "note.txt", { type: "text/plain" })] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(".auq-fs .prompt-attachments .attachment")).not.toBeNull());

    closePreview();
    expect(document.querySelectorAll("#prompt-card-host .prompt-attachments .attachment")).toHaveLength(1);
  });

  it("keys typed in the box edit it: nothing is picked, paged or closed", () => {
    const opts = open([optionQuestion("Layout")]);
    openOption();
    const box = previewBox();
    box.focus();
    press(box, "ArrowRight");
    expect(fsLabel()).toBe("A");
    press(box, "Enter");
    press(box, "Enter", { ctrlKey: true });
    expect(opts.onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector(".prompt-opt > input:checked")).toBeNull();

    press(box, "Escape");
    expect(overlay()).not.toBeNull();
    expect(document.activeElement).not.toBe(box);
    press(document.body, "Escape");
    expect(overlay()).toBeNull();
  });

  it("Enter with text sends a lone question, as on the card", () => {
    const opts = open([optionQuestion("Layout")]);
    openOption();
    type(previewBox(), "neither");
    press(previewBox(), "Enter");
    expect(opts.onSubmit.mock.calls[0][0]["Layout?"]).toBe("neither");
    expect(overlay()).toBeNull();
  });

  it("Ctrl+Enter from the box sends a lone question", () => {
    const opts = open([optionQuestion("Layout")]);
    openOption();
    type(previewBox(), "neither");
    press(previewBox(), "Enter", { ctrlKey: true });
    expect(opts.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("the box's Next carries the preview to the next question and keeps the keyboard", () => {
    open([optionQuestion("First"), optionQuestion("Second")]);
    openOption();
    type(previewBox(), "one");
    press(previewBox(), "Enter");
    expect(document.querySelector(".auq-fs__qtext").textContent).toBe("Second");
    expect(previewBox().value).toBe("");
    expect(document.activeElement).toBe(previewBox());

    press(previewBox(), "ArrowLeft", { altKey: true });
    expect(document.querySelector(".auq-fs__qtext").textContent).toBe("First");
    expect(previewBox().value).toBe("one");
  });

  it("a box rebuilt under the keyboard puts the caret after the saved text", () => {
    open([optionQuestion("First"), optionQuestion("Second")]);
    openOption();
    type(previewBox(), "one");
    press(previewBox(), "Enter");
    press(previewBox(), "ArrowLeft", { altKey: true });
    expect(document.activeElement).toBe(previewBox());
    expect(previewBox().selectionStart).toBe(3);
    expect(previewBox().selectionEnd).toBe(3);
  });

  it("leaving the reply picture keeps the keyboard off the card hidden under the preview", () => {
    open([pictureQuestion("First")], { reply: { text: "Here it is", preview: pic("reply") } });
    openPicture(-1);
    press(document.activeElement, "Enter", { ctrlKey: true });
    expect(document.querySelector(".auq-fs__qtext").textContent).toBe("First");
    expect(document.querySelector("#prompt-card-host").contains(document.activeElement)).toBe(false);
  });

  it("Next onto a question with nothing to preview drops back to the card's box", () => {
    open([pictureQuestion("First"), { question: "Plain?", header: "Plain", options: [{ label: "X" }] }]);
    openPicture(0);
    type(previewBox(), "fine");
    document.querySelector(".auq-fs .composer-send").click();
    expect(overlay()).toBeNull();
    expect(cardBox()).not.toBeNull();
    expect(document.querySelector(".prompt-panel.is-active").dataset.panel).toBe("1");
  });

  it("a multi-select preview moves on by the box's Send, with no second Next button", () => {
    open([optionQuestion("First", { multiSelect: true }), optionQuestion("Second")]);
    openOption();
    expect(document.querySelector('.auq-fs [data-fs="advance"]').hidden).toBe(true);
    const send = () => document.querySelector(".auq-fs .composer-send");
    expect(send().disabled).toBe(true);
    type(previewBox(), "both, merged");
    send().click();
    expect(document.querySelector(".auq-fs__qtext").textContent).toBe("Second");
  });

  it("a card with no box keeps its Next button on a multi-select", () => {
    open([optionQuestion("First", { multiSelect: true }), optionQuestion("Second")], { daemonCard: true });
    openOption();
    const next = document.querySelector('.auq-fs [data-fs="advance"]');
    expect(next.hidden).toBe(false);
    expect(next.disabled).toBe(true);
    document.querySelector('.auq-fs [data-fs-tick="0"]').click();
    expect(next.disabled).toBe(false);
  });

  it("a focused tick stays in the preview when a shortcut turns the question", () => {
    open([optionQuestion("First"), optionQuestion("Second")]);
    openOption();
    press(document.activeElement, "ArrowRight", { altKey: true });
    expect(document.querySelector(".auq-fs__qtext").textContent).toBe("Second");
    expect(document.activeElement).toBe(document.querySelector('.auq-fs [data-fs-tick="0"]'));
  });

  it("each thumbnail's tick picks its own option, and arrows carry a focused tick along", () => {
    open([optionQuestion("Layout", { multiSelect: true })]);
    openOption();
    const tick = (i) => document.querySelector(`.auq-fs [data-fs-tick="${i}"]`);
    expect(document.activeElement).toBe(tick(0));
    press(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(tick(1));
    tick(1).click();
    expect(tick(1).getAttribute("aria-pressed")).toBe("true");
    expect(tick(0).getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector('.prompt-opt > input[data-label="B"]').checked).toBe(true);
  });

  it("a draft from another device leaves the box being typed in alone", async () => {
    let land;
    open([optionQuestion("First"), optionQuestion("Second")], {
      lateDraft: () => new Promise((r) => { land = r; }),
    });
    openOption();
    type(previewBox(), "still typing");
    const box = previewBox();
    land({ freeText: new Map([[0, "stale"]]), selections: new Map(), activeTab: 1, additionalMessage: "" });
    await Promise.resolve();
    await Promise.resolve();
    expect(previewBox()).toBe(box);
    expect(box.value).toBe("still typing");
    expect(document.querySelector(".auq-fs__qtext").textContent).toBe("First");
  });

  it("a letter typed with a preview button focused lands in the preview's box, not the chat's", () => {
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    const relay = new ComposerStrayInput({ getTextarea: () => composer, isDisabled: () => false, handlePaste: () => {} });
    relay.mount();
    open([optionQuestion("Layout")]);
    openOption();
    document.querySelector('.auq-fs [data-fs-tick="0"]').focus();
    press(document.activeElement, "x");
    expect(previewBox().value).toBe("x");
    expect(composer.value).toBe("");
    relay.destroy();
  });
});
