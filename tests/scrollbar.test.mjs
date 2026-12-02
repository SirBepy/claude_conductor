// @vitest-environment jsdom
//
// One scrollbar on every surface: src/styles/scrollbar.css draws it, and
// src/shared/scrollbar-reveal.js marks the box being scrolled so its thumb
// shows. No other file may style a scrollbar.

import { describe, it, expect, vi, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { installScrollbarReveal } from "../src/shared/scrollbar-reveal.js";
import "../src/shared/scrollbar-frame-sources.ts";
import { buildPreviewDocumentHtml } from "../src/views/sessions/preview-panel-document.ts";
import { previewDocument } from "../src/views/sessions/permission-modal/option-preview-doc.ts";
import { buildCardDoc } from "../src/views/sessions/project-dashboard/dash-html-card.ts";

const ROOT = resolve(__dirname, "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8").replace(/\r\n/g, "\n");

const SHARED_CSS = "src/styles/scrollbar.css";
const SHARED_JS = "src/shared/scrollbar-reveal.js";
const COPIES = { "android/src/scrollbar.css": SHARED_CSS, "android/src/scrollbar.js": SHARED_JS };

function walk(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    return e.isDirectory() ? walk(p) : [p];
  });
}

describe("one scrollbar style", () => {
  it("hides the thumb at rest and shows it on a marked box", () => {
    const css = read(SHARED_CSS);
    expect(css).toMatch(/::-webkit-scrollbar-thumb\s*\{[^}]*var\(--cc-sb-alpha/);
    expect(css).toMatch(/\*\s*\{\s*--cc-sb-alpha:\s*0;/);
    expect(css).toMatch(/\[data-sb-visible\]\s*\{\s*--cc-sb-alpha:\s*1;/);
  });

  it("paints the thumb in the theme's accent, dusted with its muted tone", () => {
    const css = read(SHARED_CSS);
    const fill = (state) => css.match(new RegExp(`::-webkit-scrollbar-thumb${state}\\s*\\{[^}]*?background-color:([^;]+);`))[1];
    for (const state of ["", ":hover"]) {
      expect(fill(state)).toContain("var(--color-primary");
      expect(fill(state)).toContain("var(--color-text-muted");
    }
    expect(fill(":active")).toContain("var(--color-primary");
    // The phone shell names its colours differently, so it has to map both.
    expect(read("android/src/style.css")).toMatch(/--color-text-muted:\s*var\(--text-dim\)/);
  });

  it("is the only place that styles a scrollbar", () => {
    const allowed = new Set([SHARED_CSS, "android/src/scrollbar.css"]);
    const strays = [...walk("src"), ...walk("android/src")]
      .filter((p) => /\.(css|ts|js|html)$/.test(p) && !allowed.has(p))
      .filter((p) => /::-webkit-scrollbar|scrollbar-(width|color)\s*:/.test(read(p).replace(/\/\*[\s\S]*?\*\//g, "")))
      .map((p) => relative(ROOT, join(ROOT, p)));
    expect(strays).toEqual([]);
  });

  it("reaches every entry point", () => {
    for (const entry of ["src/main.ts", "src/overlay-main.ts"]) {
      expect(read(entry)).toContain('"./styles/scrollbar.css"');
      expect(read(entry)).toContain('"./shared/scrollbar-reveal.js"');
    }
    expect(read("src/main.ts")).toContain('"./shared/scrollbar-frame-sources"');
    const shell = read("android/src/index.html");
    expect(shell).toContain('href="./scrollbar.css"');
    expect(shell).toContain('src="./scrollbar.js"');
  });

  it("keeps the android shell's copies identical to the shared files", () => {
    for (const [copy, source] of Object.entries(COPIES)) expect(read(copy), copy).toBe(read(source));
  });

  it("travels into the preview frames the app builds", () => {
    for (const doc of [buildPreviewDocumentHtml("<p>x</p>"), buildCardDoc("<p>x</p>", null, "")]) {
      expect(doc).toContain("::-webkit-scrollbar-thumb");
      const script = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("function installScrollbarReveal"));
      expect(script).toBeTruthy();
      // A classic inline script: an `export` left in it is a syntax error there.
      expect(() => new Function(script)).not.toThrow();
    }
  });
});

describe("script-less frames", () => {
  it("reveal the page's own thumb on hover too", () => {
    expect(read(SHARED_CSS)).toContain(":root:not(.cc-sb-js):hover,");
  });

  it("never freeze the app root's showing thumb into an option preview", () => {
    document.documentElement.setAttribute("data-sb-visible", "");
    document.documentElement.setAttribute("data-theme", "void");
    const doc = previewDocument("<p>x</p>");
    document.documentElement.removeAttribute("data-sb-visible");
    document.documentElement.removeAttribute("data-theme");
    expect(doc).toContain('data-theme="void"');
    expect(doc).not.toMatch(/<html[^>]*data-sb-visible/);
  });
});

describe("scroll state", () => {
  installScrollbarReveal(document);

  /** A scroller 300x200 at the page's origin holding 1000px of content. */
  function box() {
    const el = document.createElement("div");
    el.style.overflowY = "auto";
    Object.defineProperty(el, "scrollHeight", { value: 1000 });
    Object.defineProperty(el, "clientHeight", { value: 200 });
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200 });
    document.body.append(el);
    return el;
  }
  const visible = (el) => el.hasAttribute("data-sb-visible");
  const fire = (el, type, init = {}) => el.dispatchEvent(Object.assign(new Event(type, { bubbles: type !== "scroll" }), init));
  const move = (el, x) => fire(el, "pointermove", { clientX: x, clientY: 100, buttons: 0, pointerType: "mouse" });

  afterEach(() => {
    if (vi.isFakeTimers()) vi.runAllTimers();
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("tells the stylesheet a script is running", () => {
    expect(document.documentElement.classList.contains("cc-sb-js")).toBe(true);
  });

  it("shows the thumb while the user scrolls and fades it after a short idle", () => {
    vi.useFakeTimers();
    const el = box();
    fire(el, "wheel");
    fire(el, "scroll");
    expect(visible(el)).toBe(true);
    vi.advanceTimersByTime(600);
    fire(el, "wheel");
    fire(el, "scroll");
    vi.advanceTimersByTime(600);
    expect(visible(el)).toBe(true);
    vi.advanceTimersByTime(600);
    expect(visible(el)).toBe(false);
  });

  it("stays hidden when the app scrolls a box by itself", () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(5000);
    const el = box();
    const other = box();
    fire(el, "scroll");
    expect(visible(el)).toBe(false);
    fire(other, "wheel");
    fire(el, "scroll");
    expect(visible(el)).toBe(false);
  });

  it("counts a scroll key", () => {
    vi.useFakeTimers();
    const el = box();
    fire(document.body, "keydown", { key: "PageDown" });
    fire(el, "scroll");
    expect(visible(el)).toBe(true);
  });

  it("ignores a space typed into a field while another box follows a stream", () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(5000);
    const el = box();
    const field = document.createElement("textarea");
    document.body.append(field);
    fire(field, "keydown", { key: " " });
    fire(el, "scroll");
    expect(visible(el)).toBe(false);
  });

  it("holds the thumb while the pointer rests on the scrollbar edge", () => {
    vi.useFakeTimers();
    const el = box();
    move(el, 150);
    expect(visible(el)).toBe(false);
    move(el, 295);
    expect(visible(el)).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(visible(el)).toBe(true);
    move(el, 150);
    vi.advanceTimersByTime(1500);
    expect(visible(el)).toBe(false);
  });

  it("keeps the thumb through a drag that wanders off the edge", () => {
    vi.useFakeTimers();
    const el = box();
    move(el, 295);
    fire(el, "pointerdown", { clientX: 295, clientY: 100, pointerType: "mouse" });
    fire(el, "pointermove", { clientX: 150, clientY: 100, buttons: 1, pointerType: "mouse" });
    vi.advanceTimersByTime(5000);
    expect(visible(el)).toBe(true);
    fire(el, "pointerup", { clientX: 150, clientY: 100, pointerType: "mouse" });
    vi.advanceTimersByTime(1500);
    expect(visible(el)).toBe(false);
  });
});
