// The chat card's slide tracks: how far one slide is, which one is in front, and the picture
// slides' drag, which glides on after the pointer lets go and slows to a stop without snapping.

/** The gap between slides (features-card.css), by track kind. */
const GAP = { media: 10, questions: 16 } as const;
/** Pointer travel under this is a click, not a drag (px). */
const DRAG_FROM = 4;
/** How much of its speed a glide keeps every 16ms. */
const FRICTION = 0.95;
/** A glide slower than this stops (px per ms). */
const STILL = 0.02;
/** A pointer that rested this long before letting go throws nothing (ms). */
const RESTED_MS = 80;
/** How far a drag past an end moves the slides, per pixel of pull. */
const EDGE_GIVE = 0.3;

export const reducedMotion = (): boolean => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const isMedia = (track: HTMLElement): boolean => track.classList.contains("pf-track-media");

/** The distance from one slide to the next, 0 while the track has no layout. */
export function pitchOf(track: HTMLElement): number {
  const first = track.querySelector<HTMLElement>(".pf-slide");
  const width = first?.offsetWidth ?? 0;
  return width > 0 ? width + (isMedia(track) ? GAP.media : GAP.questions) : 0;
}

/** The index of the slide at the track's left edge. */
export function frontIndex(track: HTMLElement): number {
  const pitch = pitchOf(track);
  const last = track.querySelectorAll(".pf-slide").length - 1;
  return pitch > 0 ? Math.max(0, Math.min(last, Math.round(track.scrollLeft / pitch))) : 0;
}

/** The slide nearest the middle of the track: what the footer's Open opens. */
export function middleSlide(track: HTMLElement): HTMLElement | null {
  const mid = track.scrollLeft + track.clientWidth / 2;
  let best: HTMLElement | null = null;
  let off = Infinity;
  for (const s of track.querySelectorAll<HTMLElement>(".pf-slide")) {
    const d = Math.abs(s.offsetLeft - track.offsetLeft + s.offsetWidth / 2 - mid);
    if (d < off) [best, off] = [s, d];
  }
  return best;
}

export function stepTrack(track: HTMLElement, by: 1 | -1): void {
  track.scrollBy?.({ left: by * pitchOf(track), behavior: reducedMotion() ? "auto" : "smooth" });
}

/** Drag to scroll with momentum. A drag, or a press that catches a glide, opens nothing. */
export function wireDrag(track: HTMLElement): void {
  let pointer: number | null = null;
  let from = 0;
  let startAt = 0;
  let lastX = 0;
  let lastT = 0;
  let speed = 0;
  let eats = false;
  let frame = 0;
  const end = (): number => Math.max(0, track.scrollWidth - track.clientWidth);
  const stop = (): void => {
    cancelAnimationFrame(frame);
    frame = 0;
  };

  track.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    eats = frame !== 0;
    stop();
    pointer = e.pointerId;
    from = lastX = e.clientX;
    lastT = e.timeStamp;
    startAt = track.scrollLeft;
    speed = 0;
  });
  track.addEventListener("pointermove", (e) => {
    if (pointer !== e.pointerId) return;
    const dx = e.clientX - from;
    if (!track.classList.contains("is-drag")) {
      if (Math.abs(dx) < DRAG_FROM) return;
      eats = true;
      track.classList.add("is-drag");
      track.setPointerCapture?.(e.pointerId);
    }
    const dt = Math.max(1, e.timeStamp - lastT);
    speed = 0.8 * ((lastX - e.clientX) / dt) + 0.2 * speed;
    lastX = e.clientX;
    lastT = e.timeStamp;
    const want = startAt - dx;
    track.scrollLeft = want;
    const past = want < 0 ? -want : want > end() ? end() - want : 0;
    track.style.setProperty("--pf-over", `${past * EDGE_GIVE}px`);
  });
  const release = (e: PointerEvent): void => {
    if (pointer !== e.pointerId) return;
    pointer = null;
    if (!track.classList.contains("is-drag")) return;
    track.classList.remove("is-drag");
    track.style.removeProperty("--pf-over");
    if (e.type === "pointercancel" || e.timeStamp - lastT > RESTED_MS || reducedMotion()) return;
    // Kept as a float: a scroll offset is rounded, and a slow glide's small steps would be lost.
    let at = track.scrollLeft;
    let then = performance.now();
    const glide = (now: number): void => {
      const dt = Math.min(48, Math.max(0, now - then));
      then = now;
      const want = at + speed * dt;
      at = Math.max(0, Math.min(end(), want));
      track.scrollLeft = at;
      speed *= FRICTION ** (dt / 16);
      frame = at === want && Math.abs(speed) > STILL && track.isConnected ? requestAnimationFrame(glide) : 0;
    };
    frame = requestAnimationFrame(glide);
  };
  track.addEventListener("pointerup", release);
  track.addEventListener("pointercancel", release);
  track.addEventListener("wheel", stop, { passive: true });
  track.addEventListener("click", (e) => {
    if (!eats) return;
    eats = false;
    // The keyboard's Enter clicks with no pointer behind it: it is never a drag's tail.
    if (e.detail === 0) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}
