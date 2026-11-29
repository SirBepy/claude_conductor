// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/index.ts
// asserts: src/views/sessions/permission-modal/question-state.ts

// A permission prompt answered on another surface (the phone) leaves the daemon's
// pending set; the desktop learns that from the pending-prompt poll as a
// non-durable `prompt-resolved`. The Allow/Deny card has no draft to protect, so
// that resolve takes it off screen: before, only the question card was torn down
// and the permission card stayed until a refresh.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.fn().mockImplementation((cmd) =>
  Promise.resolve(cmd === "list_slash_commands" ? [] : undefined)
);
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));
vi.mock("../src/shared/chat/session-draft-sync.ts", () => ({
  getSessionDrafts: vi.fn().mockResolvedValue({ composer: null, auq: null, held: [], held_updated_at: null }),
  setAuqDraft: vi.fn().mockResolvedValue({ updated_at: "t" }),
  clearAuqDraft: vi.fn().mockResolvedValue({ cleared: true }),
}));

const { showPermissionCard } = await import("../src/views/sessions/permission-modal/permission-card.ts");
const { handlePromptResolved } = await import("../src/views/sessions/permission-modal/index.ts");
const { dismissQuestionCard } = await import("../src/views/sessions/permission-modal/question-state.ts");

const perm = (id) => ({ id, tool_name: "Bash", input: { command: "echo hi" }, session_id: "s-perm" });
const cardUp = () => document.querySelector('[data-act="allow"]') !== null;

beforeEach(() => {
  dismissQuestionCard();
  document.body.innerHTML = "";
  localStorage.clear();
  invokeMock.mockClear();
  vi.useFakeTimers();
});

afterEach(() => vi.useRealTimers());

describe("a permission prompt resolved elsewhere", () => {
  it("takes its Allow/Deny card off screen on a non-durable resolve of its id", () => {
    showPermissionCard(perm("perm-1"));
    expect(cardUp()).toBe(true);

    handlePromptResolved("perm-1", false);

    expect(cardUp()).toBe(false);
    expect(document.getElementById("prompt-card-host")).toBeNull();
  });

  it("lets go of its Escape key, so a later Escape denies nothing", () => {
    showPermissionCard(perm("perm-2"));
    handlePromptResolved("perm-2", false);

    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(invokeMock).not.toHaveBeenCalledWith("respond_permission", expect.anything());
  });

  it("leaves the card up when the resolve names another prompt", () => {
    showPermissionCard(perm("perm-3"));

    handlePromptResolved("some-other-prompt", false);

    expect(cardUp()).toBe(true);
  });

  it("does nothing a second time once the card has already been answered here", () => {
    showPermissionCard(perm("perm-4"));
    document.querySelector('[data-act="deny"]').click();
    expect(cardUp()).toBe(false);

    handlePromptResolved("perm-4", false);

    expect(cardUp()).toBe(false);
  });
});
