// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts

// A blocker or to-do row in the Feed must go (behind the eye) once its cause is over (Joe, 2026-11-29: a sub's
// "Rust check blocked by stale path" stayed after the sub moved on). Each case here is
// one way a blocker or to-do used to outlive its cause.

import { describe, it, expect, beforeEach } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  resetTransportForTests();
});

const SEND = "mcp__cc_conductor__send_message";
const PLAN = "mcp__cc_conductor__write_plan";
const ASK = "mcp__cc_conductor__ask_user_question";
const STATUS = "mcp__cc_conductor__report_turn_status";

let seq = 0;
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 });

function chat() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  const api = {
    r,
    joe(text) { r.handleEvent(userEvent(text)); return api; },
    send(input) { const id = `m${++seq}`; r.handleEvent(toolUseEvent(SEND, input, id)); r.handleEvent(ok(id)); return api; },
    plan(steps) { const id = `p${++seq}`; r.handleEvent(toolUseEvent(PLAN, { steps }, id)); r.handleEvent(ok(id)); return api; },
    status(status) { const id = `s${++seq}`; r.handleEvent(toolUseEvent(STATUS, { status }, id)); r.handleEvent(ok(id)); return api; },
    ask(question, id) { r.handleEvent(toolUseEvent(ASK, { questions: [{ question, options: [{ label: "A" }] }] }, id)); return api; },
    dash(extra = {}) { return deriveDashboard({ messages: r.messages, plans: r.dashPlans, ...extra }); },
  };
  return api;
}

const zone = (d, id) => [...d.left, ...d.right].find((z) => z.id === id)?.state ?? null;
/** The Feed's live blocker and to-do rows: what the old Waiting on you card held. */
const waitingRows = (c, extra) => (zone(c.dash(extra), "feed")?.live ?? []).filter((r) => r.kind === "blocker" || r.kind === "do_this");
const waitingIds = (c, extra) => waitingRows(c, extra).map((r) => r.key);

const ANSWER = (id, q) => `<auq-answer id="${id}"/>User answered the question(s):\nQ: ${q}\nA: A`;
const T0 = 1_000_000;
const subCard = (id, sub_id, ts = T0) => ({ kind: "message", text: "x", id, ts, parentToolUseId: null, subCard: { id, ts, parent_id: "main", kind: "blocker", sub_id, verdict: "Rust check blocked by stale path", text: "x" } });
const subItem = (id, kind, extra = {}) => ({ id, name: id, kind, closing: false, model: "m", effort: "high", progress: "", startedAt: null, finishedAt: null, ring: { kind: "none" }, ...extra });
const hoverAt = (at) => ({ stateWord: "", step: null, plan: null, action: { text: "Editing a file", at }, queue: null, resetsAt: null, gaming: false });

describe("a sub's blocker card clears once the sub is past it", () => {
  it("clears when the sub later ran a tool call (a step advancing, any progress)", () => {
    const c = chat().joe("go");
    c.r.messages.push(subCard("b1", "s1"));
    const stuck = subItem("s1", "stopped", { hover: hoverAt(T0 + 90_000) });
    // Its own wrap-up calls right after the card are not progress.
    expect(waitingIds(c, { subs: [stuck] })).toEqual(["b1"]);
    const moved = subItem("s1", "working", { hover: hoverAt(T0 + 200_000) });
    expect(waitingIds(c, { subs: [moved] })).toEqual([]);
    // Stopped again later without a new card: it still moved on after the blocker.
    expect(waitingIds(c, { subs: [subItem("s1", "stopped", { hover: hoverAt(T0 + 200_000) })] })).toEqual([]);
  });

  it("clears when the sub shows finished after the card, even with no finish card loaded", () => {
    const c = chat().joe("go");
    c.r.messages.push(subCard("b1", "s1"));
    expect(waitingIds(c, { subs: [subItem("s1", "finished", { finishedAt: T0 + 60_000 })] })).toEqual([]);
    // A finish older than the card (the sub was resumed and blocked again) does not hide it.
    expect(waitingIds(c, { subs: [subItem("s1", "finished", { finishedAt: T0 - 60_000 })] })).toEqual(["b1"]);
    // An undated finish (its date has not loaded yet) says nothing.
    expect(waitingIds(c, { subs: [subItem("s1", "finished")] })).toEqual(["b1"]);
  });

  it("clears a waiting-elsewhere row (border tone) too, and a sub the list does not hold says nothing", () => {
    const c = chat().joe("go");
    const card = subCard("b1", "s1");
    card.subCard.waiting_on = ["the release gate"];
    c.r.messages.push(card);
    expect(waitingRows(c, { subs: [] }).map((r) => r.tone)).toEqual(["border"]);
    expect(waitingRows(c, { subs: [subItem("s2", "working")] }).map((r) => r.tone)).toEqual(["border"]);
    const moved = subItem("s1", "working", { hover: hoverAt(T0 + 200_000) });
    expect(waitingRows(c, { subs: [moved] })).toEqual([]);
  });

  it("only the sub's own later activity counts, not another sub's", () => {
    const c = chat().joe("go");
    c.r.messages.push(subCard("b1", "s1"));
    const other = subItem("s2", "working", { hover: hoverAt(T0 + 200_000) });
    expect(waitingIds(c, { subs: [subItem("s1", "stopped"), other] })).toEqual(["b1"]);
  });
});

describe("the main chat's own blocker and to-do clear once Joe answered or the chat went on", () => {
  it("clears a blocker when Joe answers a question card after it", () => {
    const c = chat().joe("go").send({ kind: "blocker", verdict: "Stuck on auth", text: "No token" }).ask("Which token?", "qa");
    expect(waitingIds(c)).toEqual([expect.any(String)]);
    c.r.handleEvent(ok("qa"));
    c.joe(ANSWER("qa", "Which token?"));
    expect(waitingRows(c)).toEqual([]);
  });

  it("keeps a to-do after Joe answers an unrelated question card: only typing clears it", () => {
    const c = chat().joe("go").send({ kind: "do_this", verdict: "Log in", text: "Open the console" }).ask("Which colour?", "qa");
    c.r.handleEvent(ok("qa"));
    c.joe(ANSWER("qa", "Which colour?"));
    expect(waitingRows(c).map((r) => r.kind)).toEqual(["do_this"]);
    c.joe("done, logged in");
    expect(waitingRows(c)).toEqual([]);
  });

  it("an answer that matched no card (a user row) clears a blocker too, a relayed one does not", () => {
    const c = chat().joe("go").send({ kind: "blocker", verdict: "Stuck on auth", text: "No token" });
    c.r.messages.push({ kind: "user", content: [{ type: "text", text: ANSWER("x", "?") }], ts: 0, authorSessionId: "peer" });
    expect(waitingRows(c)).toHaveLength(1);
    c.joe(ANSWER("nomatch", "?"));
    expect(waitingRows(c)).toEqual([]);
  });

  it("clears a blocker once a later turn updates the plan, keeps it for the same turn's plan bookkeeping", () => {
    const steps = [{ text: "Build", status: "active" }, { text: "Ship", status: "pending" }];
    const c = chat().joe("go").plan(steps).send({ kind: "blocker", verdict: "Stuck on auth", text: "No token" });
    expect(waitingRows(c)).toHaveLength(1);
    // The same turn marks the step blocked right after sending the blocker: still blocked.
    c.plan([{ text: "Build", status: "active", detail: "blocked on auth" }, { text: "Ship", status: "pending" }]);
    expect(waitingRows(c)).toHaveLength(1);
    // The turn ended, and a later one moved a step on: the block is behind it.
    c.status("waiting").plan([{ text: "Build", status: "done" }, { text: "Ship", status: "active" }]).status("done");
    expect(waitingRows(c)).toEqual([]);
    // A fresh blocker after that plan call stands again.
    c.send({ kind: "blocker", verdict: "Stuck again", text: "x" });
    expect(waitingRows(c).map((r) => r.verdict)).toEqual(["Stuck again"]);
  });
});
