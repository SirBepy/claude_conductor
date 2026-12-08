// The small action menu behind a message box's "+". Body-appended, position:fixed, anchored off
// that button - mirrors the openSchedulePicker popover idiom and reuses its popover/row styles so
// there's no new chrome.
import { openActionPopover } from "./anchored-popover";
import { registerOverlayBack } from "../back-button";
import { isMobileViewport } from "../mobile-viewport";
import { createSheetShell } from "../../views/sessions/more-sheet/sheet-shell";
import "./schedule-picker.css";

export interface ComposerMenuItem {
  /** Phosphor icon name without the `ph-` prefix. */
  icon: string;
  label: string;
  run: () => void;
}

export function openComposerMenu(anchor: HTMLElement, items: ComposerMenuItem[]): { close(): void } | null {
  if (items.length === 0) return null;
  // An anchored popover on a phone is left mid-screen when the keyboard closes under it.
  if (isMobileViewport()) return openMenuSheet(items);

  const bodyHtml = `
    <div class="schedule-picker-rows">
      ${items
        .map(
          (it, i) => `
        <button type="button" class="schedule-picker-row" data-idx="${i}">
          <span class="schedule-picker-row-label"><i class="ph ph-${it.icon}"></i> ${it.label}</span>
        </button>`,
        )
        .join("")}
    </div>
  `;

  const popover = openActionPopover({
    anchor,
    className: "schedule-picker-popover composer-menu-popover",
    bodyHtml,
    buttonSelector: "[data-idx]",
    onPick: (btn) => {
      const item = items[Number(btn.dataset.idx)];
      popover.close();
      item?.run();
    },
  });
  // The popover closes itself on Escape in the capture phase; the same press
  // must not go on to close the preview or card the box sits in.
  popover.el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") e.stopPropagation();
  });
  return popover;
}

/** The phone's menu: the same bottom sheet as ⋮. `composer-menu-popover` stays as
 *  the mark other surfaces read to know the menu is up. */
function openMenuSheet(items: ComposerMenuItem[]): { close(): void } {
  (document.activeElement as HTMLElement | null)?.blur?.();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    unregisterBack();
    document.removeEventListener("keydown", onKey, true);
  };
  const shell = createSheetShell({ label: "Add to message", onShutting: release, holdsBackdrop: () => false });
  shell.root.classList.add("composer-menu-popover");
  shell.panel.insertAdjacentHTML(
    "beforeend",
    `<div class="msheet-rows">${items
      .map(
        (it, i) =>
          `<button type="button" class="msheet-row" data-idx="${i}"><i class="msheet-row-icon ph ph-${it.icon}"></i><span class="msheet-row-text">${it.label}</span></button>`,
      )
      .join("")}</div>`,
  );
  const unregisterBack = registerOverlayBack(() => { shell.settle(false); return true; });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    shell.settle(false);
  };
  document.addEventListener("keydown", onKey, true);
  shell.panel.addEventListener("click", (e) => {
    const row = (e.target as Element).closest<HTMLElement>("[data-idx]");
    if (!row) return;
    // The panel under the box closes itself on an outside click, which this one must not be.
    e.stopPropagation();
    shell.settle(false);
    // Synchronous: a file picker only opens from inside the tap.
    items[Number(row.dataset.idx)]?.run();
  });
  shell.panel.focus({ preventScroll: true });
  shell.settle(true);
  return { close: () => { release(); shell.destroy(); } };
}
