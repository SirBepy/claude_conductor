// @vitest-environment jsdom

// A repeating item can be switched off without deleting it. The calendar keeps
// showing it, dimmed, from the day it would next fire; a timed pause shows as
// on again from its end; the switch only appears on repeating rows; and the
// "switch off until" choices turn into the end the daemon stores.

import { describe, it, expect, afterEach } from "vitest";
// schedule-state first: it and schedule-format import each other, and only this
// entry order evaluates MONTH_NAMES before state uses it.
import { state } from "../src/views/schedule/schedule-state";
import { pauseSwitch, pauseUntil, dotClass, targetLabel, kindIconClass } from "../src/views/schedule/schedule-format";
import { buildOccurrences, dayKeyOf } from "../src/views/schedule/schedule-recurrence";
import { renderBody } from "../src/views/schedule/schedule-render";

const NOW = new Date(2026, 11, 1, 12, 0, 0).getTime(); // Dec 1 2026, 12:00 local
const DAY = 24 * 3600 * 1000;

const item = (over = {}) => ({
  id: "i1",
  kind: { type: "main_chat", cwd: "C:/w/zng-app", model: "opus", effort: "high", account_id: null, auto_accept: false },
  prompt: "kickoff",
  fire_at: new Date(2026, 11, 1, 9, 0, 0).toISOString(), // already passed today
  recurrence: { time: "09:00", rule: { type: "daily" } },
  status: { type: "pending" },
  created_at: new Date(NOW - DAY).toISOString(),
  last_fired_at: null,
  last_result: null,
  last_session_id: null,
  guard: null,
  last_skip: null,
  ...over,
});

const rangeEnd = new Date(2026, 11, 10, 23, 59, 59);
const occsOn = (byDay, y, m, d) => byDay.get(dayKeyOf(new Date(y, m, d))) || [];

describe("paused occurrences", () => {
  it("a paused item shows from its next day on, every day dimmed as off", () => {
    const byDay = buildOccurrences([item({ paused: true })], [], rangeEnd, NOW);
    expect(occsOn(byDay, 2026, 11, 1)).toHaveLength(0); // the stale 09:00 is not drawn as due
    const dec2 = occsOn(byDay, 2026, 11, 2);
    expect(dec2).toHaveLength(1);
    expect(dec2[0].status).toBe("paused");
    expect(dotClass(dec2[0])).toBe("dot dot--paused");
    expect(occsOn(byDay, 2026, 11, 9)[0].status).toBe("paused");
  });

  it("a timed pause is on again from the day it ends", () => {
    const until = new Date(2026, 11, 4, 0, 0, 0).toISOString();
    const byDay = buildOccurrences([item({ paused: true, paused_until: until })], [], rangeEnd, NOW);
    expect(occsOn(byDay, 2026, 11, 3)[0].status).toBe("paused");
    expect(occsOn(byDay, 2026, 11, 4)[0].status).toBe("upcoming");
  });

  it("an item that is on is unchanged", () => {
    const byDay = buildOccurrences([item({ fire_at: new Date(2026, 11, 2, 9).toISOString() })], [], rangeEnd, NOW);
    expect(occsOn(byDay, 2026, 11, 2)[0].status).toBe("upcoming");
  });
});

describe("pauseSwitch", () => {
  it("is on a pending repeating item, checked while it fires and unchecked while off", () => {
    expect(pauseSwitch(item(), "k")).toContain("checked");
    const off = pauseSwitch(item({ paused: true }), "k");
    expect(off).toContain('data-action="pause-switch"');
    expect(off).not.toContain("checked");
  });

  it("is absent on a one-shot or a settled item", () => {
    expect(pauseSwitch(item({ recurrence: null }), "k")).toBe("");
    expect(pauseSwitch(item({ status: { type: "sent" } }), "k")).toBe("");
  });
});

describe("pauseUntil", () => {
  const now = new Date(NOW);
  it("0 days means until switched back on", () => {
    expect(pauseUntil("0", undefined, now)).toBe(null);
  });
  it("a day count ends that many days from now", () => {
    expect(new Date(pauseUntil("7", undefined, now)).getTime()).toBe(new Date(2026, 11, 8, 12).getTime());
  });
  it("a picked day ends at its local midnight, and a past or missing one is refused", () => {
    expect(new Date(pauseUntil(undefined, "2026-12-05", now)).getTime()).toBe(new Date(2026, 11, 5).getTime());
    expect(pauseUntil(undefined, "2026-11-30", now)).toBeUndefined();
    expect(pauseUntil(undefined, "", now)).toBeUndefined();
  });
});

describe("main_chat label", () => {
  it("names the project, not a session", () => {
    expect(targetLabel(item())).toBe("Main chat: zng-app");
    expect(kindIconClass(item())).toBe("ph-chat-circle-dots");
  });
});

describe("agenda row", () => {
  afterEach(() => {
    state.items = [];
    state.pauseOpenKey = null;
  });

  it("a paused row is dimmed with an Off pill, and opening the drawer offers the lengths", () => {
    const it = item({ paused: true, fire_at: new Date(Date.now() + DAY).toISOString() });
    state.loading = false;
    state.items = [it];
    state.viewMode = "month";
    const next = new Date(Date.now() + DAY);
    state.viewYear = next.getFullYear();
    state.viewMonth = next.getMonth();
    state.selectedKey = dayKeyOf(next);
    const host = document.createElement("div");
    host.innerHTML = renderBody();
    const row = host.querySelector(".agenda-row");
    expect(row.classList.contains("agenda-row--paused")).toBe(true);
    expect(row.querySelector(".schedule-status-pill--paused").textContent).toBe("Off");
    expect(row.querySelector('[data-action="pause-switch"] input').checked).toBe(false);

    state.items = [{ ...it, paused: undefined }];
    state.pauseOpenKey = row.querySelector('[data-action="pause-switch"]').dataset.key;
    host.innerHTML = renderBody();
    const drawer = host.querySelector(".schedule-pause-drawer");
    expect(drawer).not.toBeNull();
    expect([...drawer.querySelectorAll('[data-action="pause-confirm"]')].map((b) => b.dataset.days)).toEqual(["0", "1", "7", undefined]);
  });
});
