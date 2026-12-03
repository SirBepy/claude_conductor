// @vitest-environment jsdom

// What a message box owes its draft when the host redraws, locks or drops it
// while something is still in flight.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tauriMock } from "./helpers/composer-mount.mjs";

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock("../src/shared/toast.ts", () => ({ showToast }));

const { composerFieldHtml, wireComposerField, createFieldAttachments } = await import(
  "../src/shared/chat/composer-field.ts"
);
const { createAuqAnswerFields } = await import("../src/views/sessions/permission-modal/answer-field.ts");

vi.setConfig({ testTimeout: 30000 });

const source = { getSessionId: () => "sess-1" };
const png = () => new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" });

let wired = [];
let invoke;
let releaseUpload;

beforeEach(() => {
  showToast.mockClear();
  releaseUpload = null;
  invoke = tauriMock((cmd) =>
    cmd === "paste_attachment" ? new Promise((resolve) => { releaseUpload = () => resolve("/data/u.png"); }) : undefined);
});

afterEach(() => {
  wired.forEach((f) => f.destroy());
  wired = [];
  document.body.innerHTML = "";
  delete globalThis.window.__TAURI__;
});

function newRow() {
  const host = document.createElement("div");
  host.innerHTML = composerFieldHtml({ placeholder: "Type a message" });
  document.body.appendChild(host);
  return host.querySelector(".composer-field");
}

function mountField(opts = {}) {
  const row = newRow();
  const field = wireComposerField(row, opts);
  wired.push(field);
  return { row, field, textarea: field.textarea, send: field.sendBtn };
}

const type = (textarea, text) => {
  textarea.value = text;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
};

const menu = () => document.querySelector(".composer-menu-popover");

/** A dictation that is still recording until `finish` is called. */
function recordingVoice() {
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const voice = {
    state: "recording", rewritePending: false, isUsed: false, volatileLen: 0, commitPos: null,
    finishForSend: vi.fn(async () => { await done; voice.state = "idle"; }),
    warm() {}, mount() {}, reset() {}, destroy() {}, toggle: vi.fn(),
  };
  return { voice, finish: () => finish() };
}

describe("a box dropped or redrawn mid-send", () => {
  it("says the message did not go when it is dropped before a slow upload finished", async () => {
    const onSend = vi.fn();
    const { field, textarea, send } = mountField({ onSend, attachments: source });
    void field.attachments.dropFiles([png()]);
    await vi.waitFor(() => expect(releaseUpload).toBeTypeOf("function"));
    type(textarea, "look");
    send.click();
    field.destroy();
    releaseUpload();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Not sent")));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("captions the box now wired to the attachments, not the one the preview opened from", () => {
    const att = createFieldAttachments(source);
    const first = mountField({ attachments: att });
    const bridge = att.cb.getLightboxBridge();
    first.field.destroy();
    const second = mountField({ attachments: att });
    bridge.setDraftText("caption");
    expect(second.textarea.value).toBe("caption");
  });

  it("takes its + menu with it", () => {
    const { row, field } = mountField({ attachments: source });
    row.querySelector(".composer-plus").click();
    expect(menu()).not.toBeNull();
    field.destroy();
    expect(menu()).toBeNull();
  });

  it("still takes a file picked after the host redrew it", () => {
    const addFiles = vi.fn();
    const { row, field } = mountField({ external: { paste: vi.fn(), addFiles } });
    const input = row.querySelector(".composer-file-input");
    field.destroy();
    Object.defineProperty(input, "files", { value: [png()], configurable: true });
    input.dispatchEvent(new Event("change"));
    expect(addFiles).toHaveBeenCalledTimes(1);
  });
});

describe("a box that is busy or locked", () => {
  it("keeps typing out while a kept draft is being sent, and lets it back after", async () => {
    let finish;
    const onSend = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { textarea, send } = mountField({ onSend, keepUntilSent: true });
    type(textarea, "hello");
    send.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const during = new InputEvent("beforeinput", { bubbles: true, cancelable: true });
    textarea.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);

    finish(false);
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    const after = new InputEvent("beforeinput", { bubbles: true, cancelable: true });
    textarea.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  // Whatever "+" added then would be wiped with the sent draft, or could never be sent.
  it("opens nothing behind + while a kept draft is being sent, or once read-only", async () => {
    let finish;
    const onSend = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { row, textarea, send } = mountField({ onSend, keepUntilSent: true, attachments: source });
    const plus = row.querySelector(".composer-plus");
    type(textarea, "hello");
    send.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    plus.click();
    expect(menu()).toBeNull();

    finish(false);
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    textarea.readOnly = true;
    plus.click();
    expect(menu()).toBeNull();
    textarea.readOnly = false;
    plus.click();
    expect(menu()).not.toBeNull();
  });

  it("finishes a running dictation before Enter does what the host says", async () => {
    const onEnterKey = vi.fn();
    const { voice, finish } = recordingVoice();
    const { textarea } = mountField({ onSubmit: vi.fn(), onEnterKey, voice, keepEnabled: true });
    type(textarea, "half said");
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(onEnterKey).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(onEnterKey).toHaveBeenCalledTimes(1));
    expect(voice.finishForSend).toHaveBeenCalledTimes(1);
  });

  it("takes no paste once the host has made it read-only", () => {
    const { field, textarea } = mountField({ attachments: source });
    textarea.readOnly = true;
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { items: [], getData: () => "x".repeat(3000) } });
    textarea.dispatchEvent(ev);
    expect(field.attachments.pastedBlocks).toHaveLength(0);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("finishes a running dictation before a host's own send", async () => {
    const onSubmit = vi.fn();
    const { voice, finish } = recordingVoice();
    const { textarea, send } = mountField({ onSubmit, voice, keepEnabled: true });
    type(textarea, "half said");
    send.click();
    send.click();
    expect(onSubmit).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(voice.finishForSend).toHaveBeenCalledTimes(1);
  });
});

describe("the question card's box", () => {
  it("offers the project's files for @, like the chat's own box", async () => {
    const fields = createAuqAnswerFields("/work/card");
    const { textarea } = fields.attach(newRow(), {});
    textarea.value = "@";
    textarea.setSelectionRange(1, 1);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() =>
      expect(invoke.mock.calls.some(([cmd, args]) => cmd === "list_project_files" && args?.projectDir === "/work/card")).toBe(true));
    fields.destroyAll();
    fields.stop();
  });
});
