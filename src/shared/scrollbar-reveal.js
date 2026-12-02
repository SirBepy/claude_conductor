// Marks the box the user is scrolling with data-sb-visible, which is what shows
// its thumb (scrollbar.css). Plain JS with no imports: android/src/scrollbar.js
// is a byte copy, and the preview frames inline this text as a classic script.

export function installScrollbarReveal(doc) {
  const root = doc.documentElement;
  const win = doc.defaultView;
  if (!win || root.classList.contains("cc-sb-js")) return;
  root.classList.add("cc-sb-js");

  const IDLE_MS = 900;
  // A scroll this soon after a wheel, touch or scroll key is the user's; any
  // other one (a transcript following a stream) shows nothing.
  const INPUT_MS = 500;
  const COAST_MS = 4000;
  // Wider than the 10px bar, so the thumb is there before the pointer reaches it.
  const EDGE_PX = 16;
  const KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "];

  const timers = new WeakMap();
  const fades = new WeakMap();
  let input = { at: -Infinity, target: null, touch: false };
  let hovered = null; // the box whose scrollbar edge the pointer is on
  let held = null; // the box whose bar is being dragged

  function fade(el, from, to, duration) {
    fades.get(el)?.cancel();
    if (el.animate) fades.set(el, el.animate([{ "--cc-sb-alpha": from }, { "--cc-sb-alpha": to }], { duration, easing: "ease" }));
  }

  function hide(el) {
    if (el === hovered || el === held || !el.hasAttribute("data-sb-visible")) return;
    el.removeAttribute("data-sb-visible");
    fade(el, 1, 0, 320);
  }

  function rest(el) {
    win.clearTimeout(timers.get(el));
    timers.set(el, win.setTimeout(() => hide(el), IDLE_MS));
  }

  function show(el) {
    if (!el.hasAttribute("data-sb-visible")) {
      el.setAttribute("data-sb-visible", "");
      fade(el, 0, 1, 120);
    }
    rest(el);
  }

  const asElement = (target) => (target && target.nodeType === 1 ? target : root);

  /** The nearest box whose scrollbar strip holds the point. */
  function edgeAt(target, x, y) {
    for (let el = asElement(target); el; el = el.parentElement) {
      const tall = el.scrollHeight > el.clientHeight + 1;
      const wide = el.scrollWidth > el.clientWidth + 1;
      if (!tall && !wide) continue;
      const page = el === root;
      const r = page ? { left: 0, top: 0, right: el.clientWidth, bottom: el.clientHeight } : el.getBoundingClientRect();
      const onX = x >= r.left && x <= r.right && r.bottom - y <= EDGE_PX && y <= r.bottom + EDGE_PX;
      const onY = y >= r.top && y <= r.bottom && r.right - x <= EDGE_PX && x <= r.right + EDGE_PX;
      if (!(tall && onY) && !(wide && onX)) continue;
      const style = win.getComputedStyle(el);
      const scrolls = (v) => v === "auto" || v === "scroll" || (page && v !== "hidden" && v !== "clip");
      if ((tall && onY && scrolls(style.overflowY)) || (wide && onX && scrolls(style.overflowX))) return el;
    }
    return null;
  }

  function hover(el) {
    if (el === hovered) return;
    const left = hovered;
    hovered = el;
    if (left) rest(left);
    if (el) show(el);
  }

  const opts = { capture: true, passive: true };
  const note = (target, touch) => { input = { at: Date.now(), target, touch }; };
  for (const type of ["wheel", "touchstart", "touchmove", "touchend"]) {
    doc.addEventListener(type, (e) => note(e.target, type !== "wheel"), opts);
  }
  doc.addEventListener("keydown", (e) => {
    if (!KEYS.includes(e.key)) return;
    // A key typed into a field scrolls only that field: counted anywhere, every
    // space typed during a reply would light the transcript following it.
    const typing = e.target.isContentEditable || /^(INPUT|TEXTAREA)$/.test(e.target.nodeName);
    note(typing ? e.target : null, false);
  }, opts);

  doc.addEventListener("scroll", (e) => {
    const el = asElement(e.target);
    const recent = Date.now() - input.at < INPUT_MS && (!input.target || el.contains(input.target));
    // A touch flick keeps scrolling long after the finger left.
    const coasting = input.touch && Date.now() - input.at < COAST_MS && el.hasAttribute("data-sb-visible") && el.contains(input.target);
    if (recent || coasting || el === hovered || el === held) show(el);
  }, opts);

  doc.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    if (e.buttons) {
      // A drag (a text selection scrolling its box) counts as the user scrolling.
      note(e.target, false);
      return;
    }
    const was = held;
    held = null;
    if (was) rest(was);
    hover(edgeAt(e.target, e.clientX, e.clientY));
  }, opts);
  doc.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") held = edgeAt(e.target, e.clientX, e.clientY);
  }, opts);
  doc.addEventListener("pointerup", (e) => {
    const was = held;
    held = null;
    if (e.pointerType !== "touch") hover(edgeAt(e.target, e.clientX, e.clientY));
    if (was) rest(was);
  }, opts);
  doc.addEventListener("mouseout", (e) => { if (!e.relatedTarget) hover(null); }, opts);
}

if (typeof document !== "undefined") installScrollbarReveal(document);
