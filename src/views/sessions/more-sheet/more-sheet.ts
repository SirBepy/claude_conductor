// The phone's bottom sheet, opened by ⋮ or a swipe up from the message box: the
// chat's chips, its rows with a second "More" page, and the panels as tiles.
// #viewMoreBtn renders on the phone transport only (template.ts); the desktop
// reaches the same actions through the command palette, the project dashboard,
// the statusline and the panel strip.

import { escapeHtml } from "../../../shared/escape-html";
import { registerOverlayBack } from "../../../shared/back-button";
import { closeAllMenus, registerMenuCloser } from "../menu-registry";
import { state } from "../state";
import { whenDoneArmed } from "../when-done";
import { liveChatMenuCtx } from "../chat-menu-ctx";
import type { ChatMenuCtx } from "../chat-menu-items";
import { cachedHasDeployWorkflow } from "../deploy-workflow-gate";
import { currentChatDashboard } from "../chat-dashboard/chat-dashboard";
import { PANEL_META, type PanelKey } from "../pane-windows/panels";
import { userTodosSwitch } from "../../../shared/user-todos-switch";
import { enterCodeMode } from "../code-mode/entry";
import { createSheetShell, type SheetShell } from "./sheet-shell";
import { settlesOpen, type Drag } from "./sheet-drag";
import { SheetChips } from "./sheet-chips";
import { mainRows, moreRows, patchRows, type SheetRow } from "./sheet-rows";

export function refreshMoreSheetIndicator(): void {
  const btn = document.getElementById("viewMoreBtn");
  if (btn) btn.classList.toggle("has-indicator", whenDoneArmed());
}

/** The chat the sheet acts on, or null when no chat or draft is on screen. */
function sheetCtx(): ChatMenuCtx | null {
  const pending = state.pendingNewSession;
  // A focused draft is also state.selectedId (its placeholder id), so it has to
  // win here or the draft gets "Close session" instead of "Delete draft".
  if (pending && (!state.selectedId || state.selectedId === pending.placeholderId)) {
    return {
      kind: "draft",
      sessionId: pending.realId,
      cwd: pending.projectPath,
      pid: null,
      readOnly: false,
      autoAcceptOn: false,
      subchatsOn: false,
      isHidden: false,
      isJarvis: false,
      isFrozen: false,
      hasDeployWorkflow: cachedHasDeployWorkflow(pending.projectPath),
      onDiscard: () => document.dispatchEvent(new CustomEvent("discard-pending-draft")),
    };
  }
  return state.selectedId ? liveChatMenuCtx(state.selectedId) : null;
}

interface Tile {
  id: string;
  icon: string;
  label: string;
  lit?: boolean;
  run: () => void;
}

function sheetTiles(): Tile[] {
  const dial = state.fabDial;
  const dash = currentChatDashboard();
  const panel = (key: PanelKey): Tile => ({
    id: key, icon: PANEL_META[key].icon.replace(/^ph-/, ""), label: PANEL_META[key].label, run: () => dial?.openPanel(key),
  });
  const tiles: Tile[] = [];
  if (dial) {
    tiles.push({
      id: "preview", icon: "monitor-play", label: "Preview",
      lit: dial.previewController().isOpen(), run: () => dial.previewController().toggle(),
    });
  }
  // Only a main chat keeps a history of its own: its finished features.
  if (dash) tiles.push({ id: "history", icon: "clock-counter-clockwise", label: "History", run: () => dash.openHistory() });
  if (dial) tiles.push(panel(userTodosSwitch.shown ? "todos" : "backlog"), panel("drafts"));
  return tiles;
}

interface OpenSheet {
  shell: SheetShell;
  /** Drops the sheet's listeners; the panel itself may still be sliding away. */
  release: () => void;
}

let current: OpenSheet | null = null;

const BODY =
  `<div class="msheet-pages" data-page="main">` +
    `<div class="msheet-page" data-sheet-page="main">` +
      `<div class="msheet-chips"></div>` +
      `<div class="msheet-rows" data-rows="main"></div>` +
      `<div class="msheet-tiles"></div>` +
    `</div>` +
    `<div class="msheet-page" data-sheet-page="more" inert>` +
      `<button type="button" class="msheet-back"><i class="ph ph-caret-left"></i><span>More</span></button>` +
      `<div class="msheet-rows" data-rows="more"></div>` +
    `</div>` +
  `</div>`;

function build(): OpenSheet {
  closeAllMenus();
  // The keyboard and the sheet cannot share a phone screen.
  (document.activeElement as HTMLElement | null)?.blur?.();
  const trigger = document.getElementById("viewMoreBtn");

  let chips: SheetChips | null = null;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    unregisterBack();
    document.removeEventListener("keydown", onKey, true);
    chips?.dispose();
    trigger?.setAttribute("aria-expanded", "false");
    if (current?.shell === shell) current = null;
  };

  const shell = createSheetShell({
    label: "Chat options",
    onShutting: release,
    holdsBackdrop: () => !!document.querySelector(".sb-popover"),
  });
  shell.panel.insertAdjacentHTML("beforeend", BODY);
  const pages = shell.panel.querySelector<HTMLElement>(".msheet-pages")!;

  const showPage = (page: "main" | "more"): void => {
    chips?.closePopovers();
    pages.dataset.page = page;
    pages.querySelectorAll<HTMLElement>("[data-sheet-page]").forEach((el) => { el.inert = el.dataset.sheetPage !== page; });
  };

  /** Shuts the sheet, then runs. */
  const leave = (then: () => void): void => {
    shell.settle(false);
    then();
  };

  /** One step out: a popover, then the second page, then the sheet. */
  const stepBack = (): void => {
    if (document.querySelector(".sb-popover")) chips?.closePopovers();
    else if (pages.dataset.page === "more") showPage("main");
    else shell.settle(false);
  };
  const unregisterBack = registerOverlayBack(() => { stepBack(); return true; });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    // Escape from here must not also close a panel under the sheet (fab-dial.ts).
    e.stopPropagation();
    stepBack();
  };
  document.addEventListener("keydown", onKey, true);

  const press = (row: SheetRow): void => {
    if (!row.stays) { leave(() => void row.run()); return; }
    void Promise.resolve(row.run()).then(() => { if (!released) paintRows(); });
  };

  function paintRows(): void {
    const now = sheetCtx();
    if (!now) { shell.settle(false); return; }
    patchRows(shell.panel.querySelector<HTMLElement>('[data-rows="main"]')!, mainRows(now, () => showPage("more")), press);
    const openCode = (): void => { if (now.viewChanges) now.viewChanges(); else void enterCodeMode(); };
    patchRows(shell.panel.querySelector<HTMLElement>('[data-rows="more"]')!, moreRows(now, openCode), press);
  }
  paintRows();

  const tiles = sheetTiles();
  const tileRow = shell.panel.querySelector<HTMLElement>(".msheet-tiles")!;
  tileRow.innerHTML = tiles.map((t) =>
    `<button type="button" class="msheet-tile${t.lit ? " is-on" : ""}" data-tile="${t.id}"` +
    `${t.id === "preview" ? ` aria-pressed="${!!t.lit}"` : ""}><i class="ph ph-${t.icon}"></i><span>${escapeHtml(t.label)}</span></button>`,
  ).join("");
  tileRow.addEventListener("click", (e) => {
    const id = (e.target as Element).closest<HTMLElement>("[data-tile]")?.dataset.tile;
    const tile = tiles.find((t) => t.id === id);
    if (!tile) return;
    // The panel it opens closes itself on an outside click, which this one must not be.
    e.stopPropagation();
    leave(tile.run);
  });

  const chipRow = shell.panel.querySelector<HTMLElement>(".msheet-chips")!;
  if (state.statusbar) chips = new SheetChips(chipRow, state.statusbar, leave);

  shell.panel.querySelector(".msheet-back")!.addEventListener("click", () => showPage("main"));

  trigger?.setAttribute("aria-expanded", "true");
  const sheet = { shell, release };
  current = sheet;
  return sheet;
}

/** Gone at once: the view is leaving, or another menu takes over. */
export function closeMoreSheet(): void {
  const sheet = current;
  if (!sheet) return;
  sheet.release();
  sheet.shell.destroy();
}

export function toggleMoreSheet(): void {
  if (current) { current.shell.settle(false); return; }
  if (!sheetCtx()) return;
  const { shell } = build();
  shell.panel.focus({ preventScroll: true });
  shell.settle(true);
}

/** The sheet under a finger pulling up from the message box; null when there is nothing to open. */
export function pullMoreSheet(): Drag | null {
  if (current || !sheetCtx()) return null;
  const { shell } = build();
  const height = shell.height();
  let travelled = 0;
  return {
    move: (travel) => { travelled = travel; shell.follow(travel / height); },
    end: (velocity) => shell.settle(settlesOpen(travelled / height, velocity, height), velocity * 1000 / height),
  };
}

registerMenuCloser(closeMoreSheet);
