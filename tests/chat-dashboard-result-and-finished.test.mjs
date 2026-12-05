// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/dashboard-zones.ts

// Joe, 2026-11-14: a chat that goes idle always leaves an update, whatever kind its closing
// message was (now a Feed row, apart from the plan steps).

import { describe, it, expect, beforeEach } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { deriveDashboard, todoIdOf, taskTitle } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { subCardRow, SUBCARD_TOOL } = await import("../src/shared/chat/subchat-cards.ts");

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  resetTransportForTests();
});

const SEND = "mcp__cc_conductor__send_message";
const STATUS = "mcp__cc_conductor__report_turn_status";
let seq = 0;
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 });

function chat() {
  const r = new ChatRenderer(document.body.appendChild(document.createElement("div")));
  const api = {
    r,
    joe(text) { r.handleEvent(userEvent(text)); return api; },
    send(input) { const id = `m${++seq}`; r.handleEvent(toolUseEvent(SEND, input, id)); r.handleEvent(ok(id)); return api; },
    status(status) { const id = `s${++seq}`; r.handleEvent(toolUseEvent(STATUS, { status }, id)); r.handleEvent(ok(id)); return api; },
    dash(extra = {}) { return deriveDashboard({ messages: r.messages, plans: r.dashPlans, ...extra }); },
  };
  return api;
}
const zone = (d, id) => [...d.left, ...d.right].find((z) => z.id === id)?.state ?? null;

const feedRows = (c) => zone(c.dash(), "feed")?.live ?? [];
const closing = (rows) => rows.filter((r) => r.kind === "report" || r.kind === "other");

// The closing message of a turn is a Feed row (they used to be a Result card): any kind of closing message
// leaves one, and Joe writing after it clears it.
describe("Feed report rows", () => {
  it("shows the closing message of a chat whatever its kind, so an idle chat always leaves an update", () => {
    for (const kind of ["report", "call", "discovery", "handoff", "correction", "artifact"]) {
      // A handoff carries no verdict, so the text tells the rows apart.
      const rows = closing(feedRows(chat().joe("go").send({ kind, verdict: `V ${kind}`, text: `T ${kind}` }).status("done")));
      expect(rows.map((r) => r.text), kind).toEqual([`T ${kind}`]);
    }
  });

  it("leaves out the kinds that have a row of their own: answer, blocker, do_this and plan", () => {
    for (const kind of ["answer", "blocker", "do_this", "plan"]) {
      const rows = closing(feedRows(chat().joe("go").send({ kind, verdict: `V ${kind}`, text: "t" }).status("done")));
      expect(rows, kind).toEqual([]);
    }
  });

  it("takes a message only once its turn closed, so a note mid-turn never replaces the last result", () => {
    const c = chat().joe("a").send({ kind: "report", verdict: "First", text: "t" }).status("done")
      .joe("b").send({ kind: "call", verdict: "Mid-turn", text: "t" }).status("working");
    // Joe wrote after "First", which cleared it; the mid-turn note is not a result yet.
    expect(closing(feedRows(c))).toEqual([]);
    expect(zone(c.dash(), "feed").hidden.map((r) => [r.verdict, r.reason])).toEqual([["First", "You replied"]]);
    c.status("done");
    expect(closing(feedRows(c)).map((r) => r.verdict)).toEqual(["Mid-turn"]);
  });

  it("clears once Joe writes after it, and stays behind the eye until the next result", () => {
    const c = chat().joe("a").send({ kind: "report", verdict: "Built", text: "t" }).status("done");
    expect(closing(feedRows(c)).map((r) => r.verdict)).toEqual(["Built"]);
    c.joe("and?").send({ kind: "answer", verdict: "Yes", text: "t" }).status("done");
    expect(closing(feedRows(c))).toEqual([]);
    expect(zone(c.dash(), "feed").hidden.find((r) => r.verdict === "Built")?.reason).toBe("You replied");
  });

  it("is one left-column zone, with the Plan card alone on the right", () => {
    const d = chat().joe("a").send({ kind: "call", verdict: "Went with B", text: "t" }).status("done").dash();
    expect(d.left.map((z) => z.id)).toEqual(["feed"]);
    expect(d.right.map((z) => z.id)).toEqual(["plan"]);
  });
});

const sub = (id, over = {}) => ({
  id, name: `job-${id}`, kind: "finished", closing: false, model: "claude-sonnet-4-6", effort: "high",
  progress: "finished", startedAt: null, finishedAt: 1_000, ring: { kind: "none" }, ...over,
});
const entry = (id, ts, over = {}) => ({
  id: `card-${id}`, ts, parent_id: "main", kind: "finish", sub_id: id, sub_name: `job-${id}`, round: 1, model: "sonnet", effort: "high",
  verdict: `Verdict ${id}`, tone: "good", text: `Report text ${id}`, points: [], done: ["Built it"], not_done: [], waiting_on: [], your_move: [],
  facts: null, sum: null, set_key: null, ...over,
});
const row = (e) => subCardRow({ tool_name: SUBCARD_TOOL, input: e });
const derive = (input) => deriveDashboard({ messages: [], plans: [], ...input });

describe("a todo id in a sub's name or verdict", () => {
  it("reads a todo id only as a whole id: utf-8, gpt-4 and a hex session id are not todos", () => {
    expect(todoIdOf("utf-8 fix", "gpt-4 notes")).toBeNull();
    expect(todoIdOf("sub-b5c4f82f", "")).toBeNull();
    // A dated name is not a todo, a slug after a real id still is.
    expect(todoIdOf("audit-2026-11-16", "")).toBeNull();
    expect(todoIdOf("pc-0031-build-chip", "")).toBe("pc-0031");
    expect(todoIdOf("Mac2-0007 sync", "")).toBe("mac2-0007");
    // Only the verdict's lead counts: a todo mentioned late in a long verdict is not the task.
    expect(todoIdOf("polish", `${"x".repeat(60)} pc-0031`)).toBeNull();
    expect(taskTitle("pc-0031-review_fixes")).toBe("Review fixes");
    expect(taskTitle("pc-0031")).toBe("");
  });
});

describe("Answers without the From subs card", () => {
  it("still takes a sub's answer that no loaded row holds, from the renderer's pool", () => {
    const answer = entry("q", 2_000, { question: "Why?" });
    const answers = (d) => (zone(d, "feed")?.live ?? []).filter((r) => r.kind === "answer");
    expect(answers(derive({ subCards: [answer] }))).toHaveLength(1);
    // Once the row is loaded it is read from the row, not counted twice.
    expect(answers(derive({ messages: [row(answer)], subCards: [answer] }))).toHaveLength(1);
  });

  it("draws no zone for a sub's finish that answers no question (the tray carries it)", () => {
    const d = derive({ messages: [row(entry("a", 2_000))], subCards: [entry("a", 2_000)] });
    expect([...d.left, ...d.right].map((z) => z.id)).not.toContain("reports");
  });
});
