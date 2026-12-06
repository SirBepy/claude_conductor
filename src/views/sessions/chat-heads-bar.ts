// The phone's bar along the foot of the screen: while the chat heads are open, their
// buttons stand here, thumb-sized, instead of as small circles under the stack. One
// node, patched in place and kept while it slides away.

import "./chat-heads-bar.css";

export interface HeadsBarState {
  open: boolean;
  /** How many chats are hidden; the button is dimmed while there are none. */
  hidden: number;
  /** The hidden chats stand in the stack's place, and their button leads back. */
  showingHidden: boolean;
  /** Null without the Android app's recorder. */
  voice: { recording: boolean } | null;
  newChatLabel: string;
}

const button = (key: string, icon: string): string =>
  `<button type="button" class="heads-bar-btn is-${key}" data-bar="${key}"><i class="ph ph-${icon}"></i></button>`;

function create(): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "heads-bar";
  bar.inert = true;
  bar.innerHTML = button("hidden", "eye-slash") + button("new", "plus") + button("voice", "microphone") + button("menu", "list");
  bar.querySelector<HTMLElement>(".is-new")!.dataset.headsNew = "1";
  bar.querySelector<HTMLElement>(".is-voice")!.dataset.headsVoice = "1";
  const menu = bar.querySelector<HTMLElement>(".is-menu")!;
  menu.dataset.headsMenu = "1";
  menu.setAttribute("aria-label", "Menu");
  bar.querySelector(".is-hidden")!.insertAdjacentHTML("beforeend", `<span class="heads-bar-count"></span>`);
  return bar;
}

function paint(bar: HTMLElement, s: HeadsBarState): void {
  const el = (key: string): HTMLButtonElement => bar.querySelector<HTMLButtonElement>(`[data-bar="${key}"]`)!;

  const eye = el("hidden");
  // Always there so the buttons never shift; dim while there is nothing to open.
  eye.disabled = s.hidden === 0 && !s.showingHidden;
  eye.classList.toggle("is-on", s.showingHidden);
  delete eye.dataset.headsBack;
  delete eye.dataset.headsHidden;
  eye.dataset[s.showingHidden ? "headsBack" : "headsHidden"] = "1";
  eye.setAttribute("aria-label", s.showingHidden ? "Back to your chats" : s.hidden === 0 ? "No hidden chats" : `Hidden chats (${s.hidden})`);
  const count = eye.querySelector(".heads-bar-count")!;
  const text = String(s.hidden);
  if (count.textContent !== text) count.textContent = text;

  const plus = el("new");
  plus.setAttribute("aria-label", s.newChatLabel);
  // The + head's id (chat-heads.ts), only while this is the + on screen.
  if (s.open) plus.id = "sessionsFab";
  else plus.removeAttribute("id");

  const mic = el("voice");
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
