// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/question-ui-header.ts, src/views/sessions/permission-modal/question-ui-templates.ts, src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/permission-modal/number-list.ts, src/views/sessions/permission-modal/card-menu.ts, src/views/sessions/permission-modal/linked-page.ts, src/views/sessions/permission-modal/askers-strip.ts
//
// The top of the question card (Joe, 2026-12-07): the question's type and who asks on the left,
// "3/12" with a list behind it on the right, a progress line under them, the pictures first, then
// the question, then its context, and one row of chat tabs with a total beside it.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("tauri-plugin-clipboard-api", () => ({
  hasFiles: vi.fn().mockResolvedValue(false),
  readFiles: vi.fn().mockResolvedValue([]),
}));

const { renderQuestionUI } = await import("../src/views/sessions/permission-modal/question-ui.ts");
const { PREVIEW_OPEN_EVENT } = await import("../src/shared/chat/chat-preview-card.ts");

const Q = (n, extra = {}) => ({ question: `Question number ${n}?`, header: `Title ${n}`, options: [{ label: `Yes ${n}` }, { label: `No ${n}` }], ...extra });

function card(extra = {}) {
  const opts = {
    id: "h1",
    sessionId: "asker",
    questions: [Q(1, { domain: "ux" }), Q(2, { domain: "data" }), Q(3)],
    cancelLabel: "Skip",
    submitLabel: "Submit",
    submitIcon: "ph-check",
    onCancel: vi.fn(),
    onSubmit: vi.fn(),
    ...extra,
  };
  renderQuestionUI(opts);
  return opts;
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const pick = (qi, label) => $(`.prompt-panel[data-panel="${qi}"] input[data-label="${label}"]`).click();
const key = (el, k) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  window.matchMedia = (q) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => { vi.useRealTimers(); });

describe("the header", () => {
  it("names the question's type, with no corner icon, dots or domain chip", () => {
    card();
    expect($(".prompt-who__type").textContent).toBe("User experience");
    expect($(".prompt-who__icon").className).toContain("ph-paint-brush-broad");
    expect($(".prompt-card__header .q-icon")).toBeNull();
    expect($(".prompt-dot")).toBeNull();
    expect($(".prompt-domain")).toBeNull();
  });

  it("follows the question on screen, and says Question or Review where there is no domain", () => {
    card();
    $('.prompt-seg[data-seg="1"]').click();
    expect($(".prompt-who__type").textContent).toBe("Data");
    $('.prompt-seg[data-seg="2"]').click();
    expect($(".prompt-who__type").textContent).toBe("Question");
    $('.prompt-pager [data-nav="1"]').removeAttribute("disabled");
    $('.prompt-pager [data-nav="1"]').click();
    expect($(".prompt-who__type").textContent).toBe("Review");
    expect($(".prompt-num").textContent).toBe("3/3");
  });

  it("puts a sub's name and job in the header, not in a row under it", () => {
    card({ from: { id: "sub-1", name: "toasts-in-corner", task: "Toasts sit bottom right" } });
    expect($(".prompt-card__header .prompt-from__name").textContent).toBe("toasts-in-corner");
    expect($(".prompt-card__header .prompt-who__task").textContent).toBe("Toasts sit bottom right");
    expect($(".prompt-from-task")).toBeNull();
  });
});

describe("the number and the progress line", () => {
  it("counts questions and marks the answered and the current one", () => {
    card();
    expect($(".prompt-num").textContent).toBe("1/3");
    pick(0, "Yes 1");
    // A single pick moves on, so the number and the line move with it.
    expect($(".prompt-num").textContent).toBe("2/3");
    expect($$(".prompt-seg").map((s) => [s.classList.contains("is-answered"), s.classList.contains("is-current")]))
      .toEqual([[true, false], [false, true], [false, false]]);
  });

  it("keeps the line's own nodes across a pick, so it moves instead of being redrawn", () => {
    card();
    const line = $(".prompt-progress");
    pick(0, "Yes 1");
    expect($(".prompt-progress")).toBe(line);
  });

  it("lists every step by title and type, ticks the answered ones and goes where tapped", () => {
    card();
    pick(0, "Yes 1");
    $(".prompt-num").click();
    const rows = $$(".prompt-menu__row");
    expect(rows.map((r) => r.querySelector(".prompt-menu__title").textContent)).toEqual(["Title 1", "Title 2", "Title 3", "Review and send"]);
    expect(rows[1].querySelector(".prompt-menu__sub").textContent).toBe("Data");
    expect(rows[0].querySelector(".prompt-menu__tick")).not.toBeNull();
    expect(rows[1].querySelector(".prompt-menu__tick")).toBeNull();
    expect(rows[1].classList.contains("is-current")).toBe(true);
    expect($(".prompt-num").getAttribute("aria-expanded")).toBe("true");
    rows[2].click();
    expect($(".prompt-panel.is-active").dataset.panel).toBe("2");
    expect($(".prompt-num").getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the list's keys to itself and closes it on Escape", () => {
    vi.useFakeTimers();
    card();
    $(".prompt-num").click();
    const current = $(".prompt-menu__row.is-current");
    key(current, "ArrowDown");
    expect(document.activeElement.dataset.go).toBe("1");
    key(document.activeElement, "ArrowRight");
    expect($(".prompt-panel.is-active").dataset.panel).toBe("0");
    key(document.activeElement, "Escape");
    vi.advanceTimersByTime(400);
    expect($(".prompt-menu")).toBeNull();
    expect($(".prompt-card")).not.toBeNull();
  });

  it("keeps the keyboard in the list when the card is rebuilt under it", () => {
    card();
    $(".prompt-num").click();
    const before = $(".prompt-menu");
    // A pick rebuilds the whole card, list included.
    pick(0, "Yes 1");
    expect($(".prompt-menu")).not.toBe(before);
    expect(document.activeElement).toBe($(".prompt-menu__row.is-current"));
  });

  it("closes when Tab leaves it", () => {
    vi.useFakeTimers();
    card();
    $(".prompt-num").click();
    key($(".prompt-menu__row.is-current"), "Tab");
    vi.advanceTimersByTime(400);
    expect($(".prompt-menu")).toBeNull();
    expect(document.activeElement).toBe($(".prompt-num"));
  });

  it("closes on a click beside it without that click picking anything", () => {
    vi.useFakeTimers();
    card();
    $(".prompt-num").click();
    $(".prompt-menu-veil").click();
    vi.advanceTimersByTime(400);
    expect($(".prompt-menu")).toBeNull();
    expect($('.prompt-panel[data-panel="0"] input:checked')).toBeNull();
  });
});

describe("the panel", () => {
  it("asks first and gives the context after, with no Context label", () => {
    card({ questions: [{ question: "The merge failed on one file.\n\nRetry it?", options: [{ label: "Yes" }] }] });
    const zones = $$(".prompt-panel .prompt-zone").map((z) => z.className);
    expect(zones).toEqual(["prompt-zone prompt-zone--ask", "prompt-zone prompt-zone--ctx"]);
    expect($(".prompt-zone--ctx").textContent.trim()).toBe("The merge failed on one file.");
    expect($(".prompt-ctx__label")).toBeNull();
  });

  it("puts the question's own picture above the question", () => {
    card({ questions: [Q(1, { preview: "<p>shot</p>" })] });
    const panel = $(".prompt-panel");
    expect(panel.firstElementChild.className).toBe("prompt-visuals");
    expect(panel.querySelector(".prompt-visuals .prompt-qpic")).not.toBeNull();
  });
});

describe("the preview page above a question", () => {
  const PAGES = [
    { id: "pv-card", slug: "card-page", session_id: "asker", version: 1 },
    { id: "pv-own", slug: "own-page", session_id: "asker", version: 1 },
  ];
  beforeEach(() => {
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === "list_previews") return PAGES;
      if (cmd === "get_preview") return { html: `<p>${args.id}</p>` };
      if (cmd === "render_preview_doc") return args.html.includes("pv-own") ? "http://x/own" : "http://x/card";
      return [];
    });
  });

  it("shows each question's own page and falls back to the card's, and opens the one shown", async () => {
    const opened = [];
    const on = (e) => { opened.push(e.detail.slug); e.preventDefault(); };
    window.addEventListener(PREVIEW_OPEN_EVENT, on);
    card({ previewSlug: "card-page", questions: [Q(1, { preview_slug: "own-page" }), Q(2), Q(3, { preview_slug: "never-pushed" })] });
    const tiles = $$(".prompt-qpage");
    expect(tiles.map((t) => t.dataset.slug)).toEqual(["own-page", "card-page", "never-pushed"]);
    await vi.waitFor(() => expect(tiles.map((t) => t.querySelector("iframe").getAttribute("src")))
      .toEqual(["http://x/own", "http://x/card", "http://x/card"]));
    tiles[0].click();
    tiles[2].click();
    expect(opened).toEqual(["own-page", "card-page"]);
    window.removeEventListener(PREVIEW_OPEN_EVENT, on);
  });
});

describe("a preview page that cannot be shown", () => {
  it("leaves no empty band when there is no such page", async () => {
    card({ questions: [Q(1, { preview_slug: "never-pushed" })] });
    await vi.waitFor(() => expect($(".prompt-qpage")).toBeNull());
    expect($(".prompt-visuals")).toBeNull();
  });

  it("asks again at the next redraw after a dropped link", async () => {
    let down = true;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "list_previews") {
        if (down) throw new Error("link dropped");
        return [{ id: "pv", slug: "retry-page", session_id: "asker", version: 1 }];
      }
      if (cmd === "get_preview") return { html: "<p>x</p>" };
      if (cmd === "render_preview_doc") return "http://x/retry";
      return [];
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    card({ previewSlug: "retry-page" });
    await vi.waitFor(() => expect($(".prompt-qpage")).toBeNull());
    down = false;
    card({ previewSlug: "retry-page" });
    await vi.waitFor(() => expect($(".prompt-qpage iframe")?.getAttribute("src")).toBe("http://x/retry"));
    warn.mockRestore();
  });

  it("opens the card's page when the first question names one that does not exist", async () => {
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "list_previews" ? [{ id: "pv", slug: "real-page", session_id: "asker", version: 1 }] : []);
    const opened = [];
    const on = (e) => { opened.push(e.detail.slug); e.preventDefault(); };
    window.addEventListener(PREVIEW_OPEN_EVENT, on);
    const { setSettings } = await import("../src/shared/state.ts");
    setSettings({ openRelatedPreviewOnQuestion: true });
    card({ id: "typo", previewSlug: "real-page", questions: [Q(1, { preview_slug: "reel-page" })] });
    await vi.waitFor(() => expect(opened).toEqual(["real-page"]));
    setSettings({});
    window.removeEventListener(PREVIEW_OPEN_EVENT, on);
  });
});

describe("a card that is gone before its page is looked up", () => {
  it("opens nothing", async () => {
    let answer;
    invokeMock.mockImplementation((cmd) => (cmd === "list_previews" ? new Promise((r) => { answer ??= r; }) : Promise.resolve([])));
    const { withOpenableSlug } = await import("../src/views/sessions/permission-modal/linked-page.ts");
    card({ id: "gone" });
    const open = vi.fn();
    withOpenableSlug("asker", "own-page", "card-page", open);
    document.getElementById("prompt-card-host").remove();
    answer([]);
    await new Promise((r) => setTimeout(r, 0));
    expect(open).not.toHaveBeenCalled();
  });
});

describe("several chats asking", () => {
  const CHIPS = [
    { askerId: "main", label: "Main chat", count: 1, isMain: true, active: false, task: "Answer draft" },
    { askerId: "sub-1", label: "toasts-in-corner", count: 4, isMain: false, active: true, task: "Toasts bottom right" },
  ];

  it("keeps the tabs, gives each sub its chat type icon, and counts the chats beside the row", () => {
    card({ askers: () => CHIPS, from: { id: "sub-1", name: "toasts-in-corner", task: "Toasts bottom right" } });
    expect($('[data-asker="sub-1"] .chat-kind-glyph')).not.toBeNull();
    expect($('[data-asker="sub-1"] .ph-tree-structure')).toBeNull();
    expect($(".prompt-askers__row .prompt-askers__count")).toBeNull();
    expect($(".prompt-askers__count").textContent).toBe("2");
    expect($(".prompt-askers__count .ph-caret-down")).toBeNull();
    // The tabs name the chat, so the header does not repeat it.
    expect($(".prompt-card__header .prompt-from")).toBeNull();
  });

  it("follows a chat that starts or stops asking while the list is open", async () => {
    const { patchAskersStrip } = await import("../src/views/sessions/permission-modal/askers-strip.ts");
    card({ askers: () => CHIPS });
    $(".prompt-askers__count").click();
    const three = [{ ...CHIPS[0], task: "Renamed" }, CHIPS[1], { askerId: "sub-2", label: "late-sub", count: 1, isMain: false, active: false }];
    patchAskersStrip($(".prompt-card"), three, vi.fn());
    expect($$(".prompt-menu--chats .prompt-menu__title").map((t) => t.textContent)).toEqual(["Main chat", "toasts-in-corner", "late-sub"]);
    expect($(".prompt-menu--chats .prompt-menu__sub").textContent).toBe("Renamed");
    expect($(".prompt-menu__head span").textContent).toBe("3 chats asking");
  });

  it("keeps the keyboard on the card when the others stop asking under an open list", async () => {
    const { patchAskersStrip } = await import("../src/views/sessions/permission-modal/askers-strip.ts");
    card({ askers: () => CHIPS });
    $(".prompt-askers__count").click();
    patchAskersStrip($(".prompt-card"), null, vi.fn());
    expect(document.activeElement).toBe($('.prompt-panel.is-active input[data-label="Yes 1"]'));
  });

  /** jsdom lays nothing out, so the widths the strip measures are set by hand. */
  const widths = (content, bar) => {
    Object.defineProperty($(".prompt-askers__row"), "scrollWidth", { value: content, configurable: true });
    Object.defineProperty($(".prompt-askers__bar"), "clientWidth", { value: bar, configurable: true });
  };

  it("shows the total only while a tab is out of view, and closes its list when all fit", async () => {
    const { patchAskersStrip } = await import("../src/views/sessions/permission-modal/askers-strip.ts");
    card({ askers: () => CHIPS });
    const bar = $(".prompt-askers__bar");
    expect(bar.classList.contains("is-overflowing")).toBe(false);
    widths(900, 400);
    patchAskersStrip($(".prompt-card"), CHIPS, vi.fn());
    expect(bar.classList.contains("is-overflowing")).toBe(true);
    $(".prompt-askers__count").click();
    widths(300, 400);
    patchAskersStrip($(".prompt-card"), CHIPS, vi.fn());
    expect(bar.classList.contains("is-overflowing")).toBe(false);
    expect($(".prompt-askers__count").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe($('.prompt-panel.is-active input[data-label="Yes 1"]'));
  });

  it("keeps the keyboard on the card when the focused total hides", async () => {
    const { patchAskersStrip } = await import("../src/views/sessions/permission-modal/askers-strip.ts");
    card({ askers: () => CHIPS });
    widths(900, 400);
    patchAskersStrip($(".prompt-card"), CHIPS, vi.fn());
    $(".prompt-askers__count").focus();
    widths(300, 400);
    patchAskersStrip($(".prompt-card"), CHIPS, vi.fn());
    expect(document.activeElement).toBe($('.prompt-panel.is-active input[data-label="Yes 1"]'));
  });

  it("lists them in a dialog on desktop and on the card itself on the phone", () => {
    card({ askers: () => CHIPS });
    $(".prompt-askers__count").click();
    expect($("dialog.prompt-menu-modal[open] > .prompt-menu--chats")).not.toBeNull();
    key($(".prompt-menu__row.is-current"), "Tab");
    expect($(".prompt-askers__count").getAttribute("aria-expanded")).toBe("true");
    key($("dialog.prompt-menu-modal"), "Escape");
    expect($(".prompt-askers__count").getAttribute("aria-expanded")).toBe("false");

    window.matchMedia = (q) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} });
    document.body.innerHTML = "";
    card({ askers: () => CHIPS });
    $(".prompt-askers__count").click();
    expect($(".prompt-menu--chats")).not.toBeNull();
    expect($("dialog")).toBeNull();
  });

  it("opens a list of the chats with their jobs, and picks one from it", () => {
    const onPickAsker = vi.fn();
    card({ askers: () => CHIPS, onPickAsker });
    $(".prompt-askers__count").click();
    const rows = $$(".prompt-menu--chats .prompt-menu__row");
    expect(rows.map((r) => r.querySelector(".prompt-menu__title").textContent)).toEqual(["Main chat", "toasts-in-corner"]);
    expect(rows.map((r) => r.querySelector(".prompt-menu__sub").textContent)).toEqual(["Answer draft", "Toasts bottom right"]);
    expect(rows.map((r) => r.querySelector(".prompt-menu__count").textContent)).toEqual(["1", "4"]);
    rows[0].click();
    expect(onPickAsker).toHaveBeenCalledWith("main");
  });
});
