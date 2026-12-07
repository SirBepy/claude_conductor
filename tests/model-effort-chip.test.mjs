// @vitest-environment jsdom
// asserts: src/views/sessions/model-effort-popover.ts, src/views/sessions/statusbar-chips.ts, src/views/sessions/session-statusbar.ts
// Desktop's model and effort live in one statusline chip; clicking it opens both
// sliders at once, and a pick keeps the popover open.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";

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
let mobile = false;
vi.mock("../src/shared/mobile-viewport.ts", () => ({
  MOBILE_MQ: "(max-width: 768px)",
  isMobileViewport: () => mobile,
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
const seg = (kind, label) => [...section(kind).querySelectorAll(".sb-me-seg")].find((b) => b.textContent === label);
const active = (kind) => section(kind).querySelector(".sb-me-seg.active")?.textContent;

beforeEach(() => {
  bar?.destroy();
  bar = undefined;
  calls.length = 0;
  failing = false;
  mobile = false;
  document.body.innerHTML = "";
});

describe("the model and effort chip", () => {
  it("names both, and a long unranked model id is printed whole", async () => {
    mount({ sessionModel: "some-vendor/very-long-model-name-2026" });
    await flush();
    expect(chip().textContent).toContain("some-vendor/very-long-model-name-2026");
    expect(chip().textContent).toContain("high");
  });

  it("opens a row of buttons for each on a click and closes on the next", async () => {
    mount();
    await flush();
    chip().click();
    expect(section("model").querySelectorAll(".sb-me-seg").length).toBeGreaterThan(1);
    expect([...section("effort").querySelectorAll(".sb-me-seg")].map((b) => b.textContent)).toEqual([...EFFORTS]);
    expect(active("effort")).toBe("high");
    expect(popover().querySelector("input[type=range]")).toBeNull();
    chip().click();
    expect(popover()).toBeNull();
  });

  it("gives model and effort one button size", async () => {
    mount();
    await flush();
    chip().click();
    const css = readFileSync("src/views/sessions/session-statusbar.css", "utf8");
    // One rule styles every button; no model-only or effort-only height.
    expect(css).toMatch(/\.sb-me-seg \{[^}]*height: 36px/);
    expect(css).not.toMatch(/\[data-me="(model|effort)"\][^{]*\.sb-me-seg/);
    expect(section("model").querySelector(".sb-me-seg").className).toBe(section("effort").querySelector(".sb-me-seg").className);
  });

  it("is a popup over a dimmed screen on a phone and closes on the scrim", async () => {
    mobile = true;
    mount();
    await flush();
    // The phone has no statusline chip: its sheet's model chip is the anchor.
    const anchor = document.body.appendChild(document.createElement("button"));
    bar.toggleComboPopover(anchor);
    expect(popover().classList.contains("sb-popover--popup")).toBe(true);
    const scrim = document.querySelector(".sb-popover-scrim");
    expect(scrim).not.toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    scrim.click();
    expect(document.querySelector(".sb-model-effort-popover:not(.is-closing)")).toBeNull();
    await new Promise((r) => setTimeout(r, 350));
    expect(popover()).toBeNull();
    expect(document.querySelector(".sb-popover-scrim")).toBeNull();
  });

  it("is a popover on its chip, with no scrim, on a desktop", async () => {
    mount();
    await flush();
    chip().click();
    expect(popover().classList.contains("sb-popover--popup")).toBe(false);
    expect(document.querySelector(".sb-popover-scrim")).toBeNull();
  });

  it("opens from the keyboard", async () => {
    mount();
    await flush();
    chip().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(popover()).not.toBeNull();
  });

  it("commits a pick, repaints the chip and stays open", async () => {
    mount();
    await flush();
    chip().click();
    seg("effort", "low").click();
    await flush();
    expect(calls).toContainEqual(["set_session_effort", { sessionId: "s1", effort: "low" }]);
    expect(chip().textContent).toContain("low");
    expect(section("effort").querySelector(".sb-me-value").textContent).toBe("low");
    expect(active("effort")).toBe("low");
    expect(popover()).not.toBeNull();
  });

  it("puts the choice back when the commit fails", async () => {
    failing = true;
    mount();
    await flush();
    chip().click();
    seg("effort", "low").click();
    await flush();
    expect(active("effort")).toBe("high");
    expect(section("effort").querySelector(".sb-me-value").textContent).toBe("high");
  });

  it("a model the list does not know has no button lit, and a failed pick leaves it that way", async () => {
    failing = true;
    mount({ sessionModel: "some-vendor/very-long-model-name-2026" });
    await flush();
    chip().click();
    expect(active("model")).toBeUndefined();
    const first = section("model").querySelector(".sb-me-seg");
    // An arrow key with nothing chosen commits nothing.
    first.focus();
    section("model").querySelector(".sb-me-segs").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await flush();
    expect(calls.filter(([cmd]) => cmd === "set_session_model")).toEqual([]);
    first.click();
    await flush();
    expect(active("model")).toBeUndefined();
    expect(section("model").querySelector(".sb-me-value").textContent).toContain("some-vendor");
  });

  it("an older pick failing late does not undo the newer one", async () => {
    let failFirst = true;
    const { invoke } = await import("../src/shared/ipc.ts");
    invoke.mockImplementation(async (cmd, args) => {
      calls.push([cmd, args]);
      if (failFirst && cmd === "set_session_effort") {
        failFirst = false;
        await new Promise((r) => setTimeout(r, 30));
        throw new Error("no");
      }
      return null;
    });
    mount();
    await flush();
    chip().click();
    seg("effort", "low").click();
    seg("effort", "max").click();
    await new Promise((r) => setTimeout(r, 80));
    expect(active("effort")).toBe("max");
    expect(section("effort").querySelector(".sb-me-value").textContent).toBe("max");
  });

  it("moves the choice with the arrow keys", async () => {
    mount();
    await flush();
    chip().click();
    seg("effort", "high").focus();
    section("effort").querySelector(".sb-me-segs").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await flush();
    expect(active("effort")).toBe("xhigh");
  });

  it("shows a read-only chat's effort without buttons", async () => {
    mount({ readOnly: true });
    await flush();
    chip().click();
    expect(section("effort").textContent).toContain("high");
    expect(section("effort").querySelector(".sb-me-seg")).toBeNull();
    expect(section("model").querySelector(".sb-me-seg")).not.toBeNull();
  });
});
