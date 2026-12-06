// The phone sheet's chip row: account, model and effort, branch and context. Each
// box keeps its size whatever it says (a model name can be any length), and is
// patched in place as the statusbar repaints, so a popover anchored on it stays.

import { escapeHtml } from "../../../shared/escape-html";
import { capitalize, getCachedAccount, listCachedAccounts } from "../../../shared/accounts-cache";
import { chatModelLabel } from "../../../shared/model-name";
import { formatTokenCount } from "../../../shared/chat/turn-chips";
import { windowKnown } from "../session-statusbar-helpers";
import { groupGitTotals } from "../group-git";
import { GroupGitPopover } from "../group-git-popover";
import { PopoverShell } from "../statusbar-popover-shell";
import type { ChipRenderCtx } from "../statusbar-chips";
import type { SessionStatusbar } from "../session-statusbar";

type ChipKey = "account" | "model" | "git" | "context";

interface Chip {
  key: ChipKey;
  cls: string;
  /** The account's colour; empty for every other chip. */
  colour: string;
  label: string;
  body: string;
  tap: boolean;
}

const SKELETON = `<span class="msheet-skel"></span>`;
const loading = (key: ChipKey): Chip => ({ key, cls: "is-loading", colour: "", label: "Loading", body: SKELETON, tap: false });
const icon = (name: string): string => `<i class="ph ph-${escapeHtml(name)}"></i>`;
const num = (text: string): string => `<span class="msheet-chip-num">${escapeHtml(text)}</span>`;
const commits = (n: number): string => `${n} commit${n === 1 ? "" : "s"}`;

function accountChip(c: ChipRenderCtx): Chip | null {
  const host = c.hostAccounts;
  // Naming the only account says nothing (statusbar-chips.ts).
  if ((host ?? listCachedAccounts()).length <= 1) return null;
  const acc = host ? host.find((a) => a.id === c.accountId) ?? null : getCachedAccount(c.accountId);
  const base = { key: "account" as const, colour: "" };
  if (!acc) {
    if (!c.hasAccountClick || c.accountId) return null;
    return { ...base, cls: "is-none", label: "Pick account", body: icon("user-circle-dashed"), tap: true };
  }
  const note = c.accountNote ? `, ${c.accountNote}` : "";
  return { ...base, cls: "", colour: acc.colour, label: `Account: ${capitalize(acc.label)}${note}`, body: icon(acc.icon), tap: c.hasAccountClick };
}

function modelChip(c: ChipRenderCtx): Chip | null {
  const model = c.sessionModel ?? c.meta.model;
  if (!model) return c.metaLoaded ? null : loading("model");
  const name = chatModelLabel(model);
  const effort = c.effort ? `<span class="msheet-chip-effort">${escapeHtml(c.effort)}</span>` : "";
  return {
    key: "model",
    cls: "",
    colour: "",
    label: [name, c.effort && `${c.effort} effort`].filter(Boolean).join(", "),
    body: `<span class="msheet-chip-model">${escapeHtml(name)}</span>${effort}`,
    tap: true,
  };
}

function gitChip(c: ChipRenderCtx): Chip | null {
  const g = c.groupGit;
  if (g) {
    if (!g.loaded) return loading("git");
    const { up } = groupGitTotals(g.rows);
    return {
      key: "git", cls: "", colour: "",
      label: up > 0 ? `${g.name}: ${commits(up)} to push` : `${g.name}: nothing to push`,
      body: icon("stack-simple") + (up > 0 ? num(`↑${up}`) : ""),
      tap: true,
    };
  }
  const { branch, ahead } = c.gitInfo;
  if (!branch) return c.gitInfoLoaded ? null : loading("git");
  const up = ahead ?? 0;
  return {
    key: "git", cls: "", colour: "",
    label: up > 0 ? `Branch ${branch}, ${commits(up)} not pushed` : `Branch ${branch}`,
    body: icon("git-branch") + (up > 0 ? num(`↑${up}`) : ""),
    tap: true,
  };
}

function contextChip(c: ChipRenderCtx): Chip | null {
  const base = { key: "context" as const, colour: "", tap: false };
  const s = c.ctxStatus;
  if (s) {
    if (!windowKnown(s)) {
      const tokens = formatTokenCount(Number(s.occupancy), { decimals: 0 });
      return { ...base, cls: "", label: `Context ${tokens} tokens`, body: icon("stack") + num(tokens) };
    }
    const raw = s.pct_used;
    const pct = raw < 1 && raw > 0 ? "<1" : String(Math.min(100, Math.round(raw)));
    const cls = raw >= 80 ? "is-danger" : raw >= 50 ? "is-warn" : "";
    return { ...base, cls, label: `Context ${pct}% full`, body: icon("stack") + num(`${pct}%`) };
  }
  // A chat not started yet has nothing in its window (statusbar-chips.ts).
  if (c.startedAt === null && !c.metaLoaded) return { ...base, cls: "", label: "Context 0% full", body: icon("stack") + num("0%") };
  return !c.metaLoaded || c.meta.hasUsage ? loading("context") : null;
}

export function sheetChips(c: ChipRenderCtx): Chip[] {
  return [accountChip(c), modelChip(c), gitChip(c), contextChip(c)].filter((chip): chip is Chip => chip !== null);
}

export function branchPopoverHtml(c: ChipRenderCtx): string {
  const { branch, ahead, behind } = c.gitInfo;
  const up = ahead ?? 0;
  const down = behind ?? 0;
  const push = ahead === null && behind === null
    ? "No upstream branch"
    : up > 0 ? `${commits(up)} not pushed` : "Nothing to push";
  return `<div class="msheet-branch">${icon("git-branch")}<span class="msheet-branch-name">${escapeHtml(branch ?? "")}</span></div>`
    + `<div class="msheet-branch-note">${push}</div>`
    + (down > 0 ? `<div class="msheet-branch-note">${commits(down)} to pull</div>` : "");
}

function patchChips(row: HTMLElement, chips: Chip[]): void {
  const kept = new Map(Array.from(row.children, (c) => [(c as HTMLElement).dataset.chip ?? "", c as HTMLButtonElement]));
  chips.forEach((chip, i) => {
    let el = kept.get(chip.key);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.dataset.chip = chip.key;
      // Their popovers open upward: below would cover the sheet's own rows.
      el.setAttribute("data-popover-above", "");
    }
    const open = el.classList.contains("is-open") ? " is-open" : "";
    el.className = `msheet-chip ${chip.cls}${open}`.trim();
    el.style.setProperty("--acc", chip.colour || "var(--color-text-muted)");
    el.setAttribute("aria-label", chip.label);
    el.disabled = !chip.tap;
    if (el.dataset.body !== chip.body) {
      el.dataset.body = chip.body;
      el.innerHTML = chip.body;
    }
    if (row.children[i] !== el) row.insertBefore(el, row.children[i] ?? null);
  });
  while (row.children.length > chips.length) row.lastElementChild!.remove();
}

export class SheetChips {
  private branch = new PopoverShell();
  private branchHtml = "";
  private group = new GroupGitPopover();
  private unwatch: () => void;

  constructor(
    private row: HTMLElement,
    private bar: SessionStatusbar,
    /** Shuts the sheet, then runs: for a chip that opens a dialog of its own. */
    private leave: (then: () => void) => void,
  ) {
    row.addEventListener("click", this.onClick);
    this.unwatch = bar.watch(() => this.paint());
    this.paint();
    bar.loadSheetData();
  }

  closePopovers(): void {
    this.branch.close();
    this.group.close();
    this.bar.closeChipPopovers();
  }

  dispose(): void {
    this.unwatch();
    this.closePopovers();
    this.row.removeEventListener("click", this.onClick);
  }

  private chip(key: ChipKey): HTMLElement | null {
    return this.row.querySelector<HTMLElement>(`[data-chip="${key}"]`);
  }

  private paint(): void {
    const ctx = this.bar.snapshot();
    patchChips(this.row, sheetChips(ctx));
    const git = this.chip("git");
    if (this.branch.isOpen) {
      if (!git || ctx.groupGit) this.branch.close();
      else if (branchPopoverHtml(ctx) !== this.branchHtml) this.openBranch(git, ctx);
      else this.branch.reanchor(git);
    }
    if (this.group.isOpen) {
      if (git && ctx.groupGit) this.group.open(git, ctx.groupGit);
      else this.group.close();
    }
  }

  private openBranch(anchor: HTMLElement, ctx: ChipRenderCtx): void {
    this.branchHtml = branchPopoverHtml(ctx);
    this.branch.open(anchor, this.branchHtml, {
      className: "msheet-branch-popover",
      onClose: () => anchor.classList.remove("is-open"),
    });
    anchor.classList.add("is-open");
  }

  private onClick = (e: MouseEvent): void => {
    const el = (e.target as Element).closest<HTMLButtonElement>("[data-chip]");
    if (!el || el.disabled) return;
    // The popovers close themselves on a document click, which this tap must not be.
    e.stopPropagation();
    if (el.dataset.chip === "account") {
      this.closePopovers();
      this.leave(() => this.bar.openAccountPicker());
      return;
    }
    if (el.dataset.chip === "model") {
      this.branch.close();
      this.group.close();
      this.bar.toggleComboPopover(el);
      return;
    }
    const wasOpen = this.branch.isOpen || this.group.isOpen;
    this.closePopovers();
    if (wasOpen) return;
    const ctx = this.bar.snapshot();
    if (ctx.groupGit) this.group.open(el, ctx.groupGit);
    else this.openBranch(el, ctx);
  };
}
