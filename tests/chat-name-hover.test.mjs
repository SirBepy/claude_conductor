// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/from-hover.ts, src/views/sessions/chat-dashboard/sub-hover.ts

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/shared/ipc", () => ({ invoke: vi.fn(async () => null) }));
// jsdom has no Tauri, so it would read as the phone, which gets no hover card.
vi.mock("../src/shared/transport", async (actual) => ({ ...(await actual()), isRemote: () => false }));

const { state } = await import("../src/views/sessions/state.ts");
const { wireChatNameHover } = await import("../src/views/sessions/permission-modal/from-hover.ts");
const { hideSubHover } = await import("../src/views/sessions/chat-dashboard/sub-hover.ts");
const { fromChipHtml } = await import("../src/views/sessions/permission-modal/question-ui-templates.ts");

const draw = (host) => {
  host.innerHTML = `<div class="prompt-card__header">${fromChipHtml({ id: "sub-a", name: "Header" })}</div>`;
  wireChatNameHover(host);
  return host.querySelector(".prompt-from__name");
};
const hover = (el) => el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
const card = () => document.querySelector(".sx-hover-card");
const shown = () => !!card() && card().style.display !== "none";

describe("the chat card behind a card header's name", () => {
  let host;
  beforeEach(() => {
    vi.useFakeTimers();
    state.sessions = [
      { session_id: "main", name: "CV redesign" },
      { session_id: "sub-a", name: "Header", subchat_of: "main", model: "claude-sonnet-4-5", effort: "high", busy: true },
    ];
    host = document.createElement("div");
    document.body.appendChild(host);
  });
  afterEach(() => {
    hideSubHover();
    host.remove();
    vi.useRealTimers();
  });

  it("opens after the hover delay and follows the name through a redraw", () => {
    hover(draw(host));
    vi.advanceTimersByTime(400);
    expect(shown()).toBe(true);
    hover(draw(host));
    vi.advanceTimersByTime(1100);
    expect(shown()).toBe(true);
  });

  it("survives a redraw during the delay, and never opens for a card dismissed during it", () => {
    hover(draw(host));
    draw(host);
    vi.advanceTimersByTime(400);
    expect(shown()).toBe(true);

    hideSubHover();
    hover(draw(host));
    host.remove();
    vi.advanceTimersByTime(400);
    expect(shown()).toBe(false);
  });
});
