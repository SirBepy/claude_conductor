// "Claude's browser" section: the switch that gives chats the browser_* tools,
// the opt-in script tool, the browser a chat starts on (Claude's own Chrome, or
// one of Joe's own driven through the Claude Conductor Browser Bridge extension;
// a chat can switch itself with browser_target), Joe's names for his browser
// profiles and which one is the default. A project's own choice is set on the
// project (project-config/rows.ts).
import { html, type TemplateResult } from "lit-html";
import { repeat } from "lit-html/directives/repeat.js";
import { api } from "../../../../shared/api";
import { BROWSER_APP_LABEL, browserOptions, type BrowserRow } from "../../../../shared/browsers";
import { toggleRow } from "../../ui";

export const BROWSER_SETTING_KEY = "claudeBrowserEnabled";
export const BROWSER_SCRIPT_KEY = "claudeBrowserScriptTool";
export const BROWSER_MODE_KEY = "claudeBrowserMode";
export const BROWSER_APP_KEY = "claudeBrowserMineApp";
export const BROWSER_PROFILE_KEY = "claudeBrowserMineProfile";
export const BROWSER_NAMES_KEY = "claudeBrowserNames";

export type BrowserMode = "own" | "mine";
export type BrowserApp = "chrome" | "edge" | "brave";

export interface BrowserChoice {
  enabled: boolean;
  script: boolean;
  mode: BrowserMode;
  app: BrowserApp;
  /** Profile folder name ("Default", "Profile 1"); blank takes whichever profile connected last. */
  profile: string;
  /** Joe's names for his browser profiles, by browser id. */
  names: Record<string, string>;
}

export function readBrowserChoice(settings: Record<string, unknown>): BrowserChoice {
  const app = settings[BROWSER_APP_KEY];
  const profile = settings[BROWSER_PROFILE_KEY];
  const names = settings[BROWSER_NAMES_KEY];
  return {
    enabled: settings[BROWSER_SETTING_KEY] === true,
    script: settings[BROWSER_SCRIPT_KEY] === true,
    mode: settings[BROWSER_MODE_KEY] === "mine" ? "mine" : "own",
    app: app === "edge" || app === "brave" ? app : "chrome",
    profile: typeof profile === "string" ? profile : "",
    names: names && typeof names === "object" ? { ...(names as Record<string, string>) } : {},
  };
}

/** Reads the section's live controls, keeping `prev` for any control the
 *  current mode does not render (the browser rows exist only in My browser). */
export function readBrowserFields(root: HTMLElement, prev: BrowserChoice): BrowserChoice {
  const mode = root.querySelector<HTMLSelectElement>("#chatDefaultsBrowserMode")?.value;
  const [app, profile = ""] = root.querySelector<HTMLSelectElement>("#chatDefaultsBrowserDefault")?.value.split("/", 2) ?? [];
  const names = { ...prev.names };
  for (const input of root.querySelectorAll<HTMLInputElement>("[data-browser-name]")) {
    const id = input.dataset["browserName"]!;
    // As typed: a trimmed value would be written back into the field under the cursor.
    const name = input.value;
    if (name) names[id] = name;
    else delete names[id];
  }
  return {
    enabled: root.querySelector<HTMLInputElement>("#chatDefaultsBrowser")?.checked ?? prev.enabled,
    script: root.querySelector<HTMLInputElement>("#chatDefaultsBrowserScript")?.checked ?? prev.script,
    mode: mode === undefined ? prev.mode : mode === "mine" ? "mine" : "own",
    app: app === "edge" || app === "brave" || app === "chrome" ? app : prev.app,
    profile: app ? profile : prev.profile,
    names,
  };
}

export function browserSettingsPatch(choice: BrowserChoice): Record<string, unknown> {
  return {
    [BROWSER_SETTING_KEY]: choice.enabled,
    [BROWSER_SCRIPT_KEY]: choice.script,
    [BROWSER_MODE_KEY]: choice.mode,
    [BROWSER_APP_KEY]: choice.app,
    [BROWSER_PROFILE_KEY]: choice.profile,
    [BROWSER_NAMES_KEY]: Object.fromEntries(
      Object.entries(choice.names).map(([id, name]) => [id, name.trim()]).filter(([, name]) => name),
    ),
  };
}

const EXTENSIONS_PAGE: Record<BrowserApp, string> = {
  chrome: "chrome://extensions",
  edge: "edge://extensions",
  brave: "brave://extensions",
};

/** What the daemon said about this PC's browsers; `rows` null until it answers. */
export interface BrowserState {
  rows: BrowserRow[] | null;
  extensionDir: string | null;
}

function defaultId(choice: BrowserChoice): string {
  return choice.profile ? `${choice.app}/${choice.profile}` : choice.app;
}

/** A row under the name typed here, which the daemon has not been asked again about. */
function renamed(choice: BrowserChoice, row: BrowserRow): BrowserRow {
  return { ...row, name: choice.names[row.id]?.trim() || row.browserName };
}

function browserList(choice: BrowserChoice, rows: BrowserRow[]): TemplateResult {
  // With no profile found yet the three browsers are still pickable, so a first setup can start.
  const options = rows.length
    ? browserOptions(rows.map((r) => renamed(choice, r)), defaultId(choice))
    : Object.entries(BROWSER_APP_LABEL).map(([id, label]) => ({ id, label }));
  if (!options.some((o) => o.id === defaultId(choice))) options.push({ id: defaultId(choice), label: defaultId(choice) });
  return html`
    ${rows.length
      ? html`<div class="cd-browsers">
          <div class="cd-steps-title">My browsers</div>
          ${repeat(rows, (r) => r.id, (r) => html`
            <label class="cd-browser ${r.connected ? "is-connected" : ""}">
              <span class="cd-browser-dot" aria-hidden="true"></span>
              <span class="cd-browser-text">
                <input
                  type="text"
                  class="cd-name-input"
                  data-browser-name=${r.id}
                  .value=${choice.names[r.id] ?? ""}
                  placeholder=${r.browserName}
                  aria-label="Name for ${r.browserName}"
                  spellcheck="false"
                >
                <span class="cd-browser-sub">${r.connected ? "Connected" : "Not connected"} · ${r.browserName}</span>
              </span>
              <i class="ph ph-pencil-simple cd-browser-edit" aria-hidden="true"></i>
            </label>
          `)}
        </div>`
      : ""}
    <div class="kit-row">
      <span class="kit-row-label">Default browser</span>
      <select id="chatDefaultsBrowserDefault" class="kit-select" .value=${defaultId(choice)}>
        ${options.map((o) => html`<option value=${o.id} ?selected=${o.id === defaultId(choice)}>${o.label}</option>`)}
      </select>
    </div>
  `;
}

function minePart(choice: BrowserChoice, state: BrowserState): TemplateResult {
  const dir = state.extensionDir;
  return html`
    ${browserList(choice, state.rows ?? [])}
    <div class="kit-row">
      <span class="kit-row-label">Bridge extension</span>
      <span class="cd-bridge-status" id="chatDefaultsBrowserBridge">${state.rows === null
        ? "Checking..."
        : `${state.rows.filter((r) => r.connected).length || "None"} connected`}</span>
      <button
        type="button"
        class="btn-secondary"
        id="chatDefaultsBrowserExtFolder"
        ?disabled=${state.rows !== null && !dir}
        @click=${() => { if (dir) void api.openInExplorer(dir); }}
      >Open folder</button>
    </div>
    <div class="cd-steps">
      <div class="cd-steps-title">Add a browser profile (once each)</div>
      <ol>
        <li>In that profile, open <code>${EXTENSIONS_PAGE[choice.app]}</code> and turn on <b>Developer mode</b>.</li>
        <li>Click <b>Load unpacked</b>, then pick the folder that <b>Open folder</b> above opens.</li>
        <li>The profile appears under <b>My browsers</b>. Name it there.</li>
      </ol>
      <p>Each chat works in its own minimized window. A project can use another browser than the default: pick it in the project's settings.</p>
    </div>
  `;
}

function ownPart(): TemplateResult {
  return html`
    <p class="cd-hint">Its window opens the first time a chat needs it. Sign in to Claude's accounts there, finish any check a chat says it is stuck on, and minimize it when it is in the way.</p>
  `;
}

export function browserSectionTemplate(choice: BrowserChoice, state: BrowserState): TemplateResult {
  return html`
    <div class="kit-section">
      <div class="kit-section-title">Claude's browser</div>
      ${toggleRow({
        label: "Let chats use a browser",
        inputId: "chatDefaultsBrowser",
        checked: choice.enabled,
        tooltip: "New chats get the browser tools; an open chat gets them after a respawn. Claude's own browser is a separate Chrome profile for accounts made for Claude, never yours. My browser drives one of yours through the Claude Conductor Browser Bridge extension. Tell any chat \"use my browser\" or \"use your own\" to switch just that chat.",
      })}
      ${toggleRow({
        label: "Script tool",
        inputId: "chatDefaultsBrowserScript",
        checked: choice.script,
        tooltip: "Lets a chat write one short program that does a whole task in the browser (open pages, click, read, repeat) instead of one tool call per click. Faster and cheaper for long jobs. Risk: that program runs on this PC with access to your files, not inside the web page, so keep it off unless you trust the chat with that.",
      })}
      <div class="kit-row">
        <span class="kit-row-label">Chats start on</span>
        <select id="chatDefaultsBrowserMode" class="kit-select">
          <option value="own" ?selected=${choice.mode === "own"}>Claude's own</option>
          <option value="mine" ?selected=${choice.mode === "mine"}>My browser</option>
        </select>
      </div>
      ${choice.mode === "mine" ? html`<div class="cd-mine">${minePart(choice, state)}</div>` : ownPart()}
    </div>
  `;
}

/** Asks the daemon about this PC's browsers. */
export async function loadBrowserState(): Promise<BrowserState> {
  try {
    const status = await api.browserStatus();
    return { rows: status.browsers ?? [], extensionDir: status.extensionDir ?? null };
  } catch {
    return { rows: [], extensionDir: null };
  }
}
