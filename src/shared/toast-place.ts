// Keeps the bottom-right toast stack above whatever occupies the bottom of the screen. CSS cannot
// know how tall the message box or a question card is, so the height is measured while the stack
// shows something.

const OBSTACLES = ".session-composer, .fab-dial-fab, .heads-bar, #prompt-card-host .prompt-card, #prompt-card-host .prompt-collapsed";
const GAP = 8;
// Enough room for one toast, however tall the thing under it is.
const MIN_ROOM = 160;

let sizes: ResizeObserver | null = null;
// observe() on an already observed node fires again, which would re-measure every frame.
let watched = new WeakSet<Element>();
let nodes: MutationObserver | null = null;
let queued = false;

function measure(stack: HTMLElement): void {
  const column = stack.getBoundingClientRect();
  let top = window.innerHeight;
  for (const el of document.querySelectorAll<HTMLElement>(OBSTACLES)) {
    if (!watched.has(el)) {
      watched.add(el);
      sizes?.observe(el);
    }
    // A covered FAB is hidden by visibility only and still has a box.
    if (el.checkVisibility?.({ visibilityProperty: true }) === false) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.top >= window.innerHeight) continue;
    // Something in another column (a split pane on the left) is not under the stack.
    if (column.width && (r.right <= column.left || r.left >= column.right)) continue;
    top = Math.min(top, r.top);
  }
  if (top >= window.innerHeight) stack.style.removeProperty("--toast-bottom");
  else stack.style.setProperty("--toast-bottom", `${Math.min(window.innerHeight - top + GAP, window.innerHeight - MIN_ROOM)}px`);
}

function stop(): void {
  sizes?.disconnect();
  nodes?.disconnect();
  sizes = nodes = null;
  watched = new WeakSet();
  document.removeEventListener("transitionend", queue, true);
  document.removeEventListener("animationend", queue, true);
  window.removeEventListener("resize", queue);
}

function queue(): void {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    const stack = document.getElementById("toastStack");
    if (stack?.querySelector(":scope > :not([hidden])")) measure(stack);
    else stop();
  });
}

/** Call after anything is added to the stack; it stops watching once the stack is empty. */
export function placeToastStack(): void {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const starting = !nodes;
  if (starting) {
    if (typeof ResizeObserver !== "undefined") sizes = new ResizeObserver(queue);
    nodes = new MutationObserver(queue);
    // The heads bar and cards move by class and transform, which no size observer reports.
    nodes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "data-fab-covered"] });
    document.addEventListener("transitionend", queue, true);
    document.addEventListener("animationend", queue, true);
    window.addEventListener("resize", queue);
  }
  // The first placement lands at once, or the toast would travel up across the send button.
  if (starting) stack.style.transition = "none";
  measure(stack);
  if (starting) {
    void stack.offsetHeight;
    stack.style.transition = "";
  }
}
