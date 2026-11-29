// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/feed-model.ts, src/shared/chat/dashboard/dashboard-model.ts, src/shared/chat/dashboard/answers-model.ts

// The Feed zone's data (docs/chat-dashboard-feed-spec.md, sections 2 to 4): which messages become
// rows, the colour of each, how one turn's sends fold into one row, and how Joe's dismissals and the
// rules' clears sort rows into the live list and the eye's list.

import { describe, it, expect, beforeEach } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { deriveDashboard, ZONES } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { buildFeed, dayLabel, spansDays, dismissableKeys, FEED_HIDDEN_MAX } = await import("../src/shared/chat/dashboard/feed-model.ts");
const { unreadAnswerCountFromEvents, emptyStore } = await import("../src/shared/chat/dashboard/answers-model.ts");

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  resetTransportForTests();
});

const SEND = "mcp__cc_conductor__send_message";
let seq = 0;
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 });

function chat() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  const api = {
    r,
    joe(text) { r.handleEvent(userEvent(text)); return api; },
    send(input, id = `f${++seq}`) { r.handleEvent(toolUseEvent(SEND, input, id)); r.handleEvent(ok(id)); return api; },
    feed(marks) {
      const d = deriveDashboard({ messages: r.messages, plans: r.dashPlans, feed: marks });
      return [...d.left, ...d.right].find((z) => z.id === "feed")?.state ?? null;
    },
  };
  return api;
}
const marks = (dismissed = [], restored = []) => ({ dismissed: new Set(dismissed), restored: new Set(restored) });
const keys = (rows) => rows.map((r) => r.key);

describe("Feed zone", () => {
  it("is the first left-column zone, and the zones it replaced are gone", () => {
    expect(ZONES.feed.column).toBe("left");
    for (const id of ["answers", "waiting", "result", "waitingElsewhere", "notes", "drafts"]) expect(ZONES[id]).toBeUndefined();
    for (const z of Object.values(ZONES)) if (z.column === "left" && z !== ZONES.feed) expect(ZONES.feed.order).toBeLessThan(z.order);
  });

  it("draws no zone for a chat that has said nothing worth a row", () => {
    expect(chat().joe("hi").feed()).toBeNull();
  });

  it("gives each kind its edge colour from the spec's table", () => {
    const f = chat()
      .joe("go")
      .send({ kind: "answer", verdict: "Yes", text: "It does." }, "a1")
      .send({ kind: "do_this", verdict: "Paste the key", text: "In settings." }, "d1")
      .send({ kind: "call", verdict: "Went with A", text: "Cheaper." }, "c1")
      .send({ kind: "report", verdict: "Built", text: "All of it." }, "r1")
      .send({ kind: "blocker", verdict: "Stuck on auth", text: "No token." }, "b1")
      .feed();
    const tone = (k) => f.live.find((r) => r.key === k)?.tone;
    expect(tone("a1")).toBe("primary");
    expect(tone("b1")).toBe("danger");
    expect(tone("d1")).toBe("warning");
    expect(tone("r1")).toBe("success");
    // A newer report-style send replaces an older one: the call sits behind the eye, grey.
    expect(keys(f.live)).not.toContain("c1");
    expect(f.hidden.find((r) => r.key === "c1")).toMatchObject({ tone: "border", reason: "Replaced" });
  });

  it("folds one turn's sends of one kind into one row with a count of the earlier ones", () => {
    const f = chat()
      .joe("check these")
      .send({ kind: "answer", verdict: "First", text: "a" }, "t1")
      .send({ kind: "answer", verdict: "Second", text: "b" }, "t2")
      .feed();
    const rows = f.live.filter((r) => r.kind === "answer");
    expect(rows).toHaveLength(1);
    expect(rows[0].verdict).toBe("Second");
    expect(rows[0].earlier).toBe(1);
  });

  it("clears a do_this when Joe writes to the chat and lists it behind the eye with the reason", () => {
    const c = chat().joe("go").send({ kind: "do_this", verdict: "Paste the key", text: "In settings." }, "dd1");
    expect(keys(c.feed().live)).toContain("dd1");
    const after = c.joe("done").feed();
    expect(after).not.toBeNull();
    const gone = after.hidden.find((r) => r.key === "dd1");
    expect(gone?.reason).toBe("You replied");
    expect(keys(after.live)).not.toContain("dd1");
  });

  it("moves a dismissed row behind the eye, and a restored row stays live even once a rule cleared it", () => {
    const c = chat().joe("go").send({ kind: "answer", verdict: "Yes", text: "It does." }, "x1").send({ kind: "do_this", verdict: "Do it", text: "Now." }, "x2").joe("did");
    const dismissed = c.feed(marks(["x1"]));
    expect(dismissed.hidden.find((r) => r.key === "x1")?.reason).toBe("Dismissed");
    const restored = c.feed(marks([], ["x2"]));
    expect(keys(restored.live)).toContain("x2");
    expect(restored.hidden.find((r) => r.key === "x2")).toBeUndefined();
  });

  it("stops counting a dismissed answer as unread on the chat head, until it is restored", () => {
    const events = [userEvent("q", 1000), toolUseEvent(SEND, { kind: "answer", verdict: "Yes", text: "It does." }, "u1", 2000), ok("u1")];
    const side = (dismissed, restored) => ({ store: { ...emptyStore(), dismissed, restored }, threads: [] });
    expect(unreadAnswerCountFromEvents(events, side({}, {}))).toBe(1);
    expect(unreadAnswerCountFromEvents(events, side({ u1: 5 }, {}))).toBe(0);
    expect(unreadAnswerCountFromEvents(events, side({ u1: 5 }, { u1: 9 }))).toBe(1);
  });
});

describe("buildFeed", () => {
  const cand = (key, over = {}) => ({
    key, kind: "report", tone: "success", verdict: key, text: "", at: 1000, order: 0, turn: null, cleared: null,
    writer: { id: null, name: "this chat", own: true }, live: false, contextKey: key, ...over,
  });

  it("sorts newest first and never folds a live, draft or preview row", () => {
    const f = buildFeed([
      cand("old", { at: 1 }), cand("new", { at: 3 }),
      cand("live", { at: 2, order: 1, live: true, turn: "t", kind: "answer", tone: "primary" }),
      cand("live2", { at: 2, order: 2, live: true, turn: "t", kind: "answer", tone: "primary" }),
    ]);
    expect(keys(f.live)).toEqual(["new", "live2", "live", "old"]);
    expect(f.live.every((r) => r.earlier === 0)).toBe(true);
  });

  it("keeps a live hand-off even when Joe dismissed its key, and leaves it out of Dismiss all", () => {
    const f = buildFeed([cand("h", { live: true, kind: "answer", tone: "primary" }), cand("r")], marks(["h"]));
    expect(keys(f.live)).toContain("h");
    expect(dismissableKeys(f.live)).toEqual(["r"]);
  });

  it("caps the eye's list so it stays a way back rather than a history", () => {
    const many = Array.from({ length: FEED_HIDDEN_MAX + 10 }, (_, i) => cand(`k${i}`, { at: i + 1, cleared: "Read" }));
    expect(buildFeed(many).hidden).toHaveLength(FEED_HIDDEN_MAX);
  });
});

describe("day dividers", () => {
  const noon = (y, m, d) => new Date(y, m, d, 12).getTime();
  it("names today and yesterday and dates the rest", () => {
    const now = noon(2026, 10, 29);
    expect(dayLabel(noon(2026, 10, 29), now)).toBe("Today");
    expect(dayLabel(noon(2026, 10, 28), now)).toBe("Yesterday");
    expect(dayLabel(noon(2026, 10, 20), now)).not.toMatch(/Today|Yesterday/);
    expect(dayLabel(0, now)).toBe("");
  });

  it("draws dividers only once the rows span more than one day", () => {
    const now = noon(2026, 10, 29);
    const row = (at) => ({ at });
    expect(spansDays([row(noon(2026, 10, 29)), row(noon(2026, 10, 29) + 5)], now)).toBe(false);
    expect(spansDays([row(noon(2026, 10, 29)), row(noon(2026, 10, 27))], now)).toBe(true);
  });
});
