// @vitest-environment jsdom
// Phone: a question's pictures are read as soon as it is raised, one at a time and
// in the background, and everything read for it goes when it dies.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LinkError } from "../src/shared/link-error.ts";

const calls = [];
/** Reads waiting for a test to answer them, oldest first. */
const open = [];
vi.mock("../src/shared/ipc", () => ({
  invoke: (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return new Promise((resolve, reject) => open.push({ resolve, reject }));
  },
}));
let chatOpening = null;
vi.mock("../src/shared/chat/history-prefetch", () => ({
  afterChatOpen: () => chatOpening ?? Promise.resolve(),
}));

const images = await import("../src/views/sessions/permission-modal/option-preview-images.ts");
const preload = await import("../src/views/sessions/permission-modal/question-preload.ts");

const PNG = { mime: "image/png", base64: "QUJD" };
const frag = (name) => `<img src="file:///C:/x/${name}.png">`;
const question = (id, ...names) => ({
  id,
  session_id: "other-chat",
  questions: [{ question: "Which?", preview: frag(names[0]), options: names.slice(1).map((n) => ({ label: n, preview: frag(n) })) }],
});
const settle = () => new Promise((r) => setTimeout(r, 0));
const read = async (answer = PNG) => { open.shift().resolve(answer); await settle(); };
const dropLink = async () => { open.shift().reject(new LinkError("tunnel down")); await settle(); };
const shown = (name, id) => images.inlineLocalImages(frag(name), "other-chat", id);
const paths = () => calls.map((c) => c.args.path);

beforeEach(async () => {
  chatOpening = null;
  for (const id of ["q1", "q2"]) preload.forgetQuestion(id);
  while (open.length) await read();
  images.clearLocalImageCache();
  calls.length = 0;
});

describe("question picture preload", () => {
  it("reads a raised question's pictures one at a time, in the background, before any card", async () => {
    preload.preloadQuestion(question("q1", "a", "b"));
    await settle();
    expect(paths()).toEqual(["C:/x/a.png"]);
    expect(calls[0].opts).toEqual({ background: true });
    await read();
    expect(paths()).toEqual(["C:/x/a.png", "C:/x/b.png"]);
    await read();
    expect(shown("a", "q1")).toContain("data:image/png;base64,QUJD");
    expect(shown("b", "q1")).toContain("data:image/png;base64,QUJD");
    // The card mounting now has nothing left to ask for.
    expect(await images.prefetchLocalImages([frag("a"), frag("b")], "other-chat", "q1")).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("waits behind a chat that is opening", async () => {
    let opened;
    chatOpening = new Promise((r) => { opened = r; });
    preload.preloadQuestion(question("q1", "a"));
    await settle();
    expect(calls).toEqual([]);
    chatOpening = null;
    opened();
    await settle();
    expect(paths()).toEqual(["C:/x/a.png"]);
  });

  it("forgets a dead question, including the read still in flight", async () => {
    preload.preloadQuestion(question("q1", "a", "b"));
    await settle();
    await read();
    preload.forgetQuestion("q1");
    await read();
    expect(shown("a", "q1")).toBe(frag("a"));
    expect(shown("b", "q1")).toBe(frag("b"));
    expect(calls).toHaveLength(2);
  });

  it("keeps a picture the link dropped without a tile, and asks again on the next pass", async () => {
    preload.preloadQuestion(question("q1", "a"));
    await settle();
    await dropLink();
    expect(shown("a", "q1")).toBe(frag("a"));
    expect(calls).toHaveLength(1);
    void preload.pumpQuestionPictures();
    await settle();
    await read();
    expect(shown("a", "q1")).toContain("data:image/png;base64,QUJD");
  });

  it("lets a card that joined a dropped background read ask for itself", async () => {
    preload.preloadQuestion(question("q1", "a"));
    await settle();
    const card = images.prefetchLocalImages([frag("a")], "other-chat", "q1");
    await dropLink();
    expect(calls).toHaveLength(2);
    expect(calls[1].opts).toBeUndefined();
    await read();
    expect(await card).toBe(true);
    expect(shown("a", "q1")).toContain("data:image/png;base64,QUJD");
  });

  it("never shows a later question the old picture of a file written again under one name", async () => {
    preload.preloadQuestion(question("q1", "a"));
    await settle();
    await read();
    preload.preloadQuestion(question("q2", "a"));
    await settle();
    expect(shown("a", "q2")).toBe(frag("a"));
    await read({ mime: "image/png", base64: "TkVX" });
    expect(shown("a", "q2")).toContain("TkVX");
    expect(shown("a", "q1")).toContain("QUJD");
  });
});
