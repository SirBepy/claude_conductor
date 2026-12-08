// The Feed zone (docs/chat-dashboard-feed-spec.md): Claude's messages to Joe as colour-edged rows.
// It owns the DOM inside the zone's fixed `.fd-host` like the Answers card does, so a
// re-derive never wipes an open row, a half-read Context fold or a row mid-animation: the rows are
// kept by key and only the ones whose markup changed are patched, inside the same node.
//
// An item that is leaving stays where it is in the list until its exit ran, and the others are never
// moved around it: a moved node replays its animations and reloads its iframes. How an item moves is
// feed-motion.ts.
//
// Behaviour kept here: click opens a row (every row starts closed), x or Delete dismisses with an
// animated exit, Ctrl+Z restores the last dismiss from an in-memory stack, the eye shows dismissed
// rows muted with their reason, Recap & dismiss in the header replaces the rows with one merged card per subject
// (feed-recap.ts reads them; a card's fold holds the messages it replaced), the Context fold
// (Joe's own messages only) reads the chat's transcript through `feed_context`, and right-click or Shift+F10 opens the chat
// menu of the chat that wrote the row (chatMenuAttr, no menu code of its own). A row never leaves
// while the pointer or keyboard focus is on the Feed; it goes once they leave.

import { previewDocument } from "../permission-modal/option-preview-doc";
import { inlineLocalImages, prefetchLocalImages } from "../permission-modal/option-preview-images";
import { showToast } from "../../../shared/toast";
import { DRAFT_OPEN_EVENT } from "../../../shared/chat/chat-draft-card";
import { copyDualPayload } from "../../../shared/message-draft-utils";
import { invoke } from "../../../shared/ipc";
import { dismissableKeys, spansDays, type FeedMarks, type FeedRecapCard, type FeedRow, type FeedState } from "../../../shared/chat/dashboard/feed-model";
import type { PreviewMeta } from "../../../types/ipc.generated";
import { cachedSide, rememberSide } from "./answers-api";
import { feedApi, type FeedMarkMaps } from "./feed-api";
import { FeedRail } from "./feed-rail";
import { enterItem, exitItem, reviveItem, staggerMs } from "./feed-motion";
import { ctxBodyHtml, emptyCtx, frameHtml, headHtml, listItems, mergeCtx, noContext, rowHtml, runHtml, sourceDetails, type FeedCtx, type FeedHtmlCtx } from "./feed-html";
import { cancelRecap, recapRun, RECAP_MAX_ROWS, startRecap, watchRecaps, type RecapResult } from "./feed-recap";
import "./feed-card.css";

/** The eye button's fade (feed-card.css, `.fd-eye.is-gone`). */
const EYE_OUT_MS = 180;
/** Ctrl+Z reaches back this many dismisses. */
const UNDO_MAX = 20;
/** Messages one Show earlier steps back. */
const EARLIER_STEP = 2;
/** After a failed read of the marks, how long before the next draw tries again. */
const RETRY_MS = 20_000;
/** Recap cards open as the rows they replace are leaving, not before. */
const RECAP_ENTER_MS = 120;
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
  /** The merged cards of this chat's recaps, kept by the daemon with the marks. */
  private recaps: FeedRecapCard[] = [];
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
  /** The pending removal of each leaving item (a revived one cancels it), and when its exit starts. */
  private readonly exits = new WeakMap<HTMLElement, { timer: number; delay: number }>();
  /** Rows just brought back: they slide in from the side they were swiped to. */
  private readonly returning = new Set<string>();
  /** Each step: the rows dismissed, and the cards a recap put in their place. */
  private readonly undo: { keys: string[]; cards?: FeedRecapCard[] }[] = [];
  private readonly unwatch: () => void;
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
  private readonly onWindowFocus = (): void => void this.reread();

  constructor(private readonly deps: FeedDeps) {
    if (typeof document !== "undefined") document.addEventListener("keydown", this.onDocKey);
    if (typeof window !== "undefined") window.addEventListener("focus", this.onWindowFocus);
    this.unwatch = watchRecaps({
      // A derive, never a draw from the old rows: that would revive the ones just leaving.
      changed: (sid) => { if (!this.disposed && sid === this.deps.sessionId()) this.deps.schedule(); },
      land: (sid, result) => this.land(sid, result),
      saved: (sid, maps, result) => this.saved(sid, maps, result),
    });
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
    this.unwatch();
    this.clearRing();
    this.clearReadyTimer();
    this.detach();
    if (typeof document !== "undefined") document.removeEventListener("keydown", this.onDocKey);
    if (typeof window !== "undefined") window.removeEventListener("focus", this.onWindowFocus);
  }

  // ---- Marks ---------------------------------------------------------------------------

  /** Also called before each derive: a recap card can be the only thing a chat's Feed holds, and the
   *  last chat's cards must not reach this one's derive. */
  ensureLoaded(): void {
    const sid = this.deps.sessionId();
    if (!sid) return;
    // Before the retry pause: the reset ends the pause, which belongs to the chat whose read failed.
    if (this.shownFor !== null && this.shownFor !== sid) this.resetForOtherChat();
    this.shownFor = sid;
    if (this.loadedFor === sid || this.loadingFor === sid || Date.now() < this.retryAt) return;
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
        if (!this.disposed && this.deps.sessionId() === sid) {
          this.retryAt = Date.now() + RETRY_MS;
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

  /** Another window may have dismissed or restored rows: the daemon pushes nothing, so focus reads again. */
  private async reread(): Promise<void> {
    const sid = this.deps.sessionId();
    if (this.disposed || !sid || this.loadedFor !== sid || this.inflight > 0) return;
    const gen = this.gen;
    try {
      const maps = await feedApi().load(sid, { background: true });
      if (this.disposed || this.deps.sessionId() !== sid || gen !== this.gen || this.inflight > 0) return;
      const { dismissed: before, restored, recaps } = this;
      this.setMarks(maps, sid, this.deps.legacy(sid).keys);
      const back = [...before].filter((k) => !this.dismissed.has(k));
      const sameCards = recaps.map((c) => c.key).join() === this.recaps.map((c) => c.key).join();
      if (back.length === 0 && this.dismissed.size === before.size && this.restored.size === restored.size && sameCards) return;
      back.forEach((k) => this.returning.add(k));
      this.deps.schedule();
    } catch (err) {
      console.warn("[feed] reading the dismissed rows again failed; they stay as they were", err);
    }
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
    this.returning.clear();
    this.gen++;
    this.epoch++;
    this.clearRing();
    this.drawnOnce = false;
    this.intro = false;
    this.listEl?.replaceChildren();
    this.headEl?.querySelector(".fd-eye")?.remove();
    if (this.headEl) delete this.headEl.dataset.sig;
  }

  /** The old Waiting removals live in localStorage: they go up once per chat, through feed_mark. */
  private async uploadLegacy(sid: string): Promise<void> {
    const legacy = this.deps.legacy(sid);
    if (legacy.keys.length === 0) return;
    // Kept locally on failure: the next load uploads it again, and the dashboard still hides it meanwhile.
    if (await this.sync(sid, () => feedApi().mark(sid, legacy.keys, "dismissed"))) legacy.done();
  }

  /** Sends one mark. Replies can land out of order, so only the reply to the newest mark is read: it holds the daemon's
   *  whole state after every earlier mark, while an older reply would drop a mark Joe made since. */
  private async sync(sid: string, write: () => Promise<FeedMarkMaps>): Promise<boolean> {
    const seq = ++this.sent;
    this.inflight++;
    try {
      const maps = await write();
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
    this.recaps = maps.recaps ?? [];
    this.marksObj = this.freshMarks();
    // The chat head's unread count reads the answers store's copy.
    const side = sid ? cachedSide(sid) : undefined;
    if (sid && side) {
      side.store.dismissed = { ...maps.dismissed };
      side.store.restored = { ...maps.restored };
      rememberSide(sid, side);
    }
  }

  private freshMarks(): FeedMarks {
    return { dismissed: this.dismissed, restored: this.restored, recaps: this.recaps };
  }

  /** Dismisses rows: they animate out at once, the daemon keeps the mark, and Ctrl+Z can bring them back. */
  dismiss(keys: string[]): void {
    const sid = this.deps.sessionId();
    const live = keys.filter((k) => this.rows.get(k) && !this.rows.get(k)!.live && !this.rows.get(k)!.reason);
    if (!sid || live.length === 0) return;
    // Behind the eye a dismissed row stays, muted: the draw patches it where it is.
    if (!this.eye) live.forEach((k, i) => this.leave(this.item(k), "swipe", staggerMs(i)));
    const step = this.remember({ keys: live });
    this.applyLocal(live, "dismissed");
    void this.send(sid, live, "dismissed", () => {
      this.applyLocal(live, "restored");
      // The dismiss never happened, so Ctrl+Z has nothing to undo for it.
      this.forget(step);
    });
  }

  private remember<S extends { keys: string[]; cards?: FeedRecapCard[] }>(step: S): S {
    this.undo.push(step);
    if (this.undo.length > UNDO_MAX) this.undo.shift();
    return step;
  }

  private forget(step: { keys: string[] }): void {
    const at = this.undo.indexOf(step);
    if (at >= 0) this.undo.splice(at, 1);
  }

  /** Recap & dismiss: the rows are read, and merged cards take their place once that lands. */
  private recap(): void {
    const sid = this.deps.sessionId();
    const rows = dismissableKeys(this.state?.live ?? []).flatMap((k) => this.rows.get(k) ?? []).slice(0, RECAP_MAX_ROWS);
    if (sid) void startRecap(sid, rows);
  }

  /** A recap of the shown chat landed: the rows leave and the cards open, in one Ctrl+Z step. */
  private land(sid: string, { cards, keys }: RecapResult): boolean {
    if (this.disposed || this.deps.sessionId() !== sid || this.marksReadyFor !== sid) return false;
    keys.forEach((k, i) => this.leave(this.item(k), "swipe", staggerMs(i)));
    // A row Joe dismissed by hand during the wait stays dismissed through an undo.
    const mine = keys.filter((k) => !this.dismissed.has(k));
    const step = this.remember({ keys: mine, cards });
    this.applyRecap(cards, keys, false);
    void this.sendRecap(sid, cards, keys, false, () => {
      this.applyRecap(cards, mine, true);
      this.forget(step);
      showToast("Could not save the recap. The messages are back.");
    });
    return true;
  }

  /** A recap saved while this Feed was elsewhere or still reading its marks, and shows the chat now. */
  private saved(sid: string, maps: FeedMarkMaps, result: RecapResult | null): void {
    if (this.disposed || this.shownFor !== sid || this.deps.sessionId() !== sid) return;
    // A read still out began before the write, so it must not overwrite this.
    this.gen++;
    if (result) this.remember({ keys: result.keys, cards: result.cards });
    // A mark still out answers with the whole state: this older reply would drop it meanwhile.
    if (this.inflight > 0) {
      if (result) this.applyRecap(result.cards, result.keys, false);
      return;
    }
    this.setMarks(maps, sid, this.deps.legacy(sid).keys);
    this.deps.schedule();
  }

  private unkeep(cards: FeedRecapCard[], keys: string[]): void {
    const sid = this.deps.sessionId();
    if (!sid) return;
    // Named here: under the pointer a row Joe did not ask about would wait, and these he did.
    cards.forEach((c) => this.leave(this.item(c.key), "fade", 0));
    this.applyRecap(cards, keys, true);
    void this.sendRecap(sid, cards, keys, true, () => {
      this.applyRecap(cards, keys, false);
      this.remember({ keys, cards });
      showToast("Could not save that. The recap is back.");
    });
  }

  private applyRecap(cards: FeedRecapCard[], keys: string[], undo: boolean): void {
    const ids = new Set(cards.map((c) => c.key));
    this.recaps = this.recaps.filter((c) => !ids.has(c.key));
    if (undo) {
      for (const k of ids) {
        this.dismissed.delete(k);
        this.restored.delete(k);
      }
      this.applyLocal(keys, "restored");
    } else {
      this.recaps = [...this.recaps, ...cards];
      this.applyLocal([...keys, ...cards.filter((c) => c.settled).map((c) => c.key)], "dismissed");
    }
  }

  private async sendRecap(sid: string, cards: FeedRecapCard[], keys: string[], undo: boolean, revert: () => void): Promise<void> {
    if (await this.sync(sid, () => feedApi().keepRecap(sid, cards, keys, undo)) || this.disposed || this.deps.sessionId() !== sid) return;
    revert();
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
      if (state === "restored") this.returning.add(k);
      else this.returning.delete(k);
    }
    this.marksObj = this.freshMarks();
    this.gen++;
    this.deps.schedule();
  }

  private async send(sid: string, keys: string[], state: "dismissed" | "restored", revert: () => void): Promise<void> {
    if (await this.sync(sid, () => feedApi().mark(sid, keys, state)) || this.disposed || this.deps.sessionId() !== sid) return;
    revert();
    showToast("Could not save that. The row is back.");
  }

  private undoLast(): boolean {
    const step = this.undo.pop();
    if (!step) return false;
    if (step.cards) this.unkeep(step.cards, step.keys);
    else this.restore(step.keys);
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
    // Joe's newest mark counts before the derive that carries it: the pointer leaving draws from the
    // old state, which would turn a leaving row around and then hold it under the focus.
    if (!this.eye) return s.live.filter((r) => (r.live || !this.dismissed.has(r.key)) && (!r.sources || this.recaps.some((c) => c.key === r.key)));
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
    for (const r of [...(this.state?.live ?? []), ...(this.state?.hidden ?? [])]) {
      // A recap card's detail links open the details of the messages behind it.
      this.rows.set(r.key, r.sources ? { ...r, details: sourceDetails(r.sources) } : r);
    }
    // A card whose row folded, left or lost its detail goes before the rows are drawn from it.
    this.rail.prune(this.rows, this.open);
    const hiddenCount = this.state?.hidden.length ?? 0;
    // The pointer is on the eye button when it goes off, and nothing was dismissed: those rows only fade.
    const eyeOff = this.flush && !this.eye;
    if (hiddenCount === 0) this.eye = false;
    this.drawHead(hiddenCount);
    const h = this.hctx();
    const wanted = listItems(rows.map((r) => this.rows.get(r.key) ?? r), h, spansDays(rows, h.now));
    const run = h.sessionId ? recapRun(h.sessionId) : null;
    if (run) wanted.unshift({ key: "run", html: runHtml(run) });
    const keep = new Set(wanted.map((w) => w.key));
    const existing = new Map<string, HTMLElement>();
    for (const el of Array.from(list.children) as HTMLElement[]) {
      if (el.classList.contains("is-leaving")) continue;
      const k = el.dataset.fdItem;
      if (k && k !== "empty") existing.set(k, el);
    }
    const active = document.activeElement as HTMLElement | null;
    const focusKey = active?.closest<HTMLElement>("[data-fd-key]")?.dataset.fdKey ?? null;
    // A focused detail link keeps focus when its row is patched, so Enter/Esc keep working from it.
    const focusLink = active?.classList.contains("fd-dlink") ? active.dataset.d ?? null : null;
    const held = !this.flush && this.holding();
    this.flush = false;
    const dismissedNow = new Set((this.state?.hidden ?? []).filter((r) => r.reason === "Dismissed").map((r) => r.key));
    // Rows first, then the day headers: a header waits for the rows under it.
    const gone = [...existing].filter(([k]) => !keep.has(k)).sort(([a], [b]) => Number(a.startsWith("day:")) - Number(b.startsWith("day:")));
    const stuck = new Set<Element>();
    const dayless = !wanted.some((w) => w.key.startsWith("day:"));
    for (const [k, el] of gone) {
      const isDay = k.startsWith("day:");
      // A row never leaves under the pointer or the keyboard focus: it goes once they do. The recap's
      // own wait is not a row Joe was reading.
      if (held && !isDay && k !== "run") {
        stuck.add(el);
        continue;
      }
      // Nor does the header over such a row, or any header while the list is to have none: the row would move up.
      if (isDay && stuck.size > 0 && (dayless || this.rowsUnder(el).some((r) => stuck.has(r)))) continue;
      existing.delete(k);
      this.leave(el, !eyeOff && dismissedNow.has(k) ? "swipe" : "fade", isDay ? this.delayUnder(el) : 0);
    }
    const entering: [HTMLElement, "above" | "side"][] = [];
    const built: HTMLElement[] = [];
    // Wanted again before its exit ended (Ctrl+Z, a refused dismiss): the same node turns around, once the
    // walk below has patched it, so the height it opens to is the new markup's.
    const reviving = new Set<Element>();
    for (const w of wanted) {
      if (existing.has(w.key)) continue;
      const el = this.leavingItem(w.key);
      if (!el) continue;
      reviving.add(el);
      existing.set(w.key, el);
      this.returning.delete(w.key);
    }
    // Leaving and held items keep their place: the walk steps over them instead of moving others around them.
    const stays = (el: Element): boolean => {
      const k = (el as HTMLElement).dataset.fdItem ?? "";
      return (el.classList.contains("is-leaving") && !reviving.has(el)) || !existing.has(k) || !keep.has(k);
    };
    let cursor: Element | null = list.firstElementChild;
    for (const w of wanted) {
      while (cursor && stays(cursor)) cursor = cursor.nextElementSibling;
      let el = existing.get(w.key) ?? null;
      if (!el) {
        el = this.build(w.html);
        built.push(el);
        if (this.intro) {
          this.introduce(el, built.length - 1);
        } else if (this.drawnOnce) {
          entering.push([el, this.returning.has(w.key) ? "side" : "above"]);
        }
        this.htmls.set(w.key, w.html);
      } else if (this.htmls.get(w.key) !== w.html) {
        // The recap's wait turns into its failure in place: the item grows to it.
        const was = w.key === "run" ? el.offsetHeight : 0;
        this.patch(el, w.html);
        this.growFrom(el, was);
        built.push(el);
        this.htmls.set(w.key, w.html);
        if (focusKey === w.key && !el.contains(document.activeElement)) {
          const link = focusLink === null ? null : Array.from(el.querySelectorAll<HTMLElement>(".fd-dlink")).find((l) => l.dataset.d === focusLink);
          (link ?? el.querySelector<HTMLElement>("[data-fd-key]"))?.focus({ preventScroll: true });
        }
      }
      this.returning.delete(w.key);
      if (el === cursor) cursor = cursor.nextElementSibling;
      else list.insertBefore(el, cursor);
    }
    const empty = rows.length === 0 && !run;
    list.dataset.empty = empty ? "true" : "false";
    this.drawEmpty(list, empty, entering);
    // Only what Joe opened is markdown: a closed row's text stays plain, so no link or chip appears inside a clamped line.
    // A row rebuilt with a detail unfolded inside it gets the card's body the same passes.
    for (const el of built) el.querySelectorAll<HTMLElement>(".fd-row.is-open .fd-text, .fd-ctx.is-open .fd-ctx-in, .fd-dcard-b").forEach((n) => this.deps.decorate(n));
    this.deps.mountPreviews();
    // Last, so each height is measured with its content in place.
    for (const el of reviving) this.revive(el as HTMLElement);
    let cardsIn = 0;
    for (const [el, from] of entering) {
      const k = el.dataset.fdItem ?? "";
      const delay = k === "empty" ? this.delayUnder(null) : k.startsWith("recap:") && from === "above" ? RECAP_ENTER_MS + staggerMs(cardsIn++) : 0;
      enterItem(el, from, delay);
    }
    this.drawnOnce = true;
    this.intro = false;
    this.rail.relayout();
  }

  /** The header strip, patched: its title and Recap & dismiss stay the same nodes when the eye comes or goes. */
  private drawHead(hiddenCount: number): void {
    const head = this.headEl;
    if (!head) return;
    const sid = this.deps.sessionId();
    const busy = !!sid && recapRun(sid)?.failed === null;
    const html = headHtml(this.eye, hiddenCount, !busy && dismissableKeys(this.state?.live ?? []).length > 0);
    if (head.dataset.sig === html) return;
    head.dataset.sig = html;
    const fresh = document.createElement("div");
    fresh.innerHTML = html;
    const all = head.querySelector<HTMLButtonElement>(".fd-all");
    if (all) all.disabled = fresh.querySelector<HTMLButtonElement>(".fd-all")?.disabled ?? false;
    const next = fresh.querySelector<HTMLElement>(".fd-eye");
    const have = head.querySelector<HTMLElement>(".fd-eye");
    if (next && have) {
      for (const a of Array.from(next.attributes)) have.setAttribute(a.name, a.value);
      have.replaceChildren(...Array.from(next.childNodes));
    } else if (next) {
      head.appendChild(next);
    } else if (have) {
      have.classList.add("is-gone");
      window.setTimeout(() => { if (have.classList.contains("is-gone")) have.remove(); }, EYE_OUT_MS);
    }
  }

  /** The first draw after the wait: a CSS entrance, staggered. */
  private introduce(el: HTMLElement, i: number): void {
    el.classList.add("is-new");
    el.style.setProperty("--fd-i", String(i));
    const done = (e: Event): void => {
      if (e.target !== el) return;
      el.classList.remove("is-new");
      el.removeEventListener("animationend", done);
    };
    // The class goes once it ran: left on, the entrance would play again whenever the node moved.
    el.addEventListener("animationend", done);
  }

  /** "Nothing waiting for you." opens as the last rows close, and closes when a row arrives. */
  private drawEmpty(list: HTMLElement, empty: boolean, entering: [HTMLElement, "above" | "side"][]): void {
    const have = this.item("empty");
    if (!empty) {
      this.leave(have, "fade", 0);
      return;
    }
    if (have) return;
    const gone = this.leavingItem("empty");
    if (gone) {
      this.revive(gone);
      return;
    }
    const el = this.build(`<div class="fd-item" data-fd-item="empty"><div class="fd-empty">Nothing waiting for you.</div></div>`);
    list.appendChild(el);
    if (this.intro) this.introduce(el, 0);
    else if (this.drawnOnce) entering.push([el, "above"]);
  }

  /** New markup into the same nodes: a row keeps its identity, its focus and its running transitions. */
  private patch(el: HTMLElement, html: string): void {
    const row = el.querySelector<HTMLElement>(":scope > .fd-row");
    const next = this.build(html).querySelector<HTMLElement>(":scope > .fd-row");
    if (!row || !next) return;
    const ringed = row.classList.contains("is-ringed");
    for (const a of Array.from(row.attributes)) if (!next.hasAttribute(a.name)) row.removeAttribute(a.name);
    for (const a of Array.from(next.attributes)) row.setAttribute(a.name, a.value);
    row.classList.toggle("is-ringed", ringed);
    row.replaceChildren(...Array.from(next.childNodes));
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

  private leavingItem(key: string): HTMLElement | null {
    const kids = Array.from(this.listEl?.children ?? []) as HTMLElement[];
    return kids.find((el) => el.dataset.fdItem === key && el.classList.contains("is-leaving")) ?? null;
  }

  /** The exit: the item plays it where it stands, then leaves the DOM. */
  private leave(el: HTMLElement | null, how: "swipe" | "fade", delay: number): void {
    if (!el || el.classList.contains("is-leaving")) return;
    el.classList.add("is-leaving");
    const key = el.dataset.fdItem;
    if (key) {
      this.htmls.delete(key);
      this.rail.releaseRow(key);
    }
    const ms = exitItem(el, how, delay);
    this.exits.set(el, { delay, timer: window.setTimeout(() => el.remove(), ms + 30) });
  }

  private revive(el: HTMLElement): void {
    const exit = this.exits.get(el);
    if (exit) window.clearTimeout(exit.timer);
    this.exits.delete(el);
    reviveItem(el);
  }

  /** The items from a day header to the next one (null: the whole list). */
  private rowsUnder(header: Element | null): HTMLElement[] {
    const out: HTMLElement[] = [];
    let el = (header ? header.nextElementSibling : this.listEl?.firstElementChild) as HTMLElement | null;
    while (el && !(header && el.dataset.fdItem?.startsWith("day:"))) {
      out.push(el);
      el = el.nextElementSibling as HTMLElement | null;
    }
    return out;
  }

  /** When the last of the leaving rows under a day header starts to go. */
  private delayUnder(header: Element | null): number {
    return Math.max(0, ...this.rowsUnder(header).map((el) => (el.classList.contains("is-leaving") ? this.exits.get(el)?.delay ?? 0 : 0)));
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
      case "fd-all":
      case "fd-run-again": this.recap(); break;
      case "fd-run-cancel": cancelRecap(this.deps.sessionId() ?? ""); break;
      case "fd-copy": this.copyDraft(el, key); break;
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

  /** Copy on a recap card's draft: the same payload and the same "copied" mark as the transcript's card. */
  private copyDraft(btn: HTMLElement, key: string): void {
    const source = this.rows.get(key)?.sources?.[Number(btn.dataset.s)];
    const body = btn.closest(".fd-draft")?.querySelector<HTMLElement>(".fd-draft-b");
    const sid = this.deps.sessionId();
    if (!source?.draftBody || !body) return;
    copyDualPayload(body.innerHTML, source.draftBody, btn, () => {
      if (!source.draftId || !sid) return;
      void invoke("set_draft_state", { sessionId: sid, id: source.draftId, next: "copied" })
        .catch((err) => console.error("[feed] set_draft_state failed", err));
    });
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement;
    const row = t.closest<HTMLElement>("[data-fd-key]");
    if (!row) return;
    // Focus can still sit in a leaving row. Delete and the arrows move on to a neighbour; what is typed
    // there is swallowed, so it clicks nothing and never reaches the composer. Chords like Ctrl+Z pass.
    if (row.closest(".fd-item.is-leaving")) {
      const moves = e.key === "Delete" || e.key === "ArrowDown" || e.key === "ArrowUp";
      const typed = (e.key.length === 1 || e.key === "Enter") && !e.ctrlKey && !e.metaKey && !e.altKey;
      const closes = e.key === "Escape" && !!t.closest(".fd-dlink, .fd-dcard");
      if (!moves && !typed && !closes) return;
      e.preventDefault();
      e.stopPropagation();
      if (moves) this.focusNeighbour(row, e.key === "ArrowUp");
      return;
    }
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
      const rows = this.standingRows();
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

  /** The rows not on their way out. */
  private standingRows(): HTMLElement[] {
    return Array.from(this.listEl?.querySelectorAll<HTMLElement>(".fd-item:not(.is-leaving) > .fd-row[data-fd-key]") ?? []);
  }

  /** Focus to the next row still standing (or the one before), so Delete can be pressed again after a dismiss. */
  private focusNeighbour(row: HTMLElement, up = false): void {
    const all = Array.from(this.listEl?.querySelectorAll<HTMLElement>(".fd-item > .fd-row[data-fd-key]") ?? []);
    const i = all.indexOf(row);
    const standing = new Set(this.standingRows());
    const below = all.slice(i + 1).find((r) => standing.has(r));
    const above = all.slice(0, Math.max(i, 0)).reverse().find((r) => standing.has(r));
    (up ? above ?? below : below ?? above)?.focus({ preventScroll: true });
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
    // Everything that is clamped while closed: the text, and a recap card's drafts.
    const clamped = Array.from(el.querySelectorAll<HTMLElement>(".fd-body, .fd-draft-b"));
    const from = clamped.map((c) => c.offsetHeight);
    const open = !this.open.has(key);
    if (open) this.open.add(key); else this.open.delete(key);
    // Folding a row takes its detail cards with it, and a recap card's messages.
    if (!open) this.rail.closeRow(key);
    if (!open && row.sources && this.ctxOpen.has(key)) this.toggleCtx(key);
    el.classList.toggle("is-open", open);
    if (open) this.loadReplyPicture(el, row);
    const text = el.querySelector<HTMLElement>(".fd-text");
    if (text) {
      const fresh = this.build(rowHtml(row, this.hctx())).querySelector<HTMLElement>(".fd-text");
      if (fresh) text.innerHTML = fresh.innerHTML;
      if (open) this.deps.decorate(text);
    }
    this.htmls.set(key, rowHtml(row, this.hctx()));
    clamped.forEach((c, i) => this.growFrom(c, from[i]!));
  }

  /** The element's height moves from what it was to what its new content needs. */
  private growFrom(el: HTMLElement, was: number): void {
    const to = el.offsetHeight;
    if (was <= 0 || to === was || typeof el.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    el.animate([{ height: `${was}px` }, { height: `${to}px` }], { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  }

  /** A reply's picture can name local files, which are read only once the row is opened. */
  private loadReplyPicture(el: HTMLElement, row: FeedRow): void {
    const html = row.replyPreview;
    if (!html) return;
    const chat = row.writer.id ?? this.hctx().sessionId ?? undefined;
    void prefetchLocalImages([html], chat, row.key).then((landed) => {
      const frame = el.querySelector<HTMLIFrameElement>(".fd-pic-frame");
      if (landed && frame) frame.srcdoc = previewDocument(inlineLocalImages(html, chat, row.key));
    });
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
    // A recap card's messages are read in the open card: its detail links need the row open.
    if (open && row.sources && !this.open.has(key)) this.toggleOpen(key);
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
