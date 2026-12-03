// @vitest-environment jsdom
// A queued message can go out before the running reply's last lines reach the page: on the phone
// the busy flag clears on another stream than the chat's, so after a link drop the held message is
// sent while the reply's final line is still being replayed. Seen on a real phone 2026-12-03 (pc-1888):
// the reply was drawn a second time below the new message.

import { describe, it, expect, beforeEach } from "vitest";
import { JSDOM } from "jsdom";
import { userEvent, streamingEvent, finalEvent } from "./helpers/chat-events.mjs";

if (!globalThis.window) globalThis.window = {};

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { flushRender } = await import("../src/shared/chat/chat-dom-renderer.ts");

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IntersectionObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
  };
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.window.__TAURI__ = undefined;
});

const usageEvent = () => ({
  type: "turn_usage",
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  total_cost_usd: 0,
  duration_ms: 1,
  has_thinking: false,
  model: null,
  awaiting: null,
});

function render(events) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  for (const ev of events) r.handleEvent(ev, { silent: true });
  flushRender(r);
  return { r, container };
}

const rows = (r) => r.messages.map((m) => `${m.kind}:${m.content?.[0]?.text ?? m.text}`);

describe("a message sent before the running reply's last lines arrive", () => {
  it("keeps one copy of the reply when its final line lands after the message", () => {
    const { r, container } = render([
      userEvent("go"),
      streamingEvent("one two"),
      userEvent("next"),
      finalEvent("one two"),
      usageEvent(),
      streamingEvent("sure"),
      finalEvent("sure"),
    ]);
    expect(rows(r)).toEqual(["user:go", "assistant:one two", "user:next", "assistant:sure"]);
    expect(container.textContent.split("one two")).toHaveLength(2);
  });

  it("grows the reply above the message while the rest of it is still arriving", () => {
    const { r, container } = render([
      userEvent("go"),
      streamingEvent("one"),
      userEvent("next"),
      streamingEvent("one two"),
      finalEvent("one two three"),
    ]);
    expect(rows(r)).toEqual(["user:go", "assistant:one two three", "user:next"]);
    expect(r.messages[1].streaming).toBe(false);
    expect(container.textContent).toContain("one two three");
  });

  it("draws a different reply below the message", () => {
    const { r } = render([userEvent("go"), streamingEvent("one"), userEvent("next"), streamingEvent("sure")]);
    expect(rows(r)).toEqual(["user:go", "assistant:one", "user:next", "assistant:sure"]);
  });

  it("stops waiting for the reply once its turn has ended", () => {
    const { r } = render([
      userEvent("go"),
      streamingEvent("I"),
      userEvent("next"),
      usageEvent(),
      streamingEvent("I will look"),
    ]);
    expect(rows(r)).toEqual(["user:go", "assistant:I", "user:next", "assistant:I will look"]);
  });
});
