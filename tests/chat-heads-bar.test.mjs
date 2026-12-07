// @vitest-environment jsdom
// asserts: src/views/sessions/chat-heads.ts, src/views/sessions/chat-heads-bar.ts
// On the phone the stack's buttons stand in a bar along the foot of the screen.

import { describe, expect, it, vi } from "vitest";

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };

const phone = { on: true };
vi.mock("../src/shared/transport", async (original) => ({ ...(await original()), isRemote: () => phone.on }));
vi.mock("../src/shared/mobile-viewport", async (original) => ({ ...(await original()), isMobileViewport: () => phone.on }));

const { buildHeadEntries, headsUi } = await import("../src/views/sessions/chat-heads.ts");
const { renderHeadsBar } = await import("../src/views/sessions/chat-heads-bar.ts");
const { state } = await import("../src/views/sessions/state.ts");

const inst = (session_id) => ({
  session_id, pid: 1, cwd: "C:/Projects/app", project_id: "app", kind: "interactive", is_remote: false,
  started_at: "2026-11-12T10:00:00Z", transcript_path: null, name: session_id, ended_at: null, end_reason: null,
  busy: false, awaiting: null, closing: false, subchat_of: null, subchat_finished: false, progress: { plan: null, state_since: null },
});

function draw() {
  state.sessions = [inst("a"), inst("b")];
  state.selectedId = null;
  state.filter = "";
  state.pendingNewSession = null;
  state.parkedDrafts = [];
  headsUi.open = true;
  headsUi.showHidden = false;
  return buildHeadEntries(new Map(), new Set(), () => {});
}

describe("the phone's head buttons", () => {
  it("Hidden and New chat stand under the stack behind a divider; the bar holds the places", () => {
    phone.on = true;
    const { entries, bar } = draw();
    const keys = entries.map((e) => e.key);
    // Under the chats, in this order: the divider, the eye, the +.
    expect(keys.slice(-3)).toEqual(["__divider", "__hidden", "__new"]);
    const html = (key) => entries.find((e) => e.key === key).html;
    // The eye is always there so the + never moves: dimmed and not pressable with nothing hidden.
    expect(html("__hidden")).toContain("is-dim");
    expect(html("__hidden")).not.toContain("data-heads-hidden");
    expect(html("__new")).toContain('id="sessionsFab"');
    expect(html("__new")).not.toContain("chat-head-ghost");
    expect(bar).toEqual({ open: true, voice: null });

    document.body.innerHTML = `<nav><ul></ul></nav>`;
    const list = document.querySelector("ul");
    renderHeadsBar(list, bar);
    const shown = () => [...document.querySelectorAll(".heads-bar-btn:not([hidden])")].map((b) => b.dataset.bar);
    expect(shown()).toEqual(["chats", "dash", "jarvis", "settings"]);
    // Each place opens through the side menu's own item.
    const goes = [...document.querySelectorAll("[data-heads-go]")].map((b) => b.dataset.headsGo);
    expect(goes).toEqual(["sm-home", "sm-jarvis", "sm-settings"]);
    expect(document.querySelector('[data-bar="chats"]').getAttribute("aria-current")).toBe("page");

    renderHeadsBar(list, { ...bar, voice: { recording: true } });
    expect(shown()).toEqual(["chats", "voice", "dash", "jarvis", "settings"]);
    expect(document.querySelector('[data-bar="voice"]').classList.contains("is-recording")).toBe(true);
  });

  it("the eye is the way back while the hidden chats are shown", () => {
    phone.on = true;
    draw();
    headsUi.showHidden = true;
    const { entries } = buildHeadEntries(new Map(), new Set(), () => {});
    const keys = entries.map((e) => e.key);
    expect(keys).not.toContain("__back");
    const eye = entries.find((e) => e.key === "__hidden").html;
    expect(eye).toContain("data-heads-back");
    expect(eye).toContain("is-on");
    expect(keys.at(-1)).toBe("__new");
    headsUi.showHidden = false;
  });

  it("keeps the bar, out of reach, while the stack is folded", () => {
    phone.on = true;
    const { bar } = draw();
    document.body.innerHTML = `<nav><ul></ul></nav>`;
    const list = document.querySelector("ul");
    renderHeadsBar(list, bar);
    const node = document.querySelector(".heads-bar");
    renderHeadsBar(list, { ...bar, open: false });
    expect(document.querySelector(".heads-bar")).toBe(node);
    expect(node.classList.contains("is-open")).toBe(false);
    expect(node.inert).toBe(true);
  });

  it("stay under the stack on the desktop", () => {
    phone.on = false;
    const { entries, bar } = draw();
    expect(bar).toBeNull();
    expect(entries.map((e) => e.key)).toContain("__new");
  });
});
