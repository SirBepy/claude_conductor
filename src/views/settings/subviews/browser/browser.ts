import { html, render } from "lit-html";
import { getSettings } from "../../../../shared/state";
import { updateSettings } from "../../../../shared/settings-update";
import { isRemote } from "../../../../shared/transport";
import { attachTooltips } from "../../../../shared/row-tooltip";
import { settingsHeader } from "../../ui";
import {
  browserSectionTemplate,
  browserSettingsPatch,
  loadBrowserState,
  readBrowserChoice,
  readBrowserFields,
  type BrowserChoice,
  type BrowserState,
} from "./browser-section";
import "./browser.css";

// The whole page is desktop-only: the Show button would open a window on the
// PC, and every control persists through updateSettings, which the daemon
// refuses from the phone.
function template(browser: BrowserChoice, state: BrowserState) {
  return html`
    <div class="view view-settings-browser">
      ${settingsHeader("Claude's browser")}
      <div class="view-body">
        ${isRemote() ? "" : browserSectionTemplate(browser, state)}
      </div>
    </div>
  `;
}

export async function renderBrowserView(root: HTMLElement): Promise<() => void> {
  let browser = readBrowserChoice(getSettings());
  let state: BrowserState = { rows: null, extensionDir: null };
  let left = false;

  const draw = () => render(template(browser, state), root);
  draw();
  if (isRemote()) return () => {};
  void loadBrowserState().then((loaded) => {
    if (left) return;
    state = loaded;
    draw();
  });
  // The info icons only show their text once this is wired.
  attachTooltips(document.body, { placement: "above" });

  // Fresh-read + retry: building from the frontend's own settings
  // cache could revert a concurrent daemon-owned write.
  async function persist(): Promise<void> {
    browser = readBrowserFields(root, browser);
    await updateSettings((fresh) => ({ ...fresh, ...browserSettingsPatch(browser) }));
  }

  // The browser rows exist only in My browser mode, so the section is
  // delegated from root and patched after every save (a new name shows in the
  // default picker, the picked app in the setup steps).
  const isName = (el: EventTarget | null) => (el as HTMLElement | null)?.dataset?.["browserName"] !== undefined;
  const onChange = (e: Event) => {
    const id = (e.target as HTMLElement | null)?.id ?? "";
    if (!id.startsWith("chatDefaultsBrowser") && !isName(e.target)) return;
    void persist().then(() => { if (!left) draw(); });
  };
  root.addEventListener("change", onChange);

  // A text field's change event waits for blur, so typing a name and
  // refreshing straight away lost it; save shortly after the last keystroke.
  let typing: ReturnType<typeof setTimeout> | undefined;
  let savePending = false;
  const onInput = (e: Event) => {
    if (!isName(e.target)) return;
    clearTimeout(typing);
    savePending = true;
    typing = setTimeout(() => {
      savePending = false;
      void persist().then(() => { if (!left) draw(); });
    }, 400);
  };
  root.addEventListener("input", onInput);

  return () => {
    left = true;
    clearTimeout(typing);
    // Leaving within the debounce window must not drop the edit; persist reads
    // the field synchronously, so it still sees the DOM at teardown.
    if (savePending) {
      savePending = false;
      void persist();
    }
    root.removeEventListener("change", onChange);
    root.removeEventListener("input", onInput);
  };
}
