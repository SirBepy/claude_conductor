// The Feed zone (docs/chat-dashboard-feed-spec.md): Claude's messages to Joe as colour-edged rows.
// It owns the DOM inside the zone's fixed `.fd-host` like the Answers and Subchats cards do, so a
// re-derive never wipes an open row, a half-read Context fold or a row mid-animation: the rows are
// kept by key and only the ones whose markup changed are replaced.
//
// Behaviour kept here: click opens a row (every row starts closed), x or Delete dismisses with an
// animated exit, Ctrl+Z restores the last dismiss from an in-memory stack, the eye shows dismissed
// rows muted with their reason, Dismiss all lives on the header strip's hover, the Context fold
// (Joe's own messages only) reads the chat's transcript through `feed_context`, and right-click or Shift+F10 opens the chat
// menu of the chat that wrote the row (chatMenuAttr, no menu code of its own). A row never leaves
// while the pointer or keyboard focus is on the Feed; it goes once they leave.

import { showToast } from "../../../shared/toast";
import { DRAFT_OPEN_EVENT } from "../../../shared/chat/chat-draft-card";
import { dismissableKeys, spansDays, type FeedMarks, type FeedRow, type FeedState } from "../../../shared/chat/dashboard/feed-model";
import type { PreviewMeta } from "../../../types/ipc.generated";
import { cachedSide, rememberSide } from "./answers-api";
import { feedApi, type FeedMarkMaps } from "./feed-api";
import { FeedRail } from "./feed-rail";
import { ctxBodyHtml, emptyCtx, frameHtml, headHtml, listItems, mergeCtx, noContext, rowHtml, type FeedCtx, type FeedHtmlCtx } from "./feed-html";
import "./feed-card.css";

/** How long a dismissed row's exit runs (feed-card.css, `.fd-item.is-leaving`). */
const LEAVE_MS = 220;
/** Ctrl+Z reaches back this many dismisses. */
const UNDO_MAX = 20;
/** Messages one Show earlier steps back. */
const EARLIER_STEP = 2;
/** After a failed read of the marks, how long before the next draw tries again. */
const RETRY_MS = 20_000;
/** How long the Feed waits for the dismissed rows before it draws the rows anyway (a slow or stuck daemon must not hide the Feed). */
export const MARKS_WAIT_MS = 1500;

export interface FeedDeps {
  sessionId(): string | null;
  /** The first line of a chat's task, "" until its brief was read (sub-kinds.ts). */
  task(chatId: string): string;
  /** The family's previews, for a preview row's miniature. */
  previews(): readonly PreviewMeta[];
  /** Opens a sub's peek (From <sub> in the Context fold). */
  openSub(subId: string): void;
  /** The dashboard derives again (a mark changed what is live). */
  schedule(): void;
  /** The passes a transcript row gets (code highlight, file and ticket links) on text Joe opened. */
  decorate(root: HTMLElement): void;
  /** After the list's DOM changed: hydrate the preview miniatures. */
  mountPreviews(): void;
  /** Quotes a row in the Composer's strip so Joe's next send answers it. `sent` clears the row once that send went out. */
  reply(row: FeedRow, sent: () => void): void;
  /** Keys the old Waiting removals kept in localStorage that the daemon has not been told yet; `done` records the upload. */
  legacy(sessionId: string): { keys: string[]; done(): void };
}

const INTERACTIVE = "button, a, input, textarea, select, details, summary, .file-ref, .attachment-chip, .copyable-block, [data-act]";

export class FeedCard {
  private host: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private headEl: HTMLElement | null = null;
  private state: FeedState | null = null;
  private dismissed = new Set<string>();
  private restored = new Set<string>();
  private marksObj: FeedMarks = { dismissed: this.dismissed, restored: this.restored };
  private loadedFor: string | null = null;
  private loadingFor: string | null = null;
  /** The one flag the draw waits on: the chat whose dismissed state is known (read, failed or timed out). No row of a chat is drawn before this names it, so a dismissed row never flashes. */
  private marksReadyFor: string | null = null;
  private readyTimer: number | null = null;
  /** The first rows drawn after the wait animate in (staggered) instead of appearing. */
  private intro = false;
  private eye = false;
  private readonly open = new Set<string>();
  private readonly ctxOpen = new Set<string>();
  private readonly ctx = new Map<string, FeedCtx>();
  private readonly rows = new Map<string, FeedRow>();
  /** The markup each drawn item was last built from: an unchanged one is never touched. */
  private readonly htmls = new Map<string, string>();
  private readonly undo: string[][] = [];
  private pointerIn = false;
  /** The next draw drops rows no longer wanted even under the pointer: Joe asked for it (the eye), so waiting would feel broken. */
  private flush = false;
  private drawnOnce = false;
  /** The chat whose rows are drawn. */
  private shownFor: string | null = null;
  /** Counts Joe's marks: a read that began before one must not overwrite it. */
  private gen = 0;
  /** Marks sent so far, and how many of them are not answered yet. */
  private sent = 0;
  private inflight = 0;
  /** After a failed read, not before this time (ms). */
  private retryAt = 0;
  /** Counts chat changes: a Context read that began in another chat is dropped. */
  private epoch = 0;
  private ringTimer: number | null = null;
  private ringWatch: MutationObserver | null = null;
  private disposed = false;
  /** The detail cards of open rows: the rail left of the Feed, or inside the row where there is no room (feed-rail.ts). */
  private readonly rail = new FeedRail({
    rowEl: (key) => this.item(key)?.querySelector<HTMLElement>(".fd-row") ?? null,
    links: () => Array.from(this.listEl?.querySelectorAll<HTMLElement>(".fd-dlink") ?? []),
    decorate: (root) => this.deps.decorate(root),
    closed: (key) => this.refreshHtml(key),
  });

  private readonly onDocKey = (e: KeyboardEvent): void => this.docKey(e);

  constructor(private readonly deps: FeedDeps) {
    if (typeof document !== "undefined") document.addEventListener("keydown", this.onDocKey);
  }

  /** What Joe dismissed or restored, for the dashboard's derive. A stable object while nothing changed. */
  marks(): FeedMarks {
    return this.marksObj;
  }

  /** Called after every derive: the zone's fixed host and the feed it holds (null when the zone is not drawn). */
  update(host: HTMLElement, state: FeedState | null): void {
    if (this.disposed) return;
    this.ensureLoaded();
    if (host !== this.host) this.attach(host);
    this.state = state;
    this.draw();
  }

  detach(): void {
    if (this.host) {
      this.host.removeEventListener("click", this.onClick);
      this.host.removeEventListener("keydown", this.onKey);
      this.host.removeEventListener("pointerenter", this.onEnter);
      this.host.removeEventListener("pointerleave", this.onLeave);
      this.host.removeEventListener("focusout", this.onFocusOut);
      this.host.removeEventListener("contextmenu", this.onContext, true);
      this.host.removeEventListener("pointerover", this.onOver);
    }
    this.rail.detach();
    this.host = null;
    this.listEl = null;
    this.headEl = null;
    this.htmls.clear();
    this.drawnOnce = false;
    // The leave event goes to the old host, so a pointer that was over it would otherwise count as still there.
    this.pointerIn = false;
  }

  dispose(): void {
    this.disposed = true;
    this.clearRing();
    this.clearReadyTimer();
    this.detach();
    if (typeof document !== "undefined") document.removeEventListener("keydown", this.onDocKey);
  }

  // ---- Marks ---------------------------------------------------------------------------

  private ensureLoaded(): void {
    const sid = this.deps.sessionId();
    if (!sid || this.loadedFor === sid || this.loadingFor === sid || Date.now() < this.retryAt) return;
    if (this.shownFor !== null && this.shownFor !== sid) this.resetForOtherChat();
    this.shownFor = sid;
    this.loadingFor = sid;
    const gen = this.gen;
    this.startReadyTimer(sid);
    feedApi().load(sid)
      .then((maps) => {
        if (this.disposed || this.deps.sessionId() !== sid) return;
        // Joe acted while the read was out: a reply to his mark carries the whole state, so this older one is dropped.
        if (gen === this.gen && this.inflight === 0) this.setMarks(maps, sid, this.deps.legacy(sid).keys);
        this.loadedFor = sid;
        this.markReady(sid);
        void this.uploadLegacy(sid);
        this.deps.schedule();
      })
      .catch((err) => {
        // No schedule here: a derive per failure would read again at once, forever. The next draw after the pause tries again.
        this.retryAt = Date.now() + RETRY_MS;
        if (!this.disposed && this.deps.sessionId() === sid) {
          // The rows show rather than never: the next successful read hides the dismissed ones again.
          this.markReady(sid);
          this.draw();
        }
        console.warn("[feed] reading the dismissed rows failed; they show again until it works", err);
      })
      .finally(() => {
        if (this.loadingFor === sid) this.loadingFor = null;
      });
  }

  private startReadyTimer(sid: string): void {
    this.clearReadyTimer();
    this.readyTimer = window.setTimeout(() => {
      this.readyTimer = null;
      if (this.disposed || this.marksReadyFor === sid || this.deps.sessionId() !== sid) return;
      this.markReady(sid);
      this.draw();
    }, MARKS_WAIT_MS);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) window.clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  private markReady(sid: string): void {
    if (this.marksReadyFor === sid) return;
    this.marksReadyFor = sid;
    this.intro = true;
    this.clearReadyTimer();
  }

  /** No chat to ask about counts as ready: there is nothing to wait for. */
  private ready(): boolean {
    const sid = this.deps.sessionId();
    return !sid || this.marksReadyFor === sid;
  }

  /** The dashboard now shows another chat: nothing of the last one's rows, marks or open state may carry over. */
  private resetForOtherChat(): void {
    this.setMarks({ dismissed: {}, restored: {} });
    this.loadedFor = null;
    this.marksReadyFor = null;
    this.clearReadyTimer();
    this.retryAt = 0;
    this.eye = false;
    this.undo.length = 0;
    this.rail.closeAll();
    this.open.clear();
    this.ctxOpen.clear();
    this.ctx.clear();
    this.rows.clear();
    this.htmls.clear();
    this.gen++;
    this.epoch++;
    this.clearRing();
    this.drawnOnce = false;
    this.intro = false;
    this.listEl?.replaceChildren();
  }

  /** The old Waiting removals live in localStorage: they go up once per chat, through feed_mark. */
  private async uploadLegacy(sid: string): Promise<void> {
    const legacy = this.deps.legacy(sid);
    if (legacy.keys.length === 0) return;
    // Kept locally on failure: the next load uploads it again, and the dashboard still hides it meanwhile.
    if (await this.sync(sid, legacy.keys, "dismissed")) legacy.done();
  }

  /** Sends one mark. Replies can land out of order, so only the reply to the newest mark is read: it holds the daemon's
   *  whole state after every earlier mark, while an older reply would drop a mark Joe made since. */
  private async sync(sid: string, keys: string[], state: "dismissed" | "restored"): Promise<boolean> {
    const seq = ++this.sent;
    this.inflight++;
    try {
      const maps = await feedApi().mark(sid, keys, state);
      if (this.disposed || this.deps.sessionId() !== sid) return true;
      if (seq === this.sent) {
        this.setMarks(maps, sid);
        this.deps.schedule();
      }
      return true;
    } catch (err) {
      console.warn("[feed] saving a mark failed", err);
      return false;
    } finally {
      this.inflight--;
    }
  }

  /** `pending`: the old Waiting removals not uploaded yet. They count as dismissed from the first draw, or the rows they hid would show until the upload is answered. */
  private setMarks(maps: FeedMarkMaps, sid?: string, pending: readonly string[] = []): void {
    this.dismissed = new Set(Object.keys(maps.dismissed));
    for (const k of pending) if (!(k in maps.restored)) this.dismissed.add(k);
    this.restored = new Set(Object.keys(maps.restored));
    this.marksObj = { dismissed: this.dismissed, restored: this.restored };
    // The chat head's unread count reads the answers store's copy.
    const side = sid ? cachedSide(sid) : undefined;
    if (sid && side) {
      side.store.dismissed = { ...maps.dismissed };
      side.store.restored = { ...maps.restored };
      rememberSide(sid, side);
    }
  }

  /** Dismisses rows: they animate out at once, the daemon keeps the mark, and Ctrl+Z can bring them back. */
  dismiss(keys: string[]): void {
    const sid = this.deps.sessionId();
    const live = keys.filter((k) => this.rows.get(k) && !this.rows.get(k)!.live && !this.rows.get(k)!.reason);
    if (!sid || live.length === 0) return;
    for (const k of live) this.leave(this.item(k));
    this.undo.push(live);
    if (this.undo.length > UNDO_MAX) this.undo.shift();
    this.applyLocal(live, "dismissed");
    void this.send(sid, live, "dismissed", () => {
      this.applyLocal(live, "restored");
      // The dismiss never happened, so Ctrl+Z has nothing to undo for it.
      const at = this.undo.indexOf(live);
      if (at >= 0) this.undo.splice(at, 1);
    });
  }

  restore(keys: string[]): void {
    const sid = this.deps.sessionId();
    if (!sid || keys.length === 0) return;
    this.applyLocal(keys, "restored");
    void this.send(sid, keys, "restored", () => this.applyLocal(keys, "dismissed"));
  }

  private applyLocal(keys: string[], state: "dismissed" | "restored"): void {
    const from = state === "dismissed" ? this.restored : this.dismissed;
    const to = state === "dismissed" ? this.dismissed : this.restored;
    for (const k of keys) {
      from.delete(k);
      to.add(k);
    }
    this.marksObj = { dismissed: this.dismissed, restored: this.restored };
    this.gen++;
    this.deps.schedule();
  }

  private async send(sid: string, keys: string[], state: "dismissed" | "restored", revert: () => void): Promise<void> {
    if (await this.sync(sid, keys, state) || this.disposed || this.deps.sessionId() !== sid) return;
    revert();
    showToast("Could not save that. The row is back.");
  }

  private undoLast(): boolean {
    const keys = this.undo.pop();
    if (!keys) return false;
    this.restore(keys);
    return true;
  }

  // ---- Drawing -------------------------------------------------------------------------

  private attach(host: HTMLElement): void {
    this.detach();
    this.host = host;
    host.innerHTML = `<div class="fd-card"></div>`;
    const card = host.firstElementChild as HTMLElement;
    card.innerHTML = frameHtml(false, 0);
    this.headEl = card.querySelector<HTMLElement>(".fd-head");
    this.listEl = card.querySelector<HTMLElement>(".fd-list");
    host.addEventListener("click", this.onClick);
    host.addEventListener("keydown", this.onKey);
    host.addEventListener("pointerenter", this.onEnter);
    host.addEventListener("pointerleave", this.onLeave);
    host.addEventListener("focusout", this.onFocusOut);
    host.addEventListener("contextmenu", this.onContext, true);
    host.addEventListener("pointerover", this.onOver);
    this.rail.attach(host, this.listEl!);
  }

  private hctx(): FeedHtmlCtx {
    return {
      sessionId: this.deps.sessionId(), open: this.open, ctxOpen: this.ctxOpen, ctx: this.ctx,
      task: (id) => this.deps.task(id), previews: this.deps.previews(), now: Date.now(), eye: this.eye,
      details: this.rail.keys(), inline: this.rail.inline(),
    };
  }

  /** Rows to draw: the live ones, plus the hidden ones muted while the eye is on. */
  private shown(): FeedRow[] {
    const s = this.state;
    if (!s) return [];
    if (!this.eye) return s.live;
    return [...s.live, ...s.hidden].sort((a, b) => (b.at - a.at) || (b.order - a.order));
  }

  private holding(): boolean {
    const a = document.activeElement;
    return this.pointerIn || (!!a && !!this.listEl && this.listEl.contains(a));
  }

  private draw(): void {
    const list = this.listEl;
    const host = this.host;
    if (!list || !host) return;
    const gated = !this.ready();
    // Not drawn at all while the dismissed state is unknown (not even the empty text): the zone collapses and the rows animate in once it is.
    host.closest(".cdash-feed")?.classList.toggle("is-loading", gated);
    if (gated) return;
    const rows = this.shown();
    this.rows.clear();
    for (const r of [...(this.state?.live ?? []), ...(this.state?.hidden ?? [])]) this.rows.set(r.key, r);
    // A card whose row folded, left or lost its detail goes before the rows are drawn from it.
    this.rail.prune(this.rows, this.open);
    const hiddenCount = this.state?.hidden.length ?? 0;
    if (hiddenCount === 0) this.eye = false;
    const head = headHtml(this.eye, hiddenCount);
    if (this.headEl && this.headEl.dataset.sig !== head) {
      this.headEl.dataset.sig = head;
      this.headEl.innerHTML = head;
    }
    const h = this.hctx();
    const wanted = listItems(rows, h, spansDays(rows, h.now));
    const keep = new Set(wanted.map((w) => w.key));
    const existing = new Map<string, HTMLElement>();
    for (const el of Array.from(list.children) as HTMLElement[]) {
      if (el.classList.contains("is-leaving")) continue;
      const k = el.dataset.fdItem;
      if (k && k !== "empty") existing.set(k, el);
    }
    const active = document.activeElement as HTMLElement | null;
    const focusKey = active?.closest<HTMLElement>("[data-fd-key]")?.dataset.fdKey ?? null;
    // A focused detail link keeps focus when its row is rebuilt, so Enter/Esc keep working from it.
    const focusLink = active?.classList.contains("fd-dlink") ? active.dataset.d ?? null : null;
    let prev: HTMLElement | null = null;
    const built: HTMLElement[] = [];
    for (const w of wanted) {
      let el = existing.get(w.key) ?? null;
      if (!el) {
        el = this.build(w.html);
        built.push(el);
        if (this.drawnOnce || this.intro) el.classList.add("is-new");
        if (this.intro) el.style.setProperty("--fd-i", String(built.length - 1));
        this.htmls.set(w.key, w.html);
      } else if (this.htmls.get(w.key) !== w.html) {
        const fresh = this.build(w.html);
        el.replaceWith(fresh);
        el = fresh;
        built.push(el);
        this.htmls.set(w.key, w.html);
        if (focusKey === w.key) {
          const link = focusLink === null ? null : Array.from(el.querySelectorAll<HTMLElement>(".fd-dlink")).find((l) => l.dataset.d === focusLink);
          (link ?? el.querySelector<HTMLElement>("[data-fd-key]"))?.focus({ preventScroll: true });
        }
      }
      const want: Element | null = prev ? prev.nextElementSibling : list.firstElementChild;
      if (want !== el) list.insertBefore(el, want);
      prev = el;
    }
    const held = !this.flush && this.holding();
    this.flush = false;
    for (const [k, el] of existing) {
      if (keep.has(k)) continue;
      // A row never leaves under the pointer or the keyboard focus: it goes once they do.
      if (held && !k.startsWith("day:")) continue;
      this.htmls.delete(k);
      this.leave(el);
    }
    list.dataset.empty = rows.length === 0 ? "true" : "false";
    if (rows.length === 0 && !list.querySelector(".fd-empty")) list.insertAdjacentHTML("beforeend", `<div class="fd-empty" data-fd-item="empty">Nothing waiting for you.</div>`);
    else if (rows.length > 0) list.querySelector(".fd-empty")?.remove();
    this.drawnOnce = true;
    this.intro = false;
    // Only what Joe opened is markdown: a closed row's text stays plain, so no link or chip appears inside a clamped line.
    // A row rebuilt with a detail unfolded inside it gets the card's body the same passes.
    for (const el of built) el.querySelectorAll<HTMLElement>(".fd-row.is-open .fd-text, .fd-ctx.is-open .fd-ctx-in, .fd-dcard-b").forEach((n) => this.deps.decorate(n));
    this.deps.mountPreviews();
    this.rail.relayout();
  }

  private build(html: string): HTMLElement {
    const t = document.createElement("template");
    t.innerHTML = html;
    return t.content.firstElementChild as HTMLElement;
  }

  /** The drawn item for a key, not one already on its way out. A key is an id, so it is compared, never put in a selector. */
  private item(key: string): HTMLElement | null {
    const kids = Array.from(this.listEl?.children ?? []) as HTMLElement[];
    return kids.find((el) => el.dataset.fdItem === key && !el.classList.contains("is-leaving")) ?? null;
  }

  /** The exit: the row fades and folds away, then leaves the DOM. */
  private leave(el: HTMLElement | null): void {
    if (!el || el.classList.contains("is-leaving")) return;
    el.classList.add("is-leaving");
    const key = el.dataset.fdItem;
    // The next row drawn under this key (the eye brings a dismissed one back) is built fresh.
    if (key) {
      this.htmls.delete(key);
      this.rail.closeRow(key);
    }
    window.setTimeout(() => el.remove(), LEAVE_MS + 30);
  }

  // ---- Events --------------------------------------------------------------------------

  private readonly onEnter = (): void => { this.pointerIn = true; };
  private readonly onLeave = (): void => {
    this.pointerIn = false;
    this.rail.highlight(null);
    this.draw();
  };
  private readonly onFocusOut = (e: FocusEvent): void => {
    if (e.relatedTarget instanceof Node && this.host?.contains(e.relatedTarget)) return;
    // Focus left the Feed: rows that stood in for the pointer's sake can go now.
    window.setTimeout(() => { if (!this.disposed) this.draw(); }, 0);
  };

  private readonly onClick = (e: MouseEvent): void => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>("[data-act^='fd-']");
    const row = t.closest<HTMLElement>("[data-fd-key]");
    const key = row?.dataset.fdKey ?? "";
    // A card unfolded inside its row has its own x, and a click on its text is not a click on the row.
    const cardX = t.closest<HTMLElement>("[data-fd-rail-act='close']");
    if (cardX) {
      e.stopPropagation();
      this.rail.closeFromCard(cardX);
      return;
    }
    if (t.closest(".fd-dcard") && !act) return;
    if (act) {
      e.stopPropagation();
      this.act(act.dataset.act!, act, key);
      return;
    }
    // A preview row is cleared once Joe opens it; the dashboard's own handler opens the panel as the click bubbles on.
    if (t.closest("[data-act='open-preview']") && row?.dataset.kind === "preview") this.dismiss([key]);
    if (!row || t.closest(INTERACTIVE)) return;
    // Selecting text to copy it is not a click to fold.
    if (window.getSelection()?.toString()) return;
    this.toggleOpen(key);
  };

  private act(name: string, el: HTMLElement, key: string): void {
    switch (name) {
      case "fd-x": this.dismiss([key]); break;
      case "fd-restore": this.restore([key]); break;
      case "fd-reply": this.replyTo(key); break;
      case "fd-all": this.dismiss(dismissableKeys(this.state?.live ?? [])); break;
      case "fd-eye":
        this.eye = !this.eye;
        // The pointer is on the eye button, so the hold would keep the muted rows on screen after Joe turned them off.
        this.flush = true;
        this.draw();
        break;
      case "fd-ctx": this.toggleCtx(key); break;
      case "fd-earlier": void this.loadCtx(key, true); break;
      case "fd-from": this.deps.openSub(el.dataset.sub ?? ""); break;
      case "fd-detail": this.toggleDetail(key, el.dataset.d ?? ""); break;
      case "fd-drafts": window.dispatchEvent(new CustomEvent(DRAFT_OPEN_EVENT, { detail: { id: el.dataset.id ?? "" } })); break;
      default: break;
    }
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement;
    const row = t.closest<HTMLElement>("[data-fd-key]");
    if (!row) return;
    const key = row.dataset.fdKey!;
    const onRow = t === row;
    const onLink = t.classList.contains("fd-dlink");
    if (e.key === "Escape" && (onLink || t.closest(".fd-dcard"))) {
      const card = t.closest<HTMLElement>(".fd-dcard");
      if (card) {
        e.stopPropagation();
        this.rail.closeFromCard(card);
      } else if (this.rail.closeNewestOf(key)) {
        // The composer's own Esc handling is not for this key press.
        e.stopPropagation();
      }
      return;
    }
    if (onLink && (e.key === "Enter" || e.key === " ")) {
      // A span is no button: the key opens the link, and Space must not reach the composer's stray-input relay.
      e.preventDefault();
      e.stopPropagation();
      this.toggleDetail(key, t.dataset.d ?? "", true);
      return;
    }
    if (e.key === "Delete" && !t.closest("input, textarea, [contenteditable], .fd-dcard")) {
      e.preventDefault();
      e.stopPropagation();
      // A row still being written has no dismiss: Delete leaves it and the focus where they are.
      if (row.classList.contains("is-live")) return;
      this.focusNeighbour(row);
      if (row.classList.contains("is-off")) this.restore([key]);
      else this.dismiss([key]);
    } else if (onRow && e.key.toLowerCase() === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Not typed into the composer by its stray-input relay: the key is the row's.
      e.preventDefault();
      e.stopPropagation();
      this.replyTo(key);
    } else if (onRow && (e.key === "Enter" || e.key === " ")) {
      // Space on a focused row must not reach the composer's stray-input relay.
      e.preventDefault();
      e.stopPropagation();
      this.toggleOpen(key);
    } else if (e.key === "F10" && e.shiftKey || e.key === "ContextMenu") {
      e.preventDefault();
      e.stopPropagation();
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 20 }));
    } else if (onRow && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      const rows = Array.from(this.listEl?.querySelectorAll<HTMLElement>(".fd-row:not(.is-leaving)") ?? []);
      const next = rows[rows.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    }
  };

  /** Reply (the hover button or R): the row is quoted above the message box, and sending clears it. */
  private replyTo(key: string): void {
    const row = this.rows.get(key);
    // A row behind the eye is a record, not something to answer.
    if (!row || row.reason) return;
    this.deps.reply(row, () => this.dismiss([key]));
  }

  /** After a keyboard dismiss focus moves to the next row, so Delete can be pressed again. */
  private focusNeighbour(row: HTMLElement): void {
    const rows = Array.from(this.listEl?.querySelectorAll<HTMLElement>(".fd-row:not(.is-leaving)") ?? []);
    const i = rows.indexOf(row);
    (rows[i + 1] ?? rows[i - 1])?.focus({ preventScroll: true });
  }

  /** Ctrl+Z restores the last dismiss, never while Joe types something in a text field. */
  private docKey(e: KeyboardEvent): void {
    if (this.disposed || !this.host?.isConnected || e.defaultPrevented) return;
    // The Feed stays mounted while its chat shows Messages or another chat is in front: only the visible dashboard owns Ctrl+Z.
    // (The attribute is chat-dashboard.ts's DASH_ATTR; importing it would loop back to this file.)
    if (this.host.closest("[hidden]")) return;
    const pane = this.host.closest(".session-pane");
    if (pane && pane.getAttribute("data-chat-view") !== "dashboard") return;
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "z") return;
    const t = e.target as HTMLElement | null;
    const field = t?.closest<HTMLInputElement | HTMLTextAreaElement | HTMLElement>("input, textarea, [contenteditable]");
    if (field) {
      const text = "value" in field ? (field as HTMLInputElement).value : field.textContent ?? "";
      if (text.trim() !== "") return;
    }
    if (this.undoLast()) e.preventDefault();
  }

  /** The row stays ringed while its chat menu is open: the menu says which chat, the ring says which row. */
  private readonly onContext = (e: MouseEvent): void => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".fd-row");
    if (!row) return;
    this.clearRing();
    row.classList.add("is-ringed");
    if (typeof MutationObserver === "undefined") return;
    const menus = ".session-ctx-menu, .chat-menu-submenu, .session-more-menu";
    const check = (): void => {
      if (document.querySelector(menus)) return;
      this.clearRing();
    };
    this.ringWatch = new MutationObserver(check);
    this.ringWatch.observe(document.body, { childList: true, subtree: true });
    // The menu draws after this event: a check now would find none and drop the ring at once.
    this.ringTimer = window.setTimeout(check, 400);
  };

  /** Drops the ring and what watches for the menu closing, so nothing keeps observing the page after the Feed goes. */
  private clearRing(): void {
    this.ringWatch?.disconnect();
    this.ringWatch = null;
    if (this.ringTimer !== null) window.clearTimeout(this.ringTimer);
    this.ringTimer = null;
    this.listEl?.querySelectorAll(".is-ringed").forEach((r) => r.classList.remove("is-ringed"));
  }

  // ---- Open row and Context fold -------------------------------------------------------

  /** Opens or closes a row in place: its text grows to the whole message (height animated), nothing is rebuilt. */
  private toggleOpen(key: string): void {
    const item = this.item(key);
    const row = this.rows.get(key);
    const el = item?.querySelector<HTMLElement>(".fd-row");
    if (!item || !row || !el) return;
    const body = el.querySelector<HTMLElement>(".fd-body");
    const from = body?.offsetHeight ?? 0;
    const open = !this.open.has(key);
    if (open) this.open.add(key); else this.open.delete(key);
    // Folding a row takes its detail cards with it.
    if (!open) this.rail.closeRow(key);
    el.classList.toggle("is-open", open);
    const text = el.querySelector<HTMLElement>(".fd-text");
    if (text) {
      const fresh = this.build(rowHtml(row, this.hctx())).querySelector<HTMLElement>(".fd-text");
      if (fresh) text.innerHTML = fresh.innerHTML;
      if (open) this.deps.decorate(text);
    }
    this.htmls.set(key, rowHtml(row, this.hctx()));
    if (body && from > 0 && typeof body.animate === "function") {
      const to = body.offsetHeight;
      if (to !== from) {
        body.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
      }
    }
  }

  /** A detail link was used: its card opens in the rail (or in the row), or closes when it is open. */
  private toggleDetail(key: string, id: string, fromKeyboard = false): void {
    const row = this.rows.get(key);
    const detail = row?.details?.find((d) => d.id === id);
    // A row on its way out has no card to open: its ref would outlive the row.
    if (!row || !detail || !this.item(key)) return;
    this.rail.toggle(row, detail);
    this.refreshHtml(key);
    if (fromKeyboard && this.rail.has(key, id)) this.rail.focusCard(key, id);
  }

  /** The row's markup carries its links' tint (and an inline card): the cache must match it, or the next draw rebuilds the row. */
  private refreshHtml(key: string): void {
    const row = this.rows.get(key);
    if (row && this.htmls.has(key)) this.htmls.set(key, rowHtml(row, this.hctx()));
  }

  private readonly onOver = (e: PointerEvent): void => this.rail.highlightFrom(e.target as HTMLElement);

  private toggleCtx(key: string): void {
    const item = this.item(key);
    const row = this.rows.get(key);
    const fold = item?.querySelector<HTMLElement>(".fd-ctx");
    if (!item || !row || !fold) return;
    const open = !this.ctxOpen.has(key);
    if (open) this.ctxOpen.add(key); else this.ctxOpen.delete(key);
    fold.classList.toggle("is-open", open);
    fold.querySelector(".fd-ctx-t")?.setAttribute("aria-expanded", String(open));
    if (open) {
      this.patchCtx(key);
      // A failed first read tries again each time the fold opens.
      if (!this.ctx.get(key)?.loaded && row.contextKey) void this.loadCtx(key, false);
    }
    this.htmls.set(key, rowHtml(row, this.hctx()));
  }

  /** Reads the row's turn from the chat's transcript: the first read finds the message that started
   *  it and 2 before it, each Show earlier steps back 2 more. */
  private async loadCtx(key: string, more: boolean): Promise<void> {
    const row = this.rows.get(key);
    // Only this chat's own messages carry a key the transcript can find.
    const sid = this.deps.sessionId();
    if (!row || !sid || !row.contextKey) return;
    const cur = this.ctx.get(key) ?? emptyCtx();
    if (cur.loading) return;
    const epoch = this.epoch;
    this.ctx.set(key, { ...cur, loading: true });
    if (!more) this.patchCtx(key);
    try {
      const page = await feedApi().context(sid, row.contextKey, more ? cur.earlier.length : 0, EARLIER_STEP);
      if (epoch !== this.epoch) return;
      this.ctx.set(key, mergeCtx(cur, page, !more));
    } catch (err) {
      if (epoch !== this.epoch) return;
      console.warn("[feed] reading the context failed", err);
      // Not "loaded": opening the fold again reads once more.
      this.ctx.set(key, { ...cur, loading: false, failed: true });
    }
    this.patchCtx(key);
    const now = this.rows.get(key);
    // Joe has nothing earlier in this chat: the fold has nothing to hold, so it goes.
    if (now && noContext(now, this.ctx.get(key))) this.item(key)?.querySelector(".fd-ctx")?.remove();
    if (now) this.htmls.set(key, rowHtml(now, this.hctx()));
  }

  private patchCtx(key: string): void {
    const row = this.rows.get(key);
    const inner = this.item(key)?.querySelector<HTMLElement>(".fd-ctx-in");
    if (!row || !inner) return;
    inner.innerHTML = ctxBodyHtml(row, this.ctx.get(key), this.hctx());
    // A quote is markdown: the transcript's passes (links, code) apply to it.
    this.deps.decorate(inner);
  }
}
