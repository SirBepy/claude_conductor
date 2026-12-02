// The lists the chat card's two dropdowns open: the line's chats (also what a trail's +N opens), and
// the four views. An anchored popover (shared/chat/anchored-popover.ts), so outside click, Escape and
// viewport clamping are the app's own.

import { escapeHtml } from "../../../shared/escape-html";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import { CHAT_KIND_INFO } from "../../../shared/chat/chat-kinds";
import { openAnchoredPopover, type AnchoredPopoverHandle } from "../../../shared/chat/anchored-popover";
import type { FeatureChat } from "../../../shared/chat/dashboard/features-model";
import { countOf, isWaiting, VIEW_INFO, VIEWS, type CardView, type ChatCardData } from "./chat-card-html";
import { chatNote } from "./features-html";

const esc = escapeHtml;

/** One row per chat of a line, in the trail's order, the shown one marked. */
export function chatRowsHtml(chats: readonly FeatureChat[], selected: string): string {
  return chats.map((c) => {
    const info = CHAT_KIND_INFO[c.kind];
    return `<button type="button" class="pf-pop-row${c.id === selected ? " is-on" : ""}" data-key="${esc(c.id)}"${c.gone ? "" : chatMenuAttr(c.id)}><span class="pf-ti" data-st="${c.state}"><i class="ph ph-${info.icon}"></i></span><span class="pf-pop-n">${esc(c.name)}</span><span class="pf-pop-p" data-st="${c.state}">${esc(chatNote(c))}</span></button>`;
  }).join("");
}

/** The four views. One with nothing in it is dimmed and says so, and still opens. */
export function viewRowsHtml(view: CardView, data: ChatCardData): string {
  return VIEWS.map((v) => {
    const empty = countOf(v, data) === 0;
    const waiting = v === "questions" && isWaiting(data);
    const tail = waiting ? `<span class="pf-pop-p" data-st="asking">waiting</span>` : empty ? `<span class="pf-pop-p">none</span>` : "";
    return `<button type="button" class="pf-pop-row${v === view ? " is-on" : ""}${empty ? " is-dim" : ""}" data-key="${v}"><span class="pf-pop-i"><i class="ph ${VIEW_INFO[v].icon}"></i></span><span class="pf-pop-n">${VIEW_INFO[v].name}</span>${tail}</button>`;
  }).join("");
}

export interface RowsPopupOptions {
  anchor: HTMLElement;
  /** Names the popover; drawn as its heading when `heading`. */
  title: string;
  heading: boolean;
  /** `.pf-pop-row[data-key]` buttons. */
  rows: string;
  /** Focus the selected row (true), the row of this key (a list redrawn under the keyboard), or nothing. */
  focus: boolean | string;
  /** The list replaces an open one that changed under it: skip the enter animation. */
  still: boolean;
  /** Scroll offset the list takes (a replaced one keeps its place), -1 for the top. */
  scroll: number;
  /** A row was chosen; the popover is already closed. */
  pick(key: string): void;
  /** The popover went away (pick, outside click, Escape). */
  onClose(): void;
}

/** A closed list leaves the way it came (features-card.css `.is-out`) and is removed once it has; where
 *  nothing animates (reduced motion) it goes at once. */
function leave(pop: HTMLElement): void {
  if (pop.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  pop.classList.add("is-out");
  pop.setAttribute("inert", "");
  const leaving = pop.getAnimations?.() ?? [];
  if (leaving.length === 0) pop.remove();
  else void Promise.allSettled(leaving.map((a) => a.finished)).then(() => pop.remove());
}

export function openRowsPopup(o: RowsPopupOptions): AnchoredPopoverHandle {
  // A list redrawn in place of an open one takes over at once: the old one does not fade under it.
  if (o.still) for (const gone of document.querySelectorAll(".pf-pop.is-out")) gone.remove();
  const pop = document.createElement("div");
  pop.className = o.still ? "pf-pop is-still" : "pf-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", o.title);
  pop.innerHTML = (o.heading ? `<div class="pf-pop-h">${escapeHtml(o.title)}</div>` : "") + o.rows;
  document.body.appendChild(pop);
  const handle = openAnchoredPopover({ anchor: o.anchor, el: pop, onClose: () => { leave(pop); o.onClose(); } });
  const rows = [...pop.querySelectorAll<HTMLElement>(".pf-pop-row")];
  pop.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".pf-pop-row");
    if (!row) return;
    handle.close();
    o.pick(row.dataset.key ?? "");
  });
  pop.addEventListener("keydown", (e) => {
    // The dashboard sits under the popover: Enter and Space press the row, nothing behind it.
    if (e.key === "Enter" || e.key === " ") e.stopPropagation();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const down = e.key === "ArrowDown";
    rows[at < 0 ? (down ? 0 : rows.length - 1) : (at + (down ? 1 : -1) + rows.length) % rows.length]?.focus();
  });
  handle.reposition();
  // Grows from its button: above it or below it, both lined up on the button's right edge.
  pop.style.transformOrigin = pop.style.bottom ? "bottom right" : "top right";
  if (o.scroll > 0) pop.scrollTop = o.scroll;
  if (o.focus) {
    const want = typeof o.focus === "string" ? rows.find((r) => r.dataset.key === o.focus) : rows.find((r) => r.classList.contains("is-on"));
    (want ?? rows[0])?.focus({ preventScroll: true });
  }
  return handle;
}
