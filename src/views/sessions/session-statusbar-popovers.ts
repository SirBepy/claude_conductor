// Chip-popover click wiring + reanchor logic for SessionStatusbar, extracted
// per todo 891 (the biggest, most mechanical seam: render() re-queried and
// re-bound a click handler per popover on every single render, plus a
// matching reanchor call each). render() rebuilds the bar's innerHTML on
// every call, so all of this is re-wired fresh each time - wireChipPopovers
// takes a ctx snapshot assembled once per render() (same pattern as
// statusbar-chips.ts's ChipRenderCtx) rather than reading `this` directly.
import { openInCodeMode } from "../../shared/chat/code-mode-bridge";
import { DrainPopover } from "./drain-popover";
import { BACKLOG_OPEN_EVENT } from "./backlog-panel/backlog-open-event";
import { ServersPopover } from "./servers-popover";
import { ImagesPopover } from "./images-popover";
import { CommitsPopover } from "./commits-popover";
import { GroupGitPopover } from "./group-git-popover";
import type { GroupGitView } from "./group-git";
import { EffortPopover } from "./effort-popover";
import { ModelPopover } from "./model-popover";
import type { ModelEffortPopover } from "./model-effort-popover";
import { OverflowPopover, type OverflowPanelData } from "./overflow-popover";

/** The popovers a single closeChipPopovers() sweep dismisses. `tally` is
 *  typed structurally (not imported as ToolTallyRow) since only its
 *  closePopover method is needed here. */
export interface StatusbarPopovers {
  drainPopover: DrainPopover;
  serversPopover: ServersPopover;
  imagesPopover: ImagesPopover;
  commitsPopover: CommitsPopover;
  groupGitPopover: GroupGitPopover;
  effortPopover: EffortPopover;
  modelPopover: ModelPopover;
  comboPopover: ModelEffortPopover;
  overflowPopover: OverflowPopover;
  tally: { closePopover: () => void };
}

/** Dismiss every chip popover (both statusbar-owned and the tool-tally one). */
export function closeChipPopovers(p: StatusbarPopovers): void {
  p.drainPopover.close();
  p.serversPopover.close();
  p.imagesPopover.close();
  p.commitsPopover.close();
  p.groupGitPopover.close();
  p.effortPopover.close();
  p.modelPopover.close();
  p.comboPopover.close();
  p.overflowPopover.close();
  p.tally.closePopover();
}

/** Re-anchor an open popover to its freshly-rendered chip, or close it if the
 *  chip vanished. */
export function reanchorIfOpen(
  container: HTMLElement,
  pop: { isOpen: boolean; close: () => void },
  sel: string,
  rebind: (anchor: HTMLElement) => void,
): void {
  if (!pop.isOpen) return;
  const anchor = container.querySelector<HTMLElement>(sel);
  if (anchor) rebind(anchor);
  else pop.close();
}

/** Reanchor variant for the two popovers a non-chip surface can also open.
 *  A LIVE anchor outside `container` (the pane header's config text) is not
 *  rebuilt by render(), so it only needs repositioning - running the chip
 *  selector against it would miss and close a popover still in use.
 *
 *  `isConnected` is the half that must be checked first. By the time this
 *  runs, render() has already reset container.innerHTML, so a chip-opened
 *  popover's remembered anchor is detached and `contains()` reports it as
 *  external too - treating that as the header case would close the popover
 *  on every background refresh instead of re-binding it to the rebuilt chip. */
export function reanchorConfigPopover(
  container: HTMLElement,
  pop: { isOpen: boolean; close: () => void },
  anchor: HTMLElement | null,
  sel: string,
  rebind: (anchor: HTMLElement) => void,
): void {
  if (!pop.isOpen) return;
  if (anchor?.isConnected && !container.contains(anchor)) {
    rebind(anchor);
    return;
  }
  reanchorIfOpen(container, pop, sel, rebind);
}

export interface ChipPopoverWireCtx extends StatusbarPopovers {
  cwd: string | null;
  /** This chat's session id, sent alongside `cwd` to the commits popover so
   *  a mirrored chat's history page routes to the owning peer (G10 in
   *  docs/multi-machine.md). */
  sessionId: string | null;
  effortAnchor: HTMLElement | null;
  modelAnchor: HTMLElement | null;
  comboAnchor: HTMLElement | null;
  toggleComboPopover: (anchor: HTMLElement) => void;
  toggleModelPopover: (anchor: HTMLElement) => void;
  toggleEffortPopover: (anchor: HTMLElement) => void;
  overflowData: () => OverflowPanelData;
  /** The group's repo table behind the combined git chip; null outside a group's main chat. */
  groupGit: () => GroupGitView | null;
}

/** Wire every chip-popover's click handler plus its reanchor-after-rerender
 *  call. Called once per render() with a fresh ctx snapshot, so `ctx.X` here
 *  is exactly what `this.X` would read at click time - a click can only ever
 *  reach the LATEST render's listeners, since the innerHTML rebuild tears
 *  down the previous ones before this runs again. */
export function wireChipPopovers(container: HTMLElement, ctx: ChipPopoverWireCtx): void {
  const closeAll = () => closeChipPopovers(ctx);

  container.querySelector<HTMLElement>(".sb-model-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    ctx.toggleModelPopover(e.currentTarget as HTMLElement);
  });

  container.querySelector<HTMLElement>(".sb-effort-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    ctx.toggleEffortPopover(e.currentTarget as HTMLElement);
  });

  const combo = container.querySelector<HTMLElement>(".sb-model-effort-btn");
  combo?.addEventListener("click", (e) => {
    e.stopPropagation();
    ctx.toggleComboPopover(combo);
  });
  combo?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    ctx.toggleComboPopover(combo);
  });

  // Only the phone draws this chip (ai-todos-chip.ts); it opens the Backlog panel.
  container.querySelector<HTMLElement>(".sb-ai-todos-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAll();
    window.dispatchEvent(new CustomEvent(BACKLOG_OPEN_EVENT));
  });

  container.querySelector<HTMLElement>(".sb-drain-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const anchor = e.currentTarget as HTMLElement;
    const wasOpen = ctx.drainPopover.isOpen;
    closeAll();
    if (!wasOpen) ctx.drainPopover.open(anchor);
  });

  container.querySelector<HTMLElement>(".sb-servers-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const anchor = e.currentTarget as HTMLElement;
    const wasOpen = ctx.serversPopover.isOpen;
    closeAll();
    if (!wasOpen) ctx.serversPopover.open(anchor);
  });

  container.querySelector<HTMLElement>(".sb-images-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const anchor = e.currentTarget as HTMLElement;
    const wasOpen = ctx.imagesPopover.isOpen;
    closeAll();
    if (!wasOpen) ctx.imagesPopover.open(anchor);
  });

  container.querySelector<HTMLElement>(".sb-git-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const anchor = e.currentTarget as HTMLElement;
    const wasOpen = ctx.commitsPopover.isOpen;
    closeAll();
    if (!wasOpen && ctx.cwd) ctx.commitsPopover.open(anchor, ctx.cwd, ctx.sessionId);
  });

  container.querySelector<HTMLElement>(".sb-group-git-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const anchor = e.currentTarget as HTMLElement;
    const wasOpen = ctx.groupGitPopover.isOpen;
    closeAll();
    const view = ctx.groupGit();
    if (!wasOpen && view) ctx.groupGitPopover.open(anchor, view);
  });

  // The standalone branch and ahead/behind chips are a way into Code mode, on
  // what a push would send.
  for (const sel of [".sb-branch-btn", ".sb-commits-btn"]) {
    container.querySelector<HTMLElement>(sel)?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeAll();
      if (!ctx.cwd) return;
      openInCodeMode({ kind: "scope", scope: "unpushed", commitsOpen: true });
    });
  }

  container.querySelector<HTMLElement>(".sb-overflow-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const anchor = e.currentTarget as HTMLElement;
    const wasOpen = ctx.overflowPopover.isOpen;
    closeAll();
    if (!wasOpen) ctx.overflowPopover.open(anchor, ctx.overflowData());
  });

  // All popovers are body-appended and survive re-renders, but their anchor
  // chip was just replaced. Re-anchor if open so a background refresh doesn't
  // leave one bound to a detached node. Content that streams (drain)
  // rebuilds in place; static content just repositions.
  reanchorIfOpen(container, ctx.drainPopover, ".sb-drain-btn", (a) => ctx.drainPopover.open(a));
  reanchorIfOpen(container, ctx.serversPopover, ".sb-servers-btn", (a) => ctx.serversPopover.open(a));
  reanchorIfOpen(container, ctx.imagesPopover, ".sb-images-btn", (a) => ctx.imagesPopover.open(a));
  reanchorIfOpen(container, ctx.commitsPopover, ".sb-git-btn", (a) => ctx.commitsPopover.reanchor(a));
  // The table rebuilds in place: a refresh that lands while it is open updates its numbers.
  reanchorIfOpen(container, ctx.groupGitPopover, ".sb-group-git-btn", (a) => {
    const view = ctx.groupGit();
    if (view) ctx.groupGitPopover.open(a, view); else ctx.groupGitPopover.close();
  });
  reanchorIfOpen(container, ctx.overflowPopover, ".sb-overflow-btn", (a) => ctx.overflowPopover.open(a, ctx.overflowData()));
  reanchorConfigPopover(container, ctx.effortPopover, ctx.effortAnchor, ".sb-effort-btn", (a) => ctx.effortPopover.reanchor(a));
  reanchorConfigPopover(container, ctx.modelPopover, ctx.modelAnchor, ".sb-model-btn", (a) => ctx.modelPopover.reanchor(a));
  reanchorConfigPopover(container, ctx.comboPopover, ctx.comboAnchor, ".sb-model-effort-btn", (a) => ctx.comboPopover.reanchor(a));
}
