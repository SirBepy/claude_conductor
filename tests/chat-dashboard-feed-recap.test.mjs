// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/feed-recap.ts, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-html.ts, src/views/sessions/chat-dashboard/feed-api.ts, src/shared/http-transport.ts

// Recap & dismiss: the Feed header's button reads the rows into a window, and only a recap that is on
// screen dismisses them, in one Ctrl+Z step.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { setSettings } = await import("../src/shared/state.ts");
const { ChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
const { thinkingBarHtml } = await import("../src/views/sessions/session-thinking-bar.ts");
const { setAnswersApi } = await import("../src/views/sessions/chat-dashboard/answers-api.ts");
const { setFeedApi, normaliseRecap } = await import("../src/views/sessions/chat-dashboard/feed-api.ts");
const { closeRecap } = await import("../src/views/sessions/chat-dashboard/feed-recap.ts");
const { emptyStore } = await import("../src/shared/chat/dashboard/answers-model.ts");

Element.prototype.scrollIntoView ??= () => {};

const SEND = "mcp__cc_conductor__send_message";
const ok = (id) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{}" }, is_error: false, timestamp: 0 });
const send = (input, id) => [toolUseEvent(SEND, input, id), ok(id)];

const RECAP = {
  read: [{ title: "The token may still be live", line: "Rotate it today.", urgent: true, keys: ["b1"] }],
  settled: [{ title: "Bridge copy settled", line: "You picked Shortcut's shape.", urgent: false, keys: ["a1", "d1"] }],
};

let db;
beforeEach(() => {
  document.body.innerHTML = "";
  globalThis.window.__TAURI__ = undefined;
  localStorage.clear();
  resetTransportForTests();
  setSettings({});
  db = { dismissed: {}, restored: {}, marks: [], recaps: [] };
  const maps = () => ({ dismissed: { ...db.dismissed }, restored: { ...db.restored } });
  setFeedApi({
    async load() { return maps(); },
    async mark(_sid, keys, state) {
      db.marks.push({ keys: [...keys].sort(), state });
      for (const k of keys) {
        if (state === "dismissed") { db.dismissed[k] = 1; delete db.restored[k]; }
        else { db.restored[k] = 1; delete db.dismissed[k]; }
      }
      return maps();
    },
    async context() { return { started_by: null, earlier: [], has_more: false }; },
    // Held until the test answers it.
    recap(sid, rows) {
      return new Promise((resolve, reject) => db.recaps.push({ sid, rows, resolve, reject }));
    },
  });
  setAnswersApi({ async load() { return { store: emptyStore(), threads: [] }; }, async mark() { return emptyStore(); }, async rewrite() { return emptyStore(); }, async prewarm() {}, async send() { throw new Error("no"); } });
});
afterEach(() => { closeRecap(); setFeedApi(null); setAnswersApi(null); });

function mountPane() {
  const pane = document.createElement("div");
  pane.className = "session-pane";
  pane.innerHTML = `<div class="session-messages"></div><div class="composer-shell">${thinkingBarHtml()}<div class="session-composer"></div></div>`;
  document.body.appendChild(pane);
  const r = new ChatRenderer(pane.querySelector(".session-messages"));
  r.sessionId = "chat-1";
  new ChatDashboard(pane, r);
  return { pane, r };
}
const rows = (pane) => [...pane.querySelectorAll(".fd-row:not(.is-leaving)")].filter((el) => !el.closest(".is-leaving"));
const win = () => document.querySelector("#modal-host .fd-recap");
const button = (pane) => pane.querySelector(".fd-all");

async function threeRows() {
  const { pane, r } = mountPane();
  for (const ev of [
    userEvent("go"),
    ...send({ kind: "answer", verdict: "It copies Shortcut's shape", text: "Same interface, **bold**. [More](#d:why)", details: [{ id: "why", label: "Why", body_md: "One engine." }] }, "a1"),
    ...send({ kind: "do_this", verdict: "Paste the key", text: "In settings." }, "d1"),
    ...send({ kind: "blocker", verdict: "Stuck on auth", text: "No token." }, "b1"),
  ]) r.handleEvent(ev);
  await vi.waitFor(() => expect(rows(pane)).toHaveLength(3), { timeout: 3000 });
  return pane;
}

async function press(pane) {
  button(pane).click();
  await vi.waitFor(() => expect(db.recaps.length).toBeGreaterThan(0), { timeout: 3000 });
  return db.recaps.at(-1);
}
const settle = () => new Promise((res) => setTimeout(res, 30));
const undo = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
const escape = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

describe("Recap & dismiss", () => {
  it("reads the rows first, and dismisses them only once the recap is on screen", async () => {
    const pane = await threeRows();
    expect(button(pane).textContent).toBe("Recap & dismiss");
    const call = await press(pane);
    expect(call.sid).toBe("chat-1");
    expect(call.rows.map((r) => r.key).sort()).toEqual(["a1", "b1", "d1"]);
    expect(call.rows.find((r) => r.key === "a1")).toMatchObject({ from: "this chat", sub_id: null, verdict: "It copies Shortcut's shape", text: "Same interface, bold. More", more: "[Why] One engine." });
    expect(win().textContent).toContain("Reading 3 messages and your answers...");
    expect(document.activeElement).toBe(win());
    expect(db.marks).toEqual([]);
    expect(rows(pane)).toHaveLength(3);

    call.resolve(RECAP);
    await vi.waitFor(() => expect(db.marks).toEqual([{ keys: ["a1", "b1", "d1"], state: "dismissed" }]), { timeout: 3000 });
    await vi.waitFor(() => expect(rows(pane)).toHaveLength(0), { timeout: 3000 });
    const open = [...win().querySelectorAll(".fdr-done > .fdr-list .fdr-item")];
    expect(open.map((el) => [el.querySelector(".fd-verdict").textContent, el.querySelector(".fdr-line").textContent, el.dataset.tone])).toEqual([["The token may still be live", "Rotate it today.", "danger"]]);
  });

  it("reads the sends folded into a row, since they leave with it", async () => {
    const { pane, r } = mountPane();
    for (const ev of [
      userEvent("go"),
      ...send({ kind: "answer", verdict: "The token is in the log", text: "Rotate it." }, "e1"),
      ...send({ kind: "answer", verdict: "Copy is done", text: "All strings moved. [More](#d:why)", details: [{ id: "why", label: "Why", body_md: "One file." }] }, "e2"),
    ]) r.handleEvent(ev);
    await vi.waitFor(() => expect(rows(pane)).toHaveLength(1), { timeout: 3000 });
    const call = await press(pane);
    expect(call.rows).toEqual([expect.objectContaining({ key: "e2", more: "[Earlier] The token is in the log: Rotate it. [Why] One file." })]);
  });

  it("reads again when a message was edited while the first call ran", async () => {
    const { pane, r } = mountPane();
    for (const ev of [userEvent("go"), ...send({ kind: "answer", verdict: "Deploy", text: "Running." }, "u1")]) r.handleEvent(ev);
    await vi.waitFor(() => expect(rows(pane)).toHaveLength(1), { timeout: 3000 });
    await press(pane);
    escape();
    for (const ev of [toolUseEvent("mcp__cc_conductor__update_message", { message: 1, text: "It failed." }, "u2"), ok("u2")]) r.handleEvent(ev);
    await vi.waitFor(() => expect(rows(pane)[0].textContent).toContain("It failed."), { timeout: 3000 });
    button(pane).click();
    await vi.waitFor(() => expect(db.recaps).toHaveLength(2), { timeout: 3000 });
  });

  it("recaps what was already dealt with behind a closed fold", async () => {
    const pane = await threeRows();
    (await press(pane)).resolve(RECAP);
    await vi.waitFor(() => expect(win().querySelector(".fdr-fold-t")).not.toBeNull(), { timeout: 3000 });
    const toggle = win().querySelector(".fdr-fold-t");
    expect(toggle.textContent).toBe("2 you already dealt with");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(win().querySelector(".fdr-fold-w").hasAttribute("inert")).toBe(true);
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(win().querySelector(".fdr-fold").classList.contains("is-open")).toBe(true);
    expect(win().querySelector(".fdr-fold-w").hasAttribute("inert")).toBe(false);
    const item = win().querySelector(".fdr-fold-in .fdr-item");
    expect(item.querySelector(".fd-verdict").textContent).toBe("Bridge copy settled");
    expect(item.querySelector(".fdr-line").textContent).toBe("You picked Shortcut's shape.");
    expect(item.querySelector(".fd-reason").textContent).toBe("2 messages");
  });

  it("brings every row back with one Ctrl+Z after the window is closed", async () => {
    const pane = await threeRows();
    (await press(pane)).resolve(RECAP);
    await vi.waitFor(() => expect(rows(pane)).toHaveLength(0), { timeout: 3000 });
    win().querySelector(".fdr-x").click();
    await vi.waitFor(() => expect(win()).toBeNull(), { timeout: 3000 });
    undo();
    await vi.waitFor(() => expect(rows(pane)).toHaveLength(3), { timeout: 3000 });
    expect(db.marks.at(-1)).toEqual({ keys: ["a1", "b1", "d1"], state: "restored" });
  });

  it("dismisses nothing when the window is closed before the recap arrives", async () => {
    const pane = await threeRows();
    const call = await press(pane);
    escape();
    await vi.waitFor(() => expect(win()).toBeNull(), { timeout: 3000 });
    // Pressing again waits on the call still running instead of paying for a second one.
    button(pane).click();
    await vi.waitFor(() => expect(win()).not.toBeNull(), { timeout: 3000 });
    await settle();
    expect(db.recaps).toHaveLength(1);
    escape();
    await vi.waitFor(() => expect(win()).toBeNull(), { timeout: 3000 });
    call.resolve(RECAP);
    await settle();
    expect(db.marks).toEqual([]);
    expect(rows(pane)).toHaveLength(3);
    expect(win()).toBeNull();
  });

  it("dismisses nothing when the read fails, and reads again on Try again", async () => {
    const pane = await threeRows();
    (await press(pane)).reject(new Error("the model took longer than 100s"));
    await vi.waitFor(() => expect(win().textContent).toContain("Nothing was dismissed."), { timeout: 3000 });
    expect(win().textContent).toContain("the model took longer than 100s");
    expect(db.marks).toEqual([]);
    expect(rows(pane)).toHaveLength(3);
    win().querySelector(".fdr-again").click();
    await vi.waitFor(() => expect(db.recaps).toHaveLength(2), { timeout: 3000 });
    db.recaps[1].resolve({ read: [], settled: RECAP.settled });
    await vi.waitFor(() => expect(rows(pane)).toHaveLength(0), { timeout: 3000 });
    expect(win().textContent).toContain("Nothing here needs you.");
  });

  it("is dimmed, not gone, with nothing to dismiss, and a row's x never recaps", async () => {
    const pane = await threeRows();
    expect(button(pane).disabled).toBe(false);
    for (const key of ["a1", "d1", "b1"]) pane.querySelector(`.fd-row[data-fd-key="${key}"] .fd-x`).click();
    await vi.waitFor(() => expect(button(pane).disabled).toBe(true), { timeout: 3000 });
    expect(db.recaps).toEqual([]);
  });

  it("treats a reply with no item as a failure", () => {
    expect(() => normaliseRecap({ read: [], settled: [] })).toThrow();
    expect(() => normaliseRecap(null)).toThrow();
    expect(normaliseRecap({ read: [{ title: "t", keys: ["k"] }] })).toEqual({ read: [{ title: "t", line: "", urgent: false, keys: ["k"] }], settled: [] });
  });
});

describe("Recap on the phone", () => {
  it("goes to the daemon's feed_recap with the chat and its rows", async () => {
    const { HttpTransport } = await import("../src/shared/http-transport.ts");
    const sent = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ result: { read: [], settled: [] } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      await new HttpTransport().call("feed_recap", { sessionId: "chat-1", rows: [{ key: "a1" }] });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sent).toMatchObject([{ method: "feed_recap", params: { session_id: "chat-1", rows: [{ key: "a1" }] } }]);
  });
});
