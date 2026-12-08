// Always-visible header pill for an armed sleep/shutdown-when-done run, opening
// a card with the postpone controls. The overflow menu buried this two clicks deep; a nightly arm
// at 02:00 fires while Joe may still be at the PC, so it has to show where he
// is already looking. Desktop only: the phone has no when-done RPCs.

import { isRemote } from "../../shared/transport";
import { createMoreMenu } from "./more-menu-base";
import { closeChatsByProjectPopover, toggleChatsByProjectPopover } from "./chats-by-project";
import {
  cancelWhenDone,
  postponeWhenDoneUntil,
  snoozeWhenDone,
  subscribeWhenDone,
  whenDoneChipModel,
  type WhenDoneChipModel,
} from "./when-done";
import { state } from "./state";
import { localTime } from "../../shared/formatters";
import "../../shared/when-done-cards.css";

const POSTPONE_MINS = 30;
const MINUTE_STEP = 5;

/** "42:10", or "1:02:03" past an hour. */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const rest = `${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
  return h ? `${h}:${rest}` : rest;
}

/** The next time the local clock reads `hour:minute`. */
export function nextClockTime(hour: number, minute: number, now = Date.now()): number {
  const d = new Date(now);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Time left before the run may fire, or null while it only waits on chats. */
function timeLeft(): string | null {
  const s = state.whenDone;
  if (!s) return null;
  if (s.phase === "countingDown" && s.countdown_remaining_secs != null) return `${s.countdown_remaining_secs}s`;
  if (s.phase === "watching" && s.snoozed_until_unix_ms != null) return clockText(s.snoozed_until_unix_ms - Date.now());
  return null;
}

const noun = () => (state.whenDone?.action === "sleep" ? "sleep" : "shutdown");

function fillCard(menu: HTMLElement): void {
  const s = state.whenDone;
  if (!s) return;
  const sleep = s.action === "sleep";
  const left = timeLeft();
  const set = (sel: string, text: string) => {
    const el = menu.querySelector<HTMLElement>(sel)!;
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
  };
  const doing = sleep ? "Sleeping" : "Shutting down";
  set("[data-wd-title]", left ? `${doing} in` : `${sleep ? "Sleep" : "Shutdown"} when chats finish`);
  set("[data-wd-left]", left ?? "");
  const strict = s.strict && s.off_by_unix_ms != null;
  set("[data-wd-cutoff]", strict ? `${sleep ? "Asleep" : "Off"} by ${localTime(new Date(s.off_by_unix_ms!))}, no matter what` : "");
  set(".when-done-popover-cancel", `Don't ${sleep ? "sleep" : "shut down"}${s.nightly ? " tonight" : ""}`);
  const done = s.forced || (strict && (s.snoozed_until_unix_ms ?? 0) >= s.off_by_unix_ms!);
  for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-wd-postpones]")) b.disabled = done;
}

const spin = (part: "h" | "m") => `
  <div class="wd-menu-col">
    <button type="button" data-wd-step="${part}:1" aria-label="${part === "h" ? "Later hour" : "Later minute"}"><i class="ph ph-caret-up"></i></button>
    <span data-wd-${part}></span>
    <button type="button" data-wd-step="${part}:-1" aria-label="${part === "h" ? "Earlier hour" : "Earlier minute"}"><i class="ph ph-caret-down"></i></button>
  </div>`;

const popover = createMoreMenu<[]>({
  className: "session-more-menu when-done-popover",
  build: (menu, close) => {
    menu.innerHTML = `
      <div class="wd-menu-screen" data-wd-main>
        <div class="wd-menu-head">
          <i class="ph ${noun() === "sleep" ? "ph-moon-stars" : "ph-power"}"></i>
          <span data-wd-title></span>
          <button type="button" class="wd-menu-icon" data-wd-min aria-label="Minimize"><i class="ph ph-minus"></i></button>
        </div>
        <div class="wd-menu-left" data-wd-left></div>
        <div class="wd-menu-cutoff" data-wd-cutoff></div>
        <div class="wd-card-actions">
          <button type="button" class="wd-card-btn" data-wd-add data-wd-postpones>+${POSTPONE_MINS} min</button>
          <button type="button" class="wd-card-btn" data-wd-pick data-wd-postpones>Pick time</button>
        </div>
        <button type="button" class="wd-card-btn wd-card-btn--stop when-done-popover-cancel"></button>
      </div>
      <div class="wd-menu-screen" data-wd-picker hidden>
        <div class="wd-menu-head">
          <button type="button" class="wd-menu-icon" data-wd-back aria-label="Back"><i class="ph ph-arrow-left"></i></button>
          <span>Postpone until</span>
        </div>
        <div class="wd-menu-time">${spin("h")}<b>:</b>${spin("m")}</div>
        <button type="button" class="wd-card-btn" data-wd-set>Postpone</button>
      </div>`;
    let hour = 0;
    let minute = 0;
    const find = (sel: string) => menu.querySelector<HTMLElement>(sel)!;
    const showTime = () => {
      find("[data-wd-h]").textContent = String(hour).padStart(2, "0");
      find("[data-wd-m]").textContent = String(minute).padStart(2, "0");
    };
    const screen = (picker: boolean) => {
      find("[data-wd-main]").hidden = picker;
      find("[data-wd-picker]").hidden = !picker;
    };
    menu.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
      if (!t) return;
      const step = t.dataset.wdStep?.split(":");
      if (step) {
        if (step[0] === "h") hour = (hour + Number(step[1]) + 24) % 24;
        else minute = (minute + Number(step[1]) * MINUTE_STEP + 60) % 60;
        showTime();
      } else if (t.hasAttribute("data-wd-pick")) {
        // Starts one postpone past where the run is held now.
        const from = Math.max(Date.now(), state.whenDone?.snoozed_until_unix_ms ?? 0);
        const d = new Date(from + POSTPONE_MINS * 60_000);
        hour = d.getHours();
        minute = Math.floor(d.getMinutes() / MINUTE_STEP) * MINUTE_STEP;
        showTime();
        screen(true);
      } else if (t.hasAttribute("data-wd-back")) {
        screen(false);
      } else if (t.hasAttribute("data-wd-min")) {
        close();
      } else if (t.hasAttribute("data-wd-add")) {
        void snoozeWhenDone(POSTPONE_MINS);
      } else if (t.hasAttribute("data-wd-set")) {
        void postponeWhenDoneUntil(nextClockTime(hour, minute));
        screen(false);
      } else if (t.classList.contains("when-done-popover-cancel")) {
        void cancelWhenDone();
        close();
      }
    });
    fillCard(menu);
  },
});

/** While it waits on chats the pill has two halves: the run (postpone card) and "N chats" (the
 *  list of chats by project). */
const splits = (m: WhenDoneChipModel): boolean => m.kind === "watch" && (state.whenDone?.waiting_on.length ?? 0) > 0;

function chipHtml(m: WhenDoneChipModel): string {
  const icon = state.whenDone?.action === "sleep" ? "ph-moon-stars" : "ph-power";
  // Firing is past the point of postponing, so it gets no click target.
  if (m.kind === "firing") return `<span class="when-done-hchip-main"><i class="ph ${icon}"></i><span class="when-done-hchip-text"></span></span>`;
  const run = `<button class="when-done-hchip-main" data-when-done-chip><i class="ph ${icon}"></i><span class="when-done-hchip-text"></span></button>`;
  if (!splits(m)) return run;
  return `${run}<span class="when-done-hchip-sep"> · </span>`
    + `<button class="when-done-hchip-count" data-when-done-count title="Chats by project" aria-haspopup="true" aria-expanded="false"><span class="when-done-hchip-n"></span><i class="ph ph-caret-down"></i></button>`;
}

/** Keep `host` showing the chip for the current state. The DOM is rebuilt only
 *  when the chip's kind or action changes (the icon is baked into the markup),
 *  so the card's anchor survives the 1s ticks. */
function render(host: HTMLElement): void {
  const m = whenDoneChipModel(state.whenDone);
  if (!m) {
    host.hidden = true;
    host.innerHTML = "";
    delete host.dataset.kind;
    delete host.dataset.key;
    popover.close();
    closeChatsByProjectPopover();
    return;
  }
  const split = splits(m);
  const key = `${m.kind}:${state.whenDone?.action}:${split}`;
  if (host.dataset.key !== key) {
    // The list hangs from the "N chats" button, which this rebuild replaces or removes.
    closeChatsByProjectPopover();
    host.innerHTML = chipHtml(m);
    host.dataset.key = key;
    host.dataset.kind = m.kind;
    host.toggleAttribute("data-split", split);
  }
  host.hidden = false;
  const left = timeLeft();
  const [run, count] = split ? m.text.split(" · ") : [m.text];
  const text = host.querySelector<HTMLElement>(".when-done-hchip-text");
  if (text) text.textContent = left ? `${left} until ${noun()}` : run!;
  const n = host.querySelector<HTMLElement>(".when-done-hchip-n");
  if (n && n.textContent !== count) n.textContent = count!;
  const card = popover.element();
  // Too late to postpone once firing.
  if (m.kind === "firing") popover.close();
  else if (card) fillCard(card);
}

/** Mount the chip into `#when-done-chip-host` under `root`. Returns a dispose fn. */
export function mountWhenDoneChip(root: HTMLElement): () => void {
  const host = root.querySelector<HTMLElement>("#when-done-chip-host");
  if (!host || isRemote()) return () => {};

  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const main = t.closest<HTMLElement>("[data-when-done-chip]");
    const count = t.closest<HTMLElement>("[data-when-done-count]");
    if (main) {
      e.stopPropagation();
      popover.toggle(main);
    } else if (count) {
      e.stopPropagation();
      toggleChatsByProjectPopover(count);
    }
  };
  host.addEventListener("click", onClick);
  const unsub = subscribeWhenDone(() => render(host));
  render(host);

  return () => {
    host.removeEventListener("click", onClick);
    unsub();
    popover.close();
    closeChatsByProjectPopover();
  };
}
