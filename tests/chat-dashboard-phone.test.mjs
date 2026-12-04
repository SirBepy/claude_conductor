// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/chat-dashboard/phone-pages.ts, src/views/sessions/chat-dashboard/chat-view-pref.ts, src/shared/chat/dashboard/phone-counts.ts

// A main chat on the phone draws the dashboard as three swipe pages: the
// transcript and message box on Chat, the left column on Needs you (the one it
// opens on) and the right column on Progress. Any other chat keeps Messages.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { setSettings } = await import("../src/shared/state.ts");
const { attachChatDashboard, chatDashboardSessionsChanged, currentChatDashboard, detachChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { waitsOnJoe } = await import("../src/shared/chat/dashboard/phone-counts.ts");
const { thinkingBarHtml } = await import("../src/views/sessions/session-thinking-bar.ts");
const { state } = await import("../src/views/sessions/state.ts");

const SEND = "mcp__cc_conductor__send_message";
let seq = 0;
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{}" }, is_error: false, timestamp: 0 });
const send = (input) => { const id = `m${++seq}`; return [toolUseEvent(SEND, input, id), ok(id)]; };
const settled = (check) => vi.waitFor(check, { timeout: 5000, interval: 5 });

const MAIN = "main-1";
const sub = { session_id: "sub-1", subchat_of: MAIN, busy: true };

beforeEach(() => {
  document.body.innerHTML = "";
  // No __TAURI__: the remote (phone) transport.
  globalThis.window.__TAURI__ = undefined;
  globalThis.window.matchMedia = (q) => ({ matches: q.includes("max-width"), media: q, addEventListener() {}, removeEventListener() {} });
  globalThis.fetch = vi.fn(async () => { throw new Error("offline"); });
  resetTransportForTests();
  setSettings({ chatView: "messages" });
  state.sessions = [{ session_id: MAIN }, sub];
});
afterEach(() => {
  detachChatDashboard();
  state.sessions = [];
});

function mountPane() {
  const pane = document.createElement("div");
  pane.className = "session-pane";
  pane.innerHTML = `<header class="session-header"></header><div class="session-statusbar-host"></div><div class="session-messages"></div><div class="next-chip-slot"></div><div class="composer-shell">${thinkingBarHtml()}<div class="session-composer"></div></div>`;
  document.body.appendChild(pane);
  const r = new ChatRenderer(pane.querySelector(".session-messages"));
  r.sessionId = MAIN;
  return { pane, r };
}

const classes = (el) => [...el.children].map((c) => c.classList[0]);
const tab = (pane, label) => [...pane.querySelectorAll(".cdp-tab")].find((t) => t.textContent.startsWith(label));

describe("phone dashboard pages", () => {
  it("puts the transcript and message box on Chat and the two columns on their own pages, opening on Needs you", () => {
    const { pane, r } = mountPane();
    attachChatDashboard(pane, r);
    expect(pane.getAttribute("data-chat-view")).toBe("pages");
    expect(classes(pane)).toEqual(["session-header", "session-statusbar-host", "cdp-tabs", "cdp-scroller"]);
    expect(classes(pane.querySelector(".cdp-chat"))).toEqual(["session-messages", "next-chip-slot", "composer-shell"]);
    const pages = [...pane.querySelectorAll(".cdp-col")];
    expect(pages.map((p) => p.querySelector(".cdash-col").classList[1])).toEqual(["cdash-left", "cdash-right"]);
    expect(pane.querySelectorAll(".cdp-tab")).toHaveLength(3);
    expect(tab(pane, "Needs you").getAttribute("aria-selected")).toBe("true");
  });

  it("selects the tab Joe taps and keeps that page across a redraw", async () => {
    const { pane, r } = mountPane();
    attachChatDashboard(pane, r);
    tab(pane, "Progress").click();
    for (const ev of [userEvent("hi"), ...send({ kind: "blocker", verdict: "Stuck", text: "no token" })]) r.handleEvent(ev);
    await settled(() => expect(pane.querySelector(".cdash-left .fd-row")).not.toBeNull());
    expect(tab(pane, "Progress").getAttribute("aria-selected")).toBe("true");
  });

  it("counts what waits on Joe on Needs you and the working subs on Progress, and shows no zero", async () => {
    const { pane, r } = mountPane();
    attachChatDashboard(pane, r);
    const needs = () => tab(pane, "Needs you").querySelector(".cdp-count");
    expect(needs().hidden).toBe(true);
    for (const ev of [userEvent("hi"), ...send({ kind: "answer", verdict: "Yes", text: "it works" })]) r.handleEvent(ev);
    await settled(() => expect(pane.querySelector(".cdash-left .fd-row")).not.toBeNull());
    expect(needs().hidden).toBe(true);
    for (const ev of [userEvent("and now?"), ...send({ kind: "blocker", verdict: "Stuck", text: "no token" })]) r.handleEvent(ev);
    await settled(() => expect(needs().textContent).toBe("1"));
    await settled(() => expect(tab(pane, "Progress").querySelector(".cdp-count").textContent).toBe("1"));
  });

  it("draws the pages only once the chat is known to be a main chat", () => {
    state.sessions = [{ session_id: MAIN }];
    const { pane, r } = mountPane();
    const before = pane.innerHTML;
    expect(attachChatDashboard(pane, r)).toBeNull();
    expect(pane.innerHTML).toBe(before);
    state.sessions = [{ session_id: MAIN }, sub];
    chatDashboardSessionsChanged();
    expect(pane.getAttribute("data-chat-view")).toBe("pages");
  });

  it("gives the pane its rows back when it stops being phone-sized", () => {
    const { pane, r } = mountPane();
    const before = classes(pane);
    attachChatDashboard(pane, r);
    globalThis.window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
    chatDashboardSessionsChanged();
    expect(classes(pane)).toEqual(before);
    expect(pane.hasAttribute("data-chat-view")).toBe(false);
  });

  it("leaves nothing of itself on a pane that is rebuilt for the next chat", async () => {
    const { pane, r } = mountPane();
    attachChatDashboard(pane, r);
    pane.classList.add("cdp-chips-open");
    pane.innerHTML = `<div class="session-messages"></div>`;
    await settled(() => expect(pane.hasAttribute("data-chat-view")).toBe(false));
    expect(pane.classList.contains("cdp-chips-open")).toBe(false);
    expect(pane.style.getPropertyValue("--cdp-bar-h")).toBe("");
    expect(currentChatDashboard()).toBeNull();
    expect(classes(pane)).toEqual(["session-messages"]);
  });

  it("stays on Chat, still focused, when it appears or leaves while Joe is typing", () => {
    const { pane, r } = mountPane();
    const box = document.createElement("textarea");
    pane.querySelector(".session-composer").appendChild(box);
    box.focus();
    attachChatDashboard(pane, r);
    expect(tab(pane, "Chat").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(box);
    detachChatDashboard();
    expect(document.activeElement).toBe(box);
  });

  it("clears room for a pinned permission card, and has the transcript measure it again on arriving at Chat", () => {
    let resized;
    globalThis.ResizeObserver = class { constructor(cb) { resized = cb; } observe() {} disconnect() {} };
    const { pane, r } = mountPane();
    const host = document.createElement("div");
    host.id = "prompt-card-host";
    host.className = "prompt-card-host--composer";
    host.innerHTML = `<div class="prompt-card"></div>`;
    Object.defineProperty(host.firstChild, "offsetHeight", { value: 120 });
    pane.querySelector(".session-composer").appendChild(host);
    const measured = vi.fn();
    host.addEventListener("prompt-card-peek-settled", measured);
    attachChatDashboard(pane, r);
    const scroller = pane.querySelector(".cdp-scroller");
    Object.defineProperty(scroller, "clientWidth", { value: 300 });
    Object.defineProperty(scroller, "scrollLeft", { value: 300, writable: true });
    resized();
    expect(pane.style.getPropertyValue("--cdp-bar-h")).toBe("128px");
    expect(measured).not.toHaveBeenCalled();
    scroller.scrollLeft = 0;
    scroller.dispatchEvent(new Event("scroll"));
    scroller.dispatchEvent(new Event("scroll"));
    expect(measured).toHaveBeenCalledTimes(1);
    delete globalThis.ResizeObserver;
  });
});

describe("the Needs you number", () => {
  const rows = (events) => {
    const r = new ChatRenderer(document.createElement("div"));
    for (const ev of events) r.handleEvent(ev);
    return r.messages;
  };

  it("leaves out answers, reports and dismissed rows, and counts the open question", () => {
    const messages = rows([
      userEvent("one"), ...send({ kind: "answer", verdict: "Yes", text: "ok" }),
      userEvent("two"), ...send({ kind: "report", verdict: "Done", text: "built" }),
      userEvent("three"), ...send({ kind: "do_this", verdict: "Log in", text: "open the page" }),
    ]);
    const input = { messages, plans: [], busy: false };
    expect(waitsOnJoe(deriveDashboard(input), input)).toBe(1);
    const doThis = deriveDashboard(input).left.find((z) => z.id === "feed").state.live.find((row) => row.kind === "do_this");
    const dismissed = { ...input, feed: { dismissed: new Set([doThis.key]), restored: new Set() } };
    expect(waitsOnJoe(deriveDashboard(dismissed), dismissed)).toBe(0);
    const asking = { ...input, openCard: { id: "q1", questions: ["Which one?"] } };
    expect(waitsOnJoe(deriveDashboard(asking), asking)).toBe(2);
  });
});
