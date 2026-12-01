// Pure formatting/label helpers for the Schedule calendar view, split out of
// schedule.ts (ai_todo 721) so the render and mount modules share one source
// of truth for badges, labels and status text instead of duplicating them.

import { escapeHtml } from "../../shared/escape-html";
import { cwdToProjectName } from "../sessions/sessions-helpers";
import { truncate } from "../sessions/project-dashboard/format";
import type { ScheduledItem, Recurrence } from "../../types/ipc.generated";
import { pad, dayKeyOf, type DotStatus, type Occurrence } from "./schedule-recurrence";
import { state } from "./schedule-state";

export function todayKey(): string {
  return dayKeyOf(new Date());
}

export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const DOW_HEAD = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function recurrenceBadge(rec: Recurrence | null): string {
  if (!rec) return "";
  let label = "";
  switch (rec.rule.type) {
    case "daily": label = "daily"; break;
    case "weekly": label = `weekly ${rec.rule.weekdays.map((w) => WEEKDAY_LABELS[w] ?? "?").join(" ")}`; break;
    case "every_n_days": label = `every ${rec.rule.n}d`; break;
  }
  return label
    ? `<span class="schedule-badge schedule-badge--recurrence"><i class="ph ph-repeat"></i>${escapeHtml(label)}</span>`
    : "";
}

/** Identity of one placement of an item on the calendar, so opening the guard
 * drawer on one day's row never opens it on the item's other projected days. */
export function occurrenceKey(item: ScheduledItem, time: number): string {
  return `${item.id}|${time}`;
}

/** The shield after a guarded item's name: it only fires when the guard lets
 * it, and a click opens `guardDrawer`. A button, not a tooltip, because the
 * command is arbitrary code and a phone never shows tooltips. */
export function guardShield(item: ScheduledItem, key: string, open: boolean): string {
  if (!item.guard) return "";
  return `<button class="schedule-guard-btn${open ? " is-open" : ""}" data-action="guard-toggle" data-id="${escapeHtml(item.id)}" data-key="${escapeHtml(key)}" aria-expanded="${open}" title="Conditional: click to see the guard"><i class="ph${open ? "-fill" : ""} ph-shield-check"></i></button>`;
}

/** Mirrors `AFTER_MEETING_MAX_WAIT_SECS` in daemon/meeting_monitor.rs: past
 * this the daemon stops holding the item and fires it (or ages it out), so the
 * panel stops calling it waiting. */
const MEETING_MAX_WAIT_MS = 3 * 60 * 60 * 1000;

/** True while the daemon may be holding a due item back for a meeting: still
 * Pending, flagged `after_meeting`, due, and inside the max-wait window. The
 * panel cannot see the call itself, so this is "held if a call is on", which
 * is exactly what makes the row read as waiting rather than overdue. */
export function isWaitingForMeeting(item: ScheduledItem, nowMs: number): boolean {
  if (item.status.type !== "pending" || item.after_meeting !== true) return false;
  const due = new Date(item.fire_at).getTime();
  if (isNaN(due)) return false;
  return due <= nowMs && nowMs - due < MEETING_MAX_WAIT_MS;
}

/** The quiet replacement for the "Upcoming" pill on a due item that is waiting
 * for a call to end. */
export function meetingWaitLine(): string {
  return `<span class="schedule-waiting"><i class="ph ph-hourglass-medium"></i>Waiting for the meeting to end</span>`;
}

/** The phone icon after an after-meeting item's name; a click opens
 * `meetingDrawer`. A button for the same reason as `guardShield`. */
export function meetingMarker(item: ScheduledItem, key: string, open: boolean): string {
  if (item.after_meeting !== true) return "";
  return `<button class="schedule-guard-btn schedule-meeting-btn${open ? " is-open" : ""}" data-action="meeting-toggle" data-id="${escapeHtml(item.id)}" data-key="${escapeHtml(key)}" aria-expanded="${open}" title="After meeting: click to see when it fires"><i class="ph${open ? "-fill" : ""} ph-phone-call"></i></button>`;
}

export function meetingDrawer(item: ScheduledItem): string {
  if (item.after_meeting !== true) return "";
  return `<div class="schedule-guard-drawer schedule-meeting-drawer">
    <div class="sgd-rule">If a call is on when this comes due, it waits. It fires 20 seconds after the call ends, or 3 hours after its set time at the latest.</div>
  </div>`;
}

function skipTime(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** What the guard is, what its exit code means, and when it last turned a
 * firing away. */
export function guardDrawer(item: ScheduledItem): string {
  if (!item.guard) return "";
  const last = item.last_skip
    ? `<i class="ph ph-skip-forward"></i>Last skipped ${escapeHtml(skipTime(item.last_skip.at))}: ${escapeHtml(item.last_skip.reason)}`
    : `<i class="ph ph-check-circle"></i>Has not skipped a firing yet`;
  return `<div class="schedule-guard-drawer">
    <div class="sgd-rule">Runs before each firing. Exit code 0 skips that firing; any other result, or no answer in 30 seconds, lets it fire.</div>
    <code class="sgd-cmd">${escapeHtml(item.guard)}</code>
    <div class="sgd-last">${last}</div>
  </div>`;
}

export function kindIconClass(item: ScheduledItem): string {
  if (item.kind.type === "new_chat") return "ph-plus-circle";
  if (item.kind.type === "main_chat") return "ph-chat-circle-dots";
  if (item.kind.type === "jarvis_hygiene") return "ph-broom";
  return "ph-paper-plane-tilt";
}

export function targetLabel(item: ScheduledItem): string {
  if (item.kind.type === "new_chat") {
    return `New chat: ${cwdToProjectName(item.kind.cwd)}`;
  }
  if (item.kind.type === "jarvis_hygiene") {
    return "Jarvis: memory hygiene";
  }
  if (item.kind.type === "main_chat") {
    return `Main chat: ${cwdToProjectName(item.kind.cwd)}`;
  }
  const title = state.titles.get(item.kind.session_id);
  if (title) return title;
  return truncate(item.prompt, 60);
}

/** Resolve the session id (and live/history mode) an item's chat opens as, or
 * null when there's nothing to open yet (an un-fired New chat has no session). */
export function navTarget(item: ScheduledItem): { sessionId: string; mode: string } | null {
  let sessionId: string | null = null;
  if (item.kind.type === "message") sessionId = item.kind.session_id;
  else sessionId = item.last_session_id ?? null; // new_chat / main_chat: set once it fires
  if (!sessionId) return null;
  const mode = state.titles.has(sessionId) ? "live" : "history";
  return { sessionId, mode };
}

export function statusPill(status: DotStatus): string {
  const map: Record<DotStatus, [string, string]> = {
    upcoming: ["pending", "Upcoming"],
    firing: ["firing", "Firing…"],
    sent: ["sent", "Sent"],
    failed: ["failed", "Failed"],
    missed: ["missed", "Missed"],
    skipped: ["skipped", "Skipped"],
    external: ["external", "Task Scheduler"],
    paused: ["paused", "Off"],
  };
  // A projected recurring upcoming keeps the "Upcoming" label; a concrete
  // pending item is also "Upcoming" here (calendar doesn't split the two).
  const [cls, label] = map[status];
  return `<span class="schedule-status-pill schedule-status-pill--${cls}">${label}</span>`;
}

/** The "Off" pill of a switched-off item, naming the day it comes back on by
 * itself when the pause has an end. */
export function pausedPill(item: ScheduledItem): string {
  const until = item.paused_until ? new Date(item.paused_until) : null;
  const label = until && !isNaN(until.getTime())
    ? `Off until ${until.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}`
    : "Off";
  return `<span class="schedule-status-pill schedule-status-pill--paused">${escapeHtml(label)}</span>`;
}

/** On/off switch for a repeating item. Checked means it fires. Switching it
 * off opens `pauseDrawer` instead of pausing at once, so Joe picks how long. */
export function pauseSwitch(item: ScheduledItem, key: string): string {
  if (!item.recurrence || item.status.type !== "pending") return "";
  const on = item.paused !== true;
  return `<label class="switch schedule-switch" data-action="pause-switch" data-id="${escapeHtml(item.id)}" data-key="${escapeHtml(key)}" title="${on ? "Switch off" : "Switch back on"}">
    <input type="checkbox" ${on ? "checked" : ""} aria-label="Repeats ${on ? "on" : "off"}"><span class="slider"></span>
  </label>`;
}

/** How long a switch-off lasts. The date input's minimum is tomorrow: a pause
 * ending today would switch back on before anything was skipped. */
export function pauseDrawer(item: ScheduledItem): string {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const min = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
  const id = escapeHtml(item.id);
  return `<div class="schedule-guard-drawer schedule-pause-drawer">
    <div class="sgd-rule spd-head">Switch off until:<button class="icon-btn spd-cancel" data-action="pause-cancel" data-id="${id}" title="Keep it on"><i class="ph ph-x"></i></button></div>
    <div class="spd-options">
      <button class="btn-secondary" data-action="pause-confirm" data-id="${id}" data-days="0">I switch it back on</button>
      <button class="btn-secondary" data-action="pause-confirm" data-id="${id}" data-days="1">1 day</button>
      <button class="btn-secondary" data-action="pause-confirm" data-id="${id}" data-days="7">1 week</button>
      <span class="spd-date">
        <input type="date" min="${min}" data-pause-until="${id}" aria-label="Switch back on on this day">
        <button class="btn-secondary" data-action="pause-confirm" data-id="${id}">Set</button>
      </span>
    </div>
  </div>`;
}

/** The end of a switch-off as UTC ISO: `days` from now ("0" = until switched
 * back on, `null`), else the picked `yyyy-mm-dd` day's local midnight.
 * `undefined` when nothing usable was picked. */
export function pauseUntil(days: string | undefined, picked: string | undefined, now = new Date()): string | null | undefined {
  if (days !== undefined) {
    const n = Number(days);
    if (!(n > 0)) return null;
    const t = new Date(now);
    t.setDate(t.getDate() + n);
    return t.toISOString();
  }
  if (!picked) return undefined;
  const [y, m, d] = picked.split("-").map(Number);
  const day = new Date(y || 0, (m || 1) - 1, d || 1);
  return isNaN(day.getTime()) || day.getTime() <= now.getTime() ? undefined : day.toISOString();
}

export function datetimeLocalValue(iso: string): string {
  const d = new Date(iso);
  const base = isNaN(d.getTime()) ? new Date() : d;
  return `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}T${pad(base.getHours())}:${pad(base.getMinutes())}`;
}

export function dotClass(occ: Occurrence): string {
  if (occ.status === "paused") return "dot dot--paused";
  if (occ.recurring && (occ.status === "upcoming" || occ.status === "firing")) return "dot dot--recurring";
  return `dot dot--${occ.status}`;
}
