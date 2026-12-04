// The failure path nobody exercised: when send_message rejects, the optimistic
// bubble is the only surviving copy of what the user typed (the composer has
// already cleared itself). It must stay on screen, marked, with a Retry that
// re-sends those exact blocks and clears the marker once it lands.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { userEvent, makeBus } from "./helpers/chat-events.mjs";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));

if (!globalThis.window) globalThis.window = {};

const { ChatRenderer } = await import("../src/shared/chat/chat-renderer.ts");
const { sessionEvents } = await import("../src/shared/chat/event-store.ts");
const { addFailedSend, failedSends } = await import("../src/shared/chat/failed-sends.ts");

async function mountRenderer(sid) {
  globalThis.window.__TAURI__ = makeBus();
  invokeMock.mockResolvedValue({ events: [], oldest_seq: 0, newest_seq: 0, has_more: false });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const r = new ChatRenderer(container);
  await r.attach(sid);
  await r.loadFromStore();
  return { r, container };
}

/** The optimistic bubble a send draws before it is answered. */
function typed(r, text, at = Date.now()) {
  const event = userEvent(text, at);
  sessionEvents.pushSynthetic(r.currentSessionId(), event);
  return event;
}

function fail(r, event, { detail = "boom", attempt = async () => {} } = {}) {
  addFailedSend(r.currentSessionId(), { event, detail, linkDown: false, attempt });
}

const userRows = (container) => [...container.querySelectorAll(".msg.user")];

beforeEach(() => {
  invokeMock.mockReset();
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
});

afterEach(() => {
  delete globalThis.window.__TAURI__;
});

describe("failed-send bubble", () => {
  it("keeps the text on screen and marks the bubble", async () => {
    const { r, container } = await mountRenderer(`sess-failed-${Math.random()}`);
    fail(r, typed(r, "do not lose this"), { detail: "daemon client not connected" });

    const bubble = userRows(container).at(-1);
    expect(bubble.classList.contains("send-failed")).toBe(true);
    expect(bubble.textContent).toContain("do not lose this");
    expect(bubble.querySelector(".failed-chip").title).toBe("daemon client not connected");
    expect(bubble.querySelector(".api-retry-btn")).not.toBeNull();
  });

  it("marks the failed message's own bubble, not the newest one", async () => {
    const { r, container } = await mountRenderer(`sess-own-${Math.random()}`);
    const first = typed(r, "the one that failed", 1_000);
    typed(r, "typed after it", 2_000);

    fail(r, first);

    const rows = userRows(container);
    expect(rows.map((el) => el.classList.contains("send-failed"))).toEqual([true, false]);
  });

  it("gives every failed message its own Retry", async () => {
    const { r, container } = await mountRenderer(`sess-both-${Math.random()}`);
    const first = typed(r, "one", 1_000);
    const second = typed(r, "two", 2_000);

    fail(r, first);
    fail(r, second);

    expect(userRows(container).map((el) => el.querySelectorAll(".api-retry-btn").length)).toEqual([1, 1]);
  });

  it("still shows the message and its Retry after the transcript is read again", async () => {
    const sid = `sess-reload-${Math.random()}`;
    const { r, container } = await mountRenderer(sid);
    fail(r, typed(r, "survives the rebuild"));

    await sessionEvents.loadInitial(sid, undefined, { force: true });
    await r.loadFromStore();

    const rows = userRows(container);
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("survives the rebuild");
    expect(rows[0].querySelectorAll(".send-failed-strip")).toHaveLength(1);
  });

  it("lends a Retry to the newest bubble when the failed message draws none", async () => {
    const { r, container } = await mountRenderer(`sess-compact-${Math.random()}`);
    typed(r, "an older message", 1_000);

    fail(r, typed(r, "/compact", 2_000));

    expect(userRows(container)).toHaveLength(1);
    expect(userRows(container)[0].querySelector(".api-retry-btn")).not.toBeNull();
  });

  it("puts a failed typed 'continue' Retry on the row it draws instead of a bubble", async () => {
    const { r, container } = await mountRenderer(`sess-continue-${Math.random()}`);
    typed(r, "an older message", 1_000);
    const attempt = vi.fn(async () => {});
    fail(r, typed(r, "continue", 2_000), { attempt });

    const row = [...container.querySelectorAll(".msg.system")].find((el) => el.textContent.includes("Continuing session"));
    expect(row.querySelector(".api-retry-btn")).not.toBeNull();
    expect(userRows(container)[0].querySelector(".api-retry-btn")).toBeNull();

    row.querySelector(".api-retry-btn").click();
    await vi.waitFor(() => expect(row.querySelector(".send-failed-strip")).toBeNull());
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("clears the marker when Retry succeeds", async () => {
    const { r, container } = await mountRenderer(`sess-retry-ok-${Math.random()}`);
    const attempt = vi.fn(async () => {});
    fail(r, typed(r, "retry me"), { attempt });

    const bubble = userRows(container).at(-1);
    bubble.querySelector(".api-retry-btn").click();

    await vi.waitFor(() => expect(attempt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(bubble.classList.contains("send-failed")).toBe(false));
    expect(bubble.querySelector(".send-failed-strip")).toBeNull();
    expect(bubble.textContent).toContain("retry me");
    expect(failedSends(r.currentSessionId())).toHaveLength(0);
  });

  it("re-arms the button when Retry fails again", async () => {
    const { r, container } = await mountRenderer(`sess-retry-fail-${Math.random()}`);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    fail(r, typed(r, "still broken"), { attempt: async () => { throw new Error("still gone"); } });

    const bubble = userRows(container).at(-1);
    const btn = bubble.querySelector(".api-retry-btn");
    btn.click();
    expect(btn.disabled).toBe(true);

    await vi.waitFor(() => expect(btn.disabled).toBe(false));
    expect(bubble.classList.contains("send-failed")).toBe(true);
    expect(bubble.querySelector(".failed-chip").title).toContain("still gone");
    errorLog.mockRestore();
  });

  it("hangs the strip inside the bubble when the message has an attachment tray", async () => {
    const { r, container } = await mountRenderer(`sess-tray-strip-${Math.random()}`);
    fail(r, typed(r, "see this\n\n<file:C:\\x\\a.png::a.png>"));

    const msg = userRows(container).at(-1);
    expect(msg.classList.contains("has-tray")).toBe(true);
    expect(msg.querySelector(":scope > .msg-bubble > .send-failed-strip")).not.toBeNull();
    expect(msg.querySelector(":scope > .send-failed-strip")).toBeNull();
  });

  it("falls back to the message itself when an attachments-only message has no bubble", async () => {
    const { r, container } = await mountRenderer(`sess-tray-only-${Math.random()}`);
    fail(r, typed(r, "<file:C:\\x\\a.png::a.png>"));

    const msg = userRows(container).at(-1);
    expect(msg.querySelector(":scope > .msg-bubble")).toBeNull();
    expect(msg.querySelectorAll(":scope > .send-failed-strip")).toHaveLength(1);
  });

  it("fades a clamped bubble to the bubble's own colour, which the failed state overrides", () => {
    const css = readFileSync(new URL("../src/shared/chat/chat-messages-user.css", import.meta.url), "utf8");
    const fade = /\.msg-clamp-body::after\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(fade).toContain("var(--user-bubble-bg)");
    expect(fade).not.toContain("--color-primary");
  });

  it("does not stack a second strip when it repaints", async () => {
    const { r, container } = await mountRenderer(`sess-no-stack-${Math.random()}`);
    fail(r, typed(r, "once"));

    r.paintFailedSends();
    r.paintFailedSends();

    expect(userRows(container).at(-1).querySelectorAll(".send-failed-strip")).toHaveLength(1);
  });

  it("still folds the PC's copy into the bubble when the Retry comes long after", async () => {
    const sid = `sess-late-echo-${Math.random()}`;
    const { r, container } = await mountRenderer(sid);
    const event = typed(r, "sent again later");

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20 * 60_000);
    sessionEvents.restoreSynthetic(sid, event);
    globalThis.window.__TAURI__.emit(`chat:${sid}`, { ...userEvent("sent again later", Date.now()), remote_echo: true });
    clock.mockRestore();

    expect(userRows(container)).toHaveLength(1);
    expect(sessionEvents.events(sid)).toHaveLength(1);
  });
});
