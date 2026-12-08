// @vitest-environment jsdom
// asserts: src/views/sessions/more-sheet/more-sheet.ts, src/views/sessions/more-sheet/sheet-rows.ts, src/views/sessions/more-sheet/sheet-chips.ts, src/views/sessions/more-sheet/composer-pull.ts, src/views/sessions/more-sheet/sheet-drag.ts
// The phone's bottom sheet: what it carries, how Back steps out of it, the swipe up
// from the message box that opens it, and what its chips say.

import { describe, it, expect, vi, beforeEach } from "vitest";

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };
// Reduced motion: the sheet lands at once, so nothing here waits on a spring.
window.matchMedia = (q) => ({ matches: q.includes("reduced-motion"), media: q, addEventListener() {}, removeEventListener() {} });
// jsdom lays nothing out; the drag math needs a panel height.
Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 500 });

vi.mock("../src/shared/ipc.ts", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("../src/shared/transport.ts", async (importOriginal) => ({ ...(await importOriginal()), isRemote: () => true }));

const { toggleMoreSheet, closeMoreSheet } = await import("../src/views/sessions/more-sheet/more-sheet.ts");
const { wireComposerPull } = await import("../src/views/sessions/more-sheet/composer-pull.ts");
const { sheetChips, branchPopoverHtml } = await import("../src/views/sessions/more-sheet/sheet-chips.ts");
const { settlesOpen } = await import("../src/views/sessions/more-sheet/sheet-drag.ts");
const { state } = await import("../src/views/sessions/state.ts");
const { handleBack, registerOverlayBack } = await import("../src/shared/back-button.ts");

const openPanel = vi.fn();
const sheet = () => document.querySelector(".msheet");
const rowLabels = (list) => [...document.querySelectorAll(`[data-rows="${list}"] .msheet-row-label`)].map((e) => e.textContent);
const page = () => document.querySelector(".msheet-pages").dataset.page;

beforeEach(() => {
  closeMoreSheet();
  openPanel.mockReset();
  document.body.innerHTML = `
    <button id="viewMoreBtn"></button>
    <main id="pane"><div class="composer-shell"><div class="session-composer">
      <div class="composer-row composer-field"><textarea></textarea></div>
    </div></div></main>`;
  state.sessions = [{ session_id: "s-1", pid: 42, cwd: "C:/Projects/app", kind: "interactive", name: "Chat" }];
  state.selectedId = "s-1";
  state.pendingNewSession = null;
  state.parkedDrafts = [];
  state.statusbar = null;
  state.fabDial = { previewController: () => ({ isOpen: () => false, toggle: vi.fn() }), openPanel };
  localStorage.clear();
});

describe("what the sheet carries", () => {
  it("has the chat's rows and the panel tiles, and none of the entries the phone dropped", () => {
    toggleMoreSheet();
    expect(rowLabels("main")).toEqual(expect.arrayContaining(["Hide chat", "More", "Close session"]));
    expect([...document.querySelectorAll(".msheet-tile")].map((t) => t.textContent)).toEqual(["Preview", "Todos", "Drafts"]);
    expect(rowLabels("more")).toEqual(expect.arrayContaining(["Code", "Auto-accept"]));
    expect(document.querySelector('[data-rows="more"] input[role="switch"]')).toBeTruthy();
    for (const gone of ["Deploy", "Scheduled", "Backlog", "VS Code", "Terminal", "Copy PID", "Compact", "New chat"]) {
      expect(sheet().textContent).not.toContain(gone);
    }
  });

  it("shuts and opens a panel from its tile", () => {
    toggleMoreSheet();
    document.querySelector('[data-tile="backlog"]').click();
    expect(openPanel).toHaveBeenCalledWith("backlog");
    expect(sheet()).toBeNull();
  });

  it("offers a draft Delete draft, which signals the discard", () => {
    state.selectedId = null;
    state.pendingNewSession = { placeholderId: "p-1", realId: null, projectPath: "C:/Projects/app" };
    const discard = vi.fn();
    document.addEventListener("discard-pending-draft", discard);
    toggleMoreSheet();
    expect(rowLabels("main")).toContain("Delete draft");
    document.querySelector('[data-row="close"]').click();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(sheet()).toBeNull();
    document.removeEventListener("discard-pending-draft", discard);
  });
});

describe("Back", () => {
  it("leaves the second page, then the sheet, and takes no later press once shut", () => {
    const under = vi.fn(() => true);
    const dispose = registerOverlayBack(under);
    toggleMoreSheet();
    document.querySelector('[data-row="more"]').click();
    expect(page()).toBe("more");
    handleBack();
    expect(page()).toBe("main");
    handleBack();
    expect(sheet()).toBeNull();
    expect(under).not.toHaveBeenCalled();
    handleBack();
    expect(under).toHaveBeenCalledTimes(1);
    dispose();
  });
});

function touch(target, type, y, at) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
  Object.defineProperty(e, "timeStamp", { value: at });
  target.dispatchEvent(e);
}

/** A finger going through `ys`, 200ms apart and resting before it lifts. */
function swipe(target, ys) {
  ys.forEach((y, i) => touch(target, i === 0 ? "touchstart" : "touchmove", y, i * 200));
  touch(target, "touchend", ys[ys.length - 1], ys.length * 200 + 200);
}

describe("swiping up from the message box", () => {
  let unwire;
  const box = () => document.querySelector("textarea");
  beforeEach(() => {
    unwire?.();
    unwire = wireComposerPull(document.getElementById("pane"));
  });

  it("pulls the sheet open", () => {
    swipe(box(), [700, 600, 300]);
    expect(sheet().dataset.state).toBe("open");
  });

  it("is cancelled by dragging back down before letting go", () => {
    swipe(box(), [700, 400, 690]);
    expect(sheet()).toBeNull();
  });

  it("leaves a swipe on text long enough to scroll alone", () => {
    Object.defineProperty(box(), "scrollHeight", { value: 200 });
    Object.defineProperty(box(), "clientHeight", { value: 40 });
    swipe(box(), [700, 600, 300]);
    expect(sheet()).toBeNull();
  });

  it("leaves a question card's own field alone", () => {
    document.querySelector(".session-composer").innerHTML =
      `<div class="prompt-card-host"><div class="composer-field"><textarea></textarea></div></div>`;
    swipe(box(), [700, 600, 300]);
    expect(sheet()).toBeNull();
  });
});

describe("where a released sheet goes", () => {
  it("follows a flick, and otherwise how far it got", () => {
    expect(settlesOpen(0.1, 1, 500)).toBe(true);
    expect(settlesOpen(0.9, -1, 500)).toBe(false);
    expect(settlesOpen(0.7, 0, 500)).toBe(true);
    expect(settlesOpen(0.2, 0, 500)).toBe(false);
  });
});

const chipCtx = (over = {}) => ({
  hostAccounts: [
    { id: "a", label: "personal", icon: "user", colour: "#a0f" },
    { id: "b", label: "work", icon: "briefcase", colour: "#0af" },
  ],
  accountId: "a", accountNote: null, hasAccountClick: true,
  sessionModel: "claude-opus-5-5", meta: { model: null, hasUsage: false }, metaLoaded: true, effort: "high",
  groupGit: null, gitInfo: { branch: "master", ahead: 3, behind: 0 }, gitInfoLoaded: true,
  ctxStatus: null, startedAt: null,
  ...over,
});
const chip = (ctx, key) => sheetChips(ctx).find((c) => c.key === key);
const text = (html) => Object.assign(document.createElement("div"), { innerHTML: html }).textContent;

describe("the chips", () => {
  it("shows the account as its icon alone, the model in words and the branch as a count", () => {
    const ctx = chipCtx();
    expect(text(chip(ctx, "account").body)).toBe("");
    expect(chip(ctx, "account").label).toBe("Account: Personal");
    expect(text(chip(ctx, "model").body)).toContain("Opus 5.5");
    expect(text(chip(ctx, "model").body)).toContain("high");
    expect(text(chip(ctx, "git").body)).toBe("↑3");
  });

  it("shows a branch with nothing to push as its icon, and names it in the popover", () => {
    const ctx = chipCtx({ gitInfo: { branch: "feature/x", ahead: 0, behind: 0 } });
    expect(text(chip(ctx, "git").body)).toBe("");
    expect(text(branchPopoverHtml(ctx))).toBe("feature/xNothing to push");
    expect(text(branchPopoverHtml(chipCtx()))).toBe("master3 commits not pushed");
  });

  it("colours the context chip as the window fills", () => {
    const at = (pct_used) => chip(chipCtx({ ctxStatus: { pct_used, occupancy: 1, window: 200000, window_known: true } }), "context");
    expect(at(20).cls).toBe("");
    expect(at(60).cls).toBe("is-warn");
    expect(at(90).cls).toBe("is-danger");
    expect(text(at(34).body)).toBe("34%");
  });

  it("names no account when there is only one", () => {
    expect(chip(chipCtx({ hostAccounts: [{ id: "a", label: "personal", icon: "user", colour: "#a0f" }] }), "account")).toBeUndefined();
  });
});
