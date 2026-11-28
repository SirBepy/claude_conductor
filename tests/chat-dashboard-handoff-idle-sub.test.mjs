// asserts: src/shared/chat/dashboard/answers-model.ts
// A handed-off question whose sub is paused, at its usage limit or stopped must say so,
// not spin on "Checking..." for good.
import { describe, it, expect } from "vitest";
import { handoffNow, isLivePending } from "../src/shared/chat/dashboard/answers-model.ts";

const ask = { spawnId: "a", subName: "listener", resultSeen: true, subId: "s1", refused: null, finish: null, blocker: null };
const sub = (kind, extra = {}) => ({ id: "s1", name: "listener", kind, closing: false, progress: "", ...extra });

describe("handoffNow for a sub that is not running a turn", () => {
  it("a working sub is still Checking", () => {
    expect(handoffNow(ask, sub("working"), false).state).toBe("checking");
  });
  it("a paused sub is paused, and still waits", () => {
    const s = handoffNow(ask, sub("paused"), false);
    expect(s.state).toBe("paused");
    expect(isLivePending({ pending: s })).toBe(true);
  });
  it("a usage-limited sub says so, and still waits", () => {
    const s = handoffNow(ask, sub("limited"), false);
    expect(s.state).toBe("limited");
    expect(isLivePending({ pending: s })).toBe(true);
  });
  it("a stopped sub will not answer, so its row can be cleared", () => {
    const s = handoffNow(ask, sub("stopped"), false);
    expect(s.state).toBe("stopped");
    expect(isLivePending({ pending: s })).toBe(false);
  });
});
