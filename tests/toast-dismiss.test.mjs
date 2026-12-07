// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { showToast } from "../src/shared/toast.ts";

const stack = () => document.getElementById("toastStack");

describe("toast close button", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `<div id="toastStack" class="toast-stack"></div>`;
  });
  afterEach(() => vi.useRealTimers());

  it("removes a long-lived toast at once", () => {
    showToast("RAM is 90% full.", { ttlMs: 60_000 });
    stack().querySelector("button.toast-close").click();
    vi.advanceTimersByTime(400);
    expect(stack().children).toHaveLength(0);
  });

  it("never runs the toast's click action", () => {
    const onClick = vi.fn();
    showToast("Click to undo.", { onClick });
    stack().querySelector("button.toast-close").click();
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps the action on a click of the text", () => {
    const onClick = vi.fn();
    showToast("Click to undo.", { onClick });
    stack().querySelector(".toast-msg").click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
