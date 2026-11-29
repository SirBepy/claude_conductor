// asserts: src/views/sessions/chat-dashboard/feed-reply.ts

// Where a reply to a Feed row goes (docs/chat-dashboard-feed-spec.md, section 7): this chat's own
// row leads with a quote, a reachable sub's row goes to that sub alone, and a sub that is closed,
// merged or gone falls back to this chat with the "(from <sub>)" lead. The sub is never woken.

import { describe, it, expect } from "vitest";

const { planReply, replyLead, replyTargetFor, subReachable, mergedSubs } = await import("../src/views/sessions/chat-dashboard/feed-reply.ts");

const row = (over = {}) => ({
  key: "k1", kind: "answer", tone: "primary", verdict: "It copies Shortcut's shape", text: "Same interface, **bold**.", at: 0,
  writer: { id: null, name: "this chat", own: true }, live: false, turn: null, cleared: null, contextKey: "k1", order: 0, earlier: 0, reason: null, ...over,
});
const subRow = (over = {}) => row({ writer: { id: "sub-1", name: "phone-ime", own: false }, ...over });

describe("planReply", () => {
  it("sends a reply to this chat's own row to this chat, led by the row's verdict", () => {
    const plan = planReply(row(), () => { throw new Error("an own row never asks about a sub"); });
    expect(plan).toEqual({ to: "own", lead: "> Re: It copies Shortcut's shape" });
  });

  it("sends a reply to a reachable sub's row to that sub alone, with no lead", () => {
    const plan = planReply(subRow(), (id) => id === "sub-1");
    expect(plan).toEqual({ to: "sub", subId: "sub-1", name: "phone-ime" });
  });

  it("falls back to this chat with the (from <sub>) lead when the sub is closed, merged or gone", () => {
    const plan = planReply(subRow(), () => false);
    expect(plan).toEqual({ to: "main", lead: "> Re: It copies Shortcut's shape (from phone-ime)", name: "phone-ime" });
  });

  it("reads a row with no verdict from the first line of its text", () => {
    const plan = planReply(row({ verdict: "", kind: "other", text: "Handed to the release sub.\n\nIt starts at once." }), () => false);
    expect(plan.lead).toBe("> Re: Handed to the release sub.");
  });

  it("keeps a long verdict to one line", () => {
    expect(replyLead(`${"word ".repeat(40)}\nsecond line`).length).toBeLessThan(100);
    expect(replyLead("a\nb")).toBe("> Re: a b");
  });
});

describe("subReachable", () => {
  const sub = { ended_at: null, subchat_of: "main-1" };
  it("is true for an open sub of this main chat that has not merged", () => {
    expect(subReachable(sub, "main-1", false)).toBe(true);
  });
  it("is false for a gone row, an ended one, one that merged or one that is no longer this chat's sub", () => {
    expect(subReachable(undefined, "main-1", false)).toBe(false);
    expect(subReachable({ ...sub, ended_at: "2026-11-29T10:00:00Z" }, "main-1", false)).toBe(false);
    expect(subReachable(sub, "main-1", true)).toBe(false);
    expect(subReachable({ ...sub, subchat_of: null }, "main-1", false)).toBe(false);
    expect(subReachable({ ...sub, subchat_of: "main-2" }, "main-1", false)).toBe(false);
  });
});

describe("mergedSubs", () => {
  const finish = (sub_id, ts, merged) => ({ id: `${sub_id}-${ts}`, ts, parent_id: "main-1", kind: "finish", sub_id, verdict: "v", text: "t", facts: merged === undefined ? null : { merged } });
  it("names the subs whose newest finish card says they landed", () => {
    const set = mergedSubs([finish("a", 1, true), finish("b", 1, false), finish("c", 1, true), finish("c", 2, false), finish("d", 1)]);
    expect([...set]).toEqual(["a"]);
  });
  it("ignores cards that are not finish cards", () => {
    expect(mergedSubs([{ id: "x", ts: 1, parent_id: "m", kind: "blocker", sub_id: "a", verdict: "v", text: "t", facts: { merged: true } }]).size).toBe(0);
  });
});

describe("replyTargetFor", () => {
  const io = () => {
    const sent = [];
    return { sent, sendToSub: async (id, blocks) => { sent.push([id, blocks]); }, onSent: () => sent.push("cleared") };
  };

  it("builds a sub reply with a sendTo that reaches the sub and no lead", async () => {
    const i = io();
    const r = subRow();
    const t = replyTargetFor(r, planReply(r, () => true), i);
    expect(t).toMatchObject({ key: "k1", tone: "primary", lead: null, note: "to phone-ime only", quote: "Same interface, bold." });
    await t.sendTo([{ type: "text", text: "yes" }]);
    expect(i.sent).toEqual([["sub-1", [{ type: "text", text: "yes" }]]]);
  });

  it("builds an own or fallback reply with a lead and no sendTo", () => {
    const own = replyTargetFor(row(), planReply(row(), () => true), io());
    expect(own.sendTo).toBeUndefined();
    expect(own.lead).toBe("> Re: It copies Shortcut's shape");
    expect(own.note).toBeNull();
    const gone = replyTargetFor(subRow(), planReply(subRow(), () => false), io());
    expect(gone.sendTo).toBeUndefined();
    expect(gone.lead).toContain("(from phone-ime)");
    expect(gone.note).toBe("phone-ime is gone: to this chat");
  });
});
