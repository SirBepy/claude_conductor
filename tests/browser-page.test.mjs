// @vitest-environment jsdom
// The "Claude's browser" page: the switch persists
// claudeBrowserEnabled (read daemon-side by Settings::claude_browser_enabled),
// and there is no show/hide control for the daemon's window.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { updateSettings } from "../src/shared/settings-update.ts";
import { api } from "../src/shared/api.ts";

let settings = {};
vi.mock("../src/shared/state.ts", () => ({ getSettings: () => settings }));
vi.mock("../src/shared/settings-update.ts", () => ({
  updateSettings: vi.fn(async (fn) => fn({})),
}));
vi.mock("../src/shared/api.ts", () => ({
  api: {
    browserStatus: vi.fn(async () => ({ running: false })),
    openInExplorer: vi.fn(async () => {}),
  },
}));

let remote = false;
vi.mock("../src/shared/transport.ts", () => ({ isRemote: () => remote }));

const { renderBrowserView } = await import(
  "../src/views/settings/subviews/browser/browser.ts"
);

async function mount() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const dispose = await renderBrowserView(root);
  return { root, dispose };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const ROWS = [
  { id: "brave/Profile 1", app: "brave", name: "Brave Tecnomon", browserName: "Brave Tecnomon", connected: true },
  { id: "brave/Profile 8", app: "brave", name: "Brave Work", browserName: "Brave Work", connected: false },
];
const MINE = { claudeBrowserMode: "mine", claudeBrowserMineApp: "brave", claudeBrowserMineProfile: "Profile 1" };

async function mountMine(settingsNow = MINE, rows = ROWS, extensionDir = "C:/app/_up_/browser-extension") {
  settings = settingsNow;
  api.browserStatus.mockResolvedValueOnce({ running: false, browsers: rows, extensionDir });
  const mounted = await mount();
  await flush();
  return mounted;
}

const change = (el, value) => {
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
};
const lastSaved = async () => await updateSettings.mock.results.at(-1).value;

beforeEach(() => {
  remote = false;
  settings = {};
  document.body.innerHTML = "";
  // A failed assertion in a fake-timer test must not leave the next test on fake timers.
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Claude's browser section", () => {
  it("is off by default", async () => {
    const { root, dispose } = await mount();
    expect(root.querySelector("#chatDefaultsBrowser").checked).toBe(false);
    dispose();
  });

  it("is on when the setting says so", async () => {
    settings = { claudeBrowserEnabled: true };
    const { root, dispose } = await mount();
    expect(root.querySelector("#chatDefaultsBrowser").checked).toBe(true);
    dispose();
  });

  it("persists claudeBrowserEnabled when the switch flips", async () => {
    const { root, dispose } = await mount();
    const toggle = root.querySelector("#chatDefaultsBrowser");
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(updateSettings).toHaveBeenCalled();
    const saved = await updateSettings.mock.results.at(-1).value;
    expect(saved.claudeBrowserEnabled).toBe(true);
    dispose();
  });

  it("has no Show/Hide control: Claude's browser is just a normal window", async () => {
    const { root, dispose } = await mount();
    await flush();
    expect(root.querySelector("#chatDefaultsBrowserShow")).toBeNull();
    expect(api.browserSetShown).toBeUndefined();
    dispose();
  });

  it("is absent on the phone, where the window would open on the PC", async () => {
    remote = true;
    const { root, dispose } = await mount();
    expect(root.querySelector("#chatDefaultsBrowser")).toBeNull();
    expect(root.querySelector("#chatDefaultsBrowserShow")).toBeNull();
    expect(root.querySelector("#chatDefaultsBrowserMode")).toBeNull();
    expect(api.browserStatus).not.toHaveBeenCalled();
    dispose();
  });
});

describe("My browser mode", () => {
  it("labels the select as the browser chats start on, since a chat can switch itself", async () => {
    const { root, dispose } = await mount();
    const row = root.querySelector("#chatDefaultsBrowserMode").closest(".kit-row");
    expect(row.textContent).toContain("Chats start on");
    dispose();
  });

  it("defaults to Claude's own browser, with no browser rows", async () => {
    const { root, dispose } = await mount();
    expect(root.querySelector("#chatDefaultsBrowserMode").value).toBe("own");
    expect(root.querySelector("#chatDefaultsBrowserDefault")).toBeNull();
    expect(root.querySelector("[data-browser-name]")).toBeNull();
    dispose();
  });

  it("lists every browser profile with whether it is connected, and the default one picked", async () => {
    const { root, dispose } = await mountMine();
    const subs = [...root.querySelectorAll(".cd-browser-sub")].map((e) => e.textContent);
    expect(subs).toEqual(["Connected · Brave Tecnomon", "Not connected · Brave Work"]);
    const select = root.querySelector("#chatDefaultsBrowserDefault");
    expect(select.value).toBe("brave/Profile 1");
    expect([...select.options].map((o) => o.textContent)).toEqual(["Brave Tecnomon", "Brave Work"]);
    expect(root.querySelector("#chatDefaultsBrowserBridge").textContent).toBe("1 connected");
    dispose();
  });

  it("saves the default browser as its app and profile folder", async () => {
    const { root, dispose } = await mountMine();
    change(root.querySelector("#chatDefaultsBrowserDefault"), "brave/Profile 8");
    await flush();
    const saved = await lastSaved();
    expect(saved.claudeBrowserMineApp).toBe("brave");
    expect(saved.claudeBrowserMineProfile).toBe("Profile 8");
    dispose();
  });

  it("keeps a default that names no profile until another is picked", async () => {
    const { root, dispose } = await mountMine({ claudeBrowserMode: "mine", claudeBrowserMineApp: "brave" });
    const select = root.querySelector("#chatDefaultsBrowserDefault");
    expect(select.value).toBe("brave");
    expect(select.selectedOptions[0].textContent).toBe("Brave, last one connected");
    dispose();
  });

  it("offers the three browsers while no profile has the extension yet", async () => {
    const { root, dispose } = await mountMine({ claudeBrowserMode: "mine" }, []);
    const select = root.querySelector("#chatDefaultsBrowserDefault");
    expect([...select.options].map((o) => o.value)).toEqual(["chrome", "edge", "brave"]);
    change(select, "edge");
    await flush();
    await flush();
    expect((await lastSaved()).claudeBrowserMineApp).toBe("edge");
    expect(root.textContent).toContain("edge://extensions");
    dispose();
  });

  it("saves a typed browser name without waiting for blur, and the default picker shows it", async () => {
    const { root, dispose } = await mountMine();
    vi.useFakeTimers();
    const input = root.querySelector('[data-browser-name="brave/Profile 8"]');
    input.value = "  Brave Cinnamon ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(updateSettings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect((await lastSaved()).claudeBrowserNames).toEqual({ "brave/Profile 8": "Brave Cinnamon" });
    expect(root.querySelector('#chatDefaultsBrowserDefault option[value="brave/Profile 8"]').textContent).toBe("Brave Cinnamon");
    vi.useRealTimers();
    dispose();
  });

  it("a pause mid-name leaves the field as typed", async () => {
    const { root, dispose } = await mountMine();
    vi.useFakeTimers();
    const input = root.querySelector('[data-browser-name="brave/Profile 8"]');
    input.value = "Brave ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(500);
    expect(input.value).toBe("Brave ");
    expect((await lastSaved()).claudeBrowserNames).toEqual({ "brave/Profile 8": "Brave" });
    vi.useRealTimers();
    dispose();
  });

  it("an emptied name goes back to the browser's own", async () => {
    const { root, dispose } = await mountMine({ ...MINE, claudeBrowserNames: { "brave/Profile 8": "Brave Cinnamon" } });
    const input = root.querySelector('[data-browser-name="brave/Profile 8"]');
    expect(input.value).toBe("Brave Cinnamon");
    expect(input.placeholder).toBe("Brave Work");
    change(input, "");
    await flush();
    expect((await lastSaved()).claudeBrowserNames).toEqual({});
    dispose();
  });

  it("flushes a name edit still inside the debounce window when the page is left", async () => {
    const { root, dispose } = await mountMine();
    vi.useFakeTimers();
    const input = root.querySelector('[data-browser-name="brave/Profile 8"]');
    input.value = "Cinnamon";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(updateSettings).not.toHaveBeenCalled();
    dispose();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings.mock.calls[0][0]({}).claudeBrowserNames).toEqual({ "brave/Profile 8": "Cinnamon" });
    await vi.advanceTimersByTimeAsync(500);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("leaving the page with no pending edit saves nothing", async () => {
    settings = { claudeBrowserMode: "mine" };
    const { dispose } = await mount();
    dispose();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("an unknown app in the settings reads as Chrome", async () => {
    const { root, dispose } = await mountMine({ claudeBrowserMode: "mine", claudeBrowserMineApp: "firefox" }, []);
    expect(root.querySelector("#chatDefaultsBrowserDefault").value).toBe("chrome");
    dispose();
  });

  it("switching to My browser persists the mode and redraws the rows", async () => {
    const { root, dispose } = await mount();
    change(root.querySelector("#chatDefaultsBrowserMode"), "mine");
    await flush();
    await flush();
    expect((await lastSaved()).claudeBrowserMode).toBe("mine");
    expect(root.querySelector("#chatDefaultsBrowserDefault")).not.toBeNull();
    expect(root.querySelector("#chatDefaultsBrowserShow")).toBeNull();
    dispose();
  });

  it("switching back to Claude's own drops the browser rows", async () => {
    const { root, dispose } = await mountMine();
    change(root.querySelector("#chatDefaultsBrowserMode"), "own");
    await flush();
    await flush();
    expect(root.querySelector("#chatDefaultsBrowserDefault")).toBeNull();
    dispose();
  });

  it("a save with the mode select absent keeps the saved mode", async () => {
    settings = { claudeBrowserMode: "mine" };
    const { root, dispose } = await mount();
    root.querySelector("#chatDefaultsBrowserMode").remove();
    const autoAllow = root.querySelector("#chatDefaultsBrowser");
    autoAllow.checked = !autoAllow.checked;
    autoAllow.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    const saved = await updateSettings.mock.results.at(-1).value;
    expect(saved.claudeBrowserMode).toBe("mine");
    dispose();
  });

  it("says None connected when no bridge is up", async () => {
    const { root, dispose } = await mountMine(MINE, [ROWS[1]]);
    expect(root.querySelector("#chatDefaultsBrowserBridge").textContent).toBe("None connected");
    dispose();
  });

  it("Open folder opens the bundled extension folder for Load unpacked", async () => {
    const { root, dispose } = await mountMine();
    root.querySelector("#chatDefaultsBrowserExtFolder").click();
    expect(api.openInExplorer).toHaveBeenCalledWith("C:/app/_up_/browser-extension");
    expect(root.textContent).toContain("brave://extensions");
    dispose();
  });

  it("Open folder is disabled when the daemon cannot find the folder", async () => {
    const { root, dispose } = await mountMine(MINE, [], null);
    expect(root.querySelector("#chatDefaultsBrowserExtFolder").disabled).toBe(true);
    dispose();
  });

  it("has no token field any more", async () => {
    settings = { claudeBrowserMode: "mine" };
    const { root, dispose } = await mount();
    expect(root.querySelector("#chatDefaultsBrowserToken")).toBeNull();
    dispose();
  });
});

describe("Script tool", () => {
  it("is off by default and persists claudeBrowserScriptTool when switched on", async () => {
    const { root, dispose } = await mount();
    const toggle = root.querySelector("#chatDefaultsBrowserScript");
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    const saved = await updateSettings.mock.results.at(-1).value;
    expect(saved.claudeBrowserScriptTool).toBe(true);
    dispose();
  });
});

describe("browser page ownership", () => {
  it("lives only on the browser page, not on Chat defaults", async () => {
    const { renderChatDefaultsView } = await import(
      "../src/views/settings/subviews/chat-defaults/chat-defaults.ts"
    );
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = await renderChatDefaultsView(root);
    expect(root.querySelector("#chatDefaultsBrowser")).toBeNull();
    expect(root.querySelector("#chatDefaultsBrowserMode")).toBeNull();
    dispose();
  });

  it("is titled Claude's browser", async () => {
    const { root, dispose } = await mount();
    expect(root.textContent).toContain("Claude's browser");
    dispose();
  });
});
