// @vitest-environment jsdom
// asserts: src/shared/chat/chat-card-echo.ts
// asserts: src/shared/chat/chat-detail-pref.ts
// asserts: src/views/settings/subviews/chat-defaults/chat-defaults.ts
// The Detailed view hides a send_message card only when Claude also typed that
// reply as its own text: a turn with no typed reply keeps its cards.

import { describe, it, expect, vi, beforeEach } from "vitest";

let stored = {};
const updateSettings = vi.fn(async (fn) => {
  stored = fn(stored);
  return stored;
});
vi.mock("../src/shared/state.ts", () => ({ getSettings: () => stored }));
vi.mock("../src/shared/settings-update.ts", () => ({ updateSettings }));
let remote = false;
vi.mock("../src/shared/transport.ts", () => ({ isRemote: () => remote }));

const { sweepEchoedCards } = await import("../src/shared/chat/chat-card-echo.ts");
const { isDetailedView, readChatDetail } = await import("../src/shared/chat/chat-detail-pref.ts");
const { renderChatDefaultsView } = await import(
  "../src/views/settings/subviews/chat-defaults/chat-defaults.ts"
);

const user = () => ({ kind: "user", ts: 0 });
const typed = (text) => ({ kind: "assistant", ts: 0, content: [{ type: "text", text }] });
const tool = (name) => ({ kind: "tool_use", ts: 0, tool: name });
const card = (kind, text, extra = {}, row = {}) => ({ kind: "message", ts: 0, text, card: { kind, verdict: "Yes", ...extra }, ...row });
const send = (kind = "answer", extra, row) => card(kind, "It sits right of the date range.", extra, row);
const REPLY = "It sits right of the date range, on the same row as Print.";
const REPORT = "mcp__cc_conductor__report_turn_status";

function sweep(messages) {
  const els = messages.map(() => document.createElement("div"));
  sweepEchoedCards(messages, els);
  return { echoed: els.map((e) => e.classList.contains("mc-echoed")), closing: els.map((e) => e.classList.contains("chat-closing-line")) };
}

describe("which cards the typed reply stands in for", () => {
  it("hides a card whose reply was typed, before or after the send", () => {
    expect(sweep([user(), typed(REPLY), send()]).echoed[2]).toBe(true);
    expect(sweep([user(), send(), tool(REPORT), typed(REPLY)]).echoed[1]).toBe(true);
  });

  it("keeps the card when nothing but a closing line was typed", () => {
    const out = sweep([user(), send(), tool(REPORT), typed("Done.")]);
    expect(out.echoed[1]).toBe(false);
    expect(out.closing[3]).toBe(true);
  });

  it("keeps the card when the typed text was narration before more work", () => {
    expect(sweep([user(), typed("Reading the report header component before answering."), tool("Read"), send()]).echoed[3]).toBe(false);
  });

  it("keeps a long card that only a short line announced", () => {
    const long = card("report", "The export button moved into the report header. ".repeat(8));
    expect(sweep([user(), typed("Sending the full report to you now."), long]).echoed[2]).toBe(false);
  });

  it("keeps a card the typed text does not say, whatever its length", () => {
    expect(sweep([user(), typed("Checks are finished, I'll file the summary for you now."), card("answer", "The build fails on Mac.")]).echoed[2]).toBe(false);
    const both = sweep([user(), typed(REPLY.repeat(3)), send(), card("answer", "The nightly backup is switched off.")]);
    expect(both.echoed.slice(2)).toEqual([true, false]);
  });

  it("keeps a card of short words, or one the text only shares a topic word with", () => {
    const announce = "I'll file the build summary for you now.";
    expect(sweep([user(), typed(announce), card("answer", "It is not.", { verdict: "No" })]).echoed[2]).toBe(false);
    expect(sweep([user(), typed(announce), card("answer", "The build fails on Mac.")]).echoed[2]).toBe(false);
  });

  it("keeps a short answer after narrated work, and never counts a PR preview as typed", () => {
    const narration = typed("Reading the report header component before answering.");
    expect(sweep([user(), narration, tool("Read"), tool(REPORT), typed("No, it did not.")]).closing[4]).toBe(false);
    expect(sweep([user(), typed(`${REPLY}
<cc-pr-title:${REPLY}>
<cc-pr-body:aGk=>
<cc-pr-commits:W10=>`), send()]).echoed[2]).toBe(false);
  });

  it("keeps a short reply when only a sub's card came before it", () => {
    expect(sweep([user(), send("answer", {}, { subCard: { id: "x" } }), tool(REPORT), typed("No, it did not.")]).closing[3]).toBe(false);
  });

  it("never counts text from an earlier turn", () => {
    expect(sweep([user(), typed(REPLY), user(), send()]).echoed[3]).toBe(false);
  });

  it("keeps blocker, Your turn, sub cards and cards holding what text cannot", () => {
    const rows = [
      send("blocker"),
      send("do_this"),
      send("answer", {}, { subCard: { id: "x" } }),
      send("answer", { visuals: [{ type: "table" }] }),
      send("do_this", { copy: "pnpm dev" }),
      send("report", { notDone: ["Mac build untested"] }),
      send("report", { waitingOn: ["CI"] }),
      send("report", { done: ["Tests pass"] }),
      send("rating", { points: ["-> 8/10: add a retry"] }),
      send("answer", {}, { revised: true }),
      send("report", { yourMove: ["Sign in"] }),
      send("answer", {}, { details: [{ id: "a", label: "A", body_md: "b" }] }),
    ];
    for (const row of rows) expect(sweep([user(), typed(REPLY.repeat(4)), row]).echoed[2]).toBe(false);
  });

  it("shows a lone short line that is the turn's only text", () => {
    expect(sweep([user(), tool(REPORT), typed("Done.")]).closing[2]).toBe(false);
  });
});

describe("the Chat detail setting", () => {
  beforeEach(() => {
    remote = false;
    stored = {};
    document.body.innerHTML = "";
  });

  it("is Detailed until it says Normal, and a phone is always Normal", () => {
    expect(readChatDetail({})).toBe("detailed");
    expect(isDetailedView()).toBe(true);
    stored = { chatDetail: "normal" };
    expect(isDetailedView()).toBe(false);
    stored = {};
    remote = true;
    expect(isDetailedView()).toBe(false);
  });

  it("is a dropdown in Chat defaults that writes chatDetail", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = await renderChatDefaultsView(root);
    const select = root.querySelector("#chatDefaultsChatDetail");
    expect(select.value).toBe("detailed");
    select.value = "normal";
    select.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(stored.chatDetail).toBe("normal"));
    dispose?.();
  });
});
