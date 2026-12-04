// @vitest-environment jsdom
// The phone's latest-message card redraws often while a chat streams; only a
// change Joe can see may end the height animation that is running.
import { describe, expect, it, vi } from "vitest";
import { PhoneStrip } from "../src/views/sessions/chat-dashboard/phone-strip";

const strip = { messages: [{ content: [{ type: "text", text: "do it" }], ts: 1_764_800_000 }] };
const ui = (stripExpanded) => ({ stripPick: null, stripExpanded, earlierOpen: false });

describe("phone strip height animation", () => {
  it("survives an unchanged redraw and ends on the next real change", () => {
    const el = document.createElement("div");
    const phone = new PhoneStrip(el);
    const draw = (open) => phone.draw(strip, ui(open), "two-line", () => {});
    draw(false);

    const msg = el.querySelector(".cdash-strip-msg");
    Object.defineProperty(msg, "offsetHeight", { get: () => (msg.classList.contains("open") ? 120 : 50) });
    const runs = [];
    msg.animate = vi.fn(() => {
      const run = { cancel: vi.fn() };
      runs.push(run);
      return run;
    });
    // A CSS transition on the same node (the press highlight) is not the card's to end.
    const transition = { cancel: vi.fn() };
    msg.getAnimations = () => [transition, ...runs];

    draw(true);
    expect(runs).toHaveLength(1);
    draw(true);
    expect(runs[0].cancel).not.toHaveBeenCalled();
    draw(false);
    expect(runs[0].cancel).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(2);
    expect(transition.cancel).not.toHaveBeenCalled();
  });

  it("measures the new height with the history icon already in the row", () => {
    const el = document.createElement("div");
    const phone = new PhoneStrip(el);
    phone.draw(strip, ui(false), "one-line", () => {});

    const msg = el.querySelector(".cdash-strip-msg");
    const hist = el.querySelector(".cdash-strip-hist");
    Object.defineProperty(msg, "offsetHeight", { get: () => (hist.hidden ? 50 : 70) });
    msg.animate = vi.fn(() => ({ cancel: vi.fn() }));
    const next = { content: [{ type: "text", text: "and then push it" }], ts: 1_764_800_060 };

    phone.draw({ messages: [...strip.messages, next] }, ui(false), "one-line", () => {});
    expect(msg.animate.mock.calls[0]?.[0].map((f) => f.height)).toEqual(["50px", "70px"]);
  });
});
