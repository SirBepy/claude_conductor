// @vitest-environment jsdom

// The one message box (composer-field.ts): Send only sends, everything else is
// behind "+", attachments live inside the field, and every place that sends text
// to Claude gets those from here.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mountComposer, destroyMounted, tauriMock } from "./helpers/composer-mount.mjs";

const { composerFieldHtml, wireComposerField, createFieldAttachments } = await import(
  "../src/shared/chat/composer-field.ts"
);

const { setSessionFolderLookup } = await import("../src/shared/chat/session-folder.ts");

vi.setConfig({ testTimeout: 30000 });

const UPLOADED = "/data/chat-attachments/sess-1/u.png";
const png = (name = "photo.png") => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

let wired = [];

beforeEach(() => {
  localStorage.clear();
  tauriMock((cmd) => (cmd === "paste_attachment" ? UPLOADED : undefined));
});

afterEach(() => {
  wired.forEach((f) => f.destroy());
  wired = [];
  destroyMounted();
  document.body.innerHTML = "";
  delete globalThis.window.__TAURI__;
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mountField(opts = {}) {
  const host = document.createElement("div");
  host.innerHTML = composerFieldHtml({ placeholder: "Type a message" });
  document.body.appendChild(host);
  const row = host.querySelector(".composer-field");
  const field = wireComposerField(row, opts);
  wired.push(field);
  return { row, field, textarea: field.textarea, send: field.sendBtn };
}

const type = (textarea, text) => {
  textarea.value = text;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
};

const key = (textarea, init) => {
  const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  textarea.dispatchEvent(ev);
  return ev;
};

const menuRows = () =>
  [...document.querySelectorAll(".composer-menu-popover [data-idx]")].map((b) => b.textContent.trim());

const source = { getSessionId: () => "sess-1" };

describe("Send only sends", () => {
  it("opens nothing on right-click, hold or swipe-up", async () => {
    const { root, textarea } = await mountComposer({ onSchedule: vi.fn() });
    type(textarea, "later");
    const send = root.querySelector(".composer-send");
    vi.useFakeTimers();

    send.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    send.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientY: 200 }));
    send.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientY: 100 }));
    vi.advanceTimersByTime(1000);

    expect(document.querySelector(".composer-menu-popover")).toBeNull();
    expect(send.title).toBe("Send");
  });

  it("takes the ready fill only while there is a draft", () => {
    const { textarea, send } = mountField({ onSend: vi.fn() });
    expect(send.classList.contains("composer-send--ready")).toBe(false);
    expect(send.disabled).toBe(true);

    type(textarea, "hello");
    expect(send.classList.contains("composer-send--ready")).toBe(true);
    expect(send.disabled).toBe(false);

    type(textarea, "   ");
    expect(send.disabled).toBe(true);
  });

  it("keeps the chat's own Send clickable on an empty draft, without the ready fill", async () => {
    const { root } = await mountComposer();
    const send = root.querySelector(".composer-send");
    expect(send.disabled).toBe(false);
    expect(send.classList.contains("composer-send--ready")).toBe(false);
  });
});

describe("the + menu", () => {
  it("holds attaching and, in the chat's own composer, scheduling", async () => {
    const { root, textarea } = await mountComposer({ onSchedule: vi.fn() });
    type(textarea, "later");
    root.querySelector(".composer-plus-in").click();
    expect(menuRows()).toEqual(["Attach image", "Attach file", "Schedule message"]);
  });

  it("leaves out scheduling while there is nothing to schedule", async () => {
    const { root } = await mountComposer({ onSchedule: vi.fn() });
    root.querySelector(".composer-plus-up").click();
    expect(menuRows()).toEqual(["Attach image", "Attach file"]);
  });

  it("both attach rows open the native file picker, images only for the first", () => {
    const { row } = mountField({ attachments: source });
    const input = row.querySelector(".composer-file-input");
    const accepts = [];
    input.addEventListener("click", () => accepts.push(input.accept));
    for (const label of ["Attach image", "Attach file"]) {
      row.querySelector(".composer-plus").click();
      [...document.querySelectorAll(".composer-menu-popover [data-idx]")]
        .find((b) => b.textContent.trim() === label)
        .click();
    }
    expect(accepts).toEqual(["image/*", ""]);
  });

  it("is not drawn for a box with nothing to put in it", () => {
    const { row } = mountField();
    expect(row.classList.contains("composer-row--no-plus")).toBe(true);
  });

  it("leaves the field once something is attached", async () => {
    const { row, field } = mountField({ attachments: source });
    expect(row.classList.contains("composer-row--tall")).toBe(false);
    await field.attachments.dropFiles([png()]);
    await vi.waitFor(() => expect(row.classList.contains("composer-row--tall")).toBe(true));
  });

  // Leaving the grown layout, even for one measurement, hides the "+" above Send and
  // restarts its move on every keystroke.
  it("measures a grown box without ever leaving the grown layout", async () => {
    const { row, field, textarea } = mountField({ attachments: source });
    await field.attachments.dropFiles([png()]);
    await vi.waitFor(() => expect(row.classList.contains("composer-row--tall")).toBe(true));
    const seen = new MutationObserver(() => {});
    seen.observe(row, { attributeFilter: ["class"], attributeOldValue: true });

    type(textarea, "still typing");

    const states = [...seen.takeRecords().map((r) => r.oldValue), row.className];
    seen.disconnect();
    expect(states.filter((c) => !c.includes("composer-row--tall"))).toEqual([]);
  });

  // A card redraws and rewires its box on every data tick, which must not replay the move.
  it("plays its move when the box grows while up, not when it opens grown", async () => {
    const att = createFieldAttachments(source);
    const first = mountField({ attachments: att });
    await att.dropFiles([png()]);
    await vi.waitFor(() => expect(first.row.classList.contains("composer-row--moved")).toBe(true));
    first.row.querySelector(".composer-plus-up").dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(first.row.classList.contains("composer-row--moved")).toBe(false);
    first.field.destroy();

    const again = mountField({ attachments: att });
    await vi.waitFor(() => expect(again.row.classList.contains("composer-row--tall")).toBe(true));
    expect(again.row.classList.contains("composer-row--moved")).toBe(false);
  });
});

describe("sending from a box", () => {
  it("empties the box first and puts the draft back when the send is refused", async () => {
    let seen = null;
    const { textarea } = mountField({
      onSend: async () => {
        seen = textarea.value;
        return false;
      },
    });
    type(textarea, "hello");
    key(textarea);
    await vi.waitFor(() => expect(textarea.value).toBe("hello"));
    expect(seen).toBe("");
  });

  it("with keepUntilSent leaves the draft in place until it is taken", async () => {
    let finish;
    const onSend = vi.fn(() => new Promise((r) => { finish = r; }));
    const { textarea, send } = mountField({ onSend, keepUntilSent: true });
    type(textarea, "hello");
    send.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(textarea.value).toBe("hello");
    expect(send.disabled).toBe(true);

    finish(true);
    await vi.waitFor(() => expect(textarea.value).toBe(""));
  });

  it("with keepUntilSent keeps a refused draft and re-enables Send", async () => {
    const onSend = vi.fn(async () => false);
    const { textarea, send } = mountField({ onSend, keepUntilSent: true });
    type(textarea, "hello");
    send.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    expect(textarea.value).toBe("hello");
  });

  it("mentions what is attached in the message it hands over", async () => {
    const onSend = vi.fn();
    const { field, textarea, send } = mountField({ onSend, attachments: source });
    await field.attachments.dropFiles([png()]);
    type(textarea, "look");
    send.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [message, , text, files] = onSend.mock.calls[0];
    expect(message).toContain("look");
    expect(message).toContain(UPLOADED);
    expect(text).toBe("look");
    expect(files.attachments).toHaveLength(1);
  });

  it("with enterIsNewline sends from the button but not from Enter", async () => {
    const onSend = vi.fn();
    const { textarea, send } = mountField({ onSend, enterIsNewline: true });
    type(textarea, "hello");
    expect(key(textarea).defaultPrevented).toBe(false);
    await Promise.resolve();
    expect(onSend).not.toHaveBeenCalled();
    send.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });

  it("keeps its attachments out of local storage", async () => {
    const att = createFieldAttachments(source);
    mountField({ attachments: att });
    await att.dropFiles([png()]);
    expect(JSON.stringify({ ...localStorage })).not.toContain(UPLOADED);
  });
});

describe('"/" in a box with no folder of its own', () => {
  it("lists its chat's project, read again at each fetch", async () => {
    const asked = [];
    tauriMock((cmd, args) => {
      if (cmd !== "list_slash_commands") return undefined;
      asked.push(args.projectDir);
      return [];
    });
    setSessionFolderLookup((id) => `/work/${id}`);
    let owner = "one";
    const { textarea } = mountField({ attachments: { getSessionId: () => owner } });
    await vi.waitFor(() => expect(asked).toEqual(["/work/one"]));

    owner = "two";
    type(textarea, "/");
    await vi.waitFor(() => expect(asked.at(-1)).toBe("/work/two"));
  });

  it("knows a running chat's folder from the sessions state", async () => {
    // Fresh modules: the test above replaced the lookup the sessions state registers on import.
    vi.resetModules();
    const folders = await import("../src/shared/chat/session-folder.ts");
    const { state } = await import("../src/views/sessions/state.ts");
    state.sessions = [{ session_id: "live", cwd: "/work/live" }];
    expect(folders.sessionFolder("live")).toBe("/work/live");
    expect(folders.sessionFolder("gone")).toBeNull();
    state.sessions = [];
  });
});

describe("a mirrored attachment strip", () => {
  it("shows the box's attachments until it is let go", async () => {
    const att = createFieldAttachments(source);
    mountField({ attachments: att });
    const strip = document.createElement("div");
    document.body.appendChild(strip);
    const unmirror = att.mirror(strip);

    await att.dropFiles([png("a.png")]);
    expect(strip.querySelectorAll(".attachment")).toHaveLength(1);

    unmirror();
    await att.dropFiles([png("b.png")]);
    expect(strip.querySelectorAll(".attachment")).toHaveLength(1);
  });
});
