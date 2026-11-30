// @vitest-environment jsdom
// asserts: src/views/settings/subviews/chat-defaults/chat-defaults.ts, src/views/sessions/permission-modal/related-preview.ts

// Settings > Chat defaults: "Open the related preview when a question appears" is off until Joe
// turns it on, reflects what he saved and stores one camelCase key beside his other settings.

import { describe, it, expect, vi, beforeEach } from "vitest";

let stored = {};
const updateSettings = vi.fn(async (fn) => {
  stored = fn(stored);
  return stored;
});
vi.mock("../src/shared/state.ts", () => ({ getSettings: () => stored }));
vi.mock("../src/shared/settings-update.ts", () => ({ updateSettings }));
vi.mock("../src/shared/transport.ts", () => ({ isRemote: () => false }));

const { renderChatDefaultsView } = await import("../src/views/settings/subviews/chat-defaults/chat-defaults.ts");
const { AUTO_OPEN_PREVIEW_KEY, autoOpenPreviewOn } = await import("../src/views/sessions/permission-modal/related-preview.ts");

beforeEach(() => {
  stored = {};
  updateSettings.mockClear();
  document.body.innerHTML = "";
});

async function open() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const dispose = await renderChatDefaultsView(root);
  return { root, dispose };
}

describe("open the related preview setting", () => {
  it("is off by default and only an explicit true turns it on", () => {
    expect(autoOpenPreviewOn({})).toBe(false);
    expect(autoOpenPreviewOn({ [AUTO_OPEN_PREVIEW_KEY]: "yes" })).toBe(false);
    expect(autoOpenPreviewOn({ [AUTO_OPEN_PREVIEW_KEY]: true })).toBe(true);
  });

  it("shows the switch off by default", async () => {
    const { root, dispose } = await open();
    expect(root.querySelector("#chatDefaultsOpenPreview").checked).toBe(false);
    dispose();
  });

  it("reflects a saved on", async () => {
    stored = { [AUTO_OPEN_PREVIEW_KEY]: true };
    const { root, dispose } = await open();
    expect(root.querySelector("#chatDefaultsOpenPreview").checked).toBe(true);
    dispose();
  });

  it("stores the one key and keeps the rest of the settings", async () => {
    stored = { nextActionChips: false };
    const { root, dispose } = await open();
    const sw = root.querySelector("#chatDefaultsOpenPreview");
    sw.checked = true;
    sw.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 0));
    expect(stored).toEqual({ nextActionChips: false, [AUTO_OPEN_PREVIEW_KEY]: true });
    dispose();
  });
});
