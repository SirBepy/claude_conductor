// The merged Plan card on a main chat: a Doing | Done switch, one line per feature with a trail of
// one kind icon per chat, and the chat card joined under them (chat-card.ts). Owns the DOM inside the
// Plan card's `.pf-top` and `.pf-host` (the dashboard carries both across a redraw of the card), so a
// plan redraw never shuts the open line or loses a half-written reply.

import type { AnchoredPopoverHandle } from "../../../shared/chat/anchored-popover";
import { tierLabel } from "../../../shared/model-name";
import { activeChatOf, trailSlots, type FeatureChat, type FeatureRow, type FeaturesState } from "../../../shared/chat/dashboard/features-model";
import type { SubHoverResolver } from "./sub-hover";
import { ChatCard, type ChatCardDeps } from "./chat-card";
import { reducedMotion } from "./chat-card-track";
import { DONE_SHOWN, doingMark, fillShortAgo, listHtml, switchHtml, type PlanTab } from "./features-html";
import { closeLineMenu, lineContextMenu } from "./features-menu";
import { chatRowsHtml, openRowsPopup } from "./features-popup";
import { WaitLights } from "./features-waits";
import "./features-card.css";

/** Longer than the card's collapse (features-card.css), for a collapse whose end is never reported. */
const COLLAPSE_MS = 400;

/** Whether Joe unfolded Queued, for every main chat's card. In memory only: folded again after a restart. */
export const queueFold = { open: false };

const CARD = `<div class="pf-list"></div><div class="pf-card"><div class="pf-card-clip"><div class="pf-card-in"><div class="pf-hd"></div><div class="pf-box"><div class="pf-in"></div></div><div class="pf-foot" hidden></div></div></div></div>`;

export interface FeaturesDeps extends ChatCardDeps {
  /** "Full history": every day's finished lines, searchable. */
  openHistory(): void;
}

export class FeaturesCard {
  private top: HTMLElement | null = null;
  private host: HTMLElement | null = null;
  private state: FeaturesState = { rows: [] };
  /** Which lines are listed, and the open line's key. In memory only: one click to get back after a reload. */
  private tab: PlanTab = "doing";
  /** The list Joe chose on the switch, which no redraw takes from him. Null follows the work: Doing
   *  while it has lines, else Done, except that an open line keeps its own list until it is shut or
   *  leaves it. A held Doing is let go once it has lines again, so the next time it empties the card
   *  moves to Done. */
  private held: PlanTab | null = null;
  private open: string | null = null;
  /** The chat Joe picked on each line; without a pick the line shows the one that needs him or works. */
  private readonly pick = new Map<string, string>();
  private html = { list: "" };
  private readonly card: ChatCard;
  private readonly lights = new WaitLights(() => this.listed());
  /** Icon slots a many-chat trail has at the list's width (`trailSlots`). */
  private slots = trailSlots(0);
  private ro: ResizeObserver | null = null;
  /** The open line's chat list, redrawn against the new button after a redraw under it. */
  private popup: { handle: AnchoredPopoverHandle; sig: string } | null = null;
  /** Ends a collapse under way: the card keeps its content until it has shut. */
  private closing: (() => void) | null = null;
  private disposed = false;

  constructor(private readonly deps: FeaturesDeps) {
    this.card = new ChatCard(deps);
  }

  /** Draws into the Plan card `section`. */
  update(section: HTMLElement, state: FeaturesState): void {
    const top = section.querySelector<HTMLElement>(".pf-top");
    const host = section.querySelector<HTMLElement>(".pf-host");
    if (!top || !host) return;
    if (this.host !== host || this.top !== top) {
      // The Plan card was rebuilt around new hosts: the old DOM went with them.
      this.html = { list: "" };
      this.card.clear();
      this.top = top;
      this.host = host;
      host.innerHTML = CARD;
      // The fade is a class that leaves at animationend: the Plan card's redraw carries this host out of the
      // document and back, which would replay an animation tied to the element itself.
      host.classList.add("is-enter");
      const done = (e: AnimationEvent): void => {
        if (e.target !== host) return;
        host.classList.remove("is-enter");
        host.removeEventListener("animationend", done);
      };
      host.addEventListener("animationend", done);
      host.addEventListener("contextmenu", (e) => lineContextMenu(e, () => this.listed(), { previews: () => this.deps.previews(), instance: (id) => this.deps.instance(id) }));
      // A card resized across a width bucket re-fits every trail.
      this.ro?.disconnect();
      const list = host.querySelector<HTMLElement>(".pf-list")!;
      this.lights.attach(list);
      this.ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { if (trailSlots(list.clientWidth) !== this.slots) this.draw(); }) : null;
      this.ro?.observe(list);
    }
    this.state = state;
    this.draw();
  }

  /** The card has no lines to own any more (it is no main chat, or its briefs are being read). */
  detach(): void {
    this.popup?.handle.close();
    closeLineMenu();
    this.ro?.disconnect();
    this.ro = null;
    this.endCollapse();
    this.card.clear();
    this.top = null;
    this.host = null;
    this.state = { rows: [] };
    this.html = { list: "" };
    // The open line is kept: a card hidden while a new sub's brief is read comes back as Joe left it.
  }

  dispose(): void {
    this.disposed = true;
    this.detach();
    this.card.dispose();
  }

  /** The hover card's lines for a trail icon: the sub's own state and step. */
  readonly hoverOf: SubHoverResolver = (id) => {
    const c = this.chatOf(id);
    if (!c?.item.hover) return null;
    return { name: c.name, tier: tierLabel(c.item.model, c.item.effort), kind: c.item.kind, hover: c.item.hover, startedAt: c.item.startedAt };
  };

  private chatOf(id: string): FeatureChat | null {
    for (const r of [...this.state.rows, ...(this.state.done ?? [])]) {
      const c = r.chats.find((x) => x.id === id);
      if (c) return c;
    }
    return null;
  }

  private listed(): readonly FeatureRow[] {
    return this.tab === "doing" ? this.state.rows : (this.state.done ?? []).slice(0, DONE_SHOWN);
  }

  private openRow(): FeatureRow | null {
    return this.open === null ? null : this.listed().find((r) => r.key === this.open) ?? null;
  }

  private selOf = (row: FeatureRow): FeatureChat => {
    const id = this.pick.get(row.key);
    const picked = row.chats.find((c) => c.id === id);
    if (picked) return picked;
    // The chat Joe is writing to stays shown when another chat of the line starts asking: switching
    // would drop the message box and its text under his hands. An untouched box or a finished chat
    // never holds the card, so a chat that needs him still takes over.
    const writing = this.open === row.key ? this.card.writingTo() : null;
    return row.chats.find((c) => c.id === writing && c.state !== "queued" && c.state !== "done") ?? activeChatOf(row);
  };

  // ---- Drawing ------------------------------------------------------------------------------

  private draw(measured = false, swapping = false): void {
    const { top, host } = this;
    if (!top || !host || this.disposed) return;
    const list = host.querySelector<HTMLElement>(".pf-list")!;
    const working = this.state.rows.length > 0;
    if (working && this.held === "doing") this.held = null;
    const kept = this.openRow() ? this.tab : null;
    const tab = this.held ?? kept ?? (working ? "doing" : "done");
    // The first lines of a card have nothing to swap from.
    const swap = swapping || (tab !== this.tab && this.html.list !== "");
    this.tab = tab;
    if (this.open !== null && !this.openRow()) this.open = null;

    this.drawTop(top);

    this.slots = trailSlots(list.clientWidth);
    // Drawn shut: which line is open is marked on the nodes afterwards (`mark`), so opening one
    // transitions instead of replacing the line under the pointer.
    const listNow = listHtml(this.tab, this.state, { open: null, selOf: this.selOf, slots: this.slots });
    if (listNow !== this.html.list) {
      const scroll = list.querySelector<HTMLElement>(".pf-dl")?.scrollTop ?? 0;
      const held = this.focusMark(list);
      list.innerHTML = listNow;
      this.html.list = listNow;
      // Marked before anything reads the layout: new nodes must not play the open transition again.
      this.mark(list);
      // A list with no width yet (the host was just built) is measured once it has lines.
      if (!measured && trailSlots(list.clientWidth) !== this.slots) {
        this.html.list = "";
        this.draw(true, swap);
        return;
      }
      const lines = list.querySelector<HTMLElement>(".pf-dl");
      if (lines) lines.scrollTop = scroll;
      fillShortAgo(list);
      held?.();
      if (swap) {
        list.classList.remove("is-swap");
        // Read the layout so the class re-added below starts the fade again.
        void list.offsetWidth;
        list.classList.add("is-swap");
      }
    } else this.mark(list);
    this.drawCard(host);
    this.reopenChats();
  }

  private drawTop(top: HTMLElement): void {
    const dot = this.tab === "done" && this.state.rows.some((r) => r.chats.some((c) => c.state === "working" || c.state === "asking"));
    const empty = this.state.rows.length === 0;
    if (!top.querySelector(".pf-tabs")) {
      top.innerHTML = switchHtml(this.tab, dot, empty);
      return;
    }
    for (const b of top.querySelectorAll<HTMLElement>(".pf-tab")) b.setAttribute("aria-pressed", String(b.dataset.tab === this.tab));
    top.querySelector(".pf-tdot")?.classList.toggle("is-on", dot);
    const doing = top.querySelector<HTMLElement>('.pf-tab[data-tab="doing"]')!;
    const mark = doingMark(empty);
    doing.classList.toggle("is-empty", empty);
    doing.querySelector("i")!.className = mark.icon;
    if (mark.tip) doing.title = mark.tip;
    else doing.removeAttribute("title");
  }

  /** Writes the open line and the shown chat's icon (or the +N that holds it) onto the drawn lines. */
  private mark(list: HTMLElement): void {
    const open = this.openRow();
    const sel = open ? this.selOf(open).id : null;
    for (const feat of list.querySelectorAll<HTMLElement>(".pf-feat")) {
      const on = open !== null && feat.dataset.feat === open.key;
      feat.classList.toggle("is-open", on);
      feat.querySelector(".pf-row")?.setAttribute("aria-expanded", String(on));
      let shown = false;
      for (const b of feat.querySelectorAll<HTMLElement>(".pf-ti")) {
        const is = on && b.dataset.chat === sel;
        shown ||= is;
        b.classList.toggle("is-sel", is);
        b.setAttribute("aria-pressed", String(is));
      }
      feat.querySelector(".pf-fold")?.classList.toggle("is-sel", on && !shown);
    }
    const queue = list.querySelector<HTMLElement>(".pf-queue");
    if (queue) {
      const unfolded = this.queueShown();
      queue.classList.toggle("is-open", unfolded);
      queue.querySelector(".pf-qhd")!.setAttribute("aria-expanded", String(unfolded));
      queue.querySelector(".pf-qwrap")!.toggleAttribute("inert", !unfolded);
    }
    this.lights.paint();
  }

  /** Unfolded by Joe, or holding the open line (one that went to wait while it was open). */
  private queueShown(): boolean {
    return queueFold.open || this.openRow()?.inQueue === true;
  }

  private focusMark(list: HTMLElement): (() => void) | null {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !list.contains(el) || !el.dataset.act) return null;
    const pick = `[data-act="${el.dataset.act}"]` + (["feat", "chat"] as const).map((k) => (el.dataset[k] ? `[data-${k}="${CSS.escape(el.dataset[k]!)}"]` : "")).join("");
    return () => list.querySelector<HTMLElement>(pick)?.focus({ preventScroll: true });
  }

  /** Opens the joined chat card on the open line's chat, or shuts it. */
  private drawCard(host: HTMLElement): void {
    const card = host.querySelector<HTMLElement>(".pf-card")!;
    const inner = card.querySelector<HTMLElement>(".pf-card-in")!;
    const row = this.openRow();
    if (row) {
      this.endCollapse();
      card.classList.add("is-open");
      card.removeAttribute("inert");
      this.card.show(inner, this.selOf(row));
      return;
    }
    if (!card.classList.contains("is-open")) return;
    this.card.letGo();
    card.classList.remove("is-open");
    card.setAttribute("inert", "");
    this.endCollapse();
    if (reducedMotion()) {
      this.card.clear();
      return;
    }
    const shut = (e?: TransitionEvent): void => {
      if (e && (e.target !== card || e.propertyName !== "grid-template-rows")) return;
      this.endCollapse();
      this.card.clear();
    };
    const timer = setTimeout(() => shut(), COLLAPSE_MS);
    card.addEventListener("transitionend", shut);
    this.closing = () => {
      clearTimeout(timer);
      card.removeEventListener("transitionend", shut);
    };
  }

  private endCollapse(): void {
    this.closing?.();
    this.closing = null;
  }

  // ---- Clicks -------------------------------------------------------------------------------

  /** Handles a click on one of the card's `data-act`s; true when it was one of them. */
  act(name: string, t: HTMLElement): boolean {
    switch (name) {
      case "pf-tab": {
        this.held = t.dataset.tab === "done" ? "done" : "doing";
        // An open line keeps its own list showing, so switching lists has to shut it.
        if (this.held !== this.tab) this.open = null;
        this.draw();
        return true;
      }
      case "pf-feat": {
        const key = t.dataset.feat ?? "";
        this.open = this.open === key ? null : key;
        this.draw();
        return true;
      }
      case "pf-queue": {
        const unfolded = this.queueShown();
        queueFold.open = !unfolded;
        // Folding away the open line shuts it.
        if (unfolded && this.openRow()?.inQueue) this.open = null;
        this.draw();
        return true;
      }
      case "pf-chat":
        this.pick.set(t.dataset.feat ?? "", t.dataset.chat ?? "");
        this.open = t.dataset.feat ?? null;
        this.draw();
        return true;
      case "pf-fold":
        this.popup?.handle.close();
        this.open = t.dataset.feat ?? null;
        this.draw();
        this.openChats(true);
        return true;
      case "pf-dd-chat":
        if (this.popup) this.popup.handle.close();
        else this.openChats(true);
        return true;
      case "pf-history":
        this.deps.openHistory();
        return true;
      default:
        return this.card.act(name, t);
    }
  }

  private openChats(focus: boolean | string, scroll = -1): void {
    const row = this.openRow();
    const anchor = this.host?.querySelector<HTMLElement>(".pf-dd-chat");
    if (!row || !anchor) return;
    anchor.setAttribute("aria-expanded", "true");
    const rows = chatRowsHtml(row.chats, this.selOf(row).id);
    const handle = openRowsPopup({
      anchor,
      title: `${row.chats.length} ${row.chats.length === 1 ? "chat" : "chats"}`,
      heading: true,
      rows,
      focus,
      // A list redrawn under an open one is the same list: no enter animation, same scroll.
      still: scroll >= 0,
      scroll,
      pick: (id) => {
        this.pick.set(row.key, id);
        this.draw();
        this.host?.querySelector<HTMLElement>(".pf-dd-chat")?.focus({ preventScroll: true });
      },
      onClose: () => {
        if (this.popup?.handle === handle) this.popup = null;
        anchor.setAttribute("aria-expanded", "false");
        if (anchor.isConnected && (!document.activeElement || document.activeElement === document.body)) anchor.focus({ preventScroll: true });
      },
    });
    this.popup = { handle, sig: rows };
  }

  /** A chat that changed its name, step or place while the list was open says so in it. */
  private reopenChats(): void {
    const p = this.popup;
    if (!p) return;
    const row = this.openRow();
    if (row && chatRowsHtml(row.chats, this.selOf(row).id) === p.sig) return;
    const held = document.activeElement?.closest<HTMLElement>(".pf-pop-row")?.dataset.key ?? false;
    const scroll = document.querySelector<HTMLElement>(".pf-pop:not(.is-out)")?.scrollTop ?? 0;
    p.handle.close();
    this.openChats(held, scroll);
  }
}
