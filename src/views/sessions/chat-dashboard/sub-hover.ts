// The hover card on a sub's avatar or trail icon (docs/chat-dashboard-design.md, "Seeing
// what subs are doing"). It replaces the avatar's native `title`, which could only
// say one line. The chrome is the sidebar row card's (sidebar-hover-card.css), the
// lines come from buildSubHoverCardHtml. Desktop only, like the sidebar's card: a
// finger cannot hover, and the avatar keeps its aria-label.

import "../sidebar-hover-card.css";
import { invoke } from "../../../shared/ipc";
import { isRemote } from "../../../shared/transport";
import type { ContextStatus } from "../../../types/ipc.generated";
import { ctxPctOf, ctxStatusCache } from "../session-statusbar-helpers";
import { buildSubHoverCardHtml, type SubHoverInput } from "../sidebar-hover-card-html";

const SHOW_DELAY_MS = 350;
const PAD = 8;

/** What the card needs besides the clock and the context figure, or null when the sub is gone. */
export type SubHoverResolver = (subId: string) => Omit<SubHoverInput, "contextPct" | "now"> | { html: string } | null;

let card: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let current: string | null = null;
let pending: string | null = null;

function ensureCard(): HTMLElement {
  if (card?.isConnected) return card;
  card = document.createElement("div");
  card.className = "info-tooltip cc-row-card sx-hover-card";
  card.setAttribute("role", "tooltip");
  document.body.appendChild(card);
  return card;
}

export function hideSubHover(): void {
  if (timer) clearTimeout(timer);
  if (ticker) clearInterval(ticker);
  timer = null;
  ticker = null;
  current = null;
  pending = null;
  if (card) card.style.display = "none";
}

/** Under the avatar, or above it when the window ends first; clamped sideways. */
function place(anchor: HTMLElement, el: HTMLElement): void {
  const a = anchor.getBoundingClientRect();
  const t = el.getBoundingClientRect();
  let top = a.bottom + PAD;
  if (top + t.height > window.innerHeight - PAD) top = Math.max(PAD, a.top - t.height - PAD);
  const left = Math.max(PAD, Math.min(a.left + a.width / 2 - t.width / 2, window.innerWidth - PAD - t.width));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function contextPct(id: string): number | null {
  return ctxPctOf(ctxStatusCache.get(id));
}

function render(anchor: HTMLElement, id: string, resolve: SubHoverResolver): void {
  const input = resolve(id);
  if (!input) return hideSubHover();
  const el = ensureCard();
  el.dataset.sub = id;
  // A chat that is no sub (the main chat) brings its sidebar row card as finished markup.
  if ("html" in input) {
    delete el.dataset.kind;
    el.innerHTML = input.html;
  } else {
    el.dataset.kind = input.kind;
    el.innerHTML = buildSubHoverCardHtml({ ...input, contextPct: contextPct(id), now: Date.now() });
  }
  el.style.display = "block";
  place(anchor, el);
}

/** Which element the card hangs on and how it names its sub: a sub avatar (sub-avatar.ts) by default. */
export interface SubHoverTarget {
  selector: string;
  idOf: (el: HTMLElement) => string | undefined;
}

const AVATAR: SubHoverTarget = { selector: ".sx-av", idOf: (el) => el.dataset.sub };

function show(anchor: HTMLElement, id: string, resolve: SubHoverResolver, target: SubHoverTarget, host: HTMLElement): void {
  // A redraw replaces the element under the pointer, before the card is up or while it is.
  const follow = (): boolean => {
    if (anchor.isConnected) return true;
    const next = [...host.querySelectorAll<HTMLElement>(target.selector)].find((el) => el.isConnected && target.idOf(el) === id);
    if (next) anchor = next;
    return !!next;
  };
  if (!follow()) return hideSubHover();
  current = id;
  pending = null;
  render(anchor, id, resolve);
  // Time running and "18s ago" tick; the daemon's row only changes when the sub does.
  // The card draws a row again when the sub's state changes, replacing the avatar under the pointer:
  // follow it to the new one instead of dropping the card, which would not come back until the
  // pointer left and returned.
  ticker = setInterval(() => {
    if (!follow()) return hideSubHover();
    render(anchor, id, resolve);
  }, 1000);
  // The context figure is a daemon computation that arrives after the card is up.
  const shown = contextPct(id);
  void invoke<ContextStatus | null>("context_status", { sessionId: id })
    .then((r) => {
      if (!r) return;
      ctxStatusCache.set(id, r);
      if (ctxPctOf(r) !== shown && current === id && anchor.isConnected) render(anchor, id, resolve);
      // A disconnected anchor is picked up by the ticker on its next tick.
    })
    .catch(() => { /* no transcript yet: the line stays absent */ });
}

/** Wires the card to every `target` element under `host` (a sub avatar's `.sx-av` by default).
 *  Safe to call once per host. */
export function attachSubHover(host: HTMLElement, resolve: SubHoverResolver, target: SubHoverTarget = AVATAR): void {
  const canHover = typeof window.matchMedia !== "function" || window.matchMedia("(hover: hover)").matches;
  if (isRemote() || !canHover) return;
  host.addEventListener("mouseover", (e) => {
    const av = (e.target as HTMLElement).closest<HTMLElement>(target.selector);
    const id = av ? target.idOf(av) : undefined;
    if (!av || !id) return hideSubHover();
    // Moving between the avatar's own children fires mouseover again; the pending show stands.
    if (id === current || id === pending) return;
    hideSubHover();
    pending = id;
    timer = setTimeout(() => show(av, id, resolve, target, host), SHOW_DELAY_MS);
  });
  host.addEventListener("mouseleave", hideSubHover);
  host.addEventListener("mousedown", hideSubHover);
  host.addEventListener("contextmenu", hideSubHover);
}
