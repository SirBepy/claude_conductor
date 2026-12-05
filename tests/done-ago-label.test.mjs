// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/test-progress-card.ts

// Joe, 2026-11-19: an age reads "20 min ago", "1 hr ago", "1 d ago", not a clock or a date. The words
// are whole units, rounded down, so a label changes only when a unit completes.

import { describe, it, expect } from "vitest";

const { agoLabel } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { fillRunAges } = await import("../src/views/sessions/chat-dashboard/test-progress-card.ts");

const NOW = 1_800_000_000_000;
const S = 1000;
const MIN = 60 * S;
const HR = 60 * MIN;
const DAY = 24 * HR;
const ago = (ms) => agoLabel(NOW - ms, NOW);

describe("agoLabel buckets", () => {
  it("is 'just now' up to 59 s, then whole minutes", () => {
    expect(ago(0)).toBe("just now");
    expect(ago(59 * S)).toBe("just now");
    expect(ago(60 * S)).toBe("1 min ago");
    expect(ago(20 * MIN)).toBe("20 min ago");
    expect(ago(59 * MIN)).toBe("59 min ago");
    expect(ago(59 * MIN + 59 * S)).toBe("59 min ago");
  });

  it("moves to hours at 60 min and to days at 24 h", () => {
    expect(ago(60 * MIN)).toBe("1 hr ago");
    expect(ago(5 * HR)).toBe("5 hr ago");
    expect(ago(23 * HR)).toBe("23 hr ago");
    expect(ago(23 * HR + 59 * MIN)).toBe("23 hr ago");
    expect(ago(24 * HR)).toBe("1 d ago");
    expect(ago(3 * DAY)).toBe("3 d ago");
    expect(ago(29 * DAY)).toBe("29 d ago");
  });

  it("moves to months at 30 d", () => {
    expect(ago(30 * DAY)).toBe("1 mo ago");
    expect(ago(65 * DAY)).toBe("2 mo ago");
  });

  it("reads a time in the future (clock skew) as 'just now'", () => {
    expect(agoLabel(NOW + 5 * MIN, NOW)).toBe("just now");
  });
});

describe("a finished test run's age", () => {
  it("is rewritten in place as time passes", () => {
    const root = document.createElement("div");
    root.innerHTML = `<em class="tp-at" data-ms="0">just now</em><em class="tp-at"></em>`;
    fillRunAges(root, 5 * 60_000);
    expect([...root.querySelectorAll(".tp-at")].map((el) => el.textContent)).toEqual(["5 min ago", ""]);
  });

  it("leaves a node whose label did not change untouched", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<em class="tp-at" data-ms="0"></em>`;
    fillRunAges(root, 5 * 3_600_000);
    const seen = [];
    const obs = new MutationObserver((m) => seen.push(...m));
    obs.observe(root, { subtree: true, childList: true, characterData: true });
    fillRunAges(root, 5 * 3_600_000 + 10 * 60_000);
    await Promise.resolve();
    obs.disconnect();
    expect(seen).toEqual([]);
  });
});
