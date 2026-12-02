// How a Feed item moves (feed-card.ts decides which one). Web Animations, not CSS transitions: the
// height to close or open is only known once measured, and a row's padding keeps a `0fr` grid track
// open. Closing the item's own height is what slides the neighbours and resizes the card, so nothing
// else is touched and two exits at once compose by layout alone.

/** The same curve as `--motion-ease`. */
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
/** `.fd-list`'s gap (feed-card.css): a closed item takes its share back, or the list jumps by it on removal. */
const GAP_PX = 8;
// An exit (270ms in all) runs a little faster than an entrance (ENTER_LAG_MS + ENTER_MS).
const SWIPE_MS = 180;
const FADE_MS = 150;
/** The list closes while the row is still on its way out. */
const COLLAPSE_DELAY_MS = 70;
const COLLAPSE_MS = 200;
const ENTER_MS = 240;
/** A returning row's content waits for some room to open. */
const ENTER_LAG_MS = 60;
const STAGGER_MS = 40;
const STAGGER_MAX_MS = 240;

/** The i-th row of a batch starts this much later. */
export const staggerMs = (i: number): number => Math.min(i * STAGGER_MS, STAGGER_MAX_MS);

const running = new WeakMap<Element, Animation[]>();

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function play(el: Element, frames: Keyframe[], opts: KeyframeAnimationOptions): void {
  if (typeof (el as HTMLElement).animate !== "function") return;
  const a = (el as HTMLElement).animate(frames, { easing: EASE, ...opts });
  const list = running.get(el);
  if (list) list.push(a);
  else running.set(el, [a]);
}

function stop(el: Element): void {
  running.get(el)?.forEach((a) => a.cancel());
  running.delete(el);
}

/** Where an item and its content are right now, mid-animation included, so a reversal starts from there. */
function snapshot(item: HTMLElement): { height: number; margin: string; opacity: string; inner: Keyframe } {
  const inner = item.firstElementChild;
  const cs = inner ? getComputedStyle(inner) : null;
  const own = getComputedStyle(item);
  return {
    height: item.offsetHeight,
    margin: own.marginBottom || "0px",
    opacity: own.opacity || "1",
    inner: { transform: cs?.transform && cs.transform !== "none" ? cs.transform : "translate(0px, 0px)", opacity: cs?.opacity || "1" },
  };
}

/** The pending unclip of each opening item. */
const clips = new WeakMap<Element, number>();

function halt(item: HTMLElement): void {
  window.clearTimeout(clips.get(item));
  stop(item);
  if (item.firstElementChild) stop(item.firstElementChild);
}

/** The exit: `swipe` for a row Joe dismissed, a fade for anything that leaves by itself. The item
 *  holds its final frame until the caller removes it. Returns how long that takes. */
export function exitItem(item: HTMLElement, how: "swipe" | "fade", delay: number): number {
  const from = snapshot(item);
  halt(item);
  item.classList.remove("is-new", "is-entering");
  if (reducedMotion()) {
    play(item, [{ opacity: from.opacity }, { opacity: 0 }], { duration: SWIPE_MS, delay, easing: "ease", fill: "both" });
    return delay + SWIPE_MS;
  }
  const inner = item.firstElementChild;
  if (inner) {
    const duration = how === "swipe" ? SWIPE_MS : FADE_MS;
    // The fade runs on its own gentler curve, or the row is invisible before it has visibly travelled.
    play(inner, [{ opacity: from.inner.opacity }, { opacity: 0 }], { duration, delay, easing: "ease", fill: "both" });
    if (how === "swipe") play(inner, [{ transform: from.inner.transform }, { transform: "translateX(105%)" }], { duration, delay, fill: "both" });
  }
  play(item, [{ height: `${from.height}px`, marginBottom: from.margin }, { height: "0px", marginBottom: `-${GAP_PX}px` }],
    { duration: COLLAPSE_MS, delay: delay + COLLAPSE_DELAY_MS, fill: "both" });
  return delay + COLLAPSE_DELAY_MS + COLLAPSE_MS;
}

/** Clips the item to its animating height for as long as it opens. */
function clip(item: HTMLElement, ms: number): void {
  item.classList.add("is-entering");
  window.clearTimeout(clips.get(item));
  clips.set(item, window.setTimeout(() => item.classList.remove("is-entering"), ms));
}

/** An item that arrives after the first draw: its height opens (the neighbours slide apart) and its
 *  content comes from above, or from the side it was swiped to when Joe brings it back. */
export function enterItem(item: HTMLElement, from: "above" | "side", delay = 0): void {
  if (reducedMotion()) {
    play(item, [{ opacity: 0 }, { opacity: 1 }], { duration: ENTER_MS, delay, easing: "ease", fill: "backwards" });
    return;
  }
  const height = item.offsetHeight;
  clip(item, delay + ENTER_MS);
  play(item, [{ height: "0px", marginBottom: `-${GAP_PX}px` }, { height: `${height}px`, marginBottom: "0px" }],
    { duration: ENTER_MS, delay, fill: "backwards" });
  if (item.firstElementChild) {
    play(item.firstElementChild, [{ transform: from === "side" ? "translateX(40%)" : "translateY(-6px)", opacity: 0, offset: 0 }],
      { duration: ENTER_MS, delay: delay + ENTER_LAG_MS, fill: "backwards" });
  }
}

/** Turns an exit around from wherever it got to. */
export function reviveItem(item: HTMLElement): void {
  // Measured while `is-leaving` still clips it: unclipped, a flex item cannot read shorter than its content.
  const from = snapshot(item);
  halt(item);
  item.classList.remove("is-leaving");
  if (reducedMotion()) {
    play(item, [{ opacity: from.opacity }, { opacity: 1 }], { duration: ENTER_MS, easing: "ease" });
    return;
  }
  const height = item.offsetHeight;
  clip(item, ENTER_MS);
  play(item, [{ height: `${from.height}px`, marginBottom: from.margin }, { height: `${height}px`, marginBottom: "0px" }],
    { duration: ENTER_MS });
  if (item.firstElementChild) {
    // The end frame is left out: the row's own style (a muted row is not at full opacity) is the target.
    play(item.firstElementChild, [{ ...from.inner, offset: 0 }], { duration: ENTER_MS });
  }
}
