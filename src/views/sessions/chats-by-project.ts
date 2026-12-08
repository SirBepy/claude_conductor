// "Chats by project": every project that has chats open, with each chat's type icon in its state
// colour. On the desktop it drops from the "N chats" half of the shutdown pill; on the phone it is
// a bottom sheet behind a header button.

import "./chats-by-project.css";
import { CHAT_STATE_ORDER, chatsByProject, SIDEBAR_RENDERED_EVENT, type ListChat, type ListProject } from "./chats-by-project-model";
import { chatKindGlyphHtml } from "./chat-kind-glyph";
import { createMoreMenu } from "./more-menu-base";
import { createSheetShell, type SheetShell } from "./more-sheet/sheet-shell";
import { loadAnimEnabled, reconcileList } from "./sidebar-anim";
import { loadHiddenSessions } from "./sessions-helpers";
import { closeAllMenus, registerMenuCloser } from "./menu-registry";
import { registerOverlayBack } from "../../shared/back-button";
import { hydrateProjectTechIcons } from "../../shared/projects";
import { escapeHtml } from "../../shared/escape-html";
import { state } from "./state";

const SHOWN_PER_PROJECT = 4;
const STATE_WORD = { asking: "asking you", working: "working", waiting: "waiting", idle: "not running" } as const;

function countsHtml(chats: readonly ListChat[]): string {
  return CHAT_STATE_ORDER.map((st) => {
    const n = chats.filter((c) => c.state === st).length;
    return n ? `<span class="cbp-count" data-state="${st}" title="${n} ${STATE_WORD[st]}"><i></i>${n}</span>` : "";
  }).join("");
}

/** "alpha, put away: 1 asking you, 3 working", for a reader that cannot see the dots. */
function projectLabel(p: ListProject): string {
  const counts = CHAT_STATE_ORDER.map((st) => [p.chats.filter((c) => c.state === st).length, STATE_WORD[st]] as const)
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`);
  return `${p.name}${p.putAway ? ", put away" : ""}: ${counts.join(", ")}`;
}

function projectRow(p: ListProject): string {
  const machine = p.machineId ? ` data-proj-face-machine="${escapeHtml(p.machineId)}"` : "";
  const cls = `cbp-row cbp-project${p.mainWorking ? " is-working" : ""}`;
  const away = p.putAway ? `<i class="ph ph-eye-slash cbp-away" title="Put away"></i>` : "";
  return `<li class="${cls}" data-row-key="cbp:p:${escapeHtml(p.key)}">`
    + `<button type="button" class="cbp-btn" data-cbp-open="${escapeHtml(p.openId)}" aria-label="${escapeHtml(projectLabel(p))}">`
    + `<span class="cbp-face"><span class="proj-face" data-proj-face="${escapeHtml(p.cwd)}" data-proj-mono="${escapeHtml(p.name)}"${machine}><i class="ph ph-folder"></i></span></span>`
    + `<span class="cbp-title">${away}<span class="cbp-name">${escapeHtml(p.name)}</span></span>`
    + `<span class="cbp-counts">${countsHtml(p.chats)}</span>`
    + `</button></li>`;
}

function chatRow(c: ListChat): string {
  return `<li class="cbp-row cbp-chat" data-row-key="cbp:c:${escapeHtml(c.id)}" data-state="${c.state}">`
    + `<button type="button" class="cbp-btn" data-cbp-open="${escapeHtml(c.id)}" title="${escapeHtml(`${c.name}: ${c.note}`)}">`
    + `<span class="cbp-ic">${chatKindGlyphHtml(c.id, c.name, c.isSub)}</span>`
    + `<span class="cbp-name">${escapeHtml(c.name)}</span>`
    + `<span class="cbp-sr">${escapeHtml(c.note)}</span>`
    + `</button></li>`;
}

function moreRow(p: ListProject, expanded: boolean): string {
  const text = expanded ? "Show fewer" : `+ ${p.chats.length - SHOWN_PER_PROJECT} more open`;
  return `<li class="cbp-row cbp-more" data-row-key="cbp:m:${escapeHtml(p.key)}">`
    + `<button type="button" class="cbp-btn" data-cbp-more="${escapeHtml(p.key)}" aria-expanded="${expanded}">${text}</button></li>`;
}

/** Brings a kept row up to date piece by piece: a swap would blank the project's loaded icon and
 *  restart the colour change of a chat's ring. */
function patchRow(kept: HTMLLIElement, fresh: HTMLLIElement): boolean {
  const button = kept.querySelector<HTMLButtonElement>("button");
  const next = fresh.querySelector<HTMLButtonElement>("button");
  if (!button || !next) return false;
  for (const attr of next.attributes) {
    if (button.getAttribute(attr.name) !== attr.value) button.setAttribute(attr.name, attr.value);
  }
  if (kept.classList.contains("cbp-more")) {
    button.textContent = next.textContent;
    return true;
  }
  for (const sel of [".cbp-name", ".cbp-sr", ".cbp-counts", ".cbp-title"]) {
    const a = button.querySelector(sel);
    const b = next.querySelector(sel);
    if (a && b && a.innerHTML !== b.innerHTML) a.innerHTML = b.innerHTML;
  }
  const glyph = button.querySelector(".chat-kind-glyph");
  const freshGlyph = next.querySelector(".chat-kind-glyph");
  if (glyph && freshGlyph && glyph.className !== freshGlyph.className) glyph.className = freshGlyph.className;
  return true;
}

/** Draws the list into `container` and keeps it current until the container leaves the page. */
function mountList(container: HTMLElement, close: () => void): void {
  container.insertAdjacentHTML("beforeend",
    `<span class="smore-section-label">Chats by project</span><ul class="cbp-list"></ul><div class="cbp-empty" hidden>No chats are open.</div>`);
  const list = container.querySelector<HTMLElement>(".cbp-list")!;
  const empty = container.querySelector<HTMLElement>(".cbp-empty")!;
  const expanded = new Set<string>();
  // The order the list opened with: a project never jumps under the pointer, a new one joins the end.
  const order: string[] = [];

  const render = (): void => {
    const projects = chatsByProject(state.sessions, loadHiddenSessions());
    for (const p of projects) if (!order.includes(p.key)) order.push(p.key);
    projects.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    const entries = projects.flatMap((p) => {
      const open = expanded.has(p.key);
      const rows = [{ key: `cbp:p:${p.key}`, html: projectRow(p) }];
      for (const c of open ? p.chats : p.chats.slice(0, SHOWN_PER_PROJECT)) rows.push({ key: `cbp:c:${c.id}`, html: chatRow(c) });
      if (p.chats.length > SHOWN_PER_PROJECT) rows.push({ key: `cbp:m:${p.key}`, html: moreRow(p, open) });
      return rows;
    });
    reconcileList(list, entries, loadAnimEnabled(), { softFlip: true, patch: patchRow });
    empty.hidden = projects.length > 0;
    void hydrateProjectTechIcons(list);
  };

  const onRendered = (): void => {
    if (!container.isConnected) document.removeEventListener(SIDEBAR_RENDERED_EVENT, onRendered);
    else render();
  };
  document.addEventListener(SIDEBAR_RENDERED_EVENT, onRendered);

  list.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!button) return;
    const more = button.dataset.cbpMore;
    if (more !== undefined) {
      if (!expanded.delete(more)) expanded.add(more);
      render();
    } else if (button.dataset.cbpOpen) {
      const id = button.dataset.cbpOpen;
      close();
      // Loaded on demand: a static import would pull the whole chat pane in under the shutdown pill.
      void import("./session-controls").then((m) => m.openChatById(id));
    }
  });

  render();
}

/** Leaves a copy behind to fade out, since the menu itself is removed at once. */
function fadeOut(menu: HTMLElement): void {
  if (!menu.animate) return;
  const away = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "0 0" : "0 -6px";
  const ghost = menu.cloneNode(true) as HTMLElement;
  ghost.className = "session-more-menu cbp-leaving";
  ghost.inert = true;
  // The dropped .cbp-popover class carried the width.
  ghost.style.boxSizing = "border-box";
  ghost.style.width = `${menu.offsetWidth}px`;
  document.body.appendChild(ghost);
  ghost.scrollTop = menu.scrollTop;
  ghost.animate([{ opacity: 1, translate: "0 0" }, { opacity: 0, translate: away }], { duration: 150, easing: "ease-in", fill: "forwards" })
    .finished.finally(() => ghost.remove());
}

let anchor: HTMLElement | null = null;

const popover = createMoreMenu<[]>({
  className: "session-more-menu cbp-popover",
  beforeClose: (menu) => {
    anchor?.setAttribute("aria-expanded", "false");
    fadeOut(menu);
  },
  build: (menu, close) => mountList(menu, close),
});

export function toggleChatsByProjectPopover(button: HTMLElement): void {
  if (popover.element()) {
    popover.close();
    return;
  }
  anchor = button;
  popover.open(button);
  button.setAttribute("aria-expanded", "true");
  // The menu sits at the end of the page, far from the button in tab order.
  if (button.matches(":focus-visible")) popover.element()?.querySelector("button")?.focus();
}

export function closeChatsByProjectPopover(): void {
  popover.close();
}

let sheet: { shell: SheetShell; release: () => void } | null = null;

/** Gone at once: the view is leaving, or another menu takes over. */
export function closeChatsByProjectSheet(): void {
  const open = sheet;
  if (!open) return;
  open.release();
  open.shell.destroy();
}
registerMenuCloser(closeChatsByProjectSheet);

export function openChatsByProjectSheet(): void {
  if (sheet) return;
  closeAllMenus();
  (document.activeElement as HTMLElement | null)?.blur?.();
  const release = (): void => {
    unregisterBack();
    document.removeEventListener("keydown", onKey, true);
    if (sheet?.shell === shell) sheet = null;
  };
  const shell = createSheetShell({ label: "Chats by project", onShutting: release, holdsBackdrop: () => false });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    shell.settle(false);
  };
  const unregisterBack = registerOverlayBack(() => { shell.settle(false); return true; });
  document.addEventListener("keydown", onKey, true);
  const body = document.createElement("div");
  body.className = "cbp-sheet";
  shell.panel.appendChild(body);
  mountList(body, () => shell.settle(false));
  sheet = { shell, release };
  shell.panel.focus({ preventScroll: true });
  shell.settle(true);
}
