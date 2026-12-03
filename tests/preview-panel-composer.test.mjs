// @vitest-environment jsdom

// The preview panel's reply box follows the chat whose page is in view: a draft
// and its files belong to that chat and never travel to another one.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tauriMock } from "./helpers/composer-mount.mjs";

const { renderShell } = await import("../src/views/sessions/preview-panel-header.ts");
const { mountPvComposer } = await import("../src/views/sessions/preview-panel-composer.ts");
const { state } = await import("../src/views/sessions/state.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");

vi.setConfig({ testTimeout: 30000 });

const page = (session_id) => ({ id: `p-${session_id}`, session_id, slug: "page", title: "Page", version: 1 });

let root;
let selected;
let scope;
let handle;
let invoke;
let releaseUpload;

beforeEach(() => {
  resetTransportForTests();
  releaseUpload = null;
  invoke = tauriMock((cmd) => {
    if (cmd === "paste_attachment") return new Promise((resolve) => { releaseUpload = () => resolve("/data/a.png"); });
    if (cmd === "send_message") return "ok";
    return undefined;
  });
  state.sessions = [{ session_id: "a", cwd: "/work/a" }, { session_id: "b", cwd: "/work/b" }];
  root = document.createElement("div");
  document.body.appendChild(root);
  renderShell(root);
  selected = page("a");
  scope = "a";
  handle = mountPvComposer(root, { getSelected: () => selected, getScope: () => scope });
  handle.follow();
});

afterEach(() => {
  handle.destroy();
  state.sessions = [];
  document.body.innerHTML = "";
  delete globalThis.window.__TAURI__;
});

const box = () => root.querySelector(".pv-composer .composer-textarea");
const type = (text) => {
  box().value = text;
  box().dispatchEvent(new Event("input", { bubbles: true }));
};
const show = (next) => {
  selected = next;
  handle.follow();
};
const sends = () => invoke.mock.calls.filter(([cmd]) => cmd === "send_message").map(([, args]) => args);

describe("the preview reply box", () => {
  it("keeps one draft per chat as the page in view changes", () => {
    type("for a");
    show(page("b"));
    expect(box().value).toBe("");
    type("for b");
    show(page("a"));
    expect(box().value).toBe("for a");
    expect(root.querySelectorAll(".pv-composer")).toHaveLength(1);
  });

  it("keeps what was written in a chat with no page yet inside that chat", async () => {
    scope = "b";
    show(null);
    type("for b only");
    const input = root.querySelector(".pv-composer .composer-file-input");
    const file = new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(releaseUpload).toBeTypeOf("function"));
    expect(invoke.mock.calls.find(([cmd]) => cmd === "paste_attachment")[1].sessionId).toBe("b");

    scope = "a";
    show(page("a"));
    expect(box().value).toBe("");
    scope = "b";
    show(null);
    expect(box().value).toBe("for b only");
  });

  it("takes no input while no chat is open", () => {
    scope = null;
    show(null);
    expect(box().disabled).toBe(true);
    scope = "a";
    show(page("a"));
    expect(box().disabled).toBe(false);
  });

  it("sends a message still waiting on its upload to the chat it was written for", async () => {
    const input = root.querySelector(".pv-composer .composer-file-input");
    const file = new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(releaseUpload).toBeTypeOf("function"));
    type("see this");
    root.querySelector(".pv-composer .composer-send").click();

    show(page("b"));
    expect(root.querySelectorAll(".pv-composer .attachment")).toHaveLength(0);
    releaseUpload();

    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0].sessionId).toBe("a");
    expect(JSON.stringify(sends()[0].blocks)).toContain("/data/a.png");
  });
});
