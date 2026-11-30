/**
 * The popover of a group's combined git chip: one table, a row per repo with its
 * branch, commits to push and to pull, and uncommitted files. A repo with nothing
 * to push, pull or commit is listed muted. Opens in the shared chip-popover shell,
 * which keeps it under the chip and inside the window.
 */

import { escapeHtml } from "../../shared/escape-html";
import { monogramHue } from "../../shared/monogram";
import { PopoverShell } from "./statusbar-popover-shell";
import { repoHasChanges, type GroupGitRow, type GroupGitView } from "./group-git";
import "./group-git-popover.css";

const DASH = `<span class="gg-nil">-</span>`;

function count(n: number | null | undefined, arrow: string, cls: string): string {
  return n && n > 0 ? `<span class="${cls}">${arrow}${n}</span>` : DASH;
}

function rowHtml(r: GroupGitRow): string {
  const info = r.info;
  const branch = info?.branch ? `<i class="ph ph-git-branch"></i>${escapeHtml(info.branch)}` : DASH;
  const noUp = info?.branch && info.ahead === null && info.behind === null;
  const upNote = noUp ? ` title="No upstream branch"` : "";
  const dirty = r.dirty && r.dirty > 0 ? String(r.dirty) : DASH;
  return `<tr class="gg-row${repoHasChanges(r) ? "" : " is-clean"}">`
    + `<td><span class="gg-repo" style="--gg-h:hsl(${monogramHue(r.path)} 48% 48%)">${escapeHtml(r.name)}</span></td>`
    + `<td class="gg-br">${branch}</td>`
    + `<td class="n"${upNote}>${count(info?.ahead, "↑", "gg-up")}</td>`
    + `<td class="n"${upNote}>${count(info?.behind, "↓", "gg-down")}</td>`
    + `<td class="n">${dirty}</td></tr>`;
}

export function groupGitTableHtml(view: GroupGitView): string {
  return `<table class="gg-tbl"><thead><tr><th>Repo</th><th>Branch</th><th class="n">To push</th><th class="n">To pull</th><th class="n">Changed</th></tr></thead>`
    + `<tbody>${view.rows.map(rowHtml).join("")}</tbody></table>`;
}

export class GroupGitPopover {
  private shell = new PopoverShell();

  get isOpen(): boolean { return this.shell.isOpen; }

  /** Opens, or rebuilds in place when already open (a refresh landed, or the chip row was repainted). */
  open(anchor: HTMLElement, view: GroupGitView): void {
    this.shell.open(anchor, groupGitTableHtml(view), { className: "gg-popover" });
  }

  reanchor(anchor: HTMLElement): void {
    this.shell.reanchor(anchor);
  }

  close(): void {
    this.shell.close();
  }
}
