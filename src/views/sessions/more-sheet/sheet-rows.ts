// The sheet's two lists of rows, built from the same item builders as every other
// chat menu, so labels, disabled reasons and actions cannot drift between them.

import { escapeHtml } from "../../../shared/escape-html";
import { closeItemDesc } from "../chat-menu";
import {
  buildChatItems,
  buildConfigureItems,
  buildOpenProjectItems,
  type ChatMenuCtx,
  type ItemDesc,
} from "../chat-menu-items";

export interface SheetRow {
  id: string;
  icon: string;
  label: string;
  /** Why a disabled row cannot be used: a phone has no tooltip to put it in. */
  note?: string;
  danger?: boolean;
  disabled?: boolean;
  chevron?: boolean;
  /** Set on a switch row: its position. */
  on?: boolean;
  /** The sheet stays up: a switch, or the way to the second page. */
  stays?: boolean;
  run: () => void | Promise<void>;
}

const nothing = (): void => {};

function actionRow(id: string, item: ItemDesc, label = item.label): SheetRow {
  return {
    id,
    icon: item.icon,
    label,
    note: item.disabledReason,
    danger: item.danger,
    disabled: !item.run || !!item.disabledReason,
    run: item.run ?? nothing,
  };
}

const usable = (item: ItemDesc | null | undefined): item is ItemDesc => !!item?.run && !item.disabledReason;

export function mainRows(ctx: ChatMenuCtx, openMore: () => void): SheetRow[] {
  const rows: SheetRow[] = [];
  const hide = buildChatItems(ctx).find((i) => /hide chat$/i.test(i.label));
  if (usable(hide)) rows.push(actionRow("hide", hide));
  const dashboard = buildOpenProjectItems(ctx).find((i) => i.label === "Dashboard");
  if (usable(dashboard)) rows.push({ ...actionRow("dashboard", dashboard, "Project dashboard"), chevron: true });
  rows.push({ id: "more", icon: "dots-three-outline", label: "More", chevron: true, stays: true, run: openMore });
  const close = closeItemDesc(ctx, "chat menu");
  if (usable(close)) rows.push(actionRow("close", close));
  return rows;
}

export function moreRows(ctx: ChatMenuCtx, openCode: () => void): SheetRow[] {
  const chat = buildChatItems(ctx);
  const configure = buildConfigureItems(ctx);
  const live = ctx.kind === "live";
  const rows: SheetRow[] = [{ id: "code", icon: "code", label: "Code", run: openCode }];

  const auto = configure.find((i) => i.label === "Auto-accept");
  if (auto && (auto.run || ctx.isJarvis)) {
    rows.push({ ...actionRow("auto-accept", auto), on: !!ctx.isJarvis || !!auto.isOn, stays: true });
  }

  const subchats = configure.find((i) => i.label === "Use subchats");
  if (subchats) {
    rows.push({ ...actionRow("subchats", subchats), on: true, stays: true });
  } else {
    // A draft has nothing to move yet, so its blocked rows would only be noise.
    const moves = chat.filter((i) => i.label === "Move into main chat" || i.label.startsWith("Turn into ")
      || i.label.endsWith("sidemenu"));
    for (const item of moves) {
      if (live) rows.push(actionRow(item.label.startsWith("Turn into ") ? "turn-into" : "move", item));
    }
  }

  const dismiss = chat.find((i) => i.label.startsWith("Dismiss "));
  if (usable(dismiss)) rows.push(actionRow("dismiss", dismiss));
  return rows;
}

function rowEl(row: SheetRow): HTMLElement {
  const isSwitch = row.on !== undefined;
  const el = document.createElement(isSwitch ? "label" : "button");
  if (el instanceof HTMLButtonElement) el.type = "button";
  el.className = "msheet-row";
  el.dataset.row = row.id;
  el.innerHTML =
    `<i class="msheet-row-icon ph"></i>` +
    `<span class="msheet-row-text"><span class="msheet-row-label"></span><span class="msheet-row-note"></span></span>` +
    (isSwitch
      ? `<span class="switch"><input type="checkbox" role="switch" aria-label="${escapeHtml(row.label)}"><span class="slider"></span></span>`
      : `<i class="msheet-row-caret ph ph-caret-right" hidden></i>`);
  return el;
}

/** Brings `host` to `rows`, keeping the node of a row that stays: a switch that was
 *  flipped slides, it is not drawn again already flipped. */
export function patchRows(host: HTMLElement, rows: SheetRow[], press: (row: SheetRow) => void): void {
  const kept = new Map(Array.from(host.children, (c) => [(c as HTMLElement).dataset.row ?? "", c as HTMLElement]));
  rows.forEach((row, i) => {
    let el = kept.get(row.id);
    if (!el || (el.tagName === "LABEL") !== (row.on !== undefined)) el = rowEl(row);
    else kept.delete(row.id);
    el.classList.toggle("is-danger", !!row.danger);
    el.classList.toggle("is-disabled", !!row.disabled);
    el.querySelector(".msheet-row-icon")!.className = `msheet-row-icon ph ph-${row.icon}`;
    el.querySelector(".msheet-row-label")!.textContent = row.label;
    el.querySelector(".msheet-row-note")!.textContent = row.note ?? "";
    const input = el.querySelector<HTMLInputElement>("input");
    if (input) {
      input.checked = !!row.on;
      input.disabled = !!row.disabled;
      input.onchange = () => press(row);
    } else {
      el.querySelector<HTMLElement>(".msheet-row-caret")!.hidden = !row.chevron;
      (el as HTMLButtonElement).disabled = !!row.disabled;
      el.onclick = (e) => {
        e.stopPropagation();
        press(row);
      };
    }
    if (host.children[i] !== el) host.insertBefore(el, host.children[i] ?? null);
  });
  while (host.children.length > rows.length) host.lastElementChild!.remove();
}
