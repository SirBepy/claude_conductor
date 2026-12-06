// The bottom sheet's frame: a dimmed backdrop and a panel whose position is one
// number, 0 shut to 1 open. A finger sets it directly; letting go, the ⋮ and the
// backdrop spring it to an end from wherever it is, so any motion can be taken
// over mid-way.

import { settlesOpen, trackVerticalDrag } from "./sheet-drag";
import "./more-sheet.css";

const STIFFNESS = 420;
const DAMPING = 2 * Math.sqrt(STIFFNESS);
/** How much of a drag past fully open the panel still follows. */
const RUBBER = 0.12;

export interface SheetShell {
  readonly root: HTMLElement;
  readonly panel: HTMLElement;
  height(): number;
  follow(progress: number): void;
  /** `velocity` is in progress per second. */
  settle(open: boolean, velocity?: number): void;
  /** Gone at once, without motion. */
  destroy(): void;
}

export interface SheetShellOpts {
  label: string;
  /** The sheet has started to shut: from here it takes no more input. */
  onShutting(): void;
  /** True while a popover over the sheet should take a backdrop tap instead. */
  holdsBackdrop(): boolean;
}

export function createSheetShell(opts: SheetShellOpts): SheetShell {
  const root = document.createElement("div");
  root.className = "msheet";
  root.innerHTML =
    `<div class="msheet-dim"></div>` +
    `<div class="msheet-panel" role="dialog" aria-modal="true" tabindex="-1">` +
      `<div class="msheet-grab" aria-hidden="true"></div>` +
    `</div>`;
  const panel = root.querySelector<HTMLElement>(".msheet-panel")!;
  panel.setAttribute("aria-label", opts.label);
  document.body.appendChild(root);

  let at = 0;
  let speed = 0;
  let frame = 0;
  let shutting = false;

  const paint = (): void => {
    root.style.setProperty("--msheet-at", String(at));
    root.style.setProperty("--msheet-dim", String(Math.max(0, Math.min(1, at))));
  };
  const stop = (): void => { cancelAnimationFrame(frame); frame = 0; };
  const destroy = (): void => { stop(); untrack(); root.remove(); };

  const shell: SheetShell = {
    root,
    panel,
    height: () => panel.offsetHeight || 1,
    follow(progress) {
      stop();
      speed = 0;
      at = progress > 1 ? 1 + (progress - 1) * RUBBER : Math.max(0, progress);
      paint();
    },
    settle(open, velocity) {
      if (shutting) return;
      stop();
      const target = open ? 1 : 0;
      if (!open) {
        shutting = true;
        root.classList.add("is-shutting");
        opts.onShutting();
      }
      root.dataset.state = open ? "open" : "shut";
      const done = (): void => {
        at = target;
        speed = 0;
        paint();
        if (!open) destroy();
      };
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) { done(); return; }
      // Without a finger's velocity the spring carries on from its current speed, so a tap mid-motion turns it round smoothly.
      if (velocity !== undefined) speed = velocity;
      let last = performance.now();
      const step = (now: number): void => {
        const dt = Math.min(1 / 30, Math.max(0, (now - last) / 1000));
        last = now;
        speed += (STIFFNESS * (target - at) - DAMPING * speed) * dt;
        at += speed * dt;
        if ((Math.abs(target - at) < 0.002 && Math.abs(speed) < 0.05) || (!open && at <= 0)) { done(); return; }
        paint();
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    },
    destroy,
  };

  root.querySelector(".msheet-dim")!.addEventListener("click", () => {
    if (!opts.holdsBackdrop()) shell.settle(false);
  });

  const untrack = trackVerticalDrag(panel, {
    direction: 1,
    // A panel scrolled down (a short landscape screen) scrolls back before it drags.
    begin: (target) => {
      if (shutting || panel.scrollTop > 0 || target.closest("input[type=range]")) return null;
      const height = shell.height();
      const from = at;
      let progress = from;
      return {
        move: (travel) => { progress = from - travel / height; shell.follow(progress); },
        end: (velocity) => shell.settle(settlesOpen(progress, -velocity, height), -velocity * 1000 / height),
      };
    },
  });

  paint();
  return shell;
}
