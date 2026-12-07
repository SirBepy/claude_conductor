// A Plan line's right-click menu: the line's latest preview, one of Pause and Resume for its
// chats, and the ticket and the todo it carries, or that it has neither. The line
// itself shows no ids. Only what applies is listed. Used by the Plan card and its Full history; a trail
// icon that stands for a chat keeps that chat's own menu (chat-menu-target.ts).

import { CHAT_MENU_ATTR } from "../../../shared/chat/chat-menu-target";
import { PREVIEW_OPEN_EVENT } from "../../../shared/chat/chat-preview-card";
import type { FeatureChat, FeatureRow } from "../../../shared/chat/dashboard/features-model";
import { escapeHtml } from "../../../shared/escape-html";
import { openExternalLink } from "../../../shared/external-links";
import { invoke } from "../../../shared/ipc";
import { pointAt } from "../../../shared/point-anchor";
import { showToast } from "../../../shared/toast";
import { trackerSvg, TRACKER_NAME } from "../../../shared/tracker-icons";
import type { Instance, PreviewMeta } from "../../../types/ipc.generated";
import { backlogSwitch } from "../../../shared/backlog-switch";
import { requestTodoOpen } from "../backlog-panel/backlog-open-event";
import { createMoreMenu } from "../more-menu-base";
import { isMirrored } from "../sessions-helpers";
import "./features-menu.css";

export interface LineMenuOpts {
  /** The family's previews, newest first (preview-tiles.ts). */
  previews(): readonly PreviewMeta[];
  /** A chat's live row, for what can be paused or resumed. The Full history leaves it out: its lines
   *  are finished. */
  instance?(id: string): Instance | undefined;
  /** Where the menu is appended. A modal passes its host: the input lock blurs anything outside it. */
  mount?: HTMLElement;
  /** Runs before a preview or a todo opens: their panels sit under a modal. */
  beforeOpen?: () => void;
}

interface Shown extends LineMenuOpts {
  row: FeatureRow;
  /** Every listed chat as it is now: a redraw under the open menu can change a chat's state, and can
   *  file the line under another key, so what was offered is found again by chat id. */
  current(): readonly FeatureChat[];
  /** Gives the focus back to the line, found again if a redraw replaced it under the open menu. */
  refocus(): void;
  /** Opened without a right mouse button (the menu key, a long-press): its first item takes focus. */
  focus: boolean;
}

const GO = `<i class="ph ph-arrow-square-out pf-menu-go"></i>`;

/** One row of the menu. One with nothing to run is still an item that can take focus, so the menu key
 *  and a screen reader read it. */
function entry(el: HTMLElement, icon: string, label: string, run: (() => void) | null, tail = ""): HTMLElement {
  const node = document.createElement(run ? "button" : "div");
  node.className = run ? "smore-item" : "pf-menu-info";
  node.setAttribute("role", "menuitem");
  node.innerHTML = `${icon}<span>${escapeHtml(label)}</span>${tail}`;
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
  return node;
}

/** The line's unfinished chats, split by Joe's own pause alone: the ones he has not paused and the
 *  ones he has. Whether a chat runs, waits, stopped or is still queued does not enter into it (Joe,
 *  2026-12-03). Left out of both: a chat waiting on a question, since a freeze drops its card, and one
 *  the app froze itself (`auto_frozen`, a usage limit or a long idle), which the app lifts and whose
 *  queued resume a manual freeze would cancel. */
function freezable(chats: readonly FeatureChat[], instance: NonNullable<LineMenuOpts["instance"]>): { pause: string[]; resume: string[] } {
  const pause: string[] = [];
  const resume: string[] = [];
  for (const c of chats) {
    if (c.gone || c.state === "done" || c.state === "asking") continue;
    const inst = instance(c.id);
    if (!inst || isMirrored(inst) || (inst.frozen && inst.auto_frozen)) continue;
    (inst.frozen ? resume : pause).push(c.id);
  }
  return { pause, resume };
}

async function setFrozen(ids: readonly string[], frozen: boolean): Promise<void> {
  const command = frozen ? "freeze_session" : "unfreeze_session";
  const results = await Promise.allSettled(ids.map((sessionId) => invoke<void>(command, { sessionId })));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) showToast(`Could not ${frozen ? "pause" : "resume"} it: ${failed.reason}`);
}

/** What the menu can do to the line, above its ids. */
function actions(el: HTMLElement, shown: Shown, go: (run: () => void) => () => void): void {
  const { row, instance, beforeOpen } = shown;
  const own = new Set(row.chats.map((c) => c.id));
  // Newest first, so the first of the line's own is its latest.
  const preview = shown.previews().find((m) => m.session_id !== null && own.has(m.session_id));
  if (preview) {
    entry(el, `<i class="ph ph-monitor-play"></i>`, "Latest preview", go(() => {
      beforeOpen?.();
      window.dispatchEvent(new CustomEvent(PREVIEW_OPEN_EVENT, { detail: { slug: preview.slug } }));
    })).title = preview.title;
  }
  if (!instance) return;
  const offered = freezable(row.chats, instance);
  // One of the two, never both: Pause until Joe has paused every chat, then Resume.
  const which = offered.pause.length > 0 ? "pause" : "resume";
  const ids = offered[which];
  if (ids.length === 0) return;
  const icon = `<i class="ph ph-${which === "pause" ? "pause" : "play"}-circle"></i>`;
  const count = ids.length > 1 ? `<span class="pf-menu-n">${ids.length} chats</span>` : "";
  entry(el, icon, which === "pause" ? "Pause" : "Resume", go(() => {
    // Asked again at the press: a chat that raised a question since the menu opened keeps its card.
    const still = freezable(shown.current(), instance)[which];
    void setFrozen(ids.filter((id) => still.includes(id)), which === "pause");
  }), count);
}

let unbind: (() => void) | null = null;

const menu = createMoreMenu<[Shown]>({
  className: "session-more-menu pf-line-menu",
  position: { align: "left" },
  beforeClose: () => {
    unbind?.();
    unbind = null;
  },
  build(el, close, shown) {
    const { row, refocus, mount, beforeOpen, focus } = shown;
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
    actions(el, shown, go);
    if (el.childElementCount > 0) {
      const sep = document.createElement("div");
      sep.className = "smore-sep";
      sep.setAttribute("role", "separator");
      el.appendChild(sep);
    }
    const { ticket, todoId } = row;
    if (ticket) {
      const url = ticket.url;
      entry(el, trackerSvg(ticket.tracker, "pf-tk"), `${TRACKER_NAME[ticket.tracker]} ${ticket.id}`, url ? go(() => openExternalLink(url)) : null, url ? GO : "");
    }
    if (todoId) {
      const open = backlogSwitch.shown
        ? go(() => {
          beforeOpen?.();
          requestTodoOpen(todoId);
        })
        : null;
      entry(el, `<i class="ph ph-check-square-offset"></i>`, `Todo ${todoId}`, open, open ? GO : "");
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
export function lineContextMenu(e: MouseEvent, rows: () => readonly FeatureRow[], opts: LineMenuOpts): void {
  if (e.defaultPrevented) return;
  const t = e.target as Element;
  const line = t.closest<HTMLElement>(".pf-row[data-feat]");
  if (!line) return;
  const chat = t.closest(`[${CHAT_MENU_ATTR}]`);
  if (chat && line.contains(chat)) return;
  const key = line.dataset.feat ?? "";
  const row = rows().find((r) => r.key === key);
  if (!row) return;
  e.preventDefault();
  // The list element outlives a redraw; the line in it may not.
  const list = line.closest<HTMLElement>(".pf-list, .pf-hm-body");
  const refocus = (): void => {
    const now = line.isConnected ? line : list?.querySelector<HTMLElement>(`.pf-row[data-feat="${CSS.escape(key)}"]`);
    now?.focus({ preventScroll: true });
  };
  menu.open(pointAt(e.clientX, e.clientY), { ...opts, row, current: () => rows().flatMap((r) => r.chats), refocus, focus: e.button !== 2 });
}
