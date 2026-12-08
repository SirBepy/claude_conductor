// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-motion.ts, src/views/sessions/chat-dashboard/feed-html.ts

// What moves when a Feed row leaves or comes back: no other row is recreated, moved or replayed, the
// dismissed row swipes out where it stands, and the list closes over it. jsdom has no Web Animations,
// so `Element.prototype.animate` records what was asked of it.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { setSettings } = await import("../src/shared/state.ts");
const { ChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
const { thinkingBarHtml } = await import("../src/views/sessions/session-thinking-bar.ts");
const { setAnswersApi } = await import("../src/views/sessions/chat-dashboard/answers-api.ts");
const { setFeedApi } = await import("../src/views/sessions/chat-dashboard/feed-api.ts");
const { emptyStore } = await import("../src/shared/chat/dashboard/answers-model.ts");
const { FeedRail } = await import("../src/views/sessions/chat-dashboard/feed-rail.ts");
const { resetRecaps } = await import("../src/views/sessions/chat-dashboard/feed-recap.ts");

Element.prototype.scrollIntoView ??= () => {};

const SEND = "mcp__cc_conductor__send_message";
const DAY = 86_400_000;

let db;
let calls;
let reduced;
let narrow;
beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  localStorage.clear();
  resetTransportForTests();
  setSettings({});
  db = { dismissed: {}, restored: {}, cards: [], settled: false };
  const maps = () => ({ dismissed: { ...db.dismissed }, restored: { ...db.restored }, recaps: [...db.cards] });
  setFeedApi({
    async load() { return maps(); },
    async mark(_sid, keys, state) {
      for (const k of keys) {
        if (state === "dismissed") { db.dismissed[k] = 1; delete db.restored[k]; }
        else { db.restored[k] = 1; delete db.dismissed[k]; }
      }
      return maps();
    },
    async context() { return { started_by: null, earlier: [], has_more: false }; },
    async recap(_sid, rows) {
      const one = { title: "One left", line: "", urgent: false, keys: rows.map((r) => r.key) };
      return db.settled ? { read: [], settled: [one] } : { read: [one], settled: [] };
    },
    async keepRecap(_sid, cards, keys, undoing) {
      const ids = cards.map((c) => c.key);
      db.cards = db.cards.filter((c) => !ids.includes(c.key));
      if (undoing) {
        for (const k of ids) delete db.dismissed[k];
        for (const k of keys) { delete db.dismissed[k]; db.restored[k] = 1; }
        return maps();
      }
      db.cards.push(...cards);
      for (const k of [...keys, ...cards.filter((c) => c.settled).map((c) => c.key)]) db.dismissed[k] = 1;
      return maps();
    },
  });
  setAnswersApi({ async load() { return { store: emptyStore(), threads: [] }; }, async mark() { return emptyStore(); }, async rewrite() { return emptyStore(); }, async prewarm() {}, async send() { throw new Error("no"); } });
  calls = [];
  reduced = false;
  narrow = false;
  Element.prototype.animate = function (frames, opts) {
    calls.push({ el: this, frames, opts, hadCard: !!this.querySelector(".fd-dcard") });
    return { cancel() {} };
  };
  window.matchMedia = (q) => ({ matches: (reduced && q.includes("reduced-motion")) || (narrow && q.includes("max-width")), media: q, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  resetRecaps();
  setFeedApi(null);
  setAnswersApi(null);
  delete Element.prototype.animate;
  delete window.matchMedia;
});

function mount(events) {
  const pane = document.createElement("div");
  pane.className = "session-pane";
  pane.innerHTML = `<div class="session-messages"></div><div class="composer-shell">${thinkingBarHtml()}<div class="session-composer"></div></div>`;
  document.body.appendChild(pane);
  const r = new ChatRenderer(pane.querySelector(".session-messages"));
  r.sessionId = "chat-1";
  const dash = new ChatDashboard(pane, r);
  for (const ev of events) r.handleEvent(ev);
  return { pane, r, dash };
}

const send = (id, kind, at) => [
  { ...toolUseEvent(SEND, { kind, verdict: `Row ${id}`, text: "Text." }, id), timestamp: at },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{}" }, is_error: false, timestamp: at },
];
/** Newest first on screen: c, b, a. */
const today = () => [userEvent("go"), ...send("a", "answer", Date.now() - 3000), ...send("b", "do_this", Date.now() - 2000), ...send("c", "blocker", Date.now() - 1000)];
/** b and c today, a yesterday: the list draws day headers. */
const twoDays = () => [userEvent("go"), ...send("a", "answer", Date.now() - DAY), ...send("b", "do_this", Date.now() - 2000), ...send("c", "blocker", Date.now() - 1000)];

const list = (pane) => pane.querySelector(".fd-list");
const item = (pane, key) => list(pane).querySelector(`:scope > [data-fd-item="${key}"]`);
const order = (pane) => [...list(pane).children].map((el) => el.dataset.fdItem);
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
async function ready(pane, n = 3) {
  await vi.waitFor(() => expect(pane.querySelectorAll(".fd-row")).toHaveLength(n), { timeout: 3000 });
  calls.length = 0;
}
const x = (pane, key) => item(pane, key).querySelector(".fd-x").click();
const animsOf = (el) => calls.filter((c) => c.el === el);
const collapse = (el) => animsOf(el).find((c) => c.frames.some((f) => f.height === "0px"));
const swipe = (el) => animsOf(el.firstElementChild).find((c) => c.frames.some((f) => f.transform === "translateX(105%)"));
const undo = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));

/** Every item the list drops or takes in from now on: a moved node shows as both. */
function watchList(pane) {
  const log = [];
  const obs = new MutationObserver((recs) => {
    for (const r of recs) {
      r.removedNodes.forEach((n) => log.push(`-${n.dataset?.fdItem}`));
      r.addedNodes.forEach((n) => log.push(`+${n.dataset?.fdItem}`));
    }
  });
  obs.observe(list(pane), { childList: true });
  return log;
}

describe("Feed motion", () => {
  it("dismissing the top row moves no other row: it leaves from its own place", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const [c, b, a] = ["c", "b", "a"].map((k) => item(pane, k));
    const bRow = b.firstElementChild;
    const log = watchList(pane);
    x(pane, "c");
    await wait(60);
    expect(order(pane)).toEqual(["c", "b", "a"]);
    expect(log).toEqual([]);
    expect(item(pane, "b")).toBe(b);
    expect(b.firstElementChild).toBe(bRow);
    expect(item(pane, "a")).toBe(a);
    await vi.waitFor(() => expect(order(pane)).toEqual(["b", "a"]), { timeout: 3000 });
    expect(log).toEqual(["-c"]);
    expect(c.isConnected).toBe(false);
  });

  it("drops the entrance class once it ran, so a later move cannot replay it", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    expect(b.classList.contains("is-new")).toBe(true);
    b.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(b.classList.contains("is-new")).toBe(false);
  });

  it("swipes the dismissed row out and closes its height, and animates nothing else", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    x(pane, "b");
    await wait(30);
    expect(swipe(b)).toBeTruthy();
    expect(collapse(b)).toBeTruthy();
    expect(calls.every((c) => c.el === b || c.el === b.firstElementChild)).toBe(true);
  });

  it("keeps the header's title and Recap & dismiss when the eye appears", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const title = pane.querySelector(".fd-h");
    const all = pane.querySelector(".fd-all");
    x(pane, "b");
    await vi.waitFor(() => expect(pane.querySelector(".fd-eye")).not.toBeNull(), { timeout: 3000 });
    expect(pane.querySelector(".fd-h")).toBe(title);
    expect(pane.querySelector(".fd-all")).toBe(all);
  });

  it("Ctrl+Z during the exit brings the same node back", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    x(pane, "b");
    await wait(40);
    undo();
    await wait(40);
    expect(item(pane, "b")).toBe(b);
    expect(b.classList.contains("is-leaving")).toBe(false);
    // Past the old exit's removal timer: the revived row stays.
    await wait(450);
    expect(order(pane)).toEqual(["c", "b", "a"]);
    expect(item(pane, "b")).toBe(b);
  });

  it("Ctrl+Z after the exit slides the row back in from the side and opens its height", async () => {
    const { pane } = mount(today());
    await ready(pane);
    x(pane, "b");
    await vi.waitFor(() => expect(item(pane, "b")).toBeNull(), { timeout: 3000 });
    calls.length = 0;
    undo();
    await vi.waitFor(() => expect(item(pane, "b")).not.toBeNull(), { timeout: 3000 });
    const b = item(pane, "b");
    expect(animsOf(b).some((c) => c.frames.some((f) => f.height === "0px"))).toBe(true);
    expect(animsOf(b.firstElementChild).some((c) => c.frames.some((f) => f.transform === "translateX(40%)"))).toBe(true);
    expect(order(pane)).toEqual(["c", "b", "a"]);
  });

  it("collapses a day header with its last row, in place", async () => {
    const { pane } = mount(twoDays());
    await ready(pane);
    expect(order(pane)).toEqual(["day:Today", "c", "b", "day:Yesterday", "a"]);
    const yesterday = item(pane, "day:Yesterday");
    const todayHead = item(pane, "day:Today");
    const log = watchList(pane);
    x(pane, "a");
    await wait(40);
    expect(order(pane)).toEqual(["day:Today", "c", "b", "day:Yesterday", "a"]);
    expect(yesterday.classList.contains("is-leaving")).toBe(true);
    expect(collapse(yesterday)).toBeTruthy();
    // One day left: its header goes too, by the same exit.
    expect(collapse(todayHead)).toBeTruthy();
    expect(log).toEqual([]);
  });

  it("opens the merged card as the recapped rows leave", async () => {
    const { pane } = mount(today());
    await ready(pane);
    pane.querySelector(".fd-all").click();
    await vi.waitFor(() => expect(order(pane).some((k) => k.startsWith("recap:"))).toBe(true), { timeout: 3000 });
    const card = item(pane, order(pane).find((k) => k.startsWith("recap:")));
    const opening = animsOf(card).find((c) => c.frames.some((f) => f.height === "0px"));
    expect(opening, "the card's height opens").toBeTruthy();
    expect(opening.opts.delay).toBeGreaterThan(0);
  });

  it("staggers Recap & dismiss and grows the empty note in as the rows go", async () => {
    // Everything already dealt with: no card is left to show.
    db.settled = true;
    const { pane } = mount(today());
    await ready(pane);
    const items = ["c", "b", "a"].map((k) => item(pane, k));
    pane.querySelector(".fd-all").click();
    await vi.waitFor(() => expect(swipe(items[0])).toBeTruthy(), { timeout: 3000 });
    const delays = items.map((el) => swipe(el).opts.delay);
    expect(delays[0]).toBe(0);
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[2]).toBeGreaterThan(delays[1]);
    expect(delays[2]).toBeLessThanOrEqual(250);
    const empty = item(pane, "empty");
    expect(animsOf(empty).some((c) => c.frames.some((f) => f.height === "0px"))).toBe(true);
    await vi.waitFor(() => expect(order(pane)).toEqual(["empty"]), { timeout: 3000 });
  });

  it("takes rapid dismisses at once, each with no queue delay", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const c = item(pane, "c");
    const b = item(pane, "b");
    x(pane, "c");
    x(pane, "b");
    expect(swipe(c).opts.delay).toBe(0);
    expect(swipe(b).opts.delay).toBe(0);
    await vi.waitFor(() => expect(order(pane)).toEqual(["a"]), { timeout: 3000 });
  });

  it("lets a dismissed row go when the pointer leaves before the Feed derived again", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    const host = pane.querySelector(".fd-host");
    host.dispatchEvent(new Event("pointerenter"));
    const button = b.querySelector(".fd-x");
    button.focus();
    button.click();
    // The focused button stays inside the list, so a row turned around here would be held for good.
    host.dispatchEvent(new Event("pointerleave"));
    expect(b.classList.contains("is-leaving")).toBe(true);
    await vi.waitFor(() => expect(item(pane, "b")).toBeNull(), { timeout: 3000 });
    expect(order(pane)).toEqual(["c", "a"]);
  });

  it("lets an undone recap card go when the pointer leaves before the Feed derived again", async () => {
    const { pane } = mount(today());
    await ready(pane);
    pane.querySelector(".fd-all").click();
    await vi.waitFor(() => expect(order(pane)).toHaveLength(1), { timeout: 3000 });
    await vi.waitFor(() => expect(order(pane)[0]).toMatch(/^recap:/), { timeout: 3000 });
    const card = item(pane, order(pane)[0]);
    card.firstElementChild.focus();
    undo();
    pane.querySelector(".fd-host").dispatchEvent(new Event("pointerleave"));
    expect(card.classList.contains("is-leaving")).toBe(true);
    await vi.waitFor(() => expect(card.isConnected).toBe(false), { timeout: 3000 });
  });

  it("only fades under reduced motion", async () => {
    reduced = true;
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    x(pane, "b");
    await wait(30);
    const asked = calls.flatMap((c) => c.frames);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.some((f) => "transform" in f || "height" in f)).toBe(false);
    await vi.waitFor(() => expect(item(pane, "b")).toBeNull(), { timeout: 3000 });
    expect(b.isConnected).toBe(false);
  });

  it("animates out a row another window dismissed, once this window gets focus", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    db.dismissed = { b: 1 };
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(swipe(b)).toBeTruthy(), { timeout: 3000 });
    await vi.waitFor(() => expect(item(pane, "b")).toBeNull(), { timeout: 3000 });
  });

  it("keeps a card unfolded inside a row in it until the row goes, and drops it before a revived row is measured", async () => {
    narrow = true;
    const now = Date.now();
    const detail = { ...toolUseEvent(SEND, { kind: "answer", verdict: "Row a", text: "See [why](#d:d1).", details: [{ id: "d1", label: "Why", body_md: "Because." }] }, "a"), timestamp: now - 3000 };
    const result = { type: "tool_result", tool_use_id: "a", output: { type: "text", text: "{}" }, is_error: false, timestamp: now - 3000 };
    const { pane } = mount([userEvent("go"), detail, result, ...send("b", "do_this", now - 2000), ...send("c", "blocker", now - 1000)]);
    await ready(pane);
    const a = item(pane, "a");
    a.firstElementChild.click();
    a.querySelector(".fd-dlink").click();
    expect(a.querySelector(".fd-dcard.is-inline")).not.toBeNull();
    x(pane, "a");
    await wait(30);
    // Gone now, the rows below would jump by the card's height before anything animated.
    expect(a.querySelector(".fd-dcard")).not.toBeNull();
    const heard = [];
    const spy = (e) => heard.push(e.key);
    document.addEventListener("keydown", spy);
    a.querySelector(".fd-dlink").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    document.removeEventListener("keydown", spy);
    expect(heard).toEqual([]);
    calls.length = 0;
    undo();
    await wait(30);
    const opening = animsOf(a).find((c) => c.frames.some((f) => "height" in f));
    expect(opening.hadCard).toBe(false);
    expect(a.querySelector(".fd-dcard")).toBeNull();
  });

  it("keeps a day header while a row held under the pointer is still beneath it", async () => {
    const { pane } = mount(twoDays());
    await ready(pane);
    const a = item(pane, "a");
    const yesterday = item(pane, "day:Yesterday");
    const todayHead = item(pane, "day:Today");
    pane.querySelector(".fd-host").dispatchEvent(new Event("pointerenter"));
    db.dismissed = { a: 1 };
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(pane.querySelector(".fd-eye")).not.toBeNull(), { timeout: 3000 });
    expect(a.classList.contains("is-leaving")).toBe(false);
    expect(yesterday.classList.contains("is-leaving")).toBe(false);
    expect(todayHead.classList.contains("is-leaving")).toBe(false);
    pane.querySelector(".fd-host").dispatchEvent(new Event("pointerleave"));
    expect(a.classList.contains("is-leaving")).toBe(true);
    expect(yesterday.classList.contains("is-leaving")).toBe(true);
  });

  it("keeps a revived row clipped until its own opening ends, whatever an earlier entrance left behind", async () => {
    const { pane } = mount(today());
    await ready(pane);
    x(pane, "b");
    await vi.waitFor(() => expect(item(pane, "b")).toBeNull(), { timeout: 3000 });
    vi.useFakeTimers();
    try {
      undo();
      await vi.advanceTimersByTimeAsync(10);
      const b = item(pane, "b");
      expect(b.classList.contains("is-entering")).toBe(true);
      x(pane, "b");
      await vi.advanceTimersByTimeAsync(80);
      undo();
      // Past the first entrance's end, inside the revival's.
      await vi.advanceTimersByTimeAsync(200);
      expect(item(pane, "b")).toBe(b);
      expect(b.classList.contains("is-entering")).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(b.classList.contains("is-entering")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves focus on Delete in a leaving row, swallows what is typed there and lets Ctrl+Z through", async () => {
    const { pane } = mount(today());
    await ready(pane);
    const b = item(pane, "b");
    const button = b.querySelector(".fd-x");
    button.focus();
    button.click();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(item(pane, "a").firstElementChild);
    // The composer's stray-input relay listens on the document: nothing typed here may reach it, and
    // Enter must not click the leaving row's button a second time.
    const heard = [];
    const spy = (e) => heard.push(e.key);
    document.addEventListener("keydown", spy);
    try {
      for (const [target, key] of [[button, " "], [button, "r"], [button, "Enter"], [b.firstElementChild, "Enter"]]) {
        const typed = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        target.dispatchEvent(typed);
        expect(typed.defaultPrevented).toBe(true);
      }
      expect(heard).toEqual([]);
      expect(Object.keys(db.dismissed)).toEqual(["b"]);
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
      expect(heard).toEqual(["z"]);
    } finally {
      document.removeEventListener("keydown", spy);
    }
    await wait(450);
    expect(order(pane)).toEqual(["c", "b", "a"]);
    expect(item(pane, "b")).toBe(b);
  });

  it("keeps a held row's inline card when the row is gone from the data, and leaves it in the DOM on release", () => {
    const rowEl = document.createElement("div");
    rowEl.innerHTML = `<div class="fd-body"></div>`;
    const rail = new FeedRail({ rowEl: () => rowEl, links: () => [], decorate() {}, closed() {} });
    const row = { key: "k", kind: "answer", tone: "primary", verdict: "V", details: [{ id: "d1", label: "Why", body_md: "Because." }] };
    rail.toggle(row, row.details[0]);
    rail.prune(new Map(), new Set(["k"]));
    expect(rail.has("k", "d1")).toBe(true);
    rail.releaseRow("k");
    expect(rail.has("k", "d1")).toBe(false);
    expect(rowEl.querySelector(".fd-dcard")).not.toBeNull();
  });

  it("keeps the row's node when a dismiss shows it muted behind the eye", async () => {
    const { pane } = mount(today());
    await ready(pane);
    x(pane, "a");
    await vi.waitFor(() => expect(item(pane, "a")).toBeNull(), { timeout: 3000 });
    pane.querySelector(".fd-eye").click();
    await vi.waitFor(() => expect(item(pane, "a")).not.toBeNull(), { timeout: 3000 });
    const b = item(pane, "b");
    const row = b.firstElementChild;
    const log = watchList(pane);
    x(pane, "b");
    await vi.waitFor(() => expect(row.classList.contains("is-off")).toBe(true), { timeout: 3000 });
    expect(item(pane, "b")).toBe(b);
    expect(b.firstElementChild).toBe(row);
    expect(log).toEqual([]);
  });
});
