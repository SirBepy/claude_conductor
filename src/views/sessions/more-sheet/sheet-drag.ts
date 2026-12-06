// One finger dragging a surface up or down: the pull up from the message box that
// opens the phone's sheet, and the drag down on the sheet that shuts it. Touch
// events, not pointer events: the page keeps its own scrolling until the drag is
// known to be ours, and a pointer stream would be cancelled the moment it scrolls.

/** Movement before a touch counts as a drag rather than a tap. */
const SLOP = 8;
/** How much of the end of the drag the release speed is read from. */
const TRAIL_MS = 90;
/** A release faster than this (px per ms) is a flick: its direction decides. */
const FLICK = 0.5;

export interface Drag {
  /** `travel` is the distance moved in the drag's own direction, in px. */
  move(travel: number): void;
  /** `velocity` is px per ms in the drag's own direction. */
  end(velocity: number): void;
}

export interface DragSource {
  /** -1 for an upward drag, 1 for a downward one. */
  direction: 1 | -1;
  /** Called once the finger has clearly moved that way; null leaves the touch alone. */
  begin(target: Element): Drag | null;
}

export function trackVerticalDrag(el: HTMLElement, source: DragSource): () => void {
  let start: { x: number; y: number; target: Element } | null = null;
  let drag: Drag | null = null;
  let trail: Array<{ at: number; travel: number }> = [];

  const finish = (velocity: number | null): void => {
    const live = drag;
    start = null;
    drag = null;
    if (!live) return;
    const last = trail[trail.length - 1];
    const first = trail.find((s) => last && last.at - s.at <= TRAIL_MS);
    const read = first && last && last.at > first.at ? (last.travel - first.travel) / (last.at - first.at) : 0;
    live.end(velocity ?? read);
  };

  const onStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1 || !(e.target instanceof Element)) { finish(0); return; }
    const t = e.touches[0]!;
    start = { x: t.clientX, y: t.clientY, target: e.target };
    trail = [];
  };

  const onMove = (e: TouchEvent): void => {
    if (!start) return;
    const t = e.touches[0]!;
    const travel = (t.clientY - start.y) * source.direction;
    if (!drag) {
      const sideways = Math.abs(t.clientX - start.x);
      if (sideways > SLOP && sideways > Math.abs(travel)) { start = null; return; }
      if (travel < -SLOP) { start = null; return; }
      if (travel < SLOP) return;
      drag = source.begin(start.target);
      if (!drag) { start = null; return; }
    }
    if (e.cancelable) e.preventDefault();
    trail.push({ at: e.timeStamp, travel });
    if (trail.length > 12) trail.shift();
    drag.move(travel);
  };

  // A finger that rests before lifting has no speed, however fast it moved earlier.
  const onEnd = (e: TouchEvent): void => {
    const last = trail[trail.length - 1];
    finish(last && e.timeStamp - last.at > TRAIL_MS ? 0 : null);
  };
  const onCancel = (): void => finish(0);

  el.addEventListener("touchstart", onStart, { passive: true });
  el.addEventListener("touchmove", onMove, { passive: false });
  el.addEventListener("touchend", onEnd);
  el.addEventListener("touchcancel", onCancel);
  return () => {
    el.removeEventListener("touchstart", onStart);
    el.removeEventListener("touchmove", onMove);
    el.removeEventListener("touchend", onEnd);
    el.removeEventListener("touchcancel", onCancel);
  };
}

/** Where a released sheet goes. `progress` is how open it is (0 to 1) and
 *  `opening` the release speed toward open, in px per ms: a flick wins, else the
 *  position it was heading for. */
export function settlesOpen(progress: number, opening: number, height: number): boolean {
  if (Math.abs(opening) > FLICK) return opening > 0;
  return progress + (opening * 1000 / Math.max(1, height)) * 0.12 > 0.45;
}
