// @vitest-environment jsdom
// asserts: src/views/sessions/model-effort-popover.ts, src/views/sessions/statusbar-chips.ts, src/views/sessions/session-statusbar.ts
// Desktop's model and effort live in one statusline chip; clicking it opens both
// sliders at once, and a pick keeps the popover open.

import { describe, it, expect, vi, beforeEach } from "vitest";

const calls = [];
let failing = false;
vi.mock("../src/shared/ipc.ts", () => ({
  invoke: vi.fn(async (cmd, args) => {
    calls.push([cmd, args]);
    if (failing && cmd.startsWith("set_session_")) throw new Error("no");
    return null;
  }),
}));
vi.mock("../src/shared/transport.ts", () => ({ isRemote: () => false }));
vi.mock("../src/shared/mobile-viewport.ts", () => ({
  MOBILE_MQ: "(max-width: 768px)",
  isMobileViewport: () => false,
  onMobileViewportChange: () => () => {},
}));

const { SessionStatusbar } = await import("../src/views/sessions/session-statusbar.ts");
const { EFFORTS } = await import("../src/shared/effort-presets.ts");

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

let bar;
function mount(opts = {}) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  bar = new SessionStatusbar(el, null, [["git"]], { sessionId: "s1", sessionModel: "claude-opus-5-5", effort: "high", ...opts });
  return el;
}
const chip = () => document.querySelector(".sb-model-effort-btn");
const popover = () => document.querySelector(".sb-model-effort-popover");
const section = (kind) => popover().querySelector(`[data-me="${kind}"]`);

beforeEach(() => {
  bar?.destroy();
  bar = undefined;
  calls.length = 0;
  failing = false;
  document.body.innerHTML = "";
});

describe("the model and effort chip", () => {
  it("names both, and a long unranked model id is printed whole", async () => {
    mount({ sessionModel: "some-vendor/very-long-model-name-2026" });
    await flush();
    expect(chip().textContent).toContain("some-vendor/very-long-model-name-2026");
    expect(chip().textContent).toContain("high");
  });

  it("opens both sliders on a click and closes on the next", async () => {
    mount();
    await flush();
    chip().click();
    expect(section("model").querySelector("input[type=range]")).not.toBeNull();
    expect(section("effort").querySelector("input[type=range]")).not.toBeNull();
    chip().click();
    expect(popover()).toBeNull();
  });

  it("opens from the keyboard", async () => {
    mount();
    await flush();
    chip().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(popover()).not.toBeNull();
  });

  it("commits a slider pick, repaints the chip and stays open", async () => {
    mount();
    await flush();
    chip().click();
    const slider = section("effort").querySelector("input[type=range]");
    slider.value = String(EFFORTS.indexOf("low"));
    slider.dispatchEvent(new Event("change"));
    await flush();
    expect(calls).toContainEqual(["set_session_effort", { sessionId: "s1", effort: "low" }]);
    expect(chip().textContent).toContain("low");
    expect(section("effort").querySelector(".sb-me-value").textContent).toBe("low");
  });

  it("puts the slider back when the commit fails", async () => {
    failing = true;
    mount();
    await flush();
    chip().click();
    const slider = section("effort").querySelector("input[type=range]");
    slider.value = String(EFFORTS.indexOf("low"));
    slider.dispatchEvent(new Event("change"));
    await flush();
    expect(slider.value).toBe(String(EFFORTS.indexOf("high")));
    expect(section("effort").querySelector(".sb-me-value").textContent).toBe("high");
  });

  it("shows a read-only chat's effort without a slider", async () => {
    mount({ readOnly: true });
    await flush();
    chip().click();
    expect(section("effort").textContent).toContain("high");
    expect(section("effort").querySelector("input[type=range]")).toBeNull();
    expect(section("model").querySelector("input[type=range]")).not.toBeNull();
  });
});
