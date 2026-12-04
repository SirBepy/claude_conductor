// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/sub-kinds.ts, src/views/sessions/chat-dashboard/plan-card.ts

// A main chat's Plan and Done lines are keyed on the feature each sub's brief names, read per sub
// (`get_sub_brief`). Drawn before those reads land, the subs grouped by their own names: Plan showed one
// line per sub for a moment, then merged into one line per feature (Joe, 2026-11-30). The first frame
// must never be that split form: subs whose brief is unread stay out of the lines, and the Plan card
// stays undrawn until the first batch has settled.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.fn();
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));

const { SubKinds } = await import("../src/views/sessions/chat-dashboard/sub-kinds.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { renderPlan, initialPlanUi } = await import("../src/views/sessions/chat-dashboard/plan-card.ts");

const sub = (id, name, kind, min) => ({
  id, name, kind, closing: false, model: "claude-sonnet-5-5", effort: "high", progress: kind,
  startedAt: new Date(Date.UTC(2026, 10, 30, 10, min)).toISOString(), finishedAt: kind === "finished" ? Date.UTC(2026, 10, 30, 11, min) : null, ring: null, hover: null,
});

// Four subs of one feature with unrelated names: only the stored feature joins them.
const subs = [sub("a", "Chat b5 docs", "working", 1), sub("b", "Chat b6 mcp", "working", 2), sub("c", "Chat b7 screen", "queued", 3), sub("d", "Chat b3 client", "finished", 4)];
const features = new Map(subs.map((s) => [s.id, "App rename"]));
const derive = (extra) => deriveDashboard({ messages: [], plans: [], now: 1, mainChat: true, subs, subFeatures: features, ...extra });
const plan = (d) => d.right.find((z) => z.id === "plan").state;
const ctx = () => ({ ui: initialPlanUi(), busy: false, idleAt: null, card: () => "" });

describe("the first frame is never a split plan", () => {
  it("with every brief unread, the Plan has no lines and is pending, and the Done card is not drawn", () => {
    const d = derive({ subsWaiting: new Set(subs.map((s) => s.id)) });
    expect(plan(d).features.rows).toHaveLength(0);
    expect(plan(d).features.pending).toBe(true);
    expect(d.right.find((z) => z.id === "done")).toBeUndefined();
  });

  it("once the briefs are read, the subs are one line per feature, never one per sub", () => {
    const d = derive({ subsWaiting: new Set() });
    const rows = plan(d).features.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("App rename");
    // The finished chat beside working ones of the feature stays in its trail.
    expect(rows[0].chats).toHaveLength(4);
  });

  it("a sub spawned later waits alone: the lines already drawn keep their form", () => {
    const d = derive({ subsWaiting: new Set(["c"]) });
    const rows = plan(d).features.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].chats.map((c) => c.id)).toEqual(["d", "a", "b"]);
    expect(plan(d).features.pending).toBeFalsy();
  });

  it("a pending Plan card is drawn as no content, and a settled one draws its host", () => {
    const pending = renderPlan(plan(derive({ subsWaiting: new Set(subs.map((s) => s.id)) })), ctx());
    expect(pending).toContain("is-pending");
    expect(pending).not.toContain("pf-host");
    expect(pending).not.toContain("No chats in progress");
    const ready = renderPlan(plan(derive({ subsWaiting: new Set() })), ctx());
    expect(ready).not.toContain("is-pending");
    expect(ready).toContain("pf-host");
  });

  it("a pending card still draws a missed question, and never the empty note or a pf-host", () => {
    const s = { ...plan(derive({ subsWaiting: new Set(subs.map((s) => s.id)) })), questions: [{ id: "q1", title: "Which name?", at: 5 }] };
    const html = renderPlan(s, ctx());
    expect(html).not.toContain("is-pending");
    expect(html).toContain("Which name?");
    expect(html).not.toContain("pf-host");
    expect(html).not.toContain("No chats in progress");
  });

  it("a main chat with no subs at all draws the card and its empty lines, not a pending card", () => {
    const d = derive({ subs: [], subsWaiting: new Set() });
    expect(plan(d).features).toEqual({ rows: [] });
    const html = renderPlan(plan(d), ctx());
    expect(html).not.toContain("is-pending");
    expect(html).toContain("pf-host");
  });
});

describe("SubKinds holds the first batch back until every brief settled", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invokeMock.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("waits on all subs until the first batch settled, then only on a sub whose own read is out", async () => {
    const replies = {};
    invokeMock.mockImplementation((_cmd, { sessionId }) => new Promise((res) => { replies[sessionId] = res; }));
    const read = vi.fn();
    const kinds = new SubKinds(read);
    kinds.ensure(["a", "b"]);
    expect([...kinds.waiting(["a", "b"])].sort()).toEqual(["a", "b"]);
    replies.a({ brief: { feature: "Rename" } });
    await Promise.resolve();
    await Promise.resolve();
    // "a" is read but "b" is not: the first draw still holds, so "a" is not drawn as its own line.
    expect([...kinds.waiting(["a", "b"])].sort()).toEqual(["a", "b"]);
    replies.b({ brief: { feature: "Rename" } });
    await Promise.resolve();
    await Promise.resolve();
    expect([...kinds.waiting(["a", "b"])]).toEqual([]);
    expect(kinds.features.get("a")).toBe("Rename");
    expect(read).toHaveBeenCalled();
    kinds.ensure(["a", "b", "c"]);
    expect([...kinds.waiting(["a", "b", "c"])]).toEqual(["c"]);
    kinds.dispose();
  });

  it("an empty first call is no batch: the first call with subs is the one the draw waits on", async () => {
    const replies = {};
    invokeMock.mockImplementation((_cmd, { sessionId }) => new Promise((res) => { replies[sessionId] = res; }));
    const kinds = new SubKinds(() => {});
    kinds.ensure([]);
    kinds.ensure(["a", "b"]);
    replies.a({ brief: { feature: "Rename" } });
    await Promise.resolve();
    await Promise.resolve();
    expect([...kinds.waiting(["a", "b"])].sort()).toEqual(["a", "b"]);
    kinds.dispose();
  });

  it("a failed read settles the sub, and a read that never answers is given up on", async () => {
    invokeMock.mockImplementation((_cmd, { sessionId }) => (sessionId === "x" ? Promise.reject(new Error("no brief")) : new Promise(() => {})));
    const kinds = new SubKinds(() => {}, 1000);
    kinds.ensure(["x", "y"]);
    await Promise.resolve();
    await Promise.resolve();
    expect([...kinds.waiting(["x", "y"])].sort()).toEqual(["x", "y"]);
    vi.advanceTimersByTime(1000);
    expect([...kinds.waiting(["x", "y"])]).toEqual([]);
    kinds.dispose();
  });
});
