// The merged Plan card's lines as markup (features-card.ts owns the DOM around it). Pure: strings in,
// strings out, so a spec reads the same HTML the card draws. A Doing | Done switch, then one line per
// feature: the title, a trail of one kind icon per chat coloured by the chat-state tokens, and a short
// age behind a divider. A line's ticket and todo ids live in its right-click menu (features-menu.ts).

import { escapeHtml } from "../../../shared/escape-html";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import { CHAT_KIND_INFO } from "../../../shared/chat/chat-kinds";
import { shortDateTime } from "../../../shared/formatters";
import { foldTrail, mostUrgent, shortAge, trailSlots, type ChatState, type FeatureChat, type FeatureRow, type FeaturesState } from "../../../shared/chat/dashboard/features-model";

const esc = escapeHtml;

/** Done lines the card lists before "Full history". */
export const DONE_SHOWN = 20;

export type PlanTab = "doing" | "done";

export interface FeaturesHtmlCtx {
  /** Key of the opened line, or null. */
  open: string | null;
  /** Icon slots a trail has at the card's width (`trailSlots`); unset reads as the widest. */
  slots?: number;
  /** The chat a line shows: Joe's pick, else the one that needs him or works. */
  selOf(row: FeatureRow): FeatureChat;
}

/** How the Doing button looks and says that it has no lines: a dashed circle, dimmed while Done is
 *  shown (features-card.css `.is-empty`). */
export const doingMark = (empty: boolean): { icon: string; tip: string } =>
  empty ? { icon: "ph ph-circle-dashed", tip: "Nothing queued or in progress" } : { icon: "ph ph-circle-half", tip: "" };

/** The card's header: which lines are listed. `dot` marks Doing while Done is shown and work runs,
 *  `empty` says Doing has no lines. The dot's element is always there, so features-card.ts can fade
 *  it by a class. */
export function switchHtml(tab: PlanTab, dot: boolean, empty = false): string {
  const one = (id: PlanTab, icon: string, word: string, extra = "", attrs = "", cls = ""): string =>
    `<button type="button" class="pf-tab${cls}" data-act="pf-tab" data-tab="${id}" aria-pressed="${tab === id}"${attrs}><i class="${icon}"></i><span>${word}</span>${extra}</button>`;
  const mark = doingMark(empty);
  return `<span class="pf-tabs" role="group" aria-label="Lines shown">`
    + one("doing", mark.icon, "Doing", `<span class="pf-tdot${dot ? " is-on" : ""}" title="Work is running"></span>`, mark.tip ? ` title="${mark.tip}"` : "", empty ? " is-empty" : "")
    + one("done", "ph-fill ph-check-circle", "Done")
    + `</span>`;
}

const STEP_ICON: Record<string, string> = { done: "ph-check-circle", active: "ph-circle-notch", pending: "ph-circle", skipped: "ph-minus-circle" };

/** A chat's steps, read only: the cursor and the text stay as they are on hover. A finished chat's
 *  step that was never ticked off reads as left open. */
export function stepListHtml(steps: readonly { text: string; status: string }[], finished: boolean): string {
  return `<div class="cdash-steps pf-steps">${steps.map((st) => {
    const left = finished && (st.status === "pending" || st.status === "active");
    const status = left ? "left" : st.status;
    const icon = left ? "ph-circle-dashed" : (STEP_ICON[st.status] ?? "ph-circle");
    return `<div class="cdash-step cdash-step--${esc(status)}"><i class="ph ${icon}"></i><span class="cdash-step-b"><span class="cdash-step-l">${esc(st.text)}</span></span></div>`;
  }).join("")}</div>`;
}

/** A time column that holds a mark instead of an age. */
const markHtml = (icon: string, word: string): string =>
  `<span class="pf-when" data-tip="${word}" aria-label="${word}"><i class="ph ph-${icon} pf-nodate"></i></span>`;

/** The time column: how long ago the feature started, or finished for a Done line (the text is
 *  filled by `fillShortAgo`), the full date on hover. A line Joe paused shows that instead, and a
 *  Queued line has no column: its start says nothing about its wait. */
export function whenHtml(row: FeatureRow, verb?: string): string {
  if (row.inQueue) return "";
  if (row.paused) return markHtml("pause", "Paused");
  const at = row.doneAt ?? row.startedAt;
  if (at === null) return markHtml("minus", "No date");
  return `<span class="pf-when" data-tip="${verb ?? (row.doneAt !== null ? "Finished" : "Started")} ${esc(shortDateTime(at))}"><span class="pf-ago" data-ms="${at}"></span></span>`;
}

/** Writes the age into every line's time column under `root`. */
export function fillShortAgo(root: ParentNode, now = Date.now()): void {
  for (const el of root.querySelectorAll<HTMLElement>(".pf-ago[data-ms]")) {
    const text = shortAge(Number(el.dataset.ms), now);
    if (el.textContent !== text) el.textContent = text;
  }
}

/** What a chat has to say for itself in a list: "5/8" while it lives, its verdict once only the
 *  history knows it. */
export const chatNote = (c: FeatureChat): string => c.item.progress || (c.state === "done" ? "Finished" : "");

function iconHtml(row: FeatureRow, c: FeatureChat, ctx: FeaturesHtmlCtx): string {
  const on = ctx.open === row.key && ctx.selOf(row).id === c.id;
  const info = CHAT_KIND_INFO[c.kind];
  const note = chatNote(c);
  return `<button type="button" class="pf-ti${on ? " is-sel" : ""}" data-st="${c.state}" data-act="pf-chat" data-feat="${esc(row.key)}" data-chat="${esc(c.id)}"${c.gone ? ` title="${esc(c.name)}"` : chatMenuAttr(c.id)} aria-pressed="${on}" aria-label="${esc(info.label)}: ${esc(c.name)}${note ? `, ${esc(note)}` : ""}"><i class="ph ph-${info.icon}"></i></button>`;
}

const STATE_WORD: Record<ChatState, string> = { asking: "asking", working: "working", queued: "queued", idle: "idle", done: "finished" };

/** "1 working, 3 finished": the states inside a +N, in the trail's order. */
function summary(chats: readonly FeatureChat[]): string {
  const n = new Map<string, number>();
  for (const c of chats) n.set(STATE_WORD[c.state], (n.get(STATE_WORD[c.state]) ?? 0) + 1);
  return [...n].map(([w, k]) => `${k} ${w}`).join(", ");
}

/** The +N a trail starts with: the chats that do not fit, coloured by the most urgent one inside. It
 *  opens the line's chat dropdown. */
function foldHtml(row: FeatureRow, ctx: FeaturesHtmlCtx, list: readonly FeatureChat[]): string {
  const sel = ctx.open === row.key && list.some((c) => c.id === ctx.selOf(row).id);
  const tip = summary(list);
  return `<button type="button" class="pf-fold${sel ? " is-sel" : ""}" data-st="${mostUrgent(list)}" data-act="pf-fold" data-feat="${esc(row.key)}" data-tip="${esc(tip)}" aria-haspopup="dialog" aria-label="${list.length} more chats: ${esc(tip)}">+${list.length}</button>`;
}

/** One icon per chat, in the line's order; the ones that do not fit the card's width fold into a +N
 *  at the start (`foldTrail`). The same trail opened or shut, so nothing moves when a line opens. */
export function trailHtml(row: FeatureRow, ctx: FeaturesHtmlCtx): string {
  const f = foldTrail(row.chats, ctx.slots ?? trailSlots(0));
  return `<span class="pf-trail">${f.rest.length > 0 ? foldHtml(row, ctx, f.rest) : ""}${f.shown.map((c) => iconHtml(row, c, ctx)).join("")}</span>`;
}

/** One line: the title, the trail, the time. The caller names the click (`act`) and what the trail
 *  holds. */
export function lineHtml(row: FeatureRow, o: { act: string; open: boolean; trail: string; verb?: string }): string {
  return `<div class="pf-row" role="button" tabindex="0" aria-expanded="${o.open}" data-act="${o.act}" data-feat="${esc(row.key)}">`
    + `<span class="pf-rmain"><span class="pf-title" title="${esc(row.title)}">${esc(row.title)}</span></span>${o.trail}${whenHtml(row, o.verb)}</div>`;
}

export function featureHtml(row: FeatureRow, ctx: FeaturesHtmlCtx): string {
  const open = ctx.open === row.key;
  return `<div class="pf-feat${open ? " is-open" : ""}" data-feat="${esc(row.key)}">${lineHtml(row, { act: "pf-feat", open, trail: trailHtml(row, ctx) })}</div>`;
}

const noneHtml = (text: string): string => `<div class="pf-none">${text}</div>`;

const HISTORY_HTML = `<button type="button" class="pf-hist" data-act="pf-history" aria-haspopup="dialog"><i class="ph ph-clock-counter-clockwise"></i><span>Full history</span><i class="ph ph-arrow-square-out pf-hist-go"></i></button>`;

/** The Queued section under the running lines. Drawn folded: features-card.ts marks it open on the
 *  nodes, and features-waits.ts fills `.pf-qnext` while a pointed-at line has lines behind it. */
function queueHtml(rows: readonly FeatureRow[], ctx: FeaturesHtmlCtx): string {
  return `<div class="pf-queue"><button type="button" class="pf-qhd" data-act="pf-queue" aria-expanded="false">`
    + `<i class="ph ph-hourglass"></i><span>Queued</span><span class="pf-qn">${rows.length}</span><span class="pf-qnext"></span><i class="ph ph-caret-right pf-qcar"></i></button>`
    + `<div class="pf-qwrap" inert><div class="pf-qin">${rows.map((r) => featureHtml(r, ctx)).join("")}</div></div></div>`;
}

/** The lines under the switch: Doing (its running lines, then Queued), or the latest Done lines. The
 *  way into every day is drawn only while there is a line the list does not show. */
export function listHtml(tab: PlanTab, state: FeaturesState, ctx: FeaturesHtmlCtx): string {
  if (tab === "doing") {
    const queued = state.rows.filter((r) => r.inQueue);
    if (state.rows.length === 0) return noneHtml("No chats in progress.");
    return state.rows.filter((r) => !r.inQueue).map((r) => featureHtml(r, ctx)).join("") + (queued.length > 0 ? queueHtml(queued, ctx) : "");
  }
  const done = state.done ?? [];
  const history = done.length > DONE_SHOWN || state.olderDone ? HISTORY_HTML : "";
  if (done.length === 0) return history || noneHtml("Nothing finished yet.");
  return `<div class="pf-dl">${done.slice(0, DONE_SHOWN).map((r) => featureHtml(r, ctx)).join("")}</div>${history}`;
}
