// The cards a sleep/shutdown-when-done run puts in the bottom-right toast stack:
// the reminder in the hour before a nightly run, and the final countdown. Both
// also raise an OS notification, since the window may be minimised.
//
// One card element is patched in place: the state event arrives every second and
// a rebuilt card would replay its entrance each time.

import "./toast.css";
import "./when-done-cards.css";
import { invoke } from "./ipc";
import { showToast } from "./toast";
import { placeToastStack } from "./toast-place";
import { afterPaint } from "./after-paint";
import { localTime } from "./formatters";
import type { ProtocolState } from "../types/ipc.generated";

const COUNTDOWN_SECS = 30;
const POSTPONE_MINS = 30;

type Kind = "reminder" | "count";

export interface CardModel {
  kind: Kind;
  /** A dismissed card stays closed for this key. */
  key: string;
  title: string;
  seconds: number | null;
  line: string;
  /** The reminder's highlighted cutoff line, empty on the countdown. */
  cutoff: string;
  canPostpone: boolean;
}

export function cardModel(s: ProtocolState | null, now = Date.now()): CardModel | null {
  if (!s || !s.action) return null;
  const sleep = s.action === "sleep";
  const rehearsal = s.rehearsal ? "Rehearsal: the PC will stay on. " : "";
  const offBy = s.off_by_unix_ms;
  const atCutoff = s.strict && offBy != null && (s.snoozed_until_unix_ms ?? 0) >= offBy;

  if (s.phase === "countingDown" && s.countdown_remaining_secs != null) {
    const why = s.forced
      ? "It is the off time"
      : s.nightly
        ? "All chats are done and you are away"
        : "All chats are done";
    return {
      kind: "count",
      key: `count:${offBy ?? ""}`,
      title: sleep ? "Sleeping in" : "Shutting down in",
      seconds: s.countdown_remaining_secs,
      line: rehearsal + why,
      cutoff: "",
      canPostpone: !s.forced,
    };
  }

  const start = s.snoozed_until_unix_ms;
  if (s.phase !== "watching" || !s.nightly || start == null || start <= now || offBy == null) return null;
  const off = localTime(new Date(offBy));
  return {
    kind: "reminder",
    key: `reminder:${offBy}`,
    title: `${sleep ? "Sleeping" : "Shutting down"} at ${localTime(new Date(start))}`,
    seconds: null,
    line: `${rehearsal}Waits for busy chats.`,
    cutoff: s.strict
      ? `${sleep ? "Asleep" : "Off"} by ${off}, no matter what`
      : `Gives up at ${off} if chats are still busy`,
    canPostpone: !atCutoff,
  };
}

let card: HTMLElement | null = null;
let current: CardModel | null = null;
const dismissed = new Set<string>();
let notified = "";

function removeCard(): void {
  const gone = card;
  if (!gone) return;
  card = null;
  gone.classList.add("leaving");
  // Removal fallback, longer than toast.css's leave transition.
  setTimeout(() => gone.remove(), 300);
}

function run(command: string, args?: Record<string, unknown>): void {
  void invoke(command, args).catch((err) => {
    console.error(`[when-done] ${command} failed`, err);
    showToast(`That did not work: ${err}`);
  });
}

function build(stack: HTMLElement, kind: Kind): HTMLElement {
  const el = document.createElement("div");
  el.className = `toast wd-card wd-card--${kind}`;
  el.setAttribute("role", "alert");
  el.innerHTML = `
    <div class="wd-card-head">
      <i class="ph ph-power wd-card-icon" aria-hidden="true"></i>
      <span class="wd-card-title"></span>
      <span class="wd-card-secs"></span>
      <button type="button" class="toast-close" aria-label="Dismiss"><i class="ph ph-x" aria-hidden="true"></i></button>
    </div>
    <div class="wd-card-bar"><span></span></div>
    <div class="wd-card-line"></div>
    <div class="wd-card-cutoff"></div>
    <div class="wd-card-actions">
      <button type="button" class="wd-card-btn" data-wd="postpone">Postpone ${POSTPONE_MINS} min</button>
      <button type="button" class="wd-card-btn wd-card-btn--stop" data-wd="cancel"></button>
    </div>`;
  el.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest(".toast-close")) {
      if (current) dismissed.add(current.key);
      removeCard();
    } else if (t.closest('[data-wd="postpone"]')) {
      run("snooze_when_done", { minutes: POSTPONE_MINS });
    } else if (t.closest('[data-wd="cancel"]')) {
      run("cancel_when_done");
    }
  });
  stack.appendChild(el);
  placeToastStack();
  afterPaint(() => el.classList.add("show"));
  return el;
}

function notify(title: string, body: string): void {
  if (typeof Notification === "undefined") return;
  void (async () => {
    if (Notification.permission === "default") await Notification.requestPermission();
    if (Notification.permission !== "granted") return;
    const n = new Notification(title, { body });
    n.onclick = () => window.focus();
  })().catch((err) => console.warn("[when-done] OS notification failed", err));
}

function render(s: ProtocolState): void {
  const m = cardModel(s);
  current = m;
  // Closing one countdown must not hide the next one, which carries its Cancel.
  if (m?.kind !== "count") for (const k of dismissed) if (k.startsWith("count:")) dismissed.delete(k);
  if (!m) {
    notified = "";
    removeCard();
    return;
  }
  if (notified !== m.key) {
    notified = m.key;
    notify(m.kind === "count" ? `${m.title} ${m.seconds}s` : m.title, m.cutoff || m.line);
  }
  const stack = document.getElementById("toastStack");
  if (!stack || dismissed.has(m.key)) {
    removeCard();
    return;
  }
  if (card && !card.classList.contains(`wd-card--${m.kind}`)) removeCard();
  card ??= build(stack, m.kind);
  const set = (sel: string, text: string) => {
    const node = card!.querySelector<HTMLElement>(sel)!;
    if (node.textContent !== text) node.textContent = text;
    node.hidden = !text;
  };
  set(".wd-card-title", m.title);
  set(".wd-card-secs", m.seconds == null ? "" : `${m.seconds}s`);
  set(".wd-card-line", m.line);
  set(".wd-card-cutoff", m.cutoff);
  set('[data-wd="cancel"]', s.nightly ? "Don't shut down" : "Cancel");
  if (s.nightly && s.action === "sleep") set('[data-wd="cancel"]', "Don't sleep");
  card.querySelector<HTMLElement>(".wd-card-bar")!.hidden = m.seconds == null;
  card.querySelector<HTMLElement>(".wd-card-bar > span")!.style.transform =
    `scaleX(${(m.seconds ?? 0) / COUNTDOWN_SECS})`;
  card.querySelector<HTMLButtonElement>('[data-wd="postpone"]')!.disabled = !m.canPostpone;
}

let restoredSaid = false;
let last: ProtocolState | null = null;

/** The one-off messages: a restored run, a finished rehearsal, a dropped run. */
function announce(s: ProtocolState): void {
  if (s.restored && !restoredSaid && s.action) {
    restoredSaid = true;
    showToast(`Restarted: ${s.action} when done is still armed.`, { ttlMs: 10_000 });
  }
  if (s.rehearsal && s.phase === "firing") {
    showToast("Rehearsal done. Nothing was shut down.", { ttlMs: 10_000 });
  }
  if (s.phase === "gaveUp" && last && last.phase !== "gaveUp") {
    showToast(`${s.action === "sleep" ? "Sleep" : "Shutdown"} gave up: ${s.gave_up_reason}`, { ttlMs: 15_000 });
  }
}

export function applyWhenDoneState(s: ProtocolState): void {
  announce(s);
  last = s;
  render(s);
}

/** Wire the cards in the one window that owns app toasts. */
export async function wireWhenDoneCards(ownsToasts: boolean): Promise<void> {
  const events = window.__TAURI__?.event;
  if (!ownsToasts || !events?.listen) return;
  try {
    await events.listen<ProtocolState>("when-done-state", (e) => applyWhenDoneState(e.payload));
    const s = await invoke<ProtocolState>("get_when_done_state");
    if (s) applyWhenDoneState(s);
  } catch (err) {
    console.warn("[when-done] cards not wired", err);
  }
}
