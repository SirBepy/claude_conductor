// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

const calls = [];
vi.mock("../src/shared/ipc", () => ({
  invoke: vi.fn(async (cmd, args) => { calls.push([cmd, args]); }),
}));

const { cardModel, applyWhenDoneState } = await import("../src/shared/when-done-cards");

const base = {
  action: "shutdown", phase: "watching", countdown_remaining_secs: null, waiting_on: [],
  gave_up_reason: null, snoozed_until_unix_ms: 2_000, nightly: true, rehearsal: false,
  restored: false, strict: true, forced: false, off_by_unix_ms: 9_000,
};

describe("when-done cards", () => {
  it("reminds before a nightly run and names the cutoff by its mode", () => {
    expect(cardModel(base, 1_000).cutoff).toMatch(/^Off by .*, no matter what$/);
    expect(cardModel({ ...base, strict: false }, 1_000).cutoff).toMatch(/^Gives up at .* if chats are still busy$/);
  });

  it("shows no reminder for a manual run or once the start has passed", () => {
    expect(cardModel({ ...base, nightly: false }, 1_000)).toBeNull();
    expect(cardModel(base, 3_000)).toBeNull();
  });

  it("stops offering postpone at a strict cutoff", () => {
    expect(cardModel({ ...base, snoozed_until_unix_ms: 9_000 }, 1_000).canPostpone).toBe(false);
    const counting = { ...base, phase: "countingDown", countdown_remaining_secs: 20, forced: true };
    expect(cardModel(counting).canPostpone).toBe(false);
  });

  it("brings the countdown card back after an earlier one was closed", () => {
    document.body.innerHTML = `<div id="toastStack"></div>`;
    const counting = { ...base, nightly: false, phase: "countingDown", countdown_remaining_secs: 24 };
    applyWhenDoneState(counting);
    document.querySelector(".wd-card .toast-close").click();
    applyWhenDoneState({ ...counting, phase: "watching", countdown_remaining_secs: null });
    document.body.innerHTML = `<div id="toastStack"></div>`;
    applyWhenDoneState(counting);
    expect(document.querySelector(".wd-card")).not.toBeNull();
    applyWhenDoneState({ ...counting, action: null, phase: "disarmed" });
    document.body.innerHTML = "";
  });

  it("patches one countdown card in place and wires both buttons", () => {
    document.body.innerHTML = `<div id="toastStack"></div>`;
    const counting = { ...base, phase: "countingDown", countdown_remaining_secs: 24 };
    applyWhenDoneState(counting);
    const card = document.querySelector(".wd-card");
    applyWhenDoneState({ ...counting, countdown_remaining_secs: 23 });
    expect(document.querySelector(".wd-card")).toBe(card);
    expect(card.querySelector(".wd-card-secs").textContent).toBe("23s");
    card.querySelector('[data-wd="postpone"]').click();
    card.querySelector('[data-wd="cancel"]').click();
    expect(calls).toEqual([["snooze_when_done", { minutes: 30 }], ["cancel_when_done", undefined]]);
  });
});
