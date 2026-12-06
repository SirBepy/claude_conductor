// @vitest-environment jsdom
// Phone: open questions and their pictures survive Android closing the app, are shown
// from storage before the PC answers, go when the PC no longer lists them, and nothing
// of a dead question or an ended pairing stays on the phone.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeCacheStorage } from "./helpers/fake-cache-storage.mjs";

const { calls } = vi.hoisted(() => ({ calls: [] }));
vi.mock("../src/shared/ipc.ts", () => ({
  invoke: (cmd, args) => {
    calls.push({ cmd, args });
    return Promise.resolve(cmd === "read_image_file" ? { mime: "image/png", base64: "QUJD" } : undefined);
  },
}));
vi.mock("../src/shared/chat/history-prefetch", () => ({ afterChatOpen: () => Promise.resolve() }));

const frag = '<img src="file:///C:/x/a.png">';
const question = (id) => ({ id, seq: 1, session_id: "s1", questions: [{ question: "Which?", preview: frag, options: [{ label: "This" }] }] });
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

let storage;

/** A fresh page over the same phone storage. */
async function openApp() {
  vi.resetModules();
  return {
    preload: await import("../src/views/sessions/permission-modal/question-preload.ts"),
    store: await import("../src/views/sessions/permission-modal/question-store.ts"),
    images: await import("../src/views/sessions/permission-modal/option-preview-images.ts"),
    feed: await import("../src/views/sessions/permission-modal/remote-prompt-poll.ts"),
    gate: await import("../src/shared/remote-gate.ts"),
  };
}

async function raisedAndLoaded(id) {
  const app = await openApp();
  app.preload.preloadQuestion(question(id));
  await settle();
  return app;
}

beforeEach(() => {
  storage = fakeCacheStorage();
  vi.stubGlobal("caches", storage);
  localStorage.clear();
  localStorage.setItem("rc_token", "pairing-one");
  document.body.innerHTML = "";
  calls.length = 0;
});

describe("a question kept on the phone", () => {
  it("comes back after a restart with its picture, without reading it again", async () => {
    await raisedAndLoaded("q1");
    calls.length = 0;

    const app = await openApp();
    const restored = await app.preload.restoreKeptQuestions();

    expect(restored.map((p) => p.id)).toEqual(["q1"]);
    expect(app.images.inlineLocalImages(frag, "s1", "q1")).toContain("data:image/png;base64,QUJD");
    expect(calls).toEqual([]);
  });

  it("leaves nothing stored once it is dead, even with a write still queued", async () => {
    const app = await raisedAndLoaded("q1");
    expect(storage.files.size).toBe(2);

    void app.store.keepPicture("q1", "C:/x/late.png", "data:image/png;base64,TEFURQ==");
    app.preload.forgetQuestion("q1");
    void app.store.keepQuestion(question("q1"));
    await settle();

    expect([...storage.files.keys()]).toEqual([]);
  });

  it("is emptied out when the phone was paired anew", async () => {
    await raisedAndLoaded("q1");
    localStorage.setItem("rc_token", "pairing-two");

    const app = await openApp();

    expect(await app.preload.restoreKeptQuestions()).toEqual([]);
    expect(storage.files.size).toBe(0);
  });

  it("is removed as soon as the phone has no pairing left", async () => {
    await raisedAndLoaded("q1");
    localStorage.removeItem("rc_token");

    const app = await openApp();
    await app.gate.ensureRemoteToken();
    await settle();

    expect(storage.files.size).toBe(0);
  });

  it("is never written with the token itself", async () => {
    await raisedAndLoaded("q1");

    expect([...storage.files.values()].join("")).not.toContain("pairing-one");
  });

  it("is restored without an entry that cannot be read, which is removed", async () => {
    await raisedAndLoaded("q1");
    storage.files.set("/__open-question/broken", "{not json");
    storage.files.set("/__open-question/empty", "null");

    const app = await openApp();
    const restored = await app.preload.restoreKeptQuestions();

    expect(restored.map((p) => p.id)).toEqual(["q1"]);
    expect([...storage.files.keys()].filter((k) => k.includes("broken") || k.includes("empty"))).toEqual([]);
  });

  it("never keeps an API broker card, which carries what it will write into a credentials file", async () => {
    const app = await openApp();

    app.preload.preloadQuestion({ ...question("b1"), card_kind: "broker_policy", broker_card: { kind: "policy" } });
    await settle();

    expect(storage.files.size).toBe(0);
  });

  it("stays checked when the PC listed it before the phone had read its storage", async () => {
    await raisedAndLoaded("q1");

    const app = await openApp();
    app.store.confirmKeptQuestions([{ id: "q1" }]);
    await app.preload.restoreKeptQuestions();

    expect(app.store.isUnconfirmedRestore("q1")).toBe(false);
  });

  it("counts as unchecked until the PC lists it", async () => {
    await raisedAndLoaded("q1");

    const app = await openApp();
    await app.preload.restoreKeptQuestions();
    expect(app.store.isUnconfirmedRestore("q1")).toBe(true);
    app.store.confirmKeptQuestions([{ id: "q1" }]);

    expect(app.store.isUnconfirmedRestore("q1")).toBe(false);
  });
});

describe("the prompt feed after a restart", () => {
  const callbacks = () => {
    const log = [];
    return {
      log,
      cb: {
        onQuestion: (p) => log.push(`question ${p.id}`),
        onPermission: () => {},
        onSecret: () => {},
        onResolved: (id) => log.push(`resolved ${id}`),
      },
    };
  };

  it("raises a kept question while the PC is still silent", async () => {
    const app = await openApp();
    const { log, cb } = callbacks();

    const feed = app.feed.startPromptFeed({ list: () => new Promise(() => {}), listen: () => {}, cb, restored: Promise.resolve([question("q1")]) });
    void feed.tick();
    await settle();

    expect(log).toEqual(["question q1"]);
  });

  it("is not held up by storage that never answers, and shows nothing it hands over late", async () => {
    const app = await openApp();
    const { log, cb } = callbacks();
    let loaded;
    const restored = new Promise((r) => { loaded = r; });
    const feed = app.feed.startPromptFeed({ list: () => Promise.resolve([]), listen: () => {}, cb, restored });

    vi.useFakeTimers();
    try {
      const first = feed.tick();
      await vi.advanceTimersByTimeAsync(2100);
      await first;
      const second = feed.tick();
      await vi.advanceTimersByTimeAsync(10);
      await second;
      loaded([question("q1")]);
      await vi.advanceTimersByTimeAsync(10);
    } finally {
      vi.useRealTimers();
    }

    expect(log).toEqual([]);
  });

  it("takes a kept question down on the first snapshot that does not list it, however slow storage was", async () => {
    const app = await openApp();
    const { log, cb } = callbacks();
    let loaded;
    const restored = new Promise((r) => { loaded = r; });

    const feed = app.feed.startPromptFeed({ list: () => Promise.resolve([]), listen: () => {}, cb, restored });
    const first = feed.tick();
    await settle();
    loaded([question("q1")]);
    await first;

    expect(log).toEqual(["question q1", "resolved q1"]);
  });
});
