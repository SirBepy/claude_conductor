// @vitest-environment jsdom

// A single-question prompt card (hasSummary false, totalPanels 1) has nothing to
// page through, so it draws no number and no progress line: a lone mark read as
// an unexplained glyph. Same pattern as auq-degraded-badge-render.test.mjs
// (real renderQuestionUI, no mock).

import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn().mockResolvedValue([]) }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));

const { renderQuestionUI } = await import("../src/views/sessions/permission-modal/question-ui.ts");

function baseOpts(overrides = {}) {
  return {
    questions: [{ question: "Pick one?", header: "Choice", options: [{ label: "A" }, { label: "B" }] }],
    titleText: "Question",
    cancelLabel: "Skip",
    submitLabel: "Submit",
    submitIcon: "ph-check",
    onCancel: vi.fn(),
    onSubmit: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  document.body.innerHTML = "";
  invokeMock.mockClear();
});

describe("single-question prompt card header", () => {
  it("draws no number and no progress line when there is only one panel to show", () => {
    renderQuestionUI(baseOpts());
    expect(document.querySelector(".prompt-num")).toBeNull();
    expect(document.querySelector(".prompt-seg")).toBeNull();
  });

  it("draws both once there is a second question", () => {
    renderQuestionUI(baseOpts({
      questions: [
        { question: "Pick one?", header: "Choice", options: [{ label: "A" }, { label: "B" }] },
        { question: "Pick two?", header: "Choice 2", options: [{ label: "C" }, { label: "D" }] },
      ],
    }));
    expect(document.querySelectorAll(".prompt-seg")).toHaveLength(2);
    expect(document.querySelector(".prompt-num").textContent).toBe("1/2");
  });
});
