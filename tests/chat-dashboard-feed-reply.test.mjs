// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-html.ts, src/views/sessions/chat-dashboard/feed-reply.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/chat-dashboard/sub-composer.ts, src/shared/chat/composer.ts

// Reply on a Feed row, end to end in a real dashboard and a real Composer (docs/chat-dashboard-feed-spec.md,
// section 7): a reply to this chat's own row goes to this chat led by `> Re: <verdict>`; a reply to a live
// sub's row goes to that sub only (the main chat's send path never runs and its transcript gets no line);
// a sub that is closed, merged or gone falls back to this chat with the `(from <sub>)` lead and is never written to.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";
import { tauriMock } from "./helpers/composer-mount.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { setSettings } = await import("../src/shared/state.ts");
const { ChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
const { thinkingBarHtml } = await import("../src/views/sessions/session-thinking-bar.ts");
const { setAnswersApi } = await import("../src/views/sessions/chat-dashboard/answers-api.ts");
const { setFeedApi } = await import("../src/views/sessions/chat-dashboard/feed-api.ts");
const { emptyStore } = await import("../src/shared/chat/dashboard/answers-model.ts");
const { Composer } = await import("../src/shared/chat/composer.ts");
const { state } = await import("../src/views/sessions/state.ts");

Element.prototype.scrollIntoView ??= () => {};

const SEND = "mcp__cc_conductor__send_message";
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{}" }, is_error: false, timestamp: 0 });
const send = (input, id) => [toolUseEvent(SEND, input, id), ok(id)];
const feed = (r, events) => { for (const ev of events) r.handleEvent(ev); };

let marks;
let invoke;
let composers;
beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  invoke = tauriMock();
  resetTransportForTests();
  setSettings({});
  marks = [];
  composers = [];
  setFeedApi({
    async load() { return { dismissed: {}, restored: {} }; },
    async mark(_sid, keys, st) { marks.push({ keys, state: st }); return { dismissed: Object.fromEntries(keys.map((k) => [k, 1])), restored: {} }; },
    async context() { return { started_by: null, earlier: [], has_more: false }; },
  });
  setAnswersApi({ async load() { return { store: emptyStore(), threads: [] }; }, async mark() { return emptyStore(); }, async rewrite() { return emptyStore(); }, async prewarm() {}, async send() { throw new Error("no"); } });
  state.sessions = [];
});
afterEach(() => {
  for (const c of composers) c.destroy();
  state.composer = null;
  state.sessions = [];
  setFeedApi(null);
  setAnswersApi(null);
  delete globalThis.window.__TAURI__;
});

/** A pane with a real dashboard and a real Composer over the chat's own send path (`onSend`). */
function mountPane(onSend) {
  const pane = document.createElement("div");
  pane.className = "session-pane";
  pane.innerHTML = `<div class="session-messages"></div><div class="composer-shell">${thinkingBarHtml()}<div class="session-composer"></div></div>`;
  document.body.appendChild(pane);
  const r = new ChatRenderer(pane.querySelector(".session-messages"));
  r.sessionId = "chat-1";
  const dash = new ChatDashboard(pane, r);
  const composer = new Composer(pane.querySelector(".session-composer"), { onSend });
  composer.setSessionId("chat-1");
  composers.push(composer);
  state.composer = composer;
  return { pane, r, dash, composer };
}
const row = (pane, key) => pane.querySelector(`.fd-row[data-fd-key="${key}"]`);
const drawn = (pane, n) => vi.waitFor(() => expect(pane.querySelectorAll(".fd-row:not(.is-leaving)")).toHaveLength(n), { timeout: 3000 });
const typeInto = (textarea, value) => {
  textarea.value = value;
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
};
const enter = (textarea) => textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
const texts = (blocks) => blocks.map((b) => b.text);
const subSends = () => invoke.mock.calls.filter(([cmd, args]) => cmd === "send_message" && args?.sessionId === "sub-1");

const subAnswer = { id: "sub-card-1", ts: 5000, parent_id: "chat-1", kind: "answer", sub_id: "sub-1", sub_name: "phone-ime", verdict: "Swipe is fixed", text: "The composer no longer grabs focus." };
const liveSub = (over = {}) => ({ session_id: "sub-1", subchat_of: "chat-1", ended_at: null, cwd: "/work/sub-1", ...over });

function ownAndSubRows(r) {
  feed(r, [userEvent("go"), ...send({ kind: "answer", verdict: "It copies Shortcut's shape", text: "Same interface." }, "a1")]);
  r.onSubCardFrame({ session_id: "chat-1", card: subAnswer });
}

describe("Feed reply", () => {
  it("quotes the row in the strip when Reply is clicked, and sends this chat's own row to this chat led by the quote", async () => {
    const onSend = vi.fn(async () => {});
    const { pane, r, composer } = mountPane(onSend);
    feed(r, [userEvent("go"), ...send({ kind: "answer", verdict: "It copies Shortcut's shape", text: "Same interface." }, "a1")]);
    await drawn(pane, 1);
    row(pane, "a1").querySelector(".fd-reply").click();
    const strip = pane.querySelector(".composer-reply");
    expect(strip.hidden).toBe(false);
    expect(strip.querySelector(".composer-reply-v").textContent).toBe("It copies Shortcut's shape");
    expect(strip.dataset.tone).toBe("primary");
    typeInto(composer.textarea ?? pane.querySelector(".composer-textarea"), "ship it");
    enter(pane.querySelector(".composer-textarea"));
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(texts(onSend.mock.calls[0][0])).toEqual(["> Re: It copies Shortcut's shape\n\nship it"]);
    // Sending clears the row: the daemon is told it was dismissed.
    await vi.waitFor(() => expect(marks).toEqual([{ keys: ["a1"], state: "dismissed" }]), { timeout: 3000 });
    expect(strip.hidden).toBe(true);
  });

  it("sends a reply to a live sub's row to that sub only: this chat's send path never runs", async () => {
    state.sessions = [liveSub()];
    const onSend = vi.fn(async () => {});
    const { pane, r } = mountPane(onSend);
    ownAndSubRows(r);
    await drawn(pane, 2);
    const subRow = pane.querySelector(`.fd-row[data-fd-key="${subAnswer.id}"]`);
    expect(subRow).not.toBeNull();
    subRow.querySelector(".fd-reply").click();
    expect(pane.querySelector(".composer-reply-note").textContent).toBe("to phone-ime only");
    const ta = pane.querySelector(".composer-textarea");
    typeInto(ta, "also check the phone");
    enter(ta);
    await vi.waitFor(() => expect(subSends()).toHaveLength(1));
    const [, args] = subSends()[0];
    expect(texts(args.blocks)).toEqual(["also check the phone"]);
    expect(args.cwd).toBe("/work/sub-1");
    // The main chat is not told: nothing went through its own send path, and no send_message names it.
    expect(onSend).not.toHaveBeenCalled();
    expect(invoke.mock.calls.filter(([cmd, a]) => cmd === "send_message" && a?.sessionId === "chat-1")).toHaveLength(0);
    await vi.waitFor(() => expect(marks).toEqual([{ keys: [subAnswer.id], state: "dismissed" }]), { timeout: 3000 });
  });

  it("falls back to this chat with the (from <sub>) lead when the sub is gone, and never writes to the sub", async () => {
    state.sessions = [];
    const onSend = vi.fn(async () => {});
    const { pane, r } = mountPane(onSend);
    ownAndSubRows(r);
    await drawn(pane, 2);
    pane.querySelector(`.fd-row[data-fd-key="${subAnswer.id}"] .fd-reply`).click();
    expect(pane.querySelector(".composer-reply-note").textContent).toBe("phone-ime is gone: to this chat");
    const ta = pane.querySelector(".composer-textarea");
    typeInto(ta, "who has this now?");
    enter(ta);
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(texts(onSend.mock.calls[0][0])).toEqual(["> Re: Swipe is fixed (from phone-ime)\n\nwho has this now?"]);
    expect(subSends()).toHaveLength(0);
  });

  it("treats a sub that ended, a sub that merged and a sub moved out of this chat as gone", async () => {
    for (const sub of [liveSub({ ended_at: "2026-11-29T09:00:00Z" }), liveSub({ subchat_of: null })]) {
      document.body.innerHTML = "";
      state.sessions = [sub];
      const onSend = vi.fn(async () => {});
      const { pane, r } = mountPane(onSend);
      ownAndSubRows(r);
      await drawn(pane, 2);
      pane.querySelector(`.fd-row[data-fd-key="${subAnswer.id}"] .fd-reply`).click();
      typeInto(pane.querySelector(".composer-textarea"), "hello");
      enter(pane.querySelector(".composer-textarea"));
      await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(subSends()).toHaveLength(0);
    }
    // Merged: the sub's newest finish card says its commits landed.
    document.body.innerHTML = "";
    state.sessions = [liveSub()];
    const onSend = vi.fn(async () => {});
    const { pane, r } = mountPane(onSend);
    ownAndSubRows(r);
    r.subCardPool.push({ id: "fin-1", ts: 6000, parent_id: "chat-1", kind: "finish", sub_id: "sub-1", sub_name: "phone-ime", verdict: "Done", text: "t", facts: { merged: true } });
    await drawn(pane, 2);
    pane.querySelector(`.fd-row[data-fd-key="${subAnswer.id}"] .fd-reply`).click();
    typeInto(pane.querySelector(".composer-textarea"), "after the merge");
    enter(pane.querySelector(".composer-textarea"));
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(texts(onSend.mock.calls[0][0])[0]).toContain("(from phone-ime)");
    expect(subSends()).toHaveLength(0);
  });

  it("never wakes a sub that closed between the click and the send: the strip falls back to this chat", async () => {
    state.sessions = [liveSub()];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onSend = vi.fn(async () => {});
    const { pane, r } = mountPane(onSend);
    ownAndSubRows(r);
    await drawn(pane, 2);
    pane.querySelector(`.fd-row[data-fd-key="${subAnswer.id}"] .fd-reply`).click();
    expect(pane.querySelector(".composer-reply-note").textContent).toBe("to phone-ime only");
    state.sessions = [liveSub({ ended_at: "2026-11-29T09:00:00Z" })];
    const ta = pane.querySelector(".composer-textarea");
    typeInto(ta, "still there?");
    enter(ta);
    await vi.waitFor(() => expect(pane.querySelector(".composer-reply-note").textContent).toBe("phone-ime is gone: to this chat"));
    expect(subSends()).toHaveLength(0);
    expect(ta.value).toBe("still there?");
    enter(ta);
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(texts(onSend.mock.calls[0][0])).toEqual(["> Re: Swipe is fixed (from phone-ime)\n\nstill there?"]);
    expect(subSends()).toHaveLength(0);
  });

  it("replies on R from a focused row", async () => {
    const { pane, r } = mountPane(vi.fn(async () => {}));
    feed(r, [userEvent("go"), ...send({ kind: "answer", verdict: "It copies Shortcut's shape", text: "Same interface." }, "a1")]);
    await drawn(pane, 1);
    const el = row(pane, "a1");
    el.focus();
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true }));
    expect(pane.querySelector(".composer-reply").hidden).toBe(false);
    expect(pane.querySelector(".composer-reply-v").textContent).toBe("It copies Shortcut's shape");
  });
});
