// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/features-menu.ts, src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/done-history-modal.ts, src/shared/external-links.ts

// A Plan line's right-click menu: its latest preview, Pause or Resume for its chats, and which ticket
// and todo it carries, or that it has neither. The line itself shows no ids, on the card or in the
// full history.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { backlogSwitch } from "../src/shared/backlog-switch";

// What this file covers leads into the Backlog, which is switched off for now.
backlogSwitch.shown = true;

vi.mock("../src/views/sessions/chat-dashboard/sub-composer.ts", () => ({
  mountSubComposer: () => ({ destroy: () => {}, refreshOfflineState: () => {}, isDraftEmpty: () => true }),
}));

const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { FeaturesCard } = await import("../src/views/sessions/chat-dashboard/features-card.ts");
const { closeLineMenu } = await import("../src/views/sessions/chat-dashboard/features-menu.ts");
const { openDoneHistoryModal } = await import("../src/views/sessions/chat-dashboard/done-history-modal.ts");
const { BACKLOG_OPEN_EVENT } = await import("../src/views/sessions/backlog-panel/backlog-open-event.ts");
const { PREVIEW_OPEN_EVENT } = await import("../src/shared/chat/chat-preview-card.ts");
const { buildFeatures, buildDoneFeatures } = await import("../src/shared/chat/dashboard/features-model.ts");

const URL_5001 = "https://app.shortcut.com/acme/story/5001";
const at = (min) => new Date(Date.UTC(2026, 10, 23, 10, min)).toISOString();
const item = (id, name, kind, startMin) => ({
  id, name, kind, closing: false, model: "claude-sonnet-5-5", effort: "high", progress: kind,
  startedAt: at(startMin), finishedAt: kind === "finished" ? Date.parse(at(startMin)) : null, ring: null, hover: null,
});
const line = (name, todoId, kind = "working") => ({ item: item(name, name, kind, 1), todoId, title: name });

if (!globalThis.CSS) globalThis.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };

let calls;
let todos;
let opened;
let live;
let pushed;
let refuse;
window.addEventListener(BACKLOG_OPEN_EVENT, (e) => todos.push(e.detail.id));
window.addEventListener(PREVIEW_OPEN_EVENT, (e) => opened.push(e.detail.slug));
beforeEach(() => {
  closeLineMenu();
  document.body.innerHTML = "";
  calls = [];
  todos = [];
  opened = [];
  live = {};
  pushed = [];
  refuse = null;
  globalThis.window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === refuse) throw new Error("no such chat");
        return cmd === "list_done_history" ? { subs: [], total: 0 } : null;
      },
    },
    event: { listen: async () => () => {} },
  };
  resetTransportForTests();
});

/** A feature's chats under one todo, so they make one line. */
const family = (...chats) => chats.map(([name, kind]) => ({ item: item(name, name, kind, 1), todoId: "pc-77", title: "invite flow" }));
const preview = (owner, slug) => ({ id: slug, slug, title: `The ${slug} page`, session_id: owner });
const frozenCalls = () => calls.filter(([c]) => c === "freeze_session" || c === "unfreeze_session").map(([c, a]) => [c, a.sessionId]);

const mount = (sources, urlOf = () => null) => {
  const section = document.createElement("section");
  section.innerHTML = `<div class="cdash-h pf-top"></div><div class="pf-host"></div>`;
  document.body.appendChild(section);
  const card = new FeaturesCard({ cwd: () => null, instance: (id) => live[id], previews: () => pushed, openChat: () => {}, answer: () => {}, correct: () => {}, openHistory: () => {} });
  card.update(section, buildFeatures(sources, urlOf));
  card.redraw = (next) => card.update(section, buildFeatures(next, urlOf));
  return card;
};
const rightClick = (el, init = {}) => {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 50, ...init });
  el.dispatchEvent(e);
  return e;
};
const menu = () => document.querySelector(".pf-line-menu");
const rows = () => [...menu().children].map((c) => [c.tagName, c.textContent]);
const press = (label) => [...menu().querySelectorAll("button")].find((b) => b.textContent === label).click();
const title = () => document.querySelector(".pf-list .pf-title");
const tick = () => new Promise((r) => setTimeout(r, 30));

describe("a Plan line's right-click menu", () => {
  it("lists the line's ticket and todo, in place of the webview's own menu", () => {
    mount([line("sc-5001 invite", "pc-77")], () => URL_5001);
    const e = rightClick(title());
    expect(e.defaultPrevented).toBe(true);
    expect(rows()).toEqual([["BUTTON", "Shortcut sc-5001"], ["BUTTON", "Todo pc-77"]]);
    // The line stays shut: reading its ids is no click on it.
    expect(document.querySelector(".pf-feat").classList.contains("is-open")).toBe(false);
  });

  it("opens the ticket at its address and the todo in the backlog", async () => {
    mount([line("sc-5001 invite", "pc-77")], () => URL_5001);
    rightClick(title());
    press("Shortcut sc-5001");
    await tick();
    expect(calls.filter(([c]) => c === "open_external").map(([, a]) => a)).toEqual([{ url: URL_5001 }]);
    expect(menu()).toBeNull();
    rightClick(title());
    press("Todo pc-77");
    expect(todos).toEqual(["pc-77"]);
    expect(menu()).toBeNull();
  });

  it("names a ticket with no known address without offering anything to press", () => {
    mount([line("sc-5001 invite", null)]);
    rightClick(title());
    expect(rows()).toEqual([["DIV", "Shortcut sc-5001"]]);
    expect(menu().firstElementChild.getAttribute("aria-disabled")).toBe("true");
  });

  it("says so when the line has neither", () => {
    mount([line("contact form", null)]);
    rightClick(title());
    expect(rows()).toEqual([["DIV", "No ticket or todo"]]);
  });

  it("leaves a trail icon to its own chat menu", () => {
    mount([line("sc-5001 invite", "pc-77")]);
    rightClick(document.querySelector(".pf-list .pf-ti i"));
    expect(menu()).toBeNull();
  });

  it("shuts on Escape without the key reaching the page, and on a right-click elsewhere", () => {
    mount([line("contact form", null)]);
    const heard = [];
    const hear = (e) => heard.push(e.key);
    document.addEventListener("keydown", hear);
    rightClick(title());
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(menu()).toBeNull();
    expect(heard).toEqual([]);
    rightClick(title());
    rightClick(document.body);
    expect(menu()).toBeNull();
    // Shut, it holds on to nothing: the next Escape is the page's again.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(heard).toEqual(["Escape"]);
    document.removeEventListener("keydown", hear);
  });

  it("hands the first item the focus when no right button opened it, and gives it back to the line", () => {
    mount([line("contact form", "pc-77")]);
    const row = document.querySelector(".pf-list .pf-row");
    rightClick(row, { button: 0 });
    expect(document.activeElement.textContent).toBe("Todo pc-77");
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(row);
  });

  it("lets the menu key reach a row with nothing to press, so it is read out", () => {
    mount([line("contact form", null)]);
    rightClick(document.querySelector(".pf-list .pf-row"), { button: 0 });
    expect(document.activeElement.getAttribute("role")).toBe("menuitem");
    expect(document.activeElement.textContent).toBe("No ticket or todo");
  });

  it("finds the line again for the focus when a redraw replaced it under the open menu", () => {
    const card = mount([line("contact form", "pc-77")]);
    const old = document.querySelector(".pf-list .pf-row");
    rightClick(old, { button: 0 });
    card.redraw([line("contact form", "pc-77", "asking")]);
    expect(old.isConnected).toBe(false);
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(document.querySelector(".pf-list .pf-row"));
  });

  it("gives the focus back to the line when an item is chosen from the keyboard", () => {
    mount([line("sc-5001 invite", null)], () => URL_5001);
    const row = document.querySelector(".pf-list .pf-row");
    rightClick(row, { button: 0 });
    document.activeElement.click();
    expect(document.activeElement).toBe(row);
  });

  it("goes with the card that drew its line", () => {
    const card = mount([line("contact form", null)]);
    rightClick(title());
    card.detach();
    expect(menu()).toBeNull();
  });

  it("offers the latest preview any chat of the line pushed, above the ids", () => {
    pushed = [preview("elsewhere", "other"), preview("review", "second"), preview("build", "first")];
    mount(family(["build", "finished"], ["review", "working"]));
    rightClick(title());
    expect([...menu().children].map((c) => c.textContent || c.getAttribute("role"))).toEqual(["Latest preview", "separator", "Todo pc-77"]);
    expect(menu().firstElementChild.title).toBe("The second page");
    press("Latest preview");
    expect(opened).toEqual(["second"]);
    expect(menu()).toBeNull();
  });

  it("offers no preview, and no separator, to a line that pushed none", () => {
    pushed = [preview("elsewhere", "other")];
    mount(family(["build", "working"]));
    rightClick(title());
    expect(rows()).toEqual([["BUTTON", "Todo pc-77"]]);
  });

  it("pauses every chat Joe has not paused, running or not, leaving the asking, finished, mirrored and app-frozen ones", async () => {
    // `capped` is the daemon's own freeze after a refused turn: it queued that chat's resume itself.
    live = {
      build: {}, wait: {}, idle: {}, limit: {}, ask: {}, old: {}, capped: { frozen: true, auto_frozen: true }, far: { machine: { id: "m", label: "PC 2" } },
    };
    mount(family(["build", "working"], ["wait", "queued"], ["idle", "stopped"], ["limit", "limited"], ["ask", "asking"], ["old", "finished"], ["capped", "paused"], ["far", "working"]));
    rightClick(title());
    expect(rows().map(([, t]) => t)).toEqual(["Pause4 chats", "", "Todo pc-77"]);
    press("Pause4 chats");
    await tick();
    expect(frozenCalls()).toEqual([["freeze_session", "build"], ["freeze_session", "idle"], ["freeze_session", "limit"], ["freeze_session", "wait"]]);
    expect(menu()).toBeNull();
  });

  it("offers Pause alone while any chat is not paused, beside ones Joe paused", async () => {
    live = { build: { frozen: true }, review: {} };
    mount(family(["build", "paused"], ["review", "queued"]));
    rightClick(title());
    expect(rows().map(([, t]) => t)).toEqual(["Pause", "", "Todo pc-77"]);
    press("Pause");
    await tick();
    expect(frozenCalls()).toEqual([["freeze_session", "review"]]);
  });

  it("offers Resume alone once Joe paused them all, a queued one included", async () => {
    live = { build: { frozen: true }, wait: { frozen: true }, old: { frozen: true }, capped: { frozen: true, auto_frozen: true } };
    mount(family(["build", "paused"], ["wait", "queued"], ["old", "finished"], ["capped", "paused"]));
    rightClick(title());
    expect(rows().map(([, t]) => t)).toEqual(["Resume2 chats", "", "Todo pc-77"]);
    press("Resume2 chats");
    await tick();
    expect(frozenCalls().map(([c, id]) => `${c} ${id}`).sort()).toEqual(["unfreeze_session build", "unfreeze_session wait"]);
  });

  it("offers neither to a line only the app froze", () => {
    live = { capped: { frozen: true, auto_frozen: true } };
    mount(family(["capped", "paused"]));
    rightClick(title());
    expect(rows()).toEqual([["BUTTON", "Todo pc-77"]]);
  });

  it("leaves a chat that raised a question while the menu was open", async () => {
    live = { build: {}, review: {} };
    const card = mount(family(["build", "working"], ["review", "working"]));
    rightClick(title());
    card.redraw(family(["build", "asking"], ["review", "working"]));
    press("Pause2 chats");
    await tick();
    expect(frozenCalls()).toEqual([["freeze_session", "review"]]);
  });

  it("still pauses a line that was filed under another todo while its menu was open", async () => {
    live = { build: {}, review: {} };
    const sources = family(["build", "working"], ["review", "working"]);
    const card = mount(sources);
    rightClick(title());
    card.redraw(sources.map((s) => ({ ...s, todoId: "pc-78" })));
    press("Pause2 chats");
    await tick();
    expect(frozenCalls()).toEqual([["freeze_session", "build"], ["freeze_session", "review"]]);
  });

  it("says when a pause did not go through", async () => {
    live = { build: {} };
    refuse = "freeze_session";
    mount(family(["build", "working"]));
    document.body.insertAdjacentHTML("beforeend", `<div id="toastStack"></div>`);
    rightClick(title());
    press("Pause");
    await tick();
    expect(document.body.textContent).toContain("Could not pause it: Error: no such chat");
  });

  it("opens the full history's preview after shutting the modal", async () => {
    const done = buildDoneFeatures([], undefined, [{ ...line("old job", "pc-12", "finished"), gone: true }]);
    openDoneHistoryModal({ sessionId: "main", shown: done, rows: () => done, openChat: () => {}, previews: () => [preview("old job", "report")] });
    await tick();
    rightClick(document.querySelector(".pf-hm .pf-title"));
    expect(rows().map(([, t]) => t)).toEqual(["Latest preview", "", "Todo pc-12"]);
    press("Latest preview");
    expect(opened).toEqual(["report"]);
    await new Promise((r) => setTimeout(r, 250));
    expect(document.querySelector(".pf-hm")).toBeNull();
  });

  it("opens inside the full history's modal, and shuts the modal when its todo opens", async () => {
    const done = buildDoneFeatures([], undefined, [{ ...line("old job", "pc-12", "finished"), gone: true }]);
    openDoneHistoryModal({ sessionId: "main", shown: done, rows: () => done, openChat: () => {}, previews: () => [] });
    await tick();
    rightClick(document.querySelector(".pf-hm .pf-title"));
    // Inside the host: the modal's input lock blurs whatever sits outside it.
    expect(menu().parentElement.id).toBe("modal-host");
    press("Todo pc-12");
    expect(todos).toEqual(["pc-12"]);
    await new Promise((r) => setTimeout(r, 250));
    expect(document.querySelector(".pf-hm")).toBeNull();
  });
});
