// @vitest-environment jsdom
// asserts: src/views/sessions/more-sheet/sheet-shell.ts
// The sheet's spring: a tap that turns it round mid-motion carries the speed it already had, and
// a released finger sets the speed itself.

import { describe, it, expect, vi, beforeEach } from "vitest";

let now = 0;
let queued = [];
globalThis.requestAnimationFrame = (cb) => { queued.push(cb); return queued.length; };
globalThis.cancelAnimationFrame = () => { queued = []; };
vi.spyOn(performance, "now").mockImplementation(() => now);
window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });

const { createSheetShell } = await import("../src/views/sessions/more-sheet/sheet-shell.ts");

/** One animation frame, 16ms on. */
function frame() {
  now += 16;
  const run = queued;
  queued = [];
  run.forEach((cb) => cb(now));
}
const at = (shell) => Number(shell.root.style.getPropertyValue("--msheet-at"));

beforeEach(() => {
  now = 1000;
  queued = [];
  document.body.innerHTML = "";
});

describe("the sheet's spring", () => {
  it("keeps its speed when a tap shuts it mid-opening", () => {
    const turnedBy = (velocity) => {
      document.body.innerHTML = "";
      queued = [];
      const shell = createSheetShell({ label: "Chat", onShutting() {}, holdsBackdrop: () => false });
      shell.follow(0.4);
      shell.settle(true, 4);
      frame();
      frame();
      expect(at(shell)).toBeGreaterThan(0.4);
      shell.settle(false, velocity);
      frame();
      return at(shell);
    };
    // The tap carries no velocity: the panel turns from the speed it had, not from a dead stop.
    expect(turnedBy(undefined)).toBeGreaterThan(turnedBy(0));
  });

  it("starts from the finger's own velocity when one is given", () => {
    const shell = createSheetShell({ label: "Chat", onShutting() {}, holdsBackdrop: () => false });
    shell.follow(0.5);
    shell.settle(false, -6);
    frame();
    expect(at(shell)).toBeLessThan(0.5);
  });
});
