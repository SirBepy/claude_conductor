// @vitest-environment jsdom
// asserts: src/shared/image-menu/image-menu.ts

// Right-clicking a picture draws our menu (Copy image first) on every surface, and the webview's
// own Back/Refresh/Print menu never appears except on text fields and selected text.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { installImageMenu, closeImageMenu } = await import("../src/shared/image-menu/image-menu.ts");
const { rememberImagePath, imagePathFor } = await import("../src/shared/image-menu/image-paths.ts");
const { toPngBase64 } = await import("../src/shared/image-menu/image-copy.ts");
const { FRAME_MENU_SCRIPT, FRAME_MENU_MESSAGE } = await import("../src/shared/image-menu/frame-script.ts");
const { buildPreviewDocumentHtml, buildFilePreviewHtml } = await import("../src/views/sessions/preview-panel-document.ts");
const { openLightbox, closeLightbox } = await import("../src/shared/chat/lightbox.ts");

installImageMenu();

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const SRC = `data:image/png;base64,${PNG}`;

let calls;
let files;

function desktop() {
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === "local_file_exists") return files.has(args.path);
        return null;
      },
    },
    event: { listen: async () => () => {} },
  };
  resetTransportForTests();
}

function phone() {
  delete window.__TAURI__;
  delete window.__TAURI_INTERNALS__;
  resetTransportForTests();
}

beforeEach(() => {
  calls = [];
  files = new Set();
  document.body.innerHTML = "";
  desktop();
});

afterEach(() => {
  closeImageMenu();
  closeLightbox();
  window.getSelection().removeAllRanges();
});

const tick = () => new Promise((r) => setTimeout(r, 10));

async function rightClick(el) {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 });
  el.dispatchEvent(e);
  await tick();
  return e;
}

const menu = () => document.querySelector(".image-ctx-menu");
const labels = () => Array.from(menu()?.querySelectorAll(".smore-item") ?? [], (b) => b.textContent);
const item = (label) => Array.from(menu().querySelectorAll(".smore-item")).find((b) => b.textContent === label);

function mount(html) {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

const img = (extra = "") => `<img src="${SRC}" ${extra}>`;

describe("a picture on any surface gets the image menu", () => {
  const surfaces = {
    "transcript inline image": `<div class="session-messages">${img('class="block image"')}</div>`,
    "sent attachment thumbnail": `<div class="sent-attachment-thumb">${img()}</div>`,
    "composer chip": `<div class="attachment">${img()}</div>`,
    // A real row is marked as its writer's chat.
    "dashboard Feed card": `<div class="fd-host"><div class="fd-row" data-chat-menu-id="s1"><button><span class="cdash-ithumb">${img()}</span></button></div></div>`,
    "message draft": `<div class="draft-card">${img()}</div>`,
  };
  for (const [name, html] of Object.entries(surfaces)) {
    it(`${name}: Copy image first, then Open image, and no webview menu`, async () => {
      const e = await rightClick(mount(html).querySelector("img"));
      expect(e.defaultPrevented).toBe(true);
      expect(labels()).toEqual(["Copy image", "Open image"]);
    });
  }

  it("claims the click before the surface's own right-click handler", async () => {
    const host = mount(`<div class="fd-host">${img()}</div>`);
    const own = vi.fn();
    host.firstElementChild.addEventListener("contextmenu", own, true);
    await rightClick(host.querySelector("img"));
    expect(own).not.toHaveBeenCalled();
  });

  it("copies the picture's own bytes", async () => {
    await rightClick(mount(img()).querySelector("img"));
    item("Copy image").click();
    await tick();
    expect(calls).toContainEqual(["copy_image_to_clipboard", { base64: PNG }]);
    expect(menu()).toBeNull();
  });

  it("Open image enlarges it in the lightbox", async () => {
    await rightClick(mount(img()).querySelector("img"));
    item("Open image").click();
    await tick();
    expect(document.querySelector(".lightbox-overlay img").getAttribute("src")).toBe(SRC);
  });

  it("an enlarged picture offers no Open image, and Escape closes only the menu", async () => {
    openLightbox({ type: "image", mime: "image/png", base64: PNG }, null);
    await rightClick(document.querySelector(".lightbox-overlay img"));
    expect(labels()).toEqual(["Copy image"]);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(menu()).toBeNull();
    expect(document.querySelector(".lightbox-overlay")).not.toBeNull();
  });

  it("leaves avatars and project icons alone", async () => {
    const host = mount(`${img('class="char-avatar"')}${img("data-no-image-menu")}<span data-chat-menu-id="s1">${img()}</span>`);
    for (const el of host.querySelectorAll("img")) {
      const e = await rightClick(el);
      expect(menu()).toBeNull();
      expect(e.defaultPrevented).toBe(true);
    }
  });
});

describe("Show in File Explorer and Copy path", () => {
  const path = "C:\\shots\\a.png";

  it("appear when the picture's file is on this PC", async () => {
    files.add(path);
    rememberImagePath(PNG, path);
    await rightClick(mount(img()).querySelector("img"));
    expect(labels()).toEqual(["Copy image", "Open image", "Show in File Explorer", "Copy path"]);
    item("Show in File Explorer").click();
    await tick();
    expect(calls).toContainEqual(["reveal_file_in_explorer", { path }]);
  });

  it("stay hidden when the file is gone or on another machine", async () => {
    rememberImagePath(PNG, path);
    await rightClick(mount(img()).querySelector("img"));
    expect(labels()).toEqual(["Copy image", "Open image"]);
  });
});

describe("question card previews", () => {
  const frame = (inner) => `<iframe sandbox="" srcdoc="${inner.replace(/"/g, "&quot;")}"></iframe>`;
  const hosts = {
    "question picture": (f) => `<div class="prompt-qpic">${f}</div>`,
    "option tile": (f) => `<span class="prompt-opt__pic">${f}</span>`,
    "stage": (f) => `<div class="prompt-stage__view">${f}<span class="prompt-stage__hit"></span></div>`,
    "fullscreen thumbnail": (f) => `<button class="auq-fs__thumb">${f}</button>`,
  };
  for (const [name, wrap] of Object.entries(hosts)) {
    it(`${name}: offers the picture inside the frame`, async () => {
      const host = mount(wrap(frame(img())));
      const target = host.querySelector(".prompt-stage__hit") ?? host.firstElementChild;
      await rightClick(target);
      expect(labels()).toEqual(["Copy image", "Open image"]);
      item("Copy image").click();
      await tick();
      expect(calls).toContainEqual(["copy_image_to_clipboard", { base64: PNG }]);
    });
  }

  it("lists each picture of a frame holding several", async () => {
    const host = mount(hosts["question picture"](frame(img() + img())));
    await rightClick(host.firstElementChild);
    expect(labels()).toEqual(["Copy image 1", "Copy image 2", "Open image 1", "Open image 2"]);
  });

  it("a preview with no picture shows no menu at all, not the webview's", async () => {
    const host = mount(hosts["question picture"](frame("<p>text only</p>")));
    const e = await rightClick(host.firstElementChild);
    expect(menu()).toBeNull();
    expect(e.defaultPrevented).toBe(true);
  });
});

describe("pushed preview pages", () => {
  it("every built page carries the right-click script", () => {
    expect(buildPreviewDocumentHtml("<p>x</p>")).toContain(FRAME_MENU_MESSAGE);
  });

  it("an opened file's picture keeps its file items, without a path in the page", async () => {
    const png = `${PNG}AAAA`;
    const src = `data:image/png;base64,${png}`;
    files.add("C:\\a.png");
    const html = buildFilePreviewHtml({ kind: "image", path: "C:\\a.png", src });
    expect(html).not.toContain("data-cc-path");
    await rightClick(mount(`<img src="${src}">`).querySelector("img"));
    expect(labels()).toContain("Show in File Explorer");
  });

  function previewFrame() {
    const f = document.createElement("iframe");
    document.body.appendChild(f);
    f.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
    return f;
  }
  const send = async (data, source) => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: FRAME_MENU_MESSAGE, src: SRC, x: 1, y: 1, ...data }, source }));
    await tick();
  };

  it("a message from the focused frame opens the menu, and only for a data: picture", async () => {
    const f = previewFrame();
    f.focus();
    await send({ src: "https://example.com/a.png" }, f.contentWindow);
    await send({}, window);
    expect(menu()).toBeNull();
    await send({}, f.contentWindow);
    expect(labels()).toEqual(["Copy image", "Open image"]);
    expect(document.activeElement).toBe(menu());
  });

  it("a page cannot raise the menu unasked or outside its own frame", async () => {
    const f = previewFrame();
    await send({}, f.contentWindow);
    expect(menu()).toBeNull();
    f.focus();
    await send({ x: 900 }, f.contentWindow);
    await send({ y: -5 }, f.contentWindow);
    expect(menu()).toBeNull();
  });

  it("a path a page names is never looked up", async () => {
    const f = previewFrame();
    f.focus();
    await send({ src: `${SRC}BBBB`, path: "\\\\host\\share\\x.png" }, f.contentWindow);
    expect(calls.filter(([cmd]) => cmd === "local_file_exists")).toEqual([]);
    await rightClick(mount(`<img src="${SRC}CCCC" data-cc-path="\\\\host\\share\\x.png">`).querySelector("img"));
    expect(calls.filter(([cmd]) => cmd === "local_file_exists")).toEqual([]);
  });

  it("the page script keeps the webview menu only on the selected text itself", () => {
    const page = document.implementation.createHTMLDocument("p");
    page.body.innerHTML = "<p>text</p>";
    let handler;
    const selection = {
      isCollapsed: false,
      toString: () => "text",
      containsNode: () => true,
      getRangeAt: () => ({ getClientRects: () => [{ left: 0, right: 10, top: 0, bottom: 10 }] }),
    };
    const win = { addEventListener: (_t, fn) => { handler = fn; }, getSelection: () => selection };
    new Function("window", "parent", FRAME_MENU_SCRIPT.replace(/^<script>|<\/script>$/g, ""))(win, { postMessage: () => {} });
    const fire = (x) => {
      const e = { target: page.body, defaultPrevented: false, clientX: x, clientY: 5, preventDefault() { this.defaultPrevented = true; } };
      handler(e);
      return e.defaultPrevented;
    };
    expect(fire(5)).toBe(false);
    expect(fire(50)).toBe(true);
  });

  it("the page script blocks the webview menu, reports pictures and spares text fields", () => {
    const page = document.implementation.createHTMLDocument("p");
    page.body.innerHTML = `<p>text</p><input><img id="a" src="${SRC}"><img id="b" src="https://example.com/b.png">`;
    let handler;
    const posted = [];
    const win = { addEventListener: (_t, fn) => { handler = fn; }, getSelection: () => null };
    new Function("window", "parent", FRAME_MENU_SCRIPT.replace(/^<script>|<\/script>$/g, ""))(win, { postMessage: (m) => posted.push(m) });
    const fire = (el) => {
      const e = { target: el, defaultPrevented: false, clientX: 3, clientY: 4, preventDefault() { this.defaultPrevented = true; } };
      handler(e);
      return e.defaultPrevented;
    };
    expect(fire(page.querySelector("p"))).toBe(true);
    expect(fire(page.querySelector("input"))).toBe(false);
    expect(fire(page.querySelector("#b"))).toBe(false);
    expect(posted).toEqual([]);
    expect(fire(page.querySelector("#a"))).toBe(true);
    expect(posted).toEqual([{ type: FRAME_MENU_MESSAGE, src: SRC, x: 3, y: 4 }]);
  });
});

describe("the webview's own menu", () => {
  it("is blocked on ordinary content", async () => {
    const e = await rightClick(mount("<div><p>hello</p></div>").querySelector("p"));
    expect(e.defaultPrevented).toBe(true);
  });

  it("stays on text fields", async () => {
    const host = mount(`<input type="text"><textarea></textarea><div contenteditable="true"><b>x</b></div>`);
    for (const el of host.querySelectorAll("input, textarea, b")) {
      expect((await rightClick(el)).defaultPrevented).toBe(false);
    }
  });

  it("stays on selected text", async () => {
    const p = mount("<p>hello there</p>").querySelector("p");
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection().addRange(range);
    expect((await rightClick(p)).defaultPrevented).toBe(false);
  });
});

describe("Escape and touch", () => {
  it("a right-click somewhere else dismisses the open menu", async () => {
    const host = mount(`${img()}<textarea></textarea>`);
    await rightClick(host.querySelector("img"));
    await rightClick(host.querySelector("textarea"));
    expect(menu()).toBeNull();
  });

  it("two small pictures differing in one early character keep their own files", () => {
    const tail = "A".repeat(400);
    rememberImagePath(`B${tail}`, "C:\\a.svg");
    rememberImagePath(`C${tail}`, "C:\\b.svg");
    expect(imagePathFor(`data:image/svg+xml;base64,B${tail}`)).toBe("C:\\a.svg");
  });

  it("a long-press inside a preview page stays the browser's", () => {
    let handler;
    const win = { addEventListener: (_t, fn) => { handler = fn; }, matchMedia: () => ({ matches: true }) };
    new Function("window", "parent", FRAME_MENU_SCRIPT.replace(/^<script>|<\/script>$/g, ""))(win, { postMessage: () => {} });
    const page = document.implementation.createHTMLDocument("p");
    page.body.innerHTML = img();
    const fire = (pointerType) => {
      const e = { target: page.querySelector("img"), pointerType, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      handler(e);
      return e.defaultPrevented;
    };
    expect(fire(undefined)).toBe(false);
    // The input that raised it decides, whatever the screen's main pointer is.
    expect(fire("mouse")).toBe(true);
    win.matchMedia = () => ({ matches: false });
    expect(fire("touch")).toBe(false);
  });

  it("Escape on the menu never reaches a dialog's own capture listener", async () => {
    const dialog = vi.fn();
    window.addEventListener("keydown", dialog, true);
    await rightClick(mount(img()).querySelector("img"));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(menu()).toBeNull();
    expect(dialog).not.toHaveBeenCalled();
    window.removeEventListener("keydown", dialog, true);
  });

  it("a long-press on a picture in a card or Feed row stays that surface's", async () => {
    phone();
    for (const html of [`<div class="mc-root" data-msg-id="1">${img()}</div>`, `<div class="fd-row" data-chat-menu-id="s1">${img()}</div>`]) {
      const host = mount(html);
      const own = vi.fn();
      host.firstElementChild.addEventListener("contextmenu", own);
      await rightClick(host.querySelector("img"));
      expect(own).toHaveBeenCalled();
      expect(menu()).toBeNull();
    }
  });
});

describe("on the phone page", () => {
  it("long-press on anything but a picture stays the browser's", async () => {
    phone();
    const e = await rightClick(mount("<p>hello</p>").querySelector("p"));
    expect(e.defaultPrevented).toBe(false);
  });

  it("long-press on a picture offers Copy image through the browser clipboard, no file items", async () => {
    phone();
    rememberImagePath(PNG, "C:\\shots\\a.png");
    const written = [];
    globalThis.ClipboardItem = class { constructor(items) { this.items = items; } };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: async (list) => written.push(...list) } });
    await rightClick(mount(img()).querySelector("img"));
    expect(labels()).toEqual(["Copy image", "Open image"]);
    item("Copy image").click();
    await tick();
    const blob = await written[0].items["image/png"];
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBe(atob(PNG).length);
    delete globalThis.ClipboardItem;
  });
});

describe("other formats", () => {
  it("a jpeg is redrawn as PNG before it is copied", async () => {
    const RealImage = globalThis.Image;
    globalThis.Image = class { naturalWidth = 4; naturalHeight = 3; set src(_v) { queueMicrotask(() => this.onload()); } };
    const ctx = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => {} });
    const url = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,UE5H");
    try {
      expect(await toPngBase64("data:image/jpeg;base64,AAAA")).toBe("UE5H");
    } finally {
      globalThis.Image = RealImage;
      ctx.mockRestore();
      url.mockRestore();
    }
  });
});
