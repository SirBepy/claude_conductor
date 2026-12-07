// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/dashboard-model.ts
// asserts: src/views/sessions/chat-dashboard/feed-html.ts

// A reply that rode a question card is kept in the Feed already dismissed, since Joe reads it on
// the card (2026-12-07). It comes back as unread only when that card ends with no answer.

import { describe, it, expect, beforeEach } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { subCardEvent } = await import("../src/shared/chat/subchat-cards.ts");
const { renderQuestionCardHtml } = await import("../src/shared/chat/tool-views.ts");
const { rowHtml } = await import("../src/views/sessions/chat-dashboard/feed-html.ts");

const ASK = "mcp__cc_conductor__ask_user_question";
const REPLY = { text: "The merge failed.\n\nOne file clashed.", preview: "<p>diff picture</p>" };

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  resetTransportForTests();
});

function asked(reply = REPLY) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  r.handleEvent(userEvent("did it merge?"));
  r.handleEvent(toolUseEvent(ASK, { questions: [{ question: "Retry?" }], ...(reply ? { reply } : {}) }, "q1"));
  return r;
}

function feedOf(r, extra = {}) {
  const d = deriveDashboard({ messages: r.messages, plans: r.dashPlans, subCards: r.subCardPool, ...extra });
  return [...d.left, ...d.right].find((z) => z.id === "feed")?.state ?? null;
}

const keys = (rows) => rows.map((x) => x.key);
const htmlCtx = { open: new Set(["reply:q1"]), ctx: new Map(), ctxOpen: new Set(), details: new Set(), previews: [], sessionId: "s", now: 0, inline: false };

describe("the Feed copy of a question card's reply", () => {
  it("is dismissed from the start", () => {
    const f = feedOf(asked());
    expect(keys(f.live)).not.toContain("reply:q1");
    const row = f.hidden.find((x) => x.key === "reply:q1");
    expect([row.reason, row.text, row.replyPreview]).toEqual(["Dismissed", REPLY.text, REPLY.preview]);
  });

  it("comes back unread when Joe skips the card", () => {
    const r = asked();
    r.handleEvent({ type: "notification", kind: "question_skipped", body: "q1", timestamp: 0 });
    expect(keys(feedOf(r).live)).toContain("reply:q1");
  });

  it("stays dismissed while the card is only held back for its verdict", async () => {
    const { QuestionLiveness } = await import("../src/views/sessions/chat-dashboard/question-liveness.ts");
    const r = asked();
    const later = Date.now() + 600_000;
    const liveness = new QuestionLiveness({
      sessionId: () => "s", mirrored: () => false, settle: async () => {}, changed: () => {},
      onScreenId: () => null, skipMarksPendingSince: () => later,
    });
    const { AUQ_SKIPPED_TEXT } = await import("../src/shared/chat/chat-event-to-message.ts");
    const held = liveness.apply(r.messages.map((m) => ({ ...m, ts: 1 })), AUQ_SKIPPED_TEXT, later);
    expect(held.find((m) => m.kind === "question").text).toBe(AUQ_SKIPPED_TEXT);
    expect(keys(feedOf({ messages: held, dashPlans: r.dashPlans, subCardPool: r.subCardPool }).live)).not.toContain("reply:q1");
    liveness.dispose();
  });

  it("comes back unread when the chat ends with the card unanswered", () => {
    expect(keys(feedOf(asked(), { ended: true }).live)).toContain("reply:q1");
  });

  it("reads a reply sent as bare text, and is absent without one", () => {
    expect(keys(feedOf(asked("All green.")).hidden)).toContain("reply:q1");
    const f = feedOf(asked(null));
    expect(keys([...(f?.live ?? []), ...(f?.hidden ?? [])])).not.toContain("reply:q1");
  });

  it("keeps its picture in the open row", () => {
    const row = feedOf(asked()).hidden.find((x) => x.key === "reply:q1");
    expect(rowHtml(row, htmlCtx)).toContain("diff picture");
  });

  it("stays in the transcript's own question card", () => {
    const m = asked().messages.find((x) => x.kind === "question");
    expect(renderQuestionCardHtml(m)).toContain("The merge failed.");
  });

  it("holds a sub's copy dismissed while its card is open, and shows it once the daemon lets go", () => {
    const card = {
      id: "answer-1", ts: 1796040697134, parent_id: "m", kind: "answer", sub_id: "sub-1", sub_name: "merger",
      verdict: "", text: "I merged it.", preview: "<p>sub picture</p>", in_card: "prompt-1",
    };
    const derive = (entry) => {
      const container = document.createElement("div");
      const r = new ChatRenderer(container);
      r.handleEvent(userEvent("merge it"));
      r.handleEvent(subCardEvent(entry));
      return feedOf(r);
    };
    const held = derive(card);
    expect(keys(held.live)).not.toContain("answer-1");
    const row = held.hidden.find((x) => x.key === "answer-1");
    expect([row.reason, row.replyPreview]).toEqual(["Dismissed", "<p>sub picture</p>"]);
    const released = derive({ ...card, in_card: null });
    expect(keys(released.live)).toContain("answer-1");
  });
});
