// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/feed-recap.ts, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-html.ts, src/views/sessions/chat-dashboard/feed-api.ts, src/shared/chat/dashboard/feed-model.ts, src/shared/chat/dashboard/phone-counts.ts, src/shared/http-transport.ts

// Recap & dismiss: the Feed header's button reads the rows, and merged cards take their place in the
// Feed. Each card carries what its messages offered, is dismissed on its own and is kept by the daemon.
// A failed or cancelled read dismisses nothing.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { userEvent, toolUseEvent } from "./helpers/chat-events.mjs";

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { setSettings } = await import("../src/shared/state.ts");
const { ChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
const { thinkingBarHtml } = await import("../src/views/sessions/session-thinking-bar.ts");
const { setAnswersApi } = await import("../src/views/sessions/chat-dashboard/answers-api.ts");
const { setFeedApi, normaliseRecap, normaliseMarks } = await import("../src/views/sessions/chat-dashboard/feed-api.ts");
const { resetRecaps, startRecap, recapRun, cancelRecap } = await import("../src/views/sessions/chat-dashboard/feed-recap.ts");
const { sourceLinks, rowHtml } = await import("../src/views/sessions/chat-dashboard/feed-html.ts");
const { buildFeed } = await import("../src/shared/chat/dashboard/feed-model.ts");
const { waitsOnJoe } = await import("../src/shared/chat/dashboard/phone-counts.ts");
const { emptyStore } = await import("../src/shared/chat/dashboard/answers-model.ts");
const { MCP_WRITE_DRAFT_TOOL } = await import("../src/shared/chat/tool-meta.ts");

Element.prototype.scrollIntoView ??= () => {};

const SEND = "mcp__cc_conductor__send_message";
const ok = (id, text = "{}") => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text }, is_error: false, timestamp: 0 });
const send = (input, id) => [toolUseEvent(SEND, input, id), ok(id)];

const RECAP = {
  read: [{ title: "The token may still be live", line: "Rotate it today.", urgent: true, keys: ["b1"] }],
  settled: [{ title: "Bridge copy settled", line: "You picked Shortcut's shape.", urgent: false, keys: ["a1", "d1"] }],
};

let db;
/** The daemon's per-chat file, as `feed_mark` and `feed_recap_keep` leave it. */
const maps = () => ({ dismissed: { ...db.dismissed }, restored: { ...db.restored }, recaps: db.cards.map((c) => structuredClone(c)) });
const file = (keys, state) => {
  for (const k of keys) {
    if (state === "dismissed") { db.dismissed[k] = 1; delete db.restored[k]; }
    else { db.restored[k] = 1; delete db.dismissed[k]; }
  }
};
beforeEach(() => {
  document.body.innerHTML = `<div id="toastStack"></div>`;
  globalThis.window.__TAURI__ = undefined;
  localStorage.clear();
  resetTransportForTests();
  setSettings({});
  db = { dismissed: {}, restored: {}, cards: [], marks: [], kept: [], recaps: [], refuseKeep: false };
  setFeedApi({
    async load() { return maps(); },
    async mark(_sid, keys, state) {
      db.marks.push({ keys: [...keys].sort(), state });
      file(keys, state);
      return maps();
    },
    async keepRecap(sid, cards, keys, undo) {
      db.kept.push({ sid, cards, keys: [...keys].sort(), undo });
      if (db.hold) await db.hold;
      if (db.refuseKeep) throw new Error("the daemon is away");
      const ids = new Set(cards.map((c) => c.key));
      db.cards = db.cards.filter((c) => !ids.has(c.key));
      if (undo) {
        for (const k of ids) { delete db.dismissed[k]; delete db.restored[k]; }
        file(keys, "restored");
      } else {
        db.cards.push(...structuredClone(cards));
        file([...keys, ...cards.filter((c) => c.settled).map((c) => c.key)], "dismissed");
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
const panes = [];
afterEach(() => {
  for (const dash of panes.splice(0)) dash.dispose?.();
  resetRecaps();
  setFeedApi(null);
  setAnswersApi(null);
});

function mountPane() {
  const pane = document.createElement("div");
  pane.className = "session-pane";
  pane.innerHTML = `<div class="session-messages"></div><div class="composer-shell">${thinkingBarHtml()}<div class="session-composer"></div></div>`;
  document.body.appendChild(pane);
  const r = new ChatRenderer(pane.querySelector(".session-messages"));
  r.sessionId = "chat-1";
  panes.push(new ChatDashboard(pane, r));
  return { pane, r };
}
const standing = (pane) => [...pane.querySelectorAll(".fd-item:not(.is-leaving) > .fd-row[data-fd-key]")];
const verdicts = (pane) => standing(pane).map((el) => el.querySelector(".fd-verdict").textContent);
const card = (pane, title) => standing(pane).find((el) => el.querySelector(".fd-verdict").textContent === title);
const run = (pane) => pane.querySelector(".fd-item:not(.is-leaving) > .fd-run");
const button = (pane) => pane.querySelector(".fd-all");
const until = (fn) => vi.waitFor(fn, { timeout: 3000 });

const THREE = () => [
  userEvent("go"),
  ...send({ kind: "answer", verdict: "It copies Shortcut's shape", text: "Same interface, **bold**. [More](#d:why)", details: [{ id: "why", label: "Why", body_md: "One engine." }] }, "a1"),
  ...send({ kind: "do_this", verdict: "Paste the key", text: "In settings." }, "d1"),
  ...send({ kind: "blocker", verdict: "Stuck on auth", text: "No token." }, "b1"),
];

async function feed(events = THREE(), count = 3) {
  const { pane, r } = mountPane();
  for (const ev of events) r.handleEvent(ev);
  await until(() => expect(standing(pane)).toHaveLength(count));
  return { pane, r };
}

async function press(pane) {
  button(pane).click();
  await until(() => expect(db.recaps.length).toBeGreaterThan(0));
  await until(() => expect(run(pane)).not.toBeNull());
  return db.recaps.at(-1);
}
async function recapped(reply = RECAP, events, count) {
  const out = await feed(events, count);
  (await press(out.pane)).resolve(reply);
  await until(() => expect(db.kept).toHaveLength(1));
  await until(() => expect(run(out.pane)).toBeNull());
  return out;
}
const settle = () => new Promise((res) => setTimeout(res, 30));
const undo = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));

describe("Recap & dismiss", () => {
  it("reads the rows in the Feed first, then swaps them for the merged cards", async () => {
    const { pane } = await feed();
    expect(button(pane).textContent).toBe("Recap & dismiss");
    const call = await press(pane);
    expect(call.sid).toBe("chat-1");
    expect(call.rows.map((r) => r.key).sort()).toEqual(["a1", "b1", "d1"]);
    expect(call.rows.find((r) => r.key === "a1")).toMatchObject({ from: "this chat", sub_id: null, verdict: "It copies Shortcut's shape", text: "Same interface, bold. More", more: "[Why] One engine." });
    await until(() => expect(run(pane).textContent).toContain("Reading 3 messages and your answers..."));
    expect(button(pane).disabled).toBe(true);
    expect(db.kept).toEqual([]);
    expect(standing(pane)).toHaveLength(3);

    call.resolve(RECAP);
    await until(() => expect(verdicts(pane)).toEqual(["The token may still be live"]));
    await until(() => expect(run(pane)).toBeNull());
    const merged = card(pane, "The token may still be live");
    expect(merged.dataset.kind).toBe("recap");
    expect(merged.dataset.tone).toBe("danger");
    expect(merged.querySelector(".fd-text").textContent).toBe("Rotate it today.");
    expect(merged.querySelector(".fd-ctx-t").textContent).toBe("1 message");
    expect(document.querySelector("#modal-host .fd-recap")).toBeNull();
    // One write holds the cards and the dismissal together; no separate mark.
    expect(db.kept[0]).toMatchObject({ sid: "chat-1", keys: ["a1", "b1", "d1"], undo: false });
    expect(db.marks).toEqual([]);
  });

  it("keeps the cards: a fresh window draws them from the daemon, with their messages", async () => {
    await recapped();
    document.body.innerHTML = "";
    const { pane } = mountPane();
    // Nothing of the transcript is loaded: the card still carries what its messages said.
    await until(() => expect(verdicts(pane)).toEqual(["The token may still be live"]));
    const merged = card(pane, "The token may still be live");
    merged.querySelector(".fd-ctx-t").click();
    expect(merged.classList.contains("is-open")).toBe(true);
    expect(merged.querySelector(".fd-o-v").textContent).toBe("Stuck on auth");
    expect(merged.querySelector(".fd-o-text").textContent.trim()).toBe("No token.");
  });

  it("files what was already dealt with behind the eye, and never lists a covered message twice", async () => {
    const { pane } = await recapped();
    expect(verdicts(pane)).toEqual(["The token may still be live"]);
    pane.querySelector(".fd-eye").click();
    await until(() => expect(verdicts(pane)).toHaveLength(2));
    const done = card(pane, "Bridge copy settled");
    expect(done.classList.contains("is-off")).toBe(true);
    expect(done.querySelector(".fd-reason").textContent).toBe("Dealt with");
    expect(done.querySelector(".fd-ctx-t").textContent).toBe("2 messages");
    expect(card(pane, "Stuck on auth")).toBeUndefined();
    expect(card(pane, "Paste the key")).toBeUndefined();
  });

  it("opens a card's messages with their own detail links", async () => {
    const { pane } = await recapped({ read: [{ title: "How it works", line: "One engine.", urgent: false, keys: ["a1", "d1", "b1"] }], settled: [] });
    const merged = card(pane, "How it works");
    expect(merged.classList.contains("is-open")).toBe(false);
    merged.querySelector(".fd-ctx-t").click();
    expect(merged.classList.contains("is-open")).toBe(true);
    expect([...merged.querySelectorAll(".fd-o-v")].map((el) => el.textContent)).toEqual(["It copies Shortcut's shape", "Paste the key", "Stuck on auth"]);
    const link = merged.querySelector(".fd-o .fd-dlink");
    expect(link.textContent).toBe("More");
    link.click();
    await until(() => expect(document.body.textContent).toContain("One engine."));
    // Closing the card closes its messages too.
    merged.querySelector(".fd-top").click();
    expect(merged.classList.contains("is-open")).toBe(false);
    expect(merged.querySelector(".fd-ctx").classList.contains("is-open")).toBe(false);
  });

  it("offers a source draft as the one button a draft row has, its wording in the messages", async () => {
    const draft = { id: "dr1", topic: "CSV columns", brief: "", receipts: [], state: "needs-you", origin_session_id: "chat-1", origin_label: "", created_at: "", updated_at: "", seen_by_origin: true, variants: [] };
    const events = [
      userEvent("go"),
      toolUseEvent(MCP_WRITE_DRAFT_TOOL, { action: "add", topic: "CSV columns", recipient: "Bruno", body: "Can you add the two columns? https://example.com/export" }, "w1"),
      ok("w1", JSON.stringify({ ok: true, draft })),
    ];
    const { pane, r } = mountPane();
    for (const ev of events) r.handleEvent(ev);
    await until(() => expect(standing(pane)).toHaveLength(1));
    const key = standing(pane)[0].dataset.fdKey;
    (await press(pane)).resolve({ read: [{ title: "Ask for the columns", line: "The export misses two.", urgent: false, keys: [key] }], settled: [] });
    await until(() => expect(verdicts(pane)).toEqual(["Ask for the columns"]));
    const merged = card(pane, "Ask for the columns");
    const buttons = [...merged.querySelectorAll('[data-act="fd-drafts"]')];
    expect(buttons.map((b) => b.textContent)).toEqual(["Open in Drafts"]);
    expect(merged.textContent).not.toContain("Can you add the two columns?");
    expect(merged.querySelector("a.fd-link").getAttribute("href")).toBe("https://example.com/export");
    merged.querySelector(".fd-ctx-t").click();
    expect(merged.querySelector(".fd-o-text").textContent).toContain("Can you add the two columns?");

    const opened = [];
    const onOpen = (e) => opened.push(e.detail);
    window.addEventListener("cc:open-draft", onOpen);
    const { DRAFT_OPEN_EVENT } = await import("../src/shared/chat/chat-draft-card.ts");
    window.addEventListener(DRAFT_OPEN_EVENT, onOpen);
    buttons[0].click();
    window.removeEventListener("cc:open-draft", onOpen);
    window.removeEventListener(DRAFT_OPEN_EVENT, onOpen);
    expect(opened).toEqual([{ id: "dr1" }]);
  });

  it("names who each draft goes to when a card holds several", () => {
    const source = (id, to) => ({ key: id, kind: "draft", tone: "primary", verdict: "Draft", text: "Hi", at: 1, writer: { id: null, name: "this chat", own: true }, draftId: id, draftRecipient: to, draftBody: "Hi" });
    const cards = [{ key: "recap:d", at: 2, title: "Replies", line: "", urgent: false, settled: false, covers: [], sources: [source("dr1", "Bruno"), source("dr2", "Ana")] }];
    const [row] = buildFeed([], { dismissed: new Set(), restored: new Set(), recaps: cards }).live;
    const host = document.createElement("div");
    host.innerHTML = rowHtml(row, { sessionId: "chat-1", open: new Set(), ctxOpen: new Set(), ctx: new Map(), task: () => "", previews: [], now: 3, eye: false, details: new Set(), inline: false });
    expect([...host.querySelectorAll('[data-act="fd-drafts"]')].map((b) => [b.textContent, b.dataset.id])).toEqual([["Draft for Bruno", "dr1"], ["Draft for Ana", "dr2"]]);
  });

  it("dismisses one card on its own", async () => {
    const { pane } = await recapped({
      read: [
        { title: "Auth", line: "Stuck.", urgent: false, keys: ["b1"] },
        { title: "Key", line: "Paste it.", urgent: false, keys: ["d1", "a1"] },
      ],
      settled: [],
    });
    await until(() => expect(verdicts(pane)).toEqual(["Auth", "Key"]));
    const gone = card(pane, "Auth").dataset.fdKey;
    card(pane, "Auth").querySelector(".fd-x").click();
    await until(() => expect(verdicts(pane)).toEqual(["Key"]));
    expect(db.marks).toEqual([{ keys: [gone], state: "dismissed" }]);
  });

  it("undoes the whole recap with one Ctrl+Z", async () => {
    const { pane } = await recapped();
    undo();
    await until(() => expect(verdicts(pane).sort()).toEqual(["It copies Shortcut's shape", "Paste the key", "Stuck on auth"]));
    expect(db.kept.at(-1)).toMatchObject({ keys: ["a1", "b1", "d1"], undo: true });
    expect(db.cards).toEqual([]);
  });

  it("puts the rows back when the daemon cannot keep the cards", async () => {
    db.refuseKeep = true;
    const { pane } = await recapped();
    await until(() => expect(verdicts(pane).sort()).toEqual(["It copies Shortcut's shape", "Paste the key", "Stuck on auth"]));
    expect(document.body.textContent).toContain("Could not save the recap.");
  });

  it("merges an earlier recap's card with what arrived since", async () => {
    const { pane, r } = await recapped();
    const old = card(pane, "The token may still be live").dataset.fdKey;
    for (const ev of send({ kind: "blocker", verdict: "Token leaked again", text: "In the log." }, "b2")) r.handleEvent(ev);
    await until(() => expect(standing(pane)).toHaveLength(2));
    button(pane).click();
    await until(() => expect(db.recaps).toHaveLength(2));
    const call = db.recaps[1];
    expect(call.rows.map((x) => x.key).sort()).toEqual(["b2", old].sort());
    expect(call.rows.find((x) => x.key === old).more).toContain("Stuck on auth");
    call.resolve({ read: [{ title: "Rotate the token", line: "It leaked twice.", urgent: true, keys: ["b2", old] }], settled: [] });
    await until(() => expect(verdicts(pane)).toEqual(["Rotate the token"]));
    const merged = card(pane, "Rotate the token");
    expect(merged.querySelector(".fd-ctx-t").textContent).toBe("2 messages");
    // The card it replaced is reached through this one, so it is not listed behind the eye.
    pane.querySelector(".fd-eye").click();
    await until(() => expect(card(pane, "Bridge copy settled")).toBeDefined());
    expect(card(pane, "The token may still be live")).toBeUndefined();
  });

  it("reads the sends folded into a row, since they leave with it", async () => {
    const { pane } = await feed([
      userEvent("go"),
      ...send({ kind: "answer", verdict: "The token is in the log", text: "Rotate it." }, "e1"),
      ...send({ kind: "answer", verdict: "Copy is done", text: "All strings moved. [More](#d:why)", details: [{ id: "why", label: "Why", body_md: "One file." }] }, "e2"),
    ], 1);
    const call = await press(pane);
    expect(call.rows).toEqual([expect.objectContaining({ key: "e2", more: "[Earlier] The token is in the log: Rotate it. [Why] One file." })]);
  });

  it("dismisses nothing when the wait is closed, and a second press waits on the same call", async () => {
    const { pane } = await feed();
    const call = await press(pane);
    run(pane).querySelector(".fd-run-x").click();
    await until(() => expect(run(pane)).toBeNull());
    button(pane).click();
    await until(() => expect(run(pane)).not.toBeNull());
    expect(db.recaps).toHaveLength(1);
    run(pane).querySelector(".fd-run-x").click();
    call.resolve(RECAP);
    await settle();
    expect(db.kept).toEqual([]);
    expect(standing(pane)).toHaveLength(3);
  });

  it("reads again when a message was edited while the first call ran", async () => {
    const { pane, r } = await feed([userEvent("go"), ...send({ kind: "answer", verdict: "Deploy", text: "Running." }, "u1")], 1);
    await press(pane);
    run(pane).querySelector(".fd-run-x").click();
    for (const ev of [toolUseEvent("mcp__cc_conductor__update_message", { message: 1, text: "It failed." }, "u2"), ok("u2")]) r.handleEvent(ev);
    await until(() => expect(standing(pane)[0].textContent).toContain("It failed."));
    button(pane).click();
    await until(() => expect(db.recaps).toHaveLength(2));
  });

  it("dismisses nothing when the read fails, and reads again on Try again", async () => {
    const { pane } = await feed();
    (await press(pane)).reject(new Error("the model took longer than 100s"));
    await until(() => expect(run(pane).textContent).toContain("Nothing was dismissed."));
    expect(run(pane).textContent).toContain("the model took longer than 100s");
    expect(db.kept).toEqual([]);
    expect(standing(pane)).toHaveLength(3);
    run(pane).querySelector(".fd-run-again").click();
    await until(() => expect(db.recaps).toHaveLength(2));
    db.recaps[1].resolve({ read: [], settled: RECAP.settled.map((s) => ({ ...s, keys: ["a1", "b1", "d1"] })) });
    await until(() => expect(standing(pane)).toHaveLength(0));
    expect(pane.textContent).toContain("Nothing waiting for you.");
  });

  it("treats a recap that names none of the rows as a failure", async () => {
    const { pane } = await feed();
    (await press(pane)).resolve({ read: [{ title: "Else", line: "", urgent: false, keys: ["nope"] }], settled: [] });
    await until(() => expect(run(pane).textContent).toContain("Nothing was dismissed."));
    expect(db.kept).toEqual([]);
    expect(standing(pane)).toHaveLength(3);
  });

  it("keeps the cards itself when no Feed shows the chat as the recap lands", async () => {
    const row = { key: "z1", kind: "answer", tone: "primary", verdict: "Done", text: "All good.", at: 1, order: 0, writer: { id: "other", name: "this chat", own: true }, live: false, turn: null, cleared: null, contextKey: null, earlier: 0, reason: null };
    const going = startRecap("other", [row]);
    expect(recapRun("other")).toEqual({ count: 1, failed: null });
    db.recaps[0].resolve({ read: [{ title: "Done", line: "", urgent: false, keys: ["z1"] }], settled: [] });
    await going;
    expect(db.kept).toEqual([expect.objectContaining({ sid: "other", keys: ["z1"], undo: false })]);
    expect(recapRun("other")).toBeNull();
  });

  it("says so when the save fails and no Feed was there to take the cards", async () => {
    const row = { key: "z1", kind: "answer", tone: "primary", verdict: "Done", text: "All good.", at: 1, order: 0, writer: { id: "other", name: "this chat", own: true }, live: false, turn: null, cleared: null, contextKey: null, earlier: 0, reason: null };
    db.refuseKeep = true;
    const going = startRecap("other", [row]);
    db.recaps[0].resolve({ read: [{ title: "Done", line: "", urgent: false, keys: ["z1"] }], settled: [] });
    await going;
    expect(recapRun("other")).toEqual({ count: 1, failed: "the daemon is away" });
  });

  it("draws the cards in a Feed that opened while they were being saved", async () => {
    const row = { key: "z1", kind: "answer", tone: "primary", verdict: "Done", text: "All good.", at: 1, order: 0, writer: { id: null, name: "this chat", own: true }, live: false, turn: null, cleared: null, contextKey: null, earlier: 0, reason: null };
    let release;
    db.hold = new Promise((res) => { release = res; });
    const going = startRecap("chat-1", [row]);
    db.recaps[0].resolve({ read: [{ title: "Landed late", line: "", urgent: false, keys: ["z1"] }], settled: [] });
    await until(() => expect(db.kept).toHaveLength(1));
    // Its first read of the marks answers before the write does.
    const { pane } = mountPane();
    await settle();
    release();
    await going;
    await until(() => expect(verdicts(pane)).toEqual(["Landed late"]));
  });

  it("takes the write back when the recap is cancelled while it saves", async () => {
    const row = { key: "z1", kind: "answer", tone: "primary", verdict: "Done", text: "All good.", at: 1, order: 0, writer: { id: null, name: "this chat", own: true }, live: false, turn: null, cleared: null, contextKey: null, earlier: 0, reason: null };
    let release;
    db.hold = new Promise((res) => { release = res; });
    const going = startRecap("chat-1", [row]);
    db.recaps[0].resolve({ read: [{ title: "Not wanted", line: "", urgent: false, keys: ["z1"] }], settled: [] });
    await until(() => expect(db.kept).toHaveLength(1));
    // Its first read of the marks sees the write that is about to be taken back.
    db.cards = [{ ...db.kept[0].cards[0] }];
    const { pane } = mountPane();
    await until(() => expect(verdicts(pane)).toEqual(["Not wanted"]));
    cancelRecap("chat-1");
    release();
    await going;
    expect(db.kept.at(-1)).toMatchObject({ keys: ["z1"], undo: true });
    await until(() => expect(verdicts(pane)).not.toContain("Not wanted"));
  });

  it("keeps an open blocker waiting on Joe when the model calls it calm", async () => {
    const { pane } = await recapped({ read: [{ title: "Notes", line: "", urgent: false, keys: ["a1"] }, { title: "Auth", line: "", urgent: false, keys: ["b1", "d1"] }], settled: [] });
    await until(() => expect(verdicts(pane)).toEqual(["Auth", "Notes"]));
    expect(card(pane, "Auth").dataset.tone).toBe("danger");
    expect(card(pane, "Notes").dataset.tone).toBe("primary");
  });

  it("leaves a row Joe dismissed during the wait dismissed through an undo", async () => {
    const { pane } = await feed();
    const call = await press(pane);
    pane.querySelector('.fd-row[data-fd-key="d1"] .fd-x').click();
    await until(() => expect(standing(pane)).toHaveLength(2));
    call.resolve(RECAP);
    await until(() => expect(verdicts(pane)).toEqual(["The token may still be live"]));
    undo();
    await until(() => expect(verdicts(pane).sort()).toEqual(["It copies Shortcut's shape", "Stuck on auth"]));
  });

  it("can undo again after an undo the daemon refused", async () => {
    const { pane } = await recapped();
    db.refuseKeep = true;
    undo();
    await until(() => expect(document.body.textContent).toContain("The recap is back."));
    db.refuseKeep = false;
    undo();
    await until(() => expect(verdicts(pane)).toHaveLength(3));
  });

  it("never lets a stored message's kind or tone write markup", () => {
    const writer = { id: null, name: "this chat", own: true };
    const [kept] = normaliseMarks({ recaps: [{ key: "recap:1", sources: [{ key: "a", writer, tone: '"><img src=x>', kind: '"><b>', details: "no", draftBody: 7 }] }] }).recaps;
    expect(kept.sources).toEqual([{ key: "a", writer, tone: "primary", kind: "other", verdict: "", text: "", at: 0, details: [] }]);
  });

  it("is dimmed, not gone, with nothing to dismiss, and a row's x never recaps", async () => {
    const { pane } = await feed();
    expect(button(pane).disabled).toBe(false);
    for (const key of ["a1", "d1", "b1"]) pane.querySelector(`.fd-row[data-fd-key="${key}"] .fd-x`).click();
    await until(() => expect(button(pane).disabled).toBe(true));
    expect(db.recaps).toEqual([]);
  });

  it("treats a reply with no item as a failure", () => {
    expect(() => normaliseRecap({ read: [], settled: [] })).toThrow();
    expect(() => normaliseRecap(null)).toThrow();
    expect(normaliseRecap({ read: [{ title: "t", keys: ["k"] }] })).toEqual({ read: [{ title: "t", line: "", urgent: false, keys: ["k"] }], settled: [] });
  });

  it("reads a card the daemon sent with fields missing, and drops one with no key", () => {
    expect(normaliseMarks({ recaps: [{ key: "recap:1" }, { title: "no key" }, null] }).recaps)
      .toEqual([{ key: "recap:1", at: 0, title: "", line: "", urgent: false, settled: false, covers: [], sources: [] }]);
  });

  it("offers at most three of its messages' links, a named one under its name", () => {
    const links = sourceLinks([{ text: "See [the run](https://ci.example.com/1) and https://example.com/a.", details: [{ id: "d", label: "D", body_md: "https://example.com/b https://example.com/c" }] }]);
    expect(links).toEqual([
      { url: "https://ci.example.com/1", label: "the run" },
      { url: "https://example.com/a", label: "example.com/a" },
      { url: "https://example.com/b", label: "example.com/b" },
    ]);
  });

  it("counts an urgent recap card as waiting on Joe, and a calm one not", () => {
    const source = { key: "b1", kind: "blocker", tone: "danger", verdict: "x", text: "y", at: 1, writer: { id: null, name: "this chat", own: true } };
    const cards = [
      { key: "recap:u", at: 2, title: "Now", line: "", urgent: true, settled: false, covers: ["b1"], sources: [source] },
      { key: "recap:c", at: 2, title: "Later", line: "", urgent: false, settled: false, covers: [], sources: [source] },
    ];
    const state = buildFeed([], { dismissed: new Set(), restored: new Set(), recaps: cards });
    expect(state.live.map((r) => [r.verdict, r.tone])).toEqual([["Now", "danger"], ["Later", "primary"]]);
    expect(waitsOnJoe({ left: [{ id: "feed", state }], right: [] }, { messages: [], plans: [] })).toBe(1);
  });
});

describe("Recap on the phone", () => {
  async function sentBy(cmd, args, result) {
    const { HttpTransport } = await import("../src/shared/http-transport.ts");
    const sent = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ result }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      await new HttpTransport().call(cmd, args);
    } finally {
      globalThis.fetch = realFetch;
    }
    return sent;
  }

  it("goes to the daemon's feed_recap with the chat and its rows", async () => {
    const sent = await sentBy("feed_recap", { sessionId: "chat-1", rows: [{ key: "a1" }] }, { read: [], settled: [] });
    expect(sent).toMatchObject([{ method: "feed_recap", params: { session_id: "chat-1", rows: [{ key: "a1" }] } }]);
  });

  it("keeps the cards through the daemon's feed_recap_keep", async () => {
    const sent = await sentBy("feed_recap_keep", { sessionId: "chat-1", cards: [{ key: "recap:1" }], keys: ["a1"], undo: false }, {});
    expect(sent).toMatchObject([{ method: "feed_recap_keep", params: { session_id: "chat-1", cards: [{ key: "recap:1" }], keys: ["a1"], undo: false } }]);
  });
});
