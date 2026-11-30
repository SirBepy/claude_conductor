// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts

// A sub's finish card that carries Joe's question is the answer he asked for, so it must stay a
// live, un-dismissed Feed row until Joe dismisses it himself (docs/architecture/chat-dashboard.md,
// "Feed"). Silence is the worst failure: the main chat's own `read_answers` judgement, which clears
// a chat answer, must never put a sub's answer behind the eye. The finish record below is the
// shape the daemon stored for the "rodge-vs-conductor-gmail" sub (card log, 2026-11-30).

import { describe, it, expect, beforeEach } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { subCardEvent } = await import("../src/shared/chat/subchat-cards.ts");
const { noContext, ctxBodyHtml, emptyCtx } = await import("../src/views/sessions/chat-dashboard/feed-html.ts");

const SPAWN = "mcp__cc_conductor__spawn_chat";
const SEND = "mcp__cc_conductor__send_message";
const STATUS = "mcp__cc_conductor__report_turn_status";
const QUESTION = "Should Gmail chat integration and the weekly Clockify screenshot send live in Conductor instead of Rodge?";
const FINISH = {
  id: "finish-390dcc90-7677-4a3c-bac1-f7f21372aaff-1", ts: 1796040697134, parent_id: "e31fdaec-d291-4085-a307-5fb21f44486e",
  kind: "finish", sub_id: "390dcc90-7677-4a3c-bac1-f7f21372aaff", sub_name: "rodge-vs-conductor-gmail", round: 1,
  model: "opus", effort: "high", verdict: "Keep Rodge, add one send step", tone: "good", text: "Keep Rodge.",
  points: [], done: [], not_done: [], waiting_on: [], your_move: ["Say who gets the screenshot"], question: QUESTION,
};
const ok = (id, body = { ok: true }) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: JSON.stringify(body) }, is_error: false, timestamp: 0 });

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  resetTransportForTests();
});

/** The main chat's side of the real transcript: Joe asks, the chat hands the question off and ends its turn. */
function handedOff() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  r.handleEvent(userEvent("I wonder if i shouldnt have made rodge but rather kept adding integrations here"));
  r.handleEvent(toolUseEvent(SPAWN, { name: FINISH.sub_name, kind: "research", task: QUESTION, question: QUESTION, writes: false }, "s1"));
  r.handleEvent(ok("s1", { ok: true, session_id: FINISH.sub_id }));
  r.handleEvent(toolUseEvent(SEND, { kind: "handoff", text: "A sub is checking it." }, "h1"));
  r.handleEvent(ok("h1"));
  r.handleEvent(toolUseEvent(STATUS, { status: "done", title: "Rodge vs Conductor" }, "st1"));
  r.handleEvent(ok("st1"));
  r.handleEvent(subCardEvent(FINISH));
  return r;
}

function feedOf(r, marks) {
  const d = deriveDashboard({ messages: r.messages, plans: r.dashPlans, subCards: r.subCardPool, feed: marks });
  return [...d.left, ...d.right].find((z) => z.id === "feed")?.state ?? null;
}

describe("a sub's finish carrying a question in the Feed", () => {
  it("is a live row, written by the sub, with no clear reason", () => {
    const f = feedOf(handedOff());
    const row = f.live.find((x) => x.key === FINISH.id);
    expect(row).toBeTruthy();
    expect([row.kind, row.cleared, row.writer.name, row.verdict]).toEqual(["answer", null, FINISH.sub_name, FINISH.verdict]);
    expect(f.hidden).toEqual([]);
  });

  it("stays live when the main chat's later message judges the answer read", () => {
    const r = handedOff();
    r.handleEvent(userEvent("???? I didn't get a response..."));
    r.handleEvent(toolUseEvent(SEND, { kind: "answer", verdict: "On it", question: "Where is the answer?", text: "Looking.", read_answers: [FINISH.verdict] }, "a1"));
    r.handleEvent(ok("a1"));
    const f = feedOf(r);
    expect(f.live.map((x) => x.key)).toContain(FINISH.id);
    expect(f.hidden.map((x) => x.key)).not.toContain(FINISH.id);
  });

  it("leaves only through Joe's own dismissal", () => {
    const r = handedOff();
    const f = feedOf(r, { dismissed: new Set([FINISH.id]), restored: new Set() });
    expect(f.live.map((x) => x.key)).not.toContain(FINISH.id);
    expect(f.hidden.find((x) => x.key === FINISH.id)?.reason).toBe("Dismissed");
  });

  it("reads its context from the call that handed the sub its question, so Joe's message shows", () => {
    const row = feedOf(handedOff()).live.find((x) => x.key === FINISH.id);
    // `s1` is the spawn_chat call: Joe's message is the one before it in this chat's transcript.
    expect(row.contextKey).toBe("s1");
    expect(row.joeText).toBe("I wonder if i shouldnt have made rodge but rather kept adding integrations here");
    expect(noContext(row, undefined)).toBe(false);
  });

  it("falls back to the message Joe typed when no hand-off call explains the answer", () => {
    const r = handedOff();
    // The sub's own answer message, with no spawn_chat call in this transcript behind it.
    r.handleEvent(subCardEvent({ ...FINISH, id: "ans-1", sub_id: "other-sub", sub_name: "other", kind: "answer", question: "", verdict: "Own answer", ts: FINISH.ts + 5 }));
    const row = feedOf(r).live.find((x) => x.key === "ans-1");
    expect(row.contextKey).toBeNull();
    expect(row.joeText).toContain("I wonder if i shouldnt");
    const html = ctxBodyHtml(row, emptyCtx(), { sessionId: "main", open: new Set(), ctxOpen: new Set(), ctx: new Map(), task: () => "", previews: [], now: 0, eye: false });
    expect(html).toContain("I wonder if i shouldnt");
    expect(html).toContain("From other");
  });

  it("a chat's own row with no message of Joe's to show has no fold, a sub's keeps its From line", () => {
    const own = { writer: { id: "main", name: "this chat", own: true }, contextKey: "a1", joeText: null };
    const loaded = (started, earlier = []) => ({ ...emptyCtx(), loaded: true, started, earlier });
    expect(noContext({ ...own, contextKey: null }, undefined)).toBe(true);
    expect(noContext(own, undefined)).toBe(false);
    expect(noContext(own, loaded(null))).toBe(true);
    expect(noContext(own, loaded({ role: "user", text: "hi", at_ms: 0, brief: false }))).toBe(false);
    expect(noContext({ ...own, writer: { id: "sub-1", name: "rodge", own: false }, contextKey: null }, loaded(null))).toBe(false);
  });

  it("still clears a chat's own answer the chat judged read", () => {
    const r = handedOff();
    r.handleEvent(userEvent("thanks"));
    r.handleEvent(toolUseEvent(SEND, { kind: "answer", verdict: "Yes", question: "Is it?", text: "It is." }, "own1"));
    r.handleEvent(ok("own1"));
    r.handleEvent(userEvent("ok got it"));
    r.handleEvent(toolUseEvent(SEND, { kind: "report", verdict: "Noted", text: "Done.", read_answers: ["Yes"] }, "r1"));
    r.handleEvent(ok("r1"));
    const f = feedOf(r);
    expect(f.hidden.find((x) => x.key === "own1")?.reason).toBe("Read");
  });
});
