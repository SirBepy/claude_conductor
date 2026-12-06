// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/chat-card.ts, src/views/sessions/chat-dashboard/chat-card-html.ts, src/views/sessions/chat-dashboard/features-popup.ts

// The merged Plan card's DOM owner: one line open at a time with the chat card joined under it, the
// chat Joe is writing to staying shown while another chat of the feature starts asking, the four
// views, and the Doing | Done switch.

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/views/sessions/chat-dashboard/sub-composer.ts", () => ({
  mountSubComposer: (root, id) => {
    root.dataset.composerFor = id;
    return { destroy: () => { root.dataset.destroyed = "1"; }, refreshOfflineState: () => {}, isDraftEmpty: () => globalThis.__draftEmpty !== false };
  },
}));

const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { FeaturesCard, queueFold } = await import("../src/views/sessions/chat-dashboard/features-card.ts");
const { buildFeatures, buildDoneFeatures } = await import("../src/shared/chat/dashboard/features-model.ts");

const at = (min) => new Date(Date.UTC(2026, 10, 23, 10, min)).toISOString();
const item = (id, name, kind, startMin) => ({
  id, name, kind, closing: false, model: "claude-sonnet-5-5", effort: "high", progress: kind,
  startedAt: at(startMin), finishedAt: kind === "finished" ? Date.parse(at(startMin)) : null, ring: null, hover: null,
});
const sources = (items, todoId = "pc-9") => items.map((it) => ({ item: it, todoId, title: "Job" }));
const feature = (...items) => buildFeatures(sources(items));

if (!globalThis.CSS) globalThis.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };

let calls;
let images;
let questions;
beforeEach(() => {
  document.body.innerHTML = "";
  calls = [];
  images = [];
  questions = [];
  globalThis.__draftEmpty = true;
  globalThis.window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === "list_session_images") return { images };
        if (cmd === "list_chat_questions") return { questions };
        if (cmd === "load_dashboard_digest") return { events: [] };
        // A chat with no steps opens on its Chat view, which reads the transcript.
        if (cmd === "load_history_page") return { events: [], oldest_seq: 0, newest_seq: 0, has_more: false };
        if (cmd === "dashboard_gallery_image") throw new Error("gone");
        return null;
      },
    },
    event: { listen: async () => () => {} },
  };
  resetTransportForTests();
});

const deps = (over = {}) => ({
  cwd: () => null, instance: () => undefined, previews: () => [], openChat: () => {}, answer: () => {}, correct: () => {}, openHistory: () => {}, ...over,
});
const card = (over) => new FeaturesCard(deps(over));
const mount = () => {
  const section = document.createElement("section");
  section.innerHTML = `<div class="cdash-h pf-top"></div><div class="pf-host"></div>`;
  document.body.appendChild(section);
  return section;
};
const q = (sel) => document.querySelector(sel);
const act = (c, sel) => {
  const el = q(sel);
  expect(el, sel).not.toBeNull();
  c.act(el.dataset.act, el);
};
const openLine = (c) => act(c, ".pf-list .pf-row");
const shownChat = () => q(".pf-hd .pf-dd-chat").getAttribute("aria-label").replace("Chat: ", "");
const composer = () => q(".pf-foot [data-composer-for]");
const pickView = (c, view) => {
  act(c, ".pf-dd-view");
  q(`.pf-pop-row[data-key="${view}"]`).click();
};
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("opening a line", () => {
  it("opens one line at a time on its most urgent chat, and a second click shuts the card", () => {
    const section = mount();
    const c = card();
    c.update(section, buildFeatures([
      ...sources([item("a", "pc-1 build", "working", 1), item("b", "pc-1 review", "asking", 2)], "pc-1"),
      ...sources([item("x", "pc-2 build", "working", 3)], "pc-2"),
    ]));
    expect(q(".pf-card").classList.contains("is-open")).toBe(false);
    openLine(c);
    expect(q(".pf-card").classList.contains("is-open")).toBe(true);
    expect(shownChat()).toBe("pc-1 review");
    act(c, '.pf-feat[data-feat="todo:pc-2"] .pf-row');
    expect(document.querySelectorAll(".pf-feat.is-open")).toHaveLength(1);
    expect(shownChat()).toBe("pc-2 build");
    act(c, '.pf-feat[data-feat="todo:pc-2"] .pf-row');
    expect(document.querySelectorAll(".pf-feat.is-open")).toHaveLength(0);
    expect(q(".pf-card").classList.contains("is-open")).toBe(false);
  });

  it("opens the chat whose trail icon was clicked", () => {
    const section = mount();
    const c = card();
    c.update(section, feature(item("a", "pc-9 build", "working", 1), item("b", "pc-9 review", "asking", 2)));
    act(c, '.pf-ti[data-chat="a"]');
    expect(shownChat()).toBe("pc-9 build");
    expect(q('.pf-ti[data-chat="a"]').classList.contains("is-sel")).toBe(true);
  });

  it("comes back as it was after the card was hidden while a new sub's brief was read", () => {
    const section = mount();
    const c = card();
    c.update(section, feature(item("a", "pc-9 build", "working", 1)));
    openLine(c);
    c.detach();
    // The Plan card's redraw drops the old section and brings a new one.
    document.body.innerHTML = "";
    c.update(mount(), feature(item("a", "pc-9 build", "working", 1)));
    expect(document.querySelectorAll(".pf-feat.is-open")).toHaveLength(1);
  });
});

describe("the Queued section", () => {
  const waiting = (id, name, on, words, startMin) => ({ ...item(id, name, "waiting", startMin), waitsOn: on ? [on] : undefined, hover: { waitsFor: words, queue: null } });
  const state = () => buildFeatures([
    ...sources([item("lost", "pc-1 lost", "working", 1)], "pc-1"),
    ...sources([waiting("gate", "pc-2 gate", "lost", "pc-1 lost", 2)], "pc-2"),
    ...sources([waiting("mac", "pc-3 mac", null, "the CI run", 3)], "pc-3"),
  ]);
  const line = (id) => `.pf-feat[data-feat="todo:${id}"]`;
  const point = (sel) => q(sel).dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  const leave = () => q(".pf-list").dispatchEvent(new MouseEvent("pointerleave"));
  const lit = () => [...document.querySelectorAll(".pf-feat.is-lit")].map((e) => e.dataset.feat);
  const unfolded = () => q(".pf-queue").classList.contains("is-open");
  const draw = () => {
    queueFold.open = false;
    const section = mount();
    const c = card();
    c.update(section, state());
    return { c, section };
  };

  it("is folded at first, opens on a click and stays open for the next card", () => {
    const { c, section } = draw();
    expect(unfolded()).toBe(false);
    expect(q(".pf-qwrap").hasAttribute("inert")).toBe(true);
    act(c, ".pf-qhd");
    expect(unfolded()).toBe(true);
    expect(q(".pf-qhd").getAttribute("aria-expanded")).toBe("true");
    expect(q(".pf-qwrap").hasAttribute("inert")).toBe(false);
    // A redraw with new data keeps it, and so does another main chat's card.
    c.update(section, buildFeatures(sources([waiting("x", "pc-4 other", null, "the CI run", 4)], "pc-4")));
    expect(unfolded()).toBe(true);
    document.body.innerHTML = "";
    card().update(mount(), state());
    expect(unfolded()).toBe(true);
  });

  it("shuts the open line it folds away, and shows a line that goes to wait while open", () => {
    const { c, section } = draw();
    c.update(section, feature(item("a", "pc-9 build", "working", 1)));
    openLine(c);
    c.update(section, feature(waiting("a", "pc-9 build", null, "the CI run", 1)));
    expect(unfolded()).toBe(true);
    expect(document.querySelectorAll(".pf-feat.is-open")).toHaveLength(1);
    act(c, ".pf-qhd");
    expect(unfolded()).toBe(false);
    expect(document.querySelectorAll(".pf-feat.is-open")).toHaveLength(0);
  });

  it("lights what a pointed-at line waits for, and behind a running line what is queued up after it", () => {
    const { c } = draw();
    point(`${line("pc-1")} .pf-title`);
    // The waiting line is folded away, so the Queued row names it.
    expect(q(".pf-qhd").classList.contains("is-lit")).toBe(true);
    expect(q(".pf-qnext").textContent).toBe("Next: Job");
    leave();
    expect(lit()).toEqual([]);
    expect(q(".pf-qhd").classList.contains("is-lit")).toBe(false);
    act(c, ".pf-qhd");
    point(`${line("pc-1")} .pf-title`);
    expect(lit()).toEqual(["todo:pc-2"]);
    expect(q(".pf-qhd").classList.contains("is-lit")).toBe(false);
    point(`${line("pc-2")} .pf-title`);
    expect(lit()).toEqual(["todo:pc-1"]);
    expect(q(".pf-wtip")).toBeNull();
    leave();
    expect(lit()).toEqual([]);
  });

  it("names a wait outside the app in a tip that a redraw keeps, and ignores a finger", () => {
    const { c, section } = draw();
    act(c, ".pf-qhd");
    point(`${line("pc-3")} .pf-title`);
    const tip = q(".pf-wtip");
    expect(tip.textContent).toBe("Waits for the CI run");
    c.update(section, buildFeatures([
      ...sources([item("lost", "pc-1 lost", "asking", 1)], "pc-1"),
      ...sources([waiting("mac", "pc-3 mac", null, "the CI run", 3)], "pc-3"),
    ]));
    expect(q(".pf-wtip")).toBe(tip);
    leave();
    expect(q(".pf-wtip")).toBeNull();
    const finger = new MouseEvent("pointerover", { bubbles: true });
    Object.defineProperty(finger, "pointerType", { value: "touch" });
    q(`${line("pc-3")} .pf-title`).dispatchEvent(finger);
    expect(q(".pf-wtip")).toBeNull();
  });

  it("says in the opened chat what a queued chat waits for", () => {
    const { c, section } = draw();
    const queued = { ...item("a", "pc-9 build", "queued", 1), hover: { queue: { waitingFor: "waiting for header", place: null, behind: null } } };
    c.update(section, feature(queued));
    act(c, ".pf-qhd");
    openLine(c);
    expect(q(".pf-in").textContent).toBe("Waits for header. Its plan shows once it starts.");
  });
});

describe("the opened feature's chat", () => {
  const build = () => item("a", "pc-9 build", "working", 1);
  const review = () => item("b", "pc-9 review", "asking", 2);

  it("stays shown with its reply box when another chat of the feature starts asking", () => {
    const section = mount();
    const c = card();
    c.update(section, feature(build()));
    openLine(c);
    const root = composer();
    expect(root.dataset.composerFor).toBe("a");
    globalThis.__draftEmpty = false;
    c.update(section, feature(build(), review()));
    expect(shownChat()).toBe("pc-9 build");
    expect(composer()).toBe(root);
    expect(root.dataset.destroyed).toBeUndefined();
  });

  it("lets a chat that needs Joe take over while the reply box is untouched", () => {
    const section = mount();
    const c = card();
    c.update(section, feature(build()));
    openLine(c);
    c.update(section, feature(build(), review()));
    expect(shownChat()).toBe("pc-9 review");
    expect(composer().dataset.composerFor).toBe("b");
  });

  it("holds on the chat whose box has focus even with no text yet", () => {
    const section = mount();
    const c = card();
    c.update(section, feature(build()));
    openLine(c);
    const field = document.createElement("textarea");
    composer().appendChild(field);
    field.focus();
    c.update(section, feature(build(), review()));
    expect(shownChat()).toBe("pc-9 build");
  });

  it("never holds on a chat that has finished, even with text in its box", () => {
    const section = mount();
    const c = card();
    c.update(section, feature(build()));
    openLine(c);
    globalThis.__draftEmpty = false;
    c.update(section, feature(item("a", "pc-9 build", "finished", 1), review()));
    expect(shownChat()).toBe("pc-9 review");
  });
});

describe("the chat card's views", () => {
  const open = (items, over) => {
    const section = mount();
    const c = card(over);
    c.update(section, feature(...items));
    openLine(c);
    return { c, section };
  };

  it("draws a working chat's steps with the message box, and keeps the chosen view across chats", async () => {
    const { c } = open([{ ...item("a", "pc-9 build", "working", 1), steps: [{ text: "Write the card", status: "done" }, { text: "Test it", status: "active" }] }, item("b", "pc-9 review", "queued", 2)]);
    expect(q(".pf-in .pf-steps").textContent).toContain("Write the card");
    expect(composer()).not.toBeNull();
    act(c, '.pf-ti[data-chat="b"]');
    expect(q(".pf-in").textContent).toBe("Queued. Its plan shows once it starts.");
    expect(composer()).toBeNull();
    await tick();
    pickView(c, "previews");
    act(c, '.pf-ti[data-chat="a"]');
    expect(q(".pf-dd-view").textContent).toBe("Previews");
    pickView(c, "steps");
  });

  it("says a queued chat Joe paused waits for his resume", () => {
    open([{ ...item("a", "pc-9 build", "queued", 1), pausedByYou: true }]);
    expect(q(".pf-in").textContent).toBe("Paused. It will not start until you resume it.");
  });

  it("ends a finished chat's steps with Finished and Open chat", () => {
    const openChat = vi.fn();
    const { c } = open([item("a", "pc-9 build", "finished", 1), item("b", "pc-9 review", "working", 2)], { openChat });
    act(c, '.pf-ti[data-chat="a"]');
    expect(q(".pf-foot").textContent).toBe("FinishedOpen chat");
    act(c, '.pf-foot [data-act="pf-open-chat"]');
    expect(openChat).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
  });

  it("dims an empty view, says none, and still opens its empty state", async () => {
    const { c } = open([item("a", "pc-9 build", "working", 1)]);
    await tick();
    act(c, ".pf-dd-view");
    const row = q('.pf-pop-row[data-key="previews"]');
    expect(row.classList.contains("is-dim")).toBe(true);
    expect(row.textContent).toContain("none");
    row.click();
    expect(q(".pf-in").textContent).toBe("No previews yet.");
    expect(q(".pf-foot").hidden).toBe(true);
    pickView(c, "steps");
  });

  const asked = (over) => ({ card_id: "k1", question: "Which tabs?", options: ["Two", "Three"], answer: "Two (note: keep it small)", note: null, state: "answered", asked_at_ms: 5, ...over });

  it("shows an answered question with the pick and Joe's note, and Correct reopens it", async () => {
    questions = [asked()];
    const correct = vi.fn();
    const { c } = open([item("a", "pc-9 build", "working", 1)], { correct });
    await tick();
    pickView(c, "questions");
    expect([...document.querySelectorAll(".pf-opt.is-pick")].map((o) => o.textContent)).toEqual(["Two"]);
    expect(q(".pf-jnote").textContent).toContain("keep it small");
    act(c, '.pf-foot [data-act="pf-correct"]');
    expect(correct).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }), expect.objectContaining({ cardId: "k1" }));
    pickView(c, "steps");
  });

  it("offers Answer on a question still waiting, which comes first", async () => {
    questions = [asked(), asked({ card_id: "k2", answer: null, state: "open", asked_at_ms: 1 })];
    const answer = vi.fn();
    const { c } = open([item("a", "pc-9 build", "asking", 1)], { answer });
    await tick();
    pickView(c, "questions");
    act(c, '.pf-foot [data-act="pf-answer"]');
    expect(answer).toHaveBeenCalledWith("a", "k2");
    pickView(c, "steps");
  });

  it("draws a question nothing holds open as dead: plain choices, no radio marks, no button", async () => {
    questions = [asked({ card_id: "k3", answer: null, state: "unanswered" })];
    const { c } = open([item("a", "pc-9 build", "working", 1)]);
    await tick();
    pickView(c, "questions");
    expect(document.querySelectorAll(".pf-qs .pf-opt")).toHaveLength(2);
    expect(document.querySelectorAll(".pf-qs .pf-opt i")).toHaveLength(0);
    expect(q(".pf-qstate").textContent).toContain("no longer open");
    expect(q(".pf-foot .pf-qact").textContent).toBe("");
    expect(q('.pf-foot [data-act="pf-correct"]')).toBeNull();
    expect(q('.pf-foot [data-act="pf-answer"]')).toBeNull();
    pickView(c, "steps");
  });

  it("reads again a question list taken while the chat's state moved on, so a card that opened meanwhile can be answered", async () => {
    // The first read is still out when the chat starts asking: it lists the question as not open.
    let release;
    const gate = new Promise((r) => { release = r; });
    const first = [asked({ card_id: "k4", answer: null, state: "unanswered" })];
    const live = [asked({ card_id: "k4", answer: null, state: "open" })];
    let reads = 0;
    const invoke0 = globalThis.window.__TAURI__.core.invoke;
    globalThis.window.__TAURI__.core.invoke = async (cmd, args) => {
      if (cmd !== "list_chat_questions") return invoke0(cmd, args);
      reads++;
      if (reads === 1) {
        await gate;
        return { questions: first };
      }
      return { questions: live };
    };
    resetTransportForTests();
    const answer = vi.fn();
    const section = mount();
    const c = card({ answer });
    c.update(section, feature(item("a", "pc-9 build", "working", 1)));
    openLine(c);
    await tick();
    c.update(section, feature(item("a", "pc-9 build", "asking", 1)));
    release();
    await tick(80);
    pickView(c, "questions");
    act(c, '.pf-foot [data-act="pf-answer"]');
    expect(answer).toHaveBeenCalledWith("a", "k4");
    pickView(c, "steps");
  });

  it("keeps reading an asking chat that lists no open question, a few times, until the card shows", async () => {
    let reads = 0;
    const invoke0 = globalThis.window.__TAURI__.core.invoke;
    globalThis.window.__TAURI__.core.invoke = async (cmd, args) => {
      if (cmd !== "list_chat_questions") return invoke0(cmd, args);
      reads++;
      // The transcript line is there before the daemon holds the card.
      return { questions: [asked({ card_id: "k5", answer: null, state: reads < 2 ? "unanswered" : "open" })] };
    };
    resetTransportForTests();
    const answer = vi.fn();
    const { c } = open([item("a", "pc-9 build", "asking", 1)], { answer });
    await tick(1800);
    pickView(c, "questions");
    act(c, '.pf-foot [data-act="pf-answer"]');
    expect(answer).toHaveBeenCalledWith("a", "k5");
    // Earlier tests' cards are not disposed and read through the same stub, so only "at least" holds.
    expect(reads).toBeGreaterThanOrEqual(2);
    pickView(c, "steps");
  });

  it("asks for a picture that cannot be read once, not in a loop", async () => {
    images = [{ id: "i1", at_ms: 5 }];
    const { c } = open([item("a", "pc-9 build", "working", 1)]);
    await tick();
    pickView(c, "images");
    await tick(80);
    expect(calls.filter(([cmd]) => cmd === "dashboard_gallery_image")).toHaveLength(1);
    pickView(c, "steps");
  });
});

describe("a redraw of the card", () => {
  it("tells the dashboard when the body was rewritten, so preview frames in it are mounted", () => {
    const drawn = vi.fn();
    const section = mount();
    const c = card({ drawn });
    c.update(section, feature(item("a", "pc-9 build", "working", 1)));
    openLine(c);
    expect(drawn).toHaveBeenCalledTimes(1);
    // The same state draws the same markup: nothing rewritten, nothing to mount.
    c.update(section, feature(item("a", "pc-9 build", "working", 1)));
    expect(drawn).toHaveBeenCalledTimes(1);
  });
});

describe("the Doing | Done switch", () => {
  const state = () => ({
    rows: feature(item("a", "pc-9 build", "working", 1)).rows,
    done: buildDoneFeatures(sources([item("z", "pc-3 old", "finished", 2)], "pc-3")),
    olderDone: true,
  });
  const idle = () => ({ ...state(), rows: [] });
  const pressed = () => q('.pf-tab[aria-pressed="true"]').dataset.tab;

  it("lists Done, marks Doing with a dot while work runs, and opens the full history", () => {
    const openHistory = vi.fn();
    const section = mount();
    const c = card({ openHistory });
    c.update(section, state());
    expect(q(".pf-tdot").classList.contains("is-on")).toBe(false);
    act(c, '.pf-tab[data-tab="done"]');
    expect(q(".pf-tdot").classList.contains("is-on")).toBe(true);
    expect([...document.querySelectorAll(".pf-list .pf-feat")].map((f) => f.querySelector(".pf-title").textContent)).toEqual(["Job"]);
    act(c, ".pf-hist");
    expect(openHistory).toHaveBeenCalledTimes(1);
    act(c, '.pf-tab[data-tab="doing"]');
    expect(q(".pf-list .pf-hist")).toBeNull();
  });

  it("selects Done by itself while Doing is empty, and goes back when work appears", () => {
    const section = mount();
    const c = card();
    c.update(section, idle());
    expect(pressed()).toBe("done");
    expect(q(".pf-list .pf-title").textContent).toBe("Job");
    c.update(section, state());
    expect(pressed()).toBe("doing");
    expect(q(".pf-list").classList.contains("is-swap")).toBe(true);
    c.update(section, idle());
    expect(pressed()).toBe("done");
  });

  it("marks Doing as empty on the switch it already drew, and takes the mark off when work appears", () => {
    const section = mount();
    const c = card();
    const doing = () => q('.pf-tab[data-tab="doing"]');
    const seen = () => [doing().classList.contains("is-empty"), doing().querySelector("i").className, doing().title];
    c.update(section, state());
    expect(seen()).toEqual([false, "ph ph-circle-half", ""]);
    c.update(section, idle());
    expect(seen()).toEqual([true, "ph ph-circle-dashed", "Nothing queued or in progress"]);
    c.update(section, state());
    expect(seen()).toEqual([false, "ph ph-circle-half", ""]);
  });

  it("stays on an empty Doing Joe clicked, until work has come and gone", () => {
    const section = mount();
    const c = card();
    c.update(section, idle());
    act(c, '.pf-tab[data-tab="doing"]');
    c.update(section, idle());
    expect(pressed()).toBe("doing");
    expect(q(".pf-none").textContent).toBe("No chats in progress.");
    c.update(section, state());
    c.update(section, idle());
    expect(pressed()).toBe("done");
  });

  it("stays on a Done Joe clicked when work appears, until he clicks Doing", () => {
    const section = mount();
    const c = card();
    c.update(section, state());
    act(c, '.pf-tab[data-tab="done"]');
    c.update(section, idle());
    c.update(section, state());
    expect(pressed()).toBe("done");
    act(c, '.pf-tab[data-tab="doing"]');
    c.update(section, idle());
    expect(pressed()).toBe("done");
  });

  it("keeps the Done line Joe opened on its own when work appears", () => {
    const section = mount();
    const c = card();
    c.update(section, idle());
    openLine(c);
    c.update(section, state());
    expect(pressed()).toBe("done");
    expect(shownChat()).toBe("pc-3 old");
  });

  it("follows the work again once a line Joe opened on an auto-selected Done is shut", () => {
    const section = mount();
    const c = card();
    c.update(section, idle());
    openLine(c);
    c.update(section, state());
    openLine(c);
    expect(pressed()).toBe("doing");
    c.update(section, idle());
    openLine(c);
    openLine(c);
    c.update(section, state());
    expect(pressed()).toBe("doing");
  });

  it("switches to Doing on a click while a Done line is open", () => {
    const section = mount();
    const c = card();
    c.update(section, idle());
    openLine(c);
    c.update(section, state());
    act(c, '.pf-tab[data-tab="doing"]');
    expect(pressed()).toBe("doing");
    expect(q(".pf-card").classList.contains("is-open")).toBe(false);
  });

  it("moves to Done when the open Doing line finishes and none is left", () => {
    const section = mount();
    const c = card();
    c.update(section, state());
    openLine(c);
    c.update(section, idle());
    expect(pressed()).toBe("done");
  });

  it("shows no chat card on the list it switched to until a line there is opened", () => {
    const section = mount();
    const c = card();
    c.update(section, state());
    openLine(c);
    act(c, '.pf-tab[data-tab="done"]');
    expect(q(".pf-card").classList.contains("is-open")).toBe(false);
    openLine(c);
    expect(shownChat()).toBe("pc-3 old");
  });
});

describe("a +N on a line with many chats", () => {
  // Eight finished chats and one working: the two oldest finished fold into the +N at the start.
  const crowd = () => feature(
    ...Array.from({ length: 8 }, (_, i) => item(`d${i}`, `pc-9 done ${i}`, "finished", i + 1)),
    item("w", "pc-9 work", "working", 20),
  );

  it("opens the line and its chat list; a pick shows that chat and marks the +N", () => {
    const section = mount();
    const c = card();
    c.update(section, crowd());
    expect(q(".pf-fold").textContent).toBe("+2");
    act(c, ".pf-fold");
    expect(q(".pf-feat").classList.contains("is-open")).toBe(true);
    expect([...document.querySelectorAll(".pf-pop .pf-pop-row")].map((r) => r.dataset.key)).toEqual(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "w"]);
    q('.pf-pop-row[data-key="d1"]').click();
    expect(document.querySelectorAll(".pf-pop")).toHaveLength(0);
    expect(shownChat()).toBe("pc-9 done 1");
    expect(q(".pf-fold").classList.contains("is-sel")).toBe(true);
  });

  it("refreshes an open list when a chat inside it changes, without replaying its enter animation", () => {
    const section = mount();
    const c = card();
    c.update(section, crowd());
    act(c, ".pf-fold");
    const next = crowd();
    next.rows[0].chats.find((x) => x.id === "d2").name = "pc-9 renamed";
    c.update(section, next);
    expect(document.querySelectorAll(".pf-pop")).toHaveLength(1);
    expect(q('.pf-pop-row[data-key="d2"] .pf-pop-n').textContent).toBe("pc-9 renamed");
    expect(q(".pf-pop").classList.contains("is-still")).toBe(true);
  });

  it("shuts the list on a second click and when the card lets go of its lines", () => {
    const section = mount();
    const c = card();
    c.update(section, crowd());
    act(c, ".pf-dd-chat, .pf-fold");
    act(c, ".pf-dd-chat");
    expect(document.querySelectorAll(".pf-pop")).toHaveLength(0);
    act(c, ".pf-dd-chat");
    expect(document.querySelectorAll(".pf-pop")).toHaveLength(1);
    c.detach();
    expect(document.querySelectorAll(".pf-pop")).toHaveLength(0);
  });
});
