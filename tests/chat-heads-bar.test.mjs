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
  it("move from under the stack to the bar", () => {
    phone.on = true;
    const { entries, bar } = draw();
    expect(entries.map((e) => e.key)).not.toContain("__new");
    expect(bar).toMatchObject({ open: true, hidden: 0 });

    document.body.innerHTML = `<nav><ul></ul></nav>`;
    const list = document.querySelector("ul");
    renderHeadsBar(list, bar);
    const shown = () => [...document.querySelectorAll(".heads-bar-btn:not([hidden])")].map((b) => b.dataset.bar);
    // The eye stays so the buttons never shift, dimmed while nothing is hidden.
    expect(shown()).toEqual(["hidden", "new", "menu"]);
    expect(document.querySelector('[data-bar="hidden"]').disabled).toBe(true);
    expect(document.getElementById("sessionsFab")?.dataset.headsNew).toBe("1");

    renderHeadsBar(list, { ...bar, hidden: 2, voice: { recording: true } });
    expect(shown()).toEqual(["hidden", "new", "voice", "menu"]);
    expect(document.querySelector('[data-bar="hidden"]').disabled).toBe(false);
    expect(document.querySelector(".heads-bar-count").textContent).toBe("2");
    expect(document.querySelector('[data-bar="voice"]').classList.contains("is-recording")).toBe(true);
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
    expect(document.getElementById("sessionsFab")).toBeNull();
  });

  it("stay under the stack on the desktop", () => {
    phone.on = false;
    const { entries, bar } = draw();
    expect(bar).toBeNull();
    expect(entries.map((e) => e.key)).toContain("__new");
  });
});
