// The Feed's detail rail (docs/chat-dashboard-feed-spec.md, section 12): an underlined detail link in an
// open row opens its detail as a 300px card in a rail LEFT of the Feed, and the dashboard slides right to
// make room (feed-card.css reads `data-fd-rail` on `.cdash-body`). Each card sits beside its own link and a
// card that would overlap the one above is nudged down; several stay open at once; collapsing or dismissing
// the row closes its cards. Where the rail has no room (the one-column window, or a dashboard with no grid)
// the detail unfolds inside its row instead. The card DOM lives here so FeedCard (rows, marks, keys) stays
// the one place that draws the list.

import type { ChatDetail } from "../../../shared/chat/chat-details";
import type { FeedRow } from "../../../shared/chat/dashboard/feed-model";
import { detailKey, nudge, wantedTop, type CardWant } from "../../../shared/chat/dashboard/feed-rail-model";
import { detailCardHtml } from "./feed-html";
import "./feed-rail.css";

/** The one-column breakpoint of chat-dashboard.css (`@media (max-width: 720px)`): below it the dashboard stacks. */
export const ONE_COLUMN_QUERY = "(max-width: 720px)";
/** How long a closing card's exit runs (feed-card.css `.fd-dcard.is-leaving`). */
const LEAVE_MS = 200;

export interface RailDeps {
  /** The row's `.fd-row` element, null while it is not drawn. */
  rowEl(rowKey: string): HTMLElement | null;
  /** Every detail link drawn in the list. */
  links(): HTMLElement[];
  /** The text passes a transcript row gets (code highlight, file links) on a card's body. */
  decorate(root: HTMLElement): void;
  /** A card closed from inside the rail: the row's cached html carried its link tint (and inline card), so it is rebuilt from the new state. */
  closed(rowKey: string): void;
}

/** Below this dashboard width (the pane, not the window: a sidebar or preview narrows it) the rail leaves the
 *  grid one column, since two columns beside a 316px rail would leave the Feed a sliver. */
const STACK_BELOW = 1000;

interface OpenRef {
  rowKey: string;
  id: string;
}

export class FeedRail {
  private readonly openRefs = new Map<string, OpenRef>();
  private readonly cards = new Map<string, HTMLElement>();
  private grid: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private railEl: HTMLElement | null = null;
  private watch: ResizeObserver | null = null;
  private mql: MediaQueryList | null = null;
  private frame: number | null = null;

  constructor(private readonly deps: RailDeps) {}

  /** `host` is the Feed's `.fd-host`, `list` the rows' container (its size moves a link, so a card follows it). */
  attach(host: HTMLElement, list: HTMLElement): void {
    this.detach();
    this.grid = host.closest<HTMLElement>(".cdash-grid");
    this.body = host.closest<HTMLElement>(".cdash-body");
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      this.mql = window.matchMedia(ONE_COLUMN_QUERY);
      this.mql.addEventListener?.("change", this.onMedia);
    }
    if (!this.grid) return;
    const rail = document.createElement("div");
    rail.className = "fd-rail";
    rail.setAttribute("role", "region");
    rail.setAttribute("aria-label", "Details");
    rail.addEventListener("click", this.onClick);
    rail.addEventListener("keydown", this.onKey);
    rail.addEventListener("pointerover", this.onOver);
    rail.addEventListener("pointerleave", this.onLeave);
    this.grid.appendChild(rail);
    this.railEl = rail;
    if (typeof ResizeObserver !== "undefined") {
      this.watch = new ResizeObserver(() => {
        this.sync();
        this.relayout();
      });
      this.watch.observe(this.grid);
      this.watch.observe(list);
    }
  }

  detach(): void {
    this.watch?.disconnect();
    this.watch = null;
    this.mql?.removeEventListener?.("change", this.onMedia);
    this.mql = null;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.railEl?.remove();
    this.railEl = null;
    this.body?.removeAttribute("data-fd-rail");
    this.body = null;
    this.grid = null;
    this.cards.clear();
    this.openRefs.clear();
  }

  /** No room for the rail: an open detail unfolds inside its row. */
  inline(): boolean {
    return !this.railEl || !!this.mql?.matches;
  }

  /** `detailKey`s of the open cards, for the rows' html. */
  keys(): ReadonlySet<string> {
    return new Set(this.openRefs.keys());
  }

  has(rowKey: string, id: string): boolean {
    return this.openRefs.has(detailKey(rowKey, id));
  }

  /** A link was clicked: open its card, or close it when it is open. */
  toggle(row: FeedRow, detail: ChatDetail): void {
    const key = detailKey(row.key, detail.id);
    if (this.openRefs.has(key)) {
      this.close(key);
      return;
    }
    const el = this.build(row, detail);
    this.openRefs.set(key, { rowKey: row.key, id: detail.id });
    this.cards.set(key, el);
    if (this.inline()) this.placeInline(row, el);
    else {
      this.railEl!.appendChild(el);
      this.deps.decorate(el.querySelector<HTMLElement>(".fd-dcard-b")!);
      this.relayout();
    }
    this.sync();
  }

  close(key: string): void {
    const ref = this.openRefs.get(key);
    const el = this.cards.get(key);
    if (!ref) return;
    this.openRefs.delete(key);
    this.cards.delete(key);
    if (el) this.dismissCard(el);
    this.sync();
    this.relayout();
    this.deps.closed(ref.rowKey);
  }

  /** A card opened from the keyboard takes focus, so its x, its text and Esc are one Tab away instead of the whole dashboard. */
  focusCard(rowKey: string, id: string): void {
    this.cards.get(detailKey(rowKey, id))?.focus({ preventScroll: true });
  }

  /** The row is leaving: its cards close, but one unfolded inside it stays in the DOM and goes out with it,
   *  or the rows below would jump by its height before anything moved. */
  releaseRow(rowKey: string): void {
    for (const [key, ref] of [...this.openRefs]) {
      if (ref.rowKey !== rowKey) continue;
      if (this.cards.get(key)?.classList.contains("is-inline")) this.cards.delete(key);
      this.close(key);
    }
  }

  /** The row collapsed: every card of it goes. */
  closeRow(rowKey: string): void {
    for (const [key, ref] of [...this.openRefs]) if (ref.rowKey === rowKey) this.close(key);
  }

  /** Esc on a row's link: its newest open card closes and the link keeps focus. False when the row has none. */
  closeNewestOf(rowKey: string): boolean {
    const mine = [...this.openRefs].filter(([, ref]) => ref.rowKey === rowKey);
    const last = mine[mine.length - 1];
    if (!last) return false;
    this.close(last[0]);
    return true;
  }

  closeAll(): void {
    for (const key of [...this.openRefs.keys()]) this.close(key);
  }

  /** After a draw: a card whose row is gone, folded, or no longer defines its detail closes. */
  prune(rows: ReadonlyMap<string, FeedRow>, openRows: ReadonlySet<string>): void {
    for (const [key, ref] of [...this.openRefs]) {
      const row = rows.get(ref.rowKey);
      // A row gone altogether takes an inline card with it as it leaves (releaseRow), or keeps it while held.
      if (!row && this.inline()) continue;
      if (!row || !openRows.has(ref.rowKey) || !row.details?.some((d) => d.id === ref.id)) this.close(key);
    }
  }

  /** Hover on a card or its link lights the other, and the row. `key` null clears. */
  highlight(key: string | null): void {
    this.body?.querySelectorAll(".is-hl").forEach((n) => n.classList.remove("is-hl"));
    const ref = key ? this.openRefs.get(key) : undefined;
    if (!key || !ref) return;
    this.cards.get(key)?.classList.add("is-hl");
    this.linkOf(ref)?.classList.add("is-hl");
    this.deps.rowEl(ref.rowKey)?.classList.add("is-hl");
  }

  /** The pointer is over `target`: a card or a link of a card that is open lights up, anything else clears. */
  highlightFrom(target: Element | null): void {
    const card = target?.closest<HTMLElement>("[data-fd-card]");
    if (card) return this.highlight(card.dataset.fdCard ?? null);
    const link = target?.closest<HTMLElement>(".fd-dlink");
    const row = link?.closest<HTMLElement>("[data-fd-key]");
    this.highlight(link && row ? detailKey(row.dataset.fdKey ?? "", link.dataset.d ?? "") : null);
  }

  /** Lays the cards out again: after a row moved, the list resized or a card came or went. Once per frame. */
  relayout(): void {
    if (this.frame !== null || this.openRefs.size === 0 || this.inline()) return;
    if (typeof requestAnimationFrame !== "function") {
      this.layout();
      return;
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.layout();
    });
  }

  private layout(): void {
    const grid = this.grid;
    if (!grid || this.inline()) return;
    const top = grid.getBoundingClientRect().top;
    const items: CardWant[] = [];
    let order = 0;
    for (const [key, ref] of this.openRefs) {
      const card = this.cards.get(key);
      if (!card) continue;
      const anchor = this.linkOf(ref) ?? this.deps.rowEl(ref.rowKey);
      const a = anchor?.getBoundingClientRect();
      items.push({ key, want: a ? wantedTop(a.top - top) : 0, height: card.offsetHeight, order: order++ });
    }
    for (const [key, y] of nudge(items)) {
      const card = this.cards.get(key);
      if (card) card.style.top = `${y}px`;
    }
  }

  private linkOf(ref: OpenRef): HTMLElement | null {
    const row = this.deps.rowEl(ref.rowKey);
    return this.deps.links().find((l) => l.dataset.d === ref.id && row?.contains(l)) ?? null;
  }

  private build(row: FeedRow, detail: ChatDetail): HTMLElement {
    const t = document.createElement("template");
    t.innerHTML = detailCardHtml(row, detail, this.inline());
    return t.content.firstElementChild as HTMLElement;
  }

  /** The inline fallback: the card sits under the row's text, in the order the message defines its details. */
  private placeInline(row: FeedRow, el: HTMLElement): void {
    const rowEl = this.deps.rowEl(row.key);
    if (!rowEl) return;
    const order = (row.details ?? []).map((d) => d.id);
    const mine = Array.from(rowEl.querySelectorAll<HTMLElement>(".fd-dcard.is-inline"));
    const at = order.indexOf(el.dataset.d ?? "");
    const next = mine.find((c) => order.indexOf(c.dataset.d ?? "") > at);
    if (next) next.before(el);
    else if (mine.length > 0) mine[mine.length - 1]!.after(el);
    else (rowEl.querySelector(".fd-body") ?? rowEl.querySelector(".fd-top"))?.after(el);
    this.deps.decorate(el.querySelector<HTMLElement>(".fd-dcard-b")!);
  }

  private dismissCard(el: HTMLElement): void {
    if (el.classList.contains("is-inline") || !el.isConnected) {
      el.remove();
      return;
    }
    el.classList.add("is-leaving");
    window.setTimeout(() => el.remove(), LEAVE_MS + 30);
  }

  /** Links draw tinted while their card is open, and the dashboard makes room while the rail has a card. */
  private sync(): void {
    const keys = new Set(this.openRefs.keys());
    for (const l of this.deps.links()) {
      const row = l.closest<HTMLElement>("[data-fd-key]");
      const on = !!row && keys.has(detailKey(row.dataset.fdKey ?? "", l.dataset.d ?? ""));
      l.classList.toggle("is-on", on);
      l.setAttribute("aria-expanded", String(on));
    }
    const railCards = !this.inline() && this.openRefs.size > 0;
    if (railCards) this.body?.setAttribute("data-fd-rail", this.body.clientWidth <= STACK_BELOW ? "stack" : "on");
    else this.body?.removeAttribute("data-fd-rail");
  }

  // ---- Events --------------------------------------------------------------------------

  private readonly onMedia = (): void => {
    // The same detail would have to move between the rail and its row: closing it is simpler than a handover.
    this.closeAll();
  };

  private readonly onClick = (e: MouseEvent): void => {
    const x = (e.target as HTMLElement).closest<HTMLElement>("[data-fd-rail-act='close']");
    if (!x) return;
    e.stopPropagation();
    this.closeFromCard(x);
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-fd-card]");
    if (!card) return;
    // Esc is the card's: the composer's own Esc handling must not also run.
    e.stopPropagation();
    this.closeFromCard(card);
  };

  /** A card closes from its own x or Esc: focus goes back to the link that opened it. */
  closeFromCard(inside: HTMLElement): void {
    const card = inside.closest<HTMLElement>("[data-fd-card]");
    const key = card?.dataset.fdCard;
    const ref = key ? this.openRefs.get(key) : undefined;
    if (!key || !ref) return;
    const link = this.linkOf(ref);
    this.close(key);
    link?.focus({ preventScroll: true });
  }

  private readonly onOver = (e: PointerEvent): void => this.highlightFrom(e.target as HTMLElement);

  private readonly onLeave = (): void => this.highlight(null);
}
