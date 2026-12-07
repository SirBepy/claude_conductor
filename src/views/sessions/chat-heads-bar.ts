// The phone's navigation bar along the foot of the screen: Chats, the voice recorder
// (the Android app only), Dashboard, Jarvis and Settings, thumb-sized, shown while the
// chat heads are open. Hidden chats and New chat are not here: they stand under the
// stack at the top left (chat-heads.ts). One node, patched in place and kept while it
// slides away.

import "./chat-heads-bar.css";

export interface HeadsBarState {
  open: boolean;
  /** Null without the Android app's recorder. */
  voice: { recording: boolean } | null;
}

/** `go` is the side menu item a button presses, so a place is opened by the one code path
 *  the menu already has (main.ts), never a second copy of it. */
const BUTTONS = [
  { key: "chats", icon: "chats-circle", label: "Chats", attr: `data-heads-chats="1"` },
  { key: "voice", icon: "microphone", label: "Record a voice note", attr: `data-heads-voice="1"` },
  { key: "dash", icon: "squares-four", label: "Dashboard", attr: `data-heads-go="sm-home"` },
  { key: "jarvis", icon: "user-sound", label: "Jarvis", attr: `data-heads-go="sm-jarvis"` },
  { key: "settings", icon: "gear", label: "Settings", attr: `data-heads-go="sm-settings"` },
];

function create(): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "heads-bar";
  bar.inert = true;
  bar.innerHTML = BUTTONS.map((b) =>
    `<button type="button" class="heads-bar-btn is-${b.key}" data-bar="${b.key}" ${b.attr} aria-label="${b.label}"><i class="ph ph-${b.icon}"></i></button>`,
  ).join("");
  // The page this bar belongs to: the heads stack is the Chats page.
  const chats = bar.querySelector<HTMLElement>(".is-chats")!;
  chats.classList.add("is-on");
  chats.setAttribute("aria-current", "page");
  return bar;
}

function paint(bar: HTMLElement, s: HeadsBarState): void {
  const mic = bar.querySelector<HTMLButtonElement>('[data-bar="voice"]')!;
  mic.hidden = !s.voice;
  const live = !!s.voice?.recording;
  mic.classList.toggle("is-recording", live);
  mic.querySelector("i")!.className = live ? "ph-fill ph-microphone" : "ph ph-microphone";
  mic.setAttribute("aria-label", live ? "Voice note recording, open the recorder" : "Record a voice note");
}

/** Brings the bar beside `listEl` to `state`; null where there is no bar (a desktop,
 *  or nothing to stack yet). */
export function renderHeadsBar(listEl: HTMLElement, state: HeadsBarState | null): void {
  const nav = listEl.parentElement;
  if (!nav) return;
  let bar = nav.querySelector<HTMLElement>(":scope > .heads-bar");
  if (!state) { bar?.remove(); return; }
  if (!bar) {
    bar = create();
    nav.appendChild(bar);
    // A style read, so a bar born open still slides in from below.
    void bar.offsetHeight;
  }
  paint(bar, state);
  bar.classList.toggle("is-open", state.open);
  bar.inert = !state.open;
}
