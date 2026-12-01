// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts
// asserts: src/shared/chat/dashboard/sub-joe-stamp.ts
// asserts: src/views/sessions/chat-dashboard/feed-html.ts

// Joe's screenshot: a Feed row from a sub ("You can, and I'm taking it as yes") whose Context fold
// showed nothing of what he wrote. The daemon now stamps every card a sub writes with the message of
// Joe's it answers (daemon/subchats/joe_log.rs), or with the sub's task line when none reached it, and
// the Feed reads the stamp: one test per kind of card a sub writes.

import { describe, it, expect, beforeEach } from "vitest";
import { userEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { subCardEvent } = await import("../src/shared/chat/subchat-cards.ts");
const { noContext, ctxBodyHtml, emptyCtx } = await import("../src/views/sessions/chat-dashboard/feed-html.ts");

const JOE = "can you edit all files in the project?";
const base = {
  parent_id: "main", sub_id: "sub-b7", sub_name: "chat-b7-screen", model: "opus", effort: "high",
  tone: "good", points: [], done: [], not_done: [], waiting_on: [], your_move: [],
};
const stamp = { joe: { at: 1000, text: JOE, source: "typed" } };
const CARDS = {
  answer: { ...base, id: "ans-1", ts: 2000, kind: "answer", verdict: "You can, and I'm taking it as yes", text: "Yes." },
  rating: { ...base, id: "rate-1", ts: 2000, kind: "rating", verdict: "7 out of 10", text: "Decent." },
  finish: { ...base, id: "fin-1", ts: 2000, kind: "finish", verdict: "Done", text: "Done.", question: "Can it edit all files?" },
  blocker: { ...base, id: "blk-1", ts: 2000, kind: "blocker", tone: "bad", verdict: "Stuck on a permission", text: "Needs a yes." },
};

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  resetTransportForTests();
});

function feedWith(card, withJoe = true) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  if (withJoe) r.handleEvent(userEvent("something Joe typed to the main chat"));
  r.handleEvent(subCardEvent(card));
  const d = deriveDashboard({ messages: r.messages, plans: r.dashPlans, subCards: r.subCardPool });
  const f = [...d.left, ...d.right].find((z) => z.id === "feed")?.state ?? null;
  return f?.live.find((x) => x.key === card.id);
}

const html = (row, ctx = emptyCtx()) => ctxBodyHtml(row, ctx, { sessionId: "main", open: new Set(), ctxOpen: new Set(), ctx: new Map(), task: () => "", previews: [], now: 0, eye: false });

describe("a sub's card the daemon stamped with Joe's message", () => {
  for (const kind of Object.keys(CARDS)) {
    it(`shows it in the fold of a ${kind} row, read from the card, not from the main chat's transcript`, () => {
      const row = feedWith({ ...CARDS[kind], ...stamp }, false);
      expect(row, `a ${kind} row`).toBeTruthy();
      expect(row.contextKey).toBe(`card:${CARDS[kind].id}`);
      expect(row.joeText).toBe(JOE);
      expect(row.startedFor ?? null).toBeNull();
      expect(noContext(row, undefined)).toBe(false);
      expect(html(row)).toContain(JOE);
    });
  }

  it("beats the message Joe last typed to the main chat, which is not what the sub was given", () => {
    const row = feedWith({ ...CARDS.answer, ...stamp });
    expect(row.joeText).toBe(JOE);
    expect(html(row)).not.toContain("something Joe typed to the main chat");
  });
});

describe("a sub that no message of Joe's ever reached", () => {
  const started = { started_for: "Fix the footer spacing" };

  for (const kind of Object.keys(CARDS)) {
    it(`says what a ${kind} row's sub was started for`, () => {
      const row = feedWith({ ...CARDS[kind], ...started }, false);
      expect(row, `a ${kind} row`).toBeTruthy();
      expect(row.contextKey).toBeNull();
      expect(row.joeText ?? null).toBeNull();
      expect(row.startedFor).toBe("Fix the footer spacing");
      expect(noContext(row, undefined)).toBe(false);
      expect(html(row)).toContain("Started for: Fix the footer spacing");
    });
  }

  it("escapes the task line", () => {
    const row = feedWith({ ...CARDS.answer, started_for: "<img src=x onerror=alert(1)>" }, false);
    expect(html(row)).toContain("Started for: &lt;img");
    expect(html(row)).not.toContain("<img");
  });

  it("keeps the old fallback for a card stored before the stamp existed", () => {
    const row = feedWith(CARDS.answer);
    expect(row.contextKey).toBeNull();
    expect(row.joeText).toBe("something Joe typed to the main chat");
    expect(row.startedFor ?? null).toBeNull();
  });
});
