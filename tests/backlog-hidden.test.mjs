// @vitest-environment jsdom
// The Backlog is switched off (shared/backlog-switch.ts): no way into the panel
// is drawn. The specs that cover the panel itself turn the switch on.
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/shared/transport", async (orig) => ({ ...(await orig()), isRemote: () => true }));

import { backlogSwitch } from "../src/shared/backlog-switch";
import { availablePanels } from "../src/views/sessions/pane-windows/panels";
import { AiTodosChip } from "../src/views/sessions/ai-todos-chip";
import { markTodoRefs } from "../src/shared/chat/markdown-highlight";

const chip = () => {
  const c = new AiTodosChip();
  c.loaded = true;
  c.count = 3;
  return c.renderChip("/proj", () => "");
};

describe("the Backlog is hidden", () => {
  it("is switched off", () => {
    expect(backlogSwitch.shown).toBe(false);
  });

  it("offers no Backlog panel, and keeps the others in their order", () => {
    expect(availablePanels(true)).toEqual(["todos", "drafts", "preview"]);
    expect(availablePanels(false)).toEqual(["todos", "drafts"]);
  });

  it("draws no todos chip on the phone and links no todo id in chat", () => {
    expect(chip()).toBe("");
    expect(markTodoRefs("Picking up pc-1407 next")).toBe("Picking up pc-1407 next");
  });

  it("comes back with the one switch", () => {
    backlogSwitch.shown = true;
    try {
      expect(availablePanels(true)).toContain("backlog");
      expect(chip()).toContain("sb-ai-todos-btn");
      expect(markTodoRefs("pc-1407")).toContain("todo-ref");
    } finally {
      backlogSwitch.shown = false;
    }
  });
});
