// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/feed-rail.ts, src/views/sessions/chat-dashboard/feed-rail.css, src/views/sessions/chat-dashboard/feed-html.ts, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-card.css, src/shared/chat/dashboard/feed-rail-model.ts, src/shared/chat/dashboard/dashboard-model.ts

// The Feed's detail links and rail (docs/chat-dashboard-feed-spec.md, section 12): a row carries its
// message's details and draws each `[label](#d:id)` as an underlined link; a click opens the detail as a card
// in a rail left of the Feed (the dashboard makes room), several at once, each beside its own link; folding or
// dismissing the row closes them; with no room the card unfolds inside the row.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { setSettings } = await import("../src/shared/state.ts");
const { ChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
const { thinkingBarHtml } = await import("../src/views/sessions/session-thinking-bar.ts");
const { setAnswersApi } = await import("../src/views/sessions/chat-dashboard/answers-api.ts");
const { setFeedApi } = await import("../src/views/sessions/chat-dashboard/feed-api.ts");
const { emptyStore } = await import("../src/shared/chat/dashboard/answers-model.ts");
const { nudge, wantedTop, detailKey } = await import("../src/shared/chat/dashboard/feed-rail-model.ts");
const { linkDetails } = await import("../src/views/sessions/chat-dashboard/feed-html.ts");

Element.prototype.scrollIntoView ??= () => {};

const SEND = "mcp__cc_conductor__send_message";
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{}" }, is_error: false, timestamp: 0 });
const send = (input, id) => [toolUseEvent(SEND, input, id), ok(id)];
const feed = (r, events) => { for (const ev of events) r.handleEvent(ev); };

const DETAILS = [
  { id: "d1", label: "The 6 endpoints", body_md: "- `GET /boards`\n- `GET /cards`" },
  { id: "d2", label: "Why webhooks stay", body_md: "A webhook needs a public callback URL." },
];
const TEXT = "Every call is a GET. Checked [the 6 endpoints](#d:d1) and [here is why](#d:d2) and [a gone one](#d:nope).";

beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  localStorage.clear();
  resetTransportForTests();
  setSettings({});
  setFeedApi({
    async load() { return { dismissed: {}, restored: {} }; },
    async mark(_sid, keys, state) { return { dismissed: state === "dismissed" ? Object.fromEntries(keys.map((k) => [k, 1])) : {}, restored: {} }; },
    async context() { return { started_by: null, earlier: [], has_more: false }; },
  });
  setAnswersApi({ async load() { return { store: emptyStore(), threads: [] }; }, async mark() { return emptyStore(); }, async rewrite() { return emptyStore(); }, async prewarm() {}, async send() { throw new Error("no"); } });
});
afterEach(() => {
  setFeedApi(null);
  setAnswersApi(null);
  delete window.matchMedia;
});

function mountPane() {
  const pane = document.createElement("div");
  pane.className = "session-pane";
  pane.innerHTML = `<div class="session-messages"></div><div class="composer-shell">${thinkingBarHtml()}<div class="session-composer"></div></div>`;
  document.body.appendChild(pane);
  const r = new ChatRenderer(pane.querySelector(".session-messages"));
  r.sessionId = "chat-1";
  const dash = new ChatDashboard(pane, r);
  return { pane, r, dash };
}
const row = (pane, key) => pane.querySelector(`.fd-row[data-fd-key="${key}"]`);
const rail = (pane) => pane.querySelector(".fd-rail");
const cards = (pane) => [...pane.querySelectorAll(".fd-rail .fd-dcard:not(.is-leaving)")];
const links = (pane, key) => [...row(pane, key).querySelectorAll(".fd-dlink")];

async function openRow(pane, r, details = DETAILS) {
  feed(r, [userEvent("go"), ...send({ kind: "answer", verdict: "Yes, read only", text: TEXT, details }, "a1"), ...send({ kind: "do_this", verdict: "Paste the key", text: "In settings." }, "d1")]);
  await vi.waitFor(() => expect(row(pane, "a1")).not.toBeNull(), { timeout: 3000 });
  row(pane, "a1").click();
}

describe("rail placement", () => {
  it("puts each card beside its link and pushes an overlapping one down under the card above it", () => {
    const tops = nudge([
      { key: "a", want: 10, height: 120, order: 0 },
      { key: "b", want: 40, height: 60, order: 1 },
      { key: "c", want: 400, height: 60, order: 2 },
    ]);
    expect(tops.get("a")).toBe(10);
    // b's link is at 40 but a's card still covers it: b waits 8px under a (10 + 120 + 8).
    expect(tops.get("b")).toBe(138);
    expect(tops.get("c")).toBe(400);
  });

  it("keeps the order of the links and never lifts a card above its link or the rail's top", () => {
    const tops = nudge([
      { key: "late", want: 200, height: 50, order: 0 },
      { key: "early", want: 20, height: 50, order: 1 },
    ]);
    expect(tops.get("early")).toBe(20);
    expect(tops.get("late")).toBe(200);
    expect(wantedTop(3)).toBe(0);
    expect(wantedTop(108)).toBe(100);
  });
});

describe("detail links", () => {
  it("draws only an open row's defined ids as links and leaves an undefined one as plain text", async () => {
    const { pane, r } = mountPane();
    feed(r, [userEvent("go"), ...send({ kind: "answer", verdict: "Yes, read only", text: TEXT, details: DETAILS }, "a1")]);
    await vi.waitFor(() => expect(row(pane, "a1")).not.toBeNull(), { timeout: 3000 });
    // Closed: one plain clamped line, no link inside it.
    expect(links(pane, "a1")).toHaveLength(0);
    row(pane, "a1").click();
    const ls = links(pane, "a1");
    expect(ls.map((l) => l.dataset.d)).toEqual(["d1", "d2"]);
    expect(ls[0].textContent).toBe("the 6 endpoints");
    // `#d:nope` has no definition in this message: its label stays text, never an anchor that could navigate.
    expect(row(pane, "a1").querySelector('a[href^="#d:"]')).toBeNull();
    expect(row(pane, "a1").querySelector(".fd-text").textContent).toContain("a gone one");
  });

  it("linkDetails keeps the label and marks an open link", () => {
    const html = '<p>See <a href="#d:d1">one</a> and <a href="#d:zz">two</a></p>';
    const row = { key: "k", details: DETAILS };
    const out = linkDetails(html, row, new Set([detailKey("k", "d1")]));
    expect(out).toContain('class="fd-dlink is-on"');
    expect(out).toContain(">one</span>");
    expect(out).toContain("and two</p>");
    expect(out).not.toContain("href=");
  });
});

describe("the rail", () => {
  it("opens a card left of the Feed with the detail's body, tints the link and makes room", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    expect(rail(pane)).not.toBeNull();
    expect(cards(pane)).toHaveLength(0);
    links(pane, "a1")[0].click();
    const cs = cards(pane);
    expect(cs).toHaveLength(1);
    expect(cs[0].querySelector(".fd-dcard-t").textContent).toContain("The 6 endpoints");
    // The card names the message it belongs to and borrows its row's edge colour.
    expect(cs[0].querySelector(".fd-dcard-from").textContent).toBe("Yes, read only");
    expect(cs[0].dataset.tone).toBe("primary");
    expect(cs[0].querySelectorAll(".fd-dcard-b li")).toHaveLength(2);
    expect(links(pane, "a1")[0].classList.contains("is-on")).toBe(true);
    expect(links(pane, "a1")[1].classList.contains("is-on")).toBe(false);
    // The dashboard slides right: the body carries the flag feed-rail.css reads.
    expect(pane.querySelector(".cdash-body").hasAttribute("data-fd-rail")).toBe(true);
    expect(rail(pane).parentElement.classList.contains("cdash-grid")).toBe(true);
  });

  it("opens several at once and closes one with its x, the link, or Esc", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].click();
    links(pane, "a1")[1].click();
    expect(cards(pane).map((c) => c.dataset.d)).toEqual(["d1", "d2"]);
    // The x of one card closes only that card.
    cards(pane)[0].querySelector(".fd-dcard-x").click();
    expect(cards(pane).map((c) => c.dataset.d)).toEqual(["d2"]);
    expect(links(pane, "a1")[0].classList.contains("is-on")).toBe(false);
    expect(pane.querySelector(".cdash-body").hasAttribute("data-fd-rail")).toBe(true);
    // A second click on the link closes it, and the last card taking the rail's flag with it.
    links(pane, "a1")[1].click();
    expect(cards(pane)).toHaveLength(0);
    expect(pane.querySelector(".cdash-body").hasAttribute("data-fd-rail")).toBe(false);
    links(pane, "a1")[0].click();
    expect(cards(pane)).toHaveLength(1);
    links(pane, "a1")[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(cards(pane)).toHaveLength(0);
  });

  it("a click inside a card does not fold the row, and Enter on a link opens it", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(cards(pane)).toHaveLength(1);
    cards(pane)[0].querySelector(".fd-dcard-b").click();
    expect(row(pane, "a1").classList.contains("is-open")).toBe(true);
    expect(cards(pane)).toHaveLength(1);
  });

  it("closes a row's cards when the row folds", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].click();
    links(pane, "a1")[1].click();
    expect(cards(pane)).toHaveLength(2);
    row(pane, "a1").click();
    expect(row(pane, "a1").classList.contains("is-open")).toBe(false);
    expect(cards(pane)).toHaveLength(0);
    expect(pane.querySelector(".cdash-body").hasAttribute("data-fd-rail")).toBe(false);
    // Opened again, the row starts with no card and no tinted link.
    row(pane, "a1").click();
    expect(links(pane, "a1").some((l) => l.classList.contains("is-on"))).toBe(false);
  });

  it("closes a row's cards when the row is dismissed", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].click();
    expect(cards(pane)).toHaveLength(1);
    row(pane, "a1").querySelector(".fd-x").click();
    expect(cards(pane)).toHaveLength(0);
    await vi.waitFor(() => expect(row(pane, "a1")).toBeNull(), { timeout: 3000 });
    expect(pane.querySelector(".cdash-body").hasAttribute("data-fd-rail")).toBe(false);
  });

  it("keeps a card open through a re-derive of the dashboard", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].click();
    feed(r, send({ kind: "do_this", verdict: "Another", text: "More." }, "d2"));
    await vi.waitFor(() => expect(row(pane, "d2")).not.toBeNull(), { timeout: 3000 });
    expect(cards(pane)).toHaveLength(1);
    expect(links(pane, "a1")[0].classList.contains("is-on")).toBe(true);
  });
});

describe("closing and focus", () => {
  it("a card closed from its x leaves the row's cached html matching, so the next draw does not rebuild the row", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].click();
    const before = row(pane, "a1");
    cards(pane)[0].querySelector(".fd-dcard-x").click();
    feed(r, send({ kind: "do_this", verdict: "Another", text: "More." }, "d2"));
    await vi.waitFor(() => expect(row(pane, "d2")).not.toBeNull(), { timeout: 3000 });
    expect(row(pane, "a1")).toBe(before);
  });

  it("opening a card from the keyboard moves focus into it, and Esc gives it back to the link", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    const link = links(pane, "a1")[0];
    link.focus();
    link.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cards(pane)[0]);
    cards(pane)[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(cards(pane)).toHaveLength(0);
    expect(document.activeElement).toBe(links(pane, "a1")[0]);
  });

  it("Delete inside a card does not dismiss the row", async () => {
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[0].click();
    cards(pane)[0].querySelector(".fd-dcard-b").dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    expect(row(pane, "a1")).not.toBeNull();
    expect(row(pane, "a1").classList.contains("is-off")).toBe(false);
  });

  it("stacks the columns by the dashboard's own width, not the window's", async () => {
    const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    try {
      Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1400 });
      const { pane, r } = mountPane();
      await openRow(pane, r);
      links(pane, "a1")[0].click();
      expect(pane.querySelector(".cdash-body").getAttribute("data-fd-rail")).toBe("on");
      Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
      links(pane, "a1")[1].click();
      expect(pane.querySelector(".cdash-body").getAttribute("data-fd-rail")).toBe("stack");
    } finally {
      if (orig) Object.defineProperty(HTMLElement.prototype, "clientWidth", orig);
      else delete HTMLElement.prototype.clientWidth;
    }
  });
});

describe("the one-column window", () => {
  it("unfolds the detail inside its row instead, and the row stays open", async () => {
    window.matchMedia = (q) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} });
    const { pane, r } = mountPane();
    await openRow(pane, r);
    links(pane, "a1")[1].click();
    expect(cards(pane)).toHaveLength(0);
    const inline = row(pane, "a1").querySelectorAll(".fd-dcard.is-inline");
    expect(inline).toHaveLength(1);
    expect(inline[0].dataset.d).toBe("d2");
    expect(pane.querySelector(".cdash-body").hasAttribute("data-fd-rail")).toBe(false);
    inline[0].querySelector(".fd-dcard-b").click();
    expect(row(pane, "a1").classList.contains("is-open")).toBe(true);
    // Its own x closes it, and so does folding the row.
    inline[0].querySelector(".fd-dcard-x").click();
    expect(row(pane, "a1").querySelectorAll(".fd-dcard")).toHaveLength(0);
    links(pane, "a1")[0].click();
    expect(row(pane, "a1").querySelectorAll(".fd-dcard.is-inline")).toHaveLength(1);
    row(pane, "a1").click();
    expect(row(pane, "a1").querySelectorAll(".fd-dcard")).toHaveLength(0);
  });
});

describe("the css", () => {
  const css = readFileSync("src/views/sessions/chat-dashboard/feed-card.css", "utf8");
  const railCss = readFileSync("src/views/sessions/chat-dashboard/feed-rail.css", "utf8");

  it("draws a row's edge as its own curved left border, with no stripe or inset pill", () => {
    const rule = css.match(/\n\.fd-row \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("border-left: 3px solid var(--fd-tone)");
    expect(css).not.toMatch(/\.fd-row::before/);
    // The radius comes from .mc-card (10px), the same one the whole card has: nothing here squares a corner.
    expect(rule).not.toMatch(/border-radius/);
  });

  it("slides the dashboard by the rail's width and gap, and respects reduced motion", () => {
    expect(railCss).toContain("--fd-rail-w: 300px");
    expect(railCss).toMatch(/\.cdash-body\[data-fd-rail\]\s*\{[^}]*padding-left/);
    // The stacked layout is keyed on the pane's own width (set from script), never on a window media query.
    expect(railCss).toContain('.cdash-body[data-fd-rail="stack"] .cdash-grid');
    expect(railCss).not.toMatch(/@media \(max-width: 1000px\)/);
    const reduced = railCss.slice(railCss.indexOf("prefers-reduced-motion"));
    expect(reduced).toMatch(/\.cdash-body[\s\S]*transition: none/);
    expect(reduced).toMatch(/animation: none/);
  });
});
