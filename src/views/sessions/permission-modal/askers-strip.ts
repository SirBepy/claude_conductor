/**
 * The asker picker's in-place patch, shared by the question card and the secret
 * card. Another chat asking (or settling) must change the picker under Joe's
 * cursor without rebuilding the card, so the strip is reconciled by chip instead of
 * replaced: a chip that stays keeps its node (and so its hover and focus), a new
 * one fades in, a gone one fades out and the others slide into its gap, and the
 * whole strip opens or closes by rows (0fr <-> 1fr). Nothing here runs on the
 * card's first render, which draws the strip as it is.
 */

import { afterPaint } from "../../../shared/after-paint";
import { askersStripHtml } from "./question-ui-templates";
import { openCardMenu, type CardMenu } from "./card-menu";
import { escapeHtml } from "../../../shared/escape-html";
import type { AskerChip } from "./types";

// Mirrors --motion-fast / --motion-base (tokens.css) in permission-modal-askers.css.
const CHIP_MS = 150;
const STRIP_MS = 200;

// Two frames so the start state is painted once; afterPaint also runs it when frames are paused.
const nextFrame = (fn: () => void): void => afterPaint(fn, 2);

function parse(html: string): HTMLElement | null {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  return tpl.content.firstElementChild as HTMLElement | null;
}

function chipsOf(row: Element): HTMLElement[] {
  return [...row.querySelectorAll<HTMLElement>(":scope > .prompt-asker")];
}

/** Slides every chip still on screen from where it was to where it is, so a chip
 *  that came or went moves its neighbours by a transition instead of a jump. */
function flip(row: HTMLElement, before: Map<string, DOMRect>): void {
  for (const chip of chipsOf(row)) {
    const was = before.get(chip.dataset.asker ?? "");
    if (!was || chip.classList.contains("is-leaving")) continue;
    const now = chip.getBoundingClientRect();
    const dx = was.left - now.left;
    const dy = was.top - now.top;
    if (!dx && !dy) continue;
    chip.style.transition = "none";
    chip.style.transform = `translate(${dx}px, ${dy}px)`;
    chip.getBoundingClientRect();
    chip.style.transition = "";
    chip.style.transform = "";
  }
}

function reconcile(row: HTMLElement, nextRow: HTMLElement): void {
  const before = new Map(chipsOf(row).map((c) => [c.dataset.asker ?? "", c.getBoundingClientRect()]));
  const live = new Map(chipsOf(row).filter((c) => !c.classList.contains("is-leaving")).map((c) => [c.dataset.asker ?? "", c]));
  const wanted = chipsOf(nextRow);
  const wantedKeys = new Set(wanted.map((c) => c.dataset.asker ?? ""));
  // The next chip that is meant to stay, skipping any still fading out.
  const stayingFrom = (el: Element | null): Element | null => {
    while (el?.classList.contains("is-leaving")) el = el.nextElementSibling;
    return el;
  };
  let cursor = stayingFrom(row.firstElementChild);
  let added = false;
  for (const fresh of wanted) {
    const have = live.get(fresh.dataset.asker ?? "");
    let el: HTMLElement = fresh;
    if (have) {
      el = have;
      // Same chip, new numbers: only touch what changed, so a hovered chip keeps its state.
      // A chip still fading in keeps its is-new class, or a patch inside the fade would snap it.
      const cls = have.classList.contains("is-new") ? `${fresh.className} is-new` : fresh.className;
      if (have.className !== cls) have.className = cls;
      if (have.title !== fresh.title) have.title = fresh.title;
      if (have.dataset.task !== fresh.dataset.task) {
        if (fresh.dataset.task === undefined) delete have.dataset.task;
        else have.dataset.task = fresh.dataset.task;
      }
      if (have.getAttribute("aria-pressed") !== fresh.getAttribute("aria-pressed")) have.setAttribute("aria-pressed", fresh.getAttribute("aria-pressed") ?? "false");
      if (have.innerHTML !== fresh.innerHTML) have.innerHTML = fresh.innerHTML;
    } else {
      fresh.classList.add("is-new");
      fresh.addEventListener("animationend", () => fresh.classList.remove("is-new"), { once: true });
      added = true;
    }
    if (el === cursor) cursor = stayingFrom(el.nextElementSibling);
    else row.insertBefore(el, cursor);
  }
  let left = false;
  for (const [key, chip] of live) {
    if (wantedKeys.has(key)) continue;
    left = true;
    chip.classList.add("is-leaving");
    chip.setAttribute("tabindex", "-1");
    setTimeout(() => {
      const rects = new Map(chipsOf(row).map((c) => [c.dataset.asker ?? "", c.getBoundingClientRect()]));
      chip.remove();
      markEdges(row);
      flip(row, rects);
    }, CHIP_MS);
  }
  if (added && !left) flip(row, before);
}

/** The strip that held the keyboard is going: with focus on the page, the card's
 *  own keys would stop reaching it. */
function keepKeyboard(card: HTMLElement): void {
  const next = [".prompt-panel.is-active input:checked", ".prompt-panel.is-active input", "textarea", "input", '[data-act="primary"]']
    .map((sel) => card.querySelector<HTMLElement>(sel))
    .find(Boolean);
  next?.focus({ preventScroll: true });
}

/**
 * Brings `card`'s picker in line with `chips`: opens it, patches it, or closes it.
 * `onPick` is wired once per chip click (the buttons are delegated through the row,
 * so a reconciled chip needs no new listener). Returns whether a strip now shows,
 * which the caller needs to hide or restore its own "from" chip.
 */
export function patchAskersStrip(
  card: HTMLElement,
  chips: AskerChip[] | null,
  onPick: (askerId: string) => void,
): boolean {
  const html = askersStripHtml(chips);
  const wrap = card.querySelector<HTMLElement>(":scope > .prompt-askers-wrap");
  if (!html) {
    const list = card.querySelector(".prompt-menu--chats");
    const held = Boolean(wrap?.contains(document.activeElement) || list?.contains(document.activeElement));
    chatLists.get(card)?.close();
    if (held) keepKeyboard(card);
    if (!wrap || wrap.classList.contains("is-closing")) return false;
    wrap.classList.add("is-closing");
    const drop = (): void => { if (wrap.classList.contains("is-closing")) wrap.remove(); };
    wrap.addEventListener("transitionend", (e) => { if (e.target === wrap) drop(); }, { once: true });
    setTimeout(drop, STRIP_MS + 120);
    return false;
  }
  const next = parse(html);
  if (!next) return true;
  if (!wrap) {
    next.classList.add("is-opening");
    card.querySelector(".prompt-card__handle")?.after(next);
    wireRow(next, onPick);
    // Two frames: the 0fr state has to be painted once or the browser skips the transition.
    nextFrame(() => next.classList.remove("is-opening"));
    return true;
  }
  // Coming back while it was closing reverses the same transition from where it is.
  wrap.classList.remove("is-closing");
  const row = wrap.querySelector<HTMLElement>(".prompt-askers__row");
  const nextRow = next.querySelector<HTMLElement>(".prompt-askers__row");
  if (row && nextRow) reconcile(row, nextRow);
  const total = wrap.querySelector<HTMLElement>(".prompt-askers__count");
  const nextTotal = next.querySelector<HTMLElement>(".prompt-askers__count");
  if (total && nextTotal && total.innerHTML !== nextTotal.innerHTML) {
    total.innerHTML = nextTotal.innerHTML;
    total.title = nextTotal.title;
    total.setAttribute("aria-label", nextTotal.title);
  }
  wireRow(wrap, onPick);
  refreshChatsList(card, wrap);
  return true;
}

const chatLists = new WeakMap<Element, CardMenu>();

/** The list of every chat asking, read off the tabs themselves so it can never
 *  disagree with them. */
function chatRows(wrap: HTMLElement): { title: string; html: string } {
  const chips = [...wrap.querySelectorAll<HTMLElement>(".prompt-asker:not(.is-leaving)")];
  const html = chips.map((chip) => {
    const icon = chip.querySelector("i")?.cloneNode(true) as HTMLElement | undefined;
    icon?.classList.add("prompt-menu__kind");
    const name = chip.querySelector(".prompt-asker__name")?.textContent ?? "";
    const count = chip.querySelector(".prompt-asker__count")?.textContent;
    const task = chip.dataset.task;
    const current = chip.classList.contains("is-active");
    return `<button type="button" role="menuitem" class="prompt-menu__row${current ? " is-current" : ""}" data-asker="${escapeHtml(chip.dataset.asker ?? "")}"${current ? ` aria-current="true"` : ""}>${icon?.outerHTML ?? ""}<span class="prompt-menu__two"><span class="prompt-menu__title">${escapeHtml(name)}</span>${task ? `<small class="prompt-menu__sub">${escapeHtml(task)}</small>` : ""}</span>${count ? `<span class="prompt-menu__count">${escapeHtml(count)}</span>` : ""}</button>`;
  }).join("");
  return { title: `${chips.length} chats asking`, html };
}

/** A chat that asks or settles while the list is open changes the list too. */
function refreshChatsList(card: HTMLElement, wrap: HTMLElement): void {
  const menu = card.querySelector<HTMLElement>(".prompt-menu--chats:not(.is-closing)");
  const scroll = menu?.querySelector<HTMLElement>(".prompt-menu__scroll");
  const title = menu?.querySelector<HTMLElement>(".prompt-menu__head span");
  if (!menu || !scroll || !title) return;
  const next = chatRows(wrap);
  const focused = menu.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.asker : undefined;
  title.textContent = next.title;
  scroll.innerHTML = next.html;
  // The thumb over the rows is sized on scroll.
  scroll.dispatchEvent(new Event("scroll"));
  if (focused === undefined) return;
  const rows = [...scroll.querySelectorAll<HTMLElement>(".prompt-menu__row")];
  (rows.find((r) => r.dataset.asker === focused) ?? rows[0])?.focus({ preventScroll: true });
}

function openChatsList(wrap: HTMLElement, trigger: HTMLElement, onPick: (askerId: string) => void): void {
  const card = wrap.closest<HTMLElement>(".prompt-card");
  if (!card) return;
  if (trigger.getAttribute("aria-expanded") === "true") return;
  const rows = chatRows(wrap);
  chatLists.set(card, openCardMenu({
    card,
    trigger,
    className: "prompt-menu--chats",
    label: "Chats asking",
    headHtml: `<div class="prompt-menu__head"><span>${rows.title}</span><button type="button" class="icon-btn-sq prompt-icon-btn" data-menu-close title="Close" aria-label="Close"><i class="ph ph-x"></i></button></div>`,
    rowsHtml: rows.html,
    // A dialog on desktop; the phone's CSS makes the list fill the card.
    modal: !window.matchMedia?.("(max-width: 768px)").matches,
    onPick: (row) => {
      const id = row.dataset.asker;
      if (id && !row.classList.contains("is-current")) onPick(id);
    },
    onClose: () => { chatLists.delete(card); },
  }));
}

const measured = new WeakSet<Element>();

/** The total shows only while some tab is out of view. Measured against the whole
 *  bar, not the row, so the button's own width never decides whether it shows. */
function markOverflow(row: HTMLElement): void {
  const bar = row.parentElement;
  if (!bar) return;
  const over = row.scrollWidth > bar.clientWidth + 1;
  // A strip drawn already overflowing shows the button as it is; a later one fades it in.
  const fresh = over && measured.has(bar) && !bar.classList.contains("is-overflowing");
  measured.add(bar);
  if (fresh) bar.classList.add("is-fading-in");
  if (!over) bar.classList.remove("is-fading-in");
  const had = bar.classList.contains("is-overflowing");
  const total = bar.querySelector(".prompt-askers__count");
  const card = bar.closest<HTMLElement>(".prompt-card");
  const list = card && chatLists.get(card);
  // The button, or its open list, can be holding the keyboard when it hides.
  const held = Boolean(total && total === document.activeElement) || Boolean(card?.querySelector(".prompt-menu--chats")?.contains(document.activeElement));
  bar.classList.toggle("is-overflowing", over);
  if (over || !had || !card) return;
  list?.close();
  if (held) keepKeyboard(card);
}

/** Marks the edges that have tabs hidden behind them. */
function markEdges(row: HTMLElement): void {
  markOverflow(row);
  row.classList.toggle("has-more-left", row.scrollLeft > 1);
  row.classList.toggle("has-more-right", row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
}

const fitted = new WeakSet<Element>();

/** Keeps the active tab in view and lets a mouse wheel scroll the row. */
function fitRow(row: HTMLElement): void {
  if (!fitted.has(row)) {
    fitted.add(row);
    row.addEventListener("scroll", () => markEdges(row), { passive: true });
    // A window or panel resize changes what fits. The bar, not the row: the
    // total showing or hiding resizes the row, which would feed the observer.
    if (typeof ResizeObserver === "function" && row.parentElement) new ResizeObserver(() => markEdges(row)).observe(row.parentElement);
    row.addEventListener("wheel", (e) => {
      if (!e.deltaY || row.scrollWidth <= row.clientWidth) return;
      e.preventDefault();
      row.scrollLeft += e.deltaY;
    }, { passive: false });
  }
  // scrollLeft, not scrollIntoView: that would scroll the card and the page too.
  const settle = (): void => {
    const on = row.querySelector<HTMLElement>(".prompt-asker.is-active");
    if (on) {
      const r = row.getBoundingClientRect();
      const o = on.getBoundingClientRect();
      if (o.left < r.left + 28 || o.right > r.right - 28) row.scrollLeft += o.left - r.left - (row.clientWidth - o.width) / 2;
    }
    markEdges(row);
  };
  settle();
  nextFrame(settle);
}

/** One delegated click listener per strip (a re-wire replaces, never stacks). */
const wired = new WeakMap<Element, (e: Event) => void>();
export function wireRow(wrap: HTMLElement, onPick: (askerId: string) => void): void {
  const row = wrap.querySelector<HTMLElement>(".prompt-askers__row");
  if (!row) return;
  fitRow(row);
  const prev = wired.get(wrap);
  if (prev) wrap.removeEventListener("click", prev);
  const handler = (e: Event): void => {
    const total = (e.target as Element).closest<HTMLButtonElement>(".prompt-askers__count");
    if (total) return openChatsList(wrap, total, onPick);
    const btn = (e.target as Element).closest<HTMLButtonElement>(".prompt-asker");
    const id = btn?.dataset.asker;
    if (id && btn && !btn.classList.contains("is-active") && !btn.classList.contains("is-leaving")) onPick(id);
  };
  wired.set(wrap, handler);
  wrap.addEventListener("click", handler);
}
