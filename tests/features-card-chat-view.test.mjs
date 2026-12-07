// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/chat-card.ts, src/views/sessions/chat-dashboard/chat-card-html.ts, src/views/sessions/chat-dashboard/chat-card-transcript.ts, src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/transcript-watch.ts, src/shared/chat/chat-image-gallery.ts, src/shared/chat/chat-renderer-bridge.ts, src/shared/chat/chat-renderer-click-handlers.ts, src/shared/chat/attachment-hydrator.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts

// The chat card's Chat view: the shown chat's own transcript with the message box under it, selected
// by itself while a chat has no steps, and never switched away under Joe.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/views/sessions/chat-dashboard/sub-composer.ts", () => ({
  mountSubComposer: (root, id) => {
    root.dataset.composerFor = id;
    return { destroy: () => {}, refreshOfflineState: () => {}, isDraftEmpty: () => true };
  },
}));

if (!globalThis.CSS) globalThis.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };

let FeaturesCard;
let buildFeatures;
let inCardTranscript;
let transcripts;
let digest;
let listeners;
let answered;
let instances;
let calls;
let moreOf;
let cards = [];

// A card left alive reads again on its own timers, and those reads see the next test's chats.
afterEach(() => {
  for (const card of cards.splice(0)) card.dispose();
});

// A fresh module graph per test: the view Joe picked is a module global.
beforeEach(async () => {
  vi.resetModules();
  document.body.innerHTML = "";
  transcripts = {};
  digest = [];
  listeners = {};
  answered = [];
  instances = {};
  calls = [];
  moreOf = new Set();
  globalThis.window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === "read_attachment") return { mime: "image/png", base64: "QkJCQg==" };
        if (cmd === "load_history_page") {
          const events = transcripts[args.sessionId] ?? [];
          return { events, oldest_seq: 0, newest_seq: events.length, has_more: moreOf.has(args.sessionId) };
        }
        if (cmd === "list_session_images") return { images: [] };
        if (cmd === "list_chat_questions") return { questions: [] };
        if (cmd === "list_channel_messages") return { messages: [] };
        if (cmd === "load_dashboard_digest") return { events: digest };
        return null;
      },
    },
    event: {
      listen: async (name, fn) => {
        listeners[name] = fn;
        return () => {};
      },
    },
  };
  (await import("../src/shared/transport.ts")).resetTransportForTests();
  ({ FeaturesCard } = await import("../src/views/sessions/chat-dashboard/features-card.ts"));
  ({ buildFeatures } = await import("../src/shared/chat/dashboard/features-model.ts"));
  ({ inCardTranscript } = await import("../src/views/sessions/chat-dashboard/chat-card-transcript.ts"));
});

const at = (min) => new Date(Date.UTC(2026, 11, 4, 10, min)).toISOString();
const item = (id, kind, steps) => ({
  id, name: `pc-9 ${id}`, kind, closing: false, model: "claude-sonnet-5-5", effort: "high", progress: kind,
  startedAt: at(1), finishedAt: kind === "finished" ? Date.parse(at(2)) : null, ring: null, hover: null, steps,
});
const feature = (...items) => buildFeatures(items.map((it) => ({ item: it, todoId: "pc-9", title: "Job" })));
const STEPS = [{ text: "Write the card", status: "active" }];
const said = (text, ts = 1) => ({ type: "user_message", content: [{ type: "text", text }], ts, remote_echo: true });

const q = (sel) => document.querySelector(sel);
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const view = () => q(".pf-dd-view").textContent;
const msgs = () => q(".pf-in .pf-msgs");

function open(...items) {
  const section = document.createElement("section");
  section.innerHTML = `<div class="cdash-h pf-top"></div><div class="pf-host"></div>`;
  document.body.appendChild(section);
  const card = new FeaturesCard({
    cwd: () => null, instance: (id) => instances[id], previews: () => [], openChat: () => {},
    answer: (chatId, cardId) => answered.push([chatId, cardId]), correct: () => {}, openHistory: () => {},
  });
  cards.push(card);
  card.update(section, feature(...items));
  press(card, q(".pf-list .pf-row"));
  return { card, section, redraw: (...next) => card.update(section, feature(...next)) };
}
const press = (card, el) => card.act(el.dataset.act, el);
const pick = (card, key) => {
  press(card, q(".pf-dd-view"));
  q(`.pf-pop-row[data-key="${key}"]`).click();
};

describe("the Chat view", () => {
  it("lists Chat second among the views", () => {
    const { card } = open(item("a", "working", STEPS));
    press(card, q(".pf-dd-view"));
    expect([...document.querySelectorAll(".pf-pop .pf-pop-n")].map((n) => n.textContent)).toEqual(["Steps", "Chat", "Previews", "Images", "Questions"]);
  });

  it("is selected by itself on a running chat with no steps, with its messages and the message box", async () => {
    transcripts.a = [said("Wire the contact form")];
    open(item("a", "working"));
    await tick();
    expect(view()).toBe("Chat");
    expect(msgs().querySelector(".msg.user").textContent).toContain("Wire the contact form");
    expect(q(".pf-foot [data-composer-for]").dataset.composerFor).toBe("a");
  });

  it("draws a message that arrives while it is shown", async () => {
    transcripts.a = [said("First")];
    open(item("a", "working"));
    await tick();
    listeners["chat:a"]({ payload: said("Second", 2) });
    await tick(200);
    expect(msgs().textContent).toContain("Second");
  });

  it("stays on a chat Joe is reading when its steps arrive, and keeps the same transcript box", async () => {
    transcripts.a = [said("Working on it")];
    const { redraw } = open(item("a", "working"));
    await tick();
    const box = msgs();
    redraw(item("a", "working", STEPS));
    expect(view()).toBe("Chat");
    expect(msgs()).toBe(box);
  });

  it("picks afresh once Joe shuts the card and opens it again", () => {
    const { card, redraw } = open(item("a", "working"));
    redraw(item("a", "working", STEPS));
    press(card, q(".pf-list .pf-row"));
    press(card, q(".pf-list .pf-row"));
    expect(view()).toBe("Steps");
  });

  it("leaves Steps selected once Joe picked it on a chat with no steps", () => {
    const { card, redraw } = open(item("a", "working"));
    pick(card, "steps");
    redraw(item("a", "working"));
    expect(view()).toBe("Steps");
    expect(q(".pf-in").textContent).toBe("No plan yet.");
  });

  it("remembers Joe's Steps pick on a chat after he looks at another one", () => {
    const { card } = open(item("a", "working"), item("b", "working"));
    press(card, q('.pf-ti[data-chat="a"]'));
    pick(card, "steps");
    press(card, q('.pf-ti[data-chat="b"]'));
    expect(view()).toBe("Chat");
    press(card, q('.pf-ti[data-chat="a"]'));
    expect(view()).toBe("Steps");
  });

  it("keeps the empty note up while a failed read is tried again", async () => {
    let fail = true;
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = async (cmd, args) => {
      if (cmd === "load_history_page" && fail) throw new Error("offline");
      return invoke(cmd, args);
    };
    const { redraw } = open(item("a", "working"));
    await tick();
    const note = q(".pf-chatview > .pf-empty");
    expect(note.hidden).toBe(false);
    const later = Date.now() + 6000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    fail = false;
    transcripts.a = [said("Back")];
    redraw(item("a", "working"));
    expect(note.hidden).toBe(false);
    vi.restoreAllMocks();
    await tick(200);
    expect(msgs().textContent).toContain("Back");
    expect(note.hidden).toBe(true);
  });

  it("lands on the newest row the first time the rows overflow the band", async () => {
    transcripts.a = [said("One")];
    open(item("a", "working"));
    await tick();
    const box = msgs();
    let top = 0;
    Object.defineProperties(box, {
      clientHeight: { get: () => 236 },
      scrollHeight: { get: () => 900 },
      scrollTop: { get: () => top, set: (v) => { top = v; } },
    });
    box.prepend(document.createElement("div"));
    await tick();
    expect(top).toBe(900);
    top = 0;
    box.prepend(document.createElement("div"));
    await tick();
    expect(top).toBe(0);
  });

  it("keeps a chat with steps on Steps", () => {
    open(item("a", "working", STEPS));
    expect(view()).toBe("Steps");
    expect(msgs()).toBeNull();
  });

  it("shows a finished chat with no recorded plan its messages, ending with Finished and Open chat", async () => {
    transcripts.a = [said("All done")];
    const { card } = open(item("a", "finished"), item("b", "working", STEPS));
    press(card, q('.pf-ti[data-chat="a"]'));
    await tick();
    expect(view()).toBe("Chat");
    expect(msgs().textContent).toContain("All done");
    expect(q(".pf-foot").textContent).toBe("FinishedOpen chat");
  });

  it("keeps a finished chat on Steps when its last plan is on record", async () => {
    digest = [{ type: "tool_use", tool_name: "mcp__cc_conductor__write_plan", input: { steps: [{ text: "Ship it", status: "done" }] } }];
    const { card } = open(item("a", "finished"), item("b", "working", STEPS));
    press(card, q('.pf-ti[data-chat="a"]'));
    await tick();
    expect(view()).toBe("Steps");
    expect(q(".pf-in").textContent).toContain("Ship it");
  });

  it("says a chat with an empty transcript has no messages yet", async () => {
    open(item("a", "working"));
    await tick();
    expect(q(".pf-chatview > .pf-empty").hidden).toBe(false);
    expect(q(".pf-chatview > .pf-empty").textContent).toBe("No messages yet.");
  });

  it("leaves a queued chat on Steps, and says its messages wait when Chat is picked", () => {
    const { card } = open(item("a", "queued"));
    expect(view()).toBe("Steps");
    pick(card, "chat");
    expect(q(".pf-in").textContent).toBe("Queued. Its messages show once it starts.");
  });

  it("marks its rows as another chat's, so the window's own click handlers skip them", async () => {
    transcripts.a = [said("Mine")];
    open(item("a", "working"));
    await tick();
    expect(inCardTranscript(msgs().querySelector(".msg"))).toBe(true);
    expect(inCardTranscript(q(".pf-dd-view"))).toBe(false);
  });

  it("brings a waiting question card back up for the chat that asked it", async () => {
    transcripts.a = [
      said("Go"),
      { type: "tool_use", tool_name: "mcp__cc_conductor__ask_user_question", id: "ask-1", input: { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] }, ts: 2 },
    ];
    open(item("a", "asking"));
    await tick();
    const card = msgs().querySelector(".msg.question-card");
    card.click();
    expect(card.dataset.questionId).toBeTruthy();
    expect(answered).toEqual([["a", card.dataset.questionId]]);
  });
});

// A sub the daemon spawned is attached by nobody in this window, so no `chat:<id>` event ever comes.
describe("the Chat view's live feed", () => {
  const running = (extra = {}) => ({ session_id: "a", cwd: "C:/work", busy: true, ...extra });
  const sent = (cmd) => calls.filter(([c]) => c === cmd).map(([, args]) => args);
  // The card is cleared once its collapse has played.
  const shut = async (card) => {
    press(card, q(".pf-list .pf-row"));
    await tick(600);
  };

  it("tails the shown chat's transcript while it is shown, and stops when the card goes", async () => {
    instances.a = running();
    transcripts.a = [said("First")];
    const { card } = open(item("a", "working"));
    await tick(200);
    expect(sent("watch_session_transcript")).toEqual([{ sessionId: "a", cwd: "C:/work" }]);
    listeners["chat-watch:a"]({ payload: said("From the tail", 2) });
    await tick(200);
    expect(msgs().textContent).toContain("From the tail");
    expect(sent("unwatch_session_transcript")).toEqual([]);
    await shut(card);
    expect(sent("unwatch_session_transcript")).toEqual([{ sessionId: "a" }]);
  });

  it("asks the daemon to relay a paired machine's chat instead", async () => {
    instances.a = running({ machine: { id: "m1", label: "Mac", online: true } });
    open(item("a", "working"));
    await tick(200);
    expect(sent("ensure_session_attached")).toEqual([{ sessionId: "a" }]);
    expect(sent("watch_session_transcript")).toEqual([]);
  });

  it("leaves the tail running while the pane is still on that chat", async () => {
    const { holdTranscript, releaseTranscript } = await import("../src/views/sessions/transcript-watch.ts");
    instances.a = running();
    holdTranscript("pane", instances.a);
    const { card } = open(item("a", "working"));
    await tick(200);
    await shut(card);
    expect(sent("unwatch_session_transcript")).toEqual([]);
    releaseTranscript("pane", "a");
    expect(sent("unwatch_session_transcript")).toEqual([{ sessionId: "a" }]);
  });
});

// The window's gallery source is the pane's chat; a picture in the card belongs to another one.
describe("a picture opened from the Chat view", () => {
  const mainChatOnScreen = async () => {
    const { setChatImageDataProvider } = await import("../src/shared/chat/chat-renderer-bridge.ts");
    const { sessionEvents } = await import("../src/shared/chat/event-store.ts");
    moreOf.add("main");
    await sessionEvents.loadInitial("main");
    setChatImageDataProvider(() => ({ messages: [], messageEls: [], sessionId: "main", cwd: undefined }));
    calls.length = 0;
  };
  const olderReads = () => calls.filter(([c, args]) => c === "load_history_page" && args.sessionId === "main");

  it("pages the card chat's history, never the pane chat's", async () => {
    transcripts.a = [{ type: "user_message", content: [{ type: "image", mime: "image/png", data: "QUFBQQ==" }], ts: 1, remote_echo: true }];
    open(item("a", "working"));
    await tick(200);
    await mainChatOnScreen();
    msgs().querySelector("img.block.image").click();
    await tick(200);
    expect(q(".gallery-total-counter").textContent).toBe("1 of 1");
    expect(olderReads()).toEqual([]);
  });

  it("opens a sent attachment in the card chat's own gallery", async () => {
    const { hydrateAttachments } = await import("../src/shared/chat/attachment-hydrator.ts");
    transcripts.a = [said("Look")];
    open(item("a", "working"));
    await tick(200);
    const row = msgs().querySelector(".msg.user");
    row.insertAdjacentHTML("beforeend", `<div class="attachment-chip" data-attachment-path="C:/shot.png"></div>`);
    await hydrateAttachments(row, "a");
    await mainChatOnScreen();
    row.querySelector(".sent-attachment-thumb").click();
    await tick(200);
    expect(q(".gallery-total-counter")?.textContent).toBe("1 of 1");
    expect(olderReads()).toEqual([]);
  });
});

describe("the dashboard's own passes over a redrawn card", () => {
  it("leave the card transcript's rows alone", async () => {
    const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
    const { ChatDashboard } = await import("../src/views/sessions/chat-dashboard/chat-dashboard.ts");
    const pane = document.createElement("div");
    pane.innerHTML = `<div class="session-messages"></div>`;
    document.body.appendChild(pane);
    const dash = new ChatDashboard(pane, new ChatRenderer(pane.firstElementChild));
    const row = (text) => `<div class="msg assistant"><p>${text}</p></div>`;
    const zone = document.createElement("div");
    zone.innerHTML = `<section><div class="pf-in"><div class="pf-chatview"><div class="pf-msgs">${row("see /home/u/repo/main.ts")}</div></div></div><div class="pf-foot">${row("see /home/u/repo/other.ts")}</div></section>`;
    document.body.appendChild(zone);
    dash.decorate(zone);
    expect(zone.querySelector(".pf-foot .file-ref")).not.toBeNull();
    expect(zone.querySelector(".pf-chatview .file-ref")).toBeNull();
  });
});
