// A Plan line's right-click menu (a long-press on the phone): the ticket and the todo the line carries,
// each one a way to it, or that it has neither. The line itself shows no ids. Used by the Plan card and
// its Full history; a trail icon that stands for a chat keeps that chat's own menu (chat-menu-target.ts).

import { CHAT_MENU_ATTR } from "../../../shared/chat/chat-menu-target";
import type { FeatureRow } from "../../../shared/chat/dashboard/features-model";
import { escapeHtml } from "../../../shared/escape-html";
import { openExternalLink } from "../../../shared/external-links";
import { pointAt } from "../../../shared/point-anchor";
import { trackerSvg, TRACKER_NAME } from "../../../shared/tracker-icons";
import { requestTodoOpen } from "../backlog-panel/backlog-open-event";
import { createMoreMenu } from "../more-menu-base";
import "./features-menu.css";

export interface LineMenuOpts {
  /** Where the menu is appended. A modal passes its host: the input lock blurs anything outside it. */
  mount?: HTMLElement;
  /** Runs before a todo opens: its panel sits under a modal. */
  beforeTodo?: () => void;
}

interface Shown extends LineMenuOpts {
  row: FeatureRow;
  /** Gives the focus back to the line, found again if a redraw replaced it under the open menu. */
  refocus(): void;
  /** Opened without a right mouse button (the menu key, a long-press): its first item takes focus. */
  focus: boolean;
}

const GO = `<i class="ph ph-arrow-square-out pf-menu-go"></i>`;

/** One row of the menu. One with nothing to run is still an item that can take focus, so the menu key
 *  and a screen reader read it. */
function entry(el: HTMLElement, icon: string, label: string, run: (() => void) | null): void {
  const node = document.createElement(run ? "button" : "div");
  node.className = run ? "smore-item" : "pf-menu-info";
  node.setAttribute("role", "menuitem");
  node.innerHTML = `${icon}<span>${escapeHtml(label)}</span>${run ? GO : ""}`;
  if (run) {
    (node as HTMLButtonElement).type = "button";
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      run();
    });
  } else {
    node.setAttribute("aria-disabled", "true");
    node.tabIndex = -1;
  }
  el.appendChild(node);
}

let unbind: (() => void) | null = null;

const menu = createMoreMenu<[Shown]>({
  className: "session-more-menu pf-line-menu",
  position: { align: "left" },
  beforeClose: () => {
    unbind?.();
    unbind = null;
  },
  build(el, close, { row, refocus, mount, beforeTodo, focus }) {
    mount?.appendChild(el);
    const leave = (): void => {
      const held = el.contains(document.activeElement);
      close();
      if (held) refocus();
    };
    const go = (run: () => void) => (): void => {
      leave();
      run();
    };
    el.setAttribute("role", "menu");
    el.setAttribute("aria-label", row.title);
    const { ticket, todoId } = row;
    if (ticket) {
      const url = ticket.url;
      entry(el, trackerSvg(ticket.tracker, "pf-tk"), `${TRACKER_NAME[ticket.tracker]} ${ticket.id}`, url ? go(() => openExternalLink(url)) : null);
    }
    if (todoId) {
      entry(el, `<i class="ph ph-check-square-offset"></i>`, `Todo ${todoId}`, go(() => {
        beforeTodo?.();
        requestTodoOpen(todoId);
      }));
    }
    if (!ticket && !todoId) entry(el, `<i class="ph ph-minus-circle"></i>`, "No ticket or todo", null);

    // On the window's capture phase, so Escape shuts the menu alone and never the modal or list under it.
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      leave();
    };
    // A right-click anywhere else leaves this menu behind; the one that opened it is already past.
    const onContext = (e: Event): void => {
      if (!el.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("contextmenu", onContext, true);
    unbind = () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("contextmenu", onContext, true);
    };
    if (focus) el.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  },
});

export function closeLineMenu(): void {
  menu.close();
}

/** The `contextmenu` handler of anything that draws Plan lines (features-html.ts `lineHtml`). */
export function lineContextMenu(e: MouseEvent, rowOf: (key: string) => FeatureRow | undefined, opts: LineMenuOpts = {}): void {
  if (e.defaultPrevented) return;
  const t = e.target as Element;
  const line = t.closest<HTMLElement>(".pf-row[data-feat]");
  if (!line) return;
  const chat = t.closest(`[${CHAT_MENU_ATTR}]`);
  if (chat && line.contains(chat)) return;
  const key = line.dataset.feat ?? "";
  const row = rowOf(key);
  if (!row) return;
  e.preventDefault();
  // The list element outlives a redraw; the line in it may not.
  const list = line.closest<HTMLElement>(".pf-list, .pf-hm-body");
  const refocus = (): void => {
    const now = line.isConnected ? line : list?.querySelector<HTMLElement>(`.pf-row[data-feat="${CSS.escape(key)}"]`);
    now?.focus({ preventScroll: true });
  };
  menu.open(pointAt(e.clientX, e.clientY), { ...opts, row, refocus, focus: e.button !== 2 });
}
