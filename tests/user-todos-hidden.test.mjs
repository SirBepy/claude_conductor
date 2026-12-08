// @vitest-environment jsdom
// Joe's own todos are switched off (shared/user-todos-switch.ts): no panel,
// tile or card for them, and the project's todos carry the "Todos" name. The
// specs that cover his panel turn the switch on.
import { describe, it, expect, vi } from "vitest";
import { render } from "lit-html";

vi.mock("../src/shared/transport", async (orig) => ({ ...(await orig()), isRemote: () => true }));

import { userTodosSwitch } from "../src/shared/user-todos-switch";
import { availablePanels, PANEL_META } from "../src/views/sessions/pane-windows/panels";
import { yourTodos } from "../src/views/sessions/project-dashboard/dash-sections";
import { AiTodosChip } from "../src/views/sessions/ai-todos-chip";
import { markTodoRefs } from "../src/shared/chat/markdown-highlight";

const card = () => {
  const host = document.createElement("div");
  render(
    yourTodos({
      snap: { hidden_builtins: [], your_todos: [{ id: "a", text: "wake the Mac", project_id: "p" }], target: { kind: "project", repos: [] } },
      pages: new Map(), doneTodos: new Set(), act: {},
    }),
    host,
  );
  return host.textContent;
};

describe("Joe's own todos are hidden", () => {
  it("is switched off", () => {
    expect(userTodosSwitch.shown).toBe(false);
  });

  it("offers the project's todos as \"Todos\" and no panel of his own", () => {
    expect(availablePanels(true)).toEqual(["drafts", "backlog", "preview"]);
    expect(availablePanels(false)).toEqual(["drafts", "backlog"]);
    expect(PANEL_META.backlog.label).toBe("Todos");
  });

  it("draws no dashboard card for his own list", () => {
    expect(card()).toBe("");
  });

  it("keeps the project's todos chip and todo id links", () => {
    const c = new AiTodosChip();
    c.loaded = true;
    c.count = 3;
    expect(c.renderChip("/proj", () => "")).toContain("sb-ai-todos-btn");
    expect(markTodoRefs("pc-1407")).toContain("todo-ref");
  });

  it("comes back with the one switch", () => {
    userTodosSwitch.shown = true;
    try {
      expect(availablePanels(true)).toEqual(["todos", "drafts", "backlog", "preview"]);
      expect(PANEL_META.backlog.label).toBe("Backlog");
      expect(card()).toContain("wake the Mac");
    } finally {
      userTodosSwitch.shown = false;
    }
  });
});
