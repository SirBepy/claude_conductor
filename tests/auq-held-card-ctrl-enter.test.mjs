// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/question-ui.ts
//
// A card held back while Joe types is only its bar. Ctrl+Enter is a composer
// shortcut too, so pressing it while the bar is up must not answer the question
// (it would send "(No answer provided)"); once the card is open it submits as before.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn().mockResolvedValue([]) }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));

const { renderQuestionUI } = await import("../src/views/sessions/permission-modal/question-ui.ts");
const qs = await import("../src/views/sessions/permission-modal/question-state.ts");

function open(startMinimized) {
  const opts = {
    id: "held-1",
    questions: [{ question: "Pick one?", header: "Choice", options: [{ label: "A" }, { label: "B" }] }],
    cancelLabel: "Skip",
    submitLabel: "Submit",
    submitIcon: "ph-check",
    startMinimized,
    onCancel: vi.fn(),
    onSubmit: vi.fn(),
  };
  renderQuestionUI(opts);
  return opts;
}

function ctrlEnter() {
  const ev = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
  document.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  document.body.innerHTML = "";
  qs.setActiveCard(null);
  window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
});

describe("Ctrl+Enter with a question card held as its bar", () => {
  it("draws the bar, not the card, and leaves the question unanswered", () => {
    const opts = open(true);
    expect(document.querySelector(".prompt-collapsed")).toBeTruthy();
    expect(document.querySelector(".prompt-card")).toBeNull();
    const ev = ctrlEnter();
    expect(opts.onSubmit).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
  });

  it("submits once the card is open", () => {
    const opts = open(true);
    qs.expandActiveCard({ id: "held-1" });
    expect(document.querySelector(".prompt-card")).toBeTruthy();
    // A key never sends an empty card, so answer it first.
    document.querySelector('input[data-label="A"]').click();
    ctrlEnter();
    expect(opts.onSubmit).toHaveBeenCalledTimes(1);
  });
});
