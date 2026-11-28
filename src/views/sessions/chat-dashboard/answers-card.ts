// The chat dashboard's Answers card (docs/chat-dashboard-design.md, "Answers
// card (approved 2026-11-10)"), ported from the approved board
// (.for_bepy/mockups/mockup-answers.ts, round 17) with its measured numbers.
//
// One card holds everything: the newest unread answer at a fixed 210px rest,
// Got it walking back through the unread ones to All caught up, Read more
// opening the full text (Joe's question heads the thread, never the face),
// History as the command palette, and threads opening in place. A thread is an Ask thread: follow-ups
// run the read-only Ask sidecar (daemon/methods/answers.rs), so there is no
// second spawn path. A question card's Ask opens a thread here too (askAbout).
// Read marks live in the daemon, so a Got it survives a reload, a restart and
// the other device.
//
// Threads are switched off for now (private-ask.ts): no button opens one, and
// all the thread code below stays for the subchat that will replace it.
//
// The card owns its DOM inside the zone's fixed host (dashboard-zones.ts): a
// re-derive hands it new answers instead of replacing it, so an animation, an
// open Read more or a thread's message box is never wiped by a flush.

import { escapeHtml } from "../../../shared/escape-html";
import { plural } from "../../../shared/plural";
import { localTime } from "../../../shared/formatters";
import { renderMarkdown } from "../../../shared/chat/chat-transforms";
import type { ChatDetail } from "../../../shared/chat/chat-details";
import { composerFieldHtml, wireComposerField, type ComposerFieldWiring } from "../../../shared/chat/composer-field";
import { openPalette, closePalette } from "../../command-palette/palette-ui";
import type { PaletteCommand } from "../../command-palette/types";
import type { AskThread } from "../../../types/ipc.generated";
import {
  canHandOff, historyGroups, isIdleHandoff, isLivePending, isUnread, isWaiting, nextWaiting, ownText, parseQuestionReply, threadFollowUps, threadHandoffText, threadText, withoutSuggestion,
  type AnswerItem, type AnswerSide, type AnswerStore,
} from "../../../shared/chat/dashboard/answers-model";
import type { ZoneState } from "../../../shared/chat/dashboard/dashboard-model";
import type { QuestionAsk } from "../question-ask";
import { privateAskEnabled } from "../private-ask";
import { answersApi, cachedSide, emptySide, rememberSide, sendWithRetry } from "./answers-api";
import { cardHtml } from "./dashboard-zones";
import { decorateHistory, mergeStore, mergeThreads } from "./answers-history";
import { subInitials } from "../sub-list";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import { modelEffortTextHtml } from "../sidebar-row-visuals";
import "./answers-card.css";

/** Thread keys of + questions that have no answer yet: `new:<n>`, one per
 *  question, so leaving one in flight and pressing + again starts a fresh one. */
const NEW_PREFIX = "new:";

/** The thread's tall size, shared by every chat's card and kept in memory only:
 *  Joe who grew one thread wants the next one tall too, and a reload resets it. */
let threadTall = false;
/** A tall thread is never shorter than the default one, and leaves the dashboard's padding. */
const TALL_MIN = 460;
const TALL_AIR = 24;
const isNew = (key: string | null): boolean => !!key && key.startsWith(NEW_PREFIX);

/** How long the card waits for the daemon's read marks before drawing anyway,
 *  so a slow daemon never leaves the zone blank. */
const LOAD_GRACE_MS = 400;
/** Only this many of the newest answers are given a model-written question; older rows keep their preview. */
const REWRITE_WINDOW = 5;
/** Rise: the text leaves in 200ms, then the next one rises in (board GOT_OUT_MS). */
const GOT_OUT_MS = 200;

export interface AnswersCardDeps {
  sessionId(): string | null;
  cwd(): string | null;
  /** The card's daemon data changed: the dashboard re-derives (a + answer may appear). */
  onSideChange(): void;
  /** The transcript's passes for freshly drawn markup (code, file refs, commit refs). */
  decorate(root: HTMLElement): void;
  /** Details defined by messages sent before `message`, oldest first: an answer may link
   *  `#d:id` to a detail an earlier message defined, and the card sits outside the
   *  transcript's DOM, where drill-links.ts would look for it. */
  earlierDetails(message: AnswerItem["message"]): readonly ChatDetail[];
  /** Opens the question card a thread was asked from, minimized while Joe asked.
   *  `promptId` names that card: when it is gone, a newer card stays as it is. */
  expandQuestion(promptId?: string): void;
  /** The sub's row still exists, so Send thread to chat can reach it. */
  subAlive(subId: string): boolean;
  /** Send thread to chat: delivers the text as Joe's message to `subId` (the sub
   *  that wrote the answer) or, when null or gone, to this chat. `build` gets
   *  whether it lands on that sub. False when the send failed or had no chat. */
  handOff(subId: string | null, build: (onSub: boolean) => string): Promise<boolean>;
}

const esc = escapeHtml;
const timeOf = (ms: number): string => (ms > 0 ? localTime(new Date(ms)) : "");

// Read more grows its parts from 0 to their content height. `height: auto` only animates where
// `interpolate-size` exists (Chromium), so on the Mac build it snapped. A part is measured and
// animated between two pixel heights instead, which every engine interpolates, and the inline
// height is dropped once the transition ends so the CSS (auto / 0) owns it again.
const FOLD_PARTS = ".ax-text .mc-body, .ax-text .mv-fig, .ax-text .mc-points";
const FOLD_NET_MS = 600;

function foldParts(face: HTMLElement): HTMLElement[] {
  return [...face.querySelectorAll<HTMLElement>(FOLD_PARTS)];
}

/** Pins each part at the height it has right now (mid-animation included), so a toggle
 *  that arrives while another still runs picks up from where it is. */
function freezeHeights(parts: readonly HTMLElement[]): void {
  for (const el of parts) {
    // The toggle this one interrupts is over: its release must not clear the new run's height.
    pendingRelease.get(el)?.(false);
    el.style.height = `${el.getBoundingClientRect().height}px`;
  }
}

/** Per part, the release of the run in flight (argument: clear the inline height or leave it). */
const pendingRelease = new WeakMap<HTMLElement, (clear: boolean) => void>();

/** Sends each pinned part to its target: its content height when opening, 0 when folding. Call
 *  after the face's `open` class changed, which starts the opacity and margin transitions. */
function growHeights(parts: readonly HTMLElement[], opening: boolean): void {
  void parts[0]?.offsetHeight;
  for (const el of parts) {
    // scrollHeight leaves out the border, which a bordered figure (border-box) needs to land on its auto height.
    el.style.height = opening ? `${el.scrollHeight + el.offsetHeight - el.clientHeight}px` : "0px";
    const release = (clear = true): void => {
      el.removeEventListener("transitionend", onEnd);
      window.clearTimeout(net);
      pendingRelease.delete(el);
      if (clear) el.style.height = "";
    };
    const onEnd = (e: TransitionEvent): void => {
      if (e.target === el && e.propertyName === "height") release();
    };
    el.addEventListener("transitionend", onEnd);
    // The net for a transition that never fires (hidden tab, no layout): the pixel height must not stay.
    const net = window.setTimeout(release, FOLD_NET_MS);
    pendingRelease.set(el, release);
  }
}

// The card's inner form of the real answer card: label, verdict, head, body,
// visuals. Cached per row object, which is replaced (never mutated) on change.
const innerCache = new WeakMap<object, string>();
function cardInner(item: AnswerItem): string {
  let html = innerCache.get(item.message);
  if (html === undefined) {
    const box = document.createElement("div");
    box.innerHTML = cardHtml(item.message);
    html = box.querySelector(".mc-full .mc-pad")?.innerHTML ?? "";
    innerCache.set(item.message, html);
  }
  return html;
}

// The shell renderMessageCard draws, so the tint, border and padding are the real ones.
// `data-details` rides on the root because drill-links.ts resolves a `#d:id`
// chip from the bubble it sits in; without it every detail link stays plain text.
const detailsAttr = (details: readonly ChatDetail[] | undefined): string =>
  details?.length ? ` data-details="${esc(JSON.stringify(details))}"` : "";

const shell = (inner: string, cls = "", details?: readonly ChatDetail[]): string =>
  `<div class="msg assistant mc-root ax-shell ${cls}" data-card-kind="answer"${detailsAttr(details)}><div class="mc-card mc-k-answer"><div class="mc-fold mc-full"><div class="mc-clip"><div class="mc-pad">${inner}</div></div></div></div></div>`;

const btn = (act: string, icon: string, label: string, tip: string, cls = "", extra = ""): string =>
  `<button type="button" class="ax-btn ${cls}" data-ax="${act}" title="${esc(tip)}"><i class="ph ${icon}"></i>${extra}<span class="ax-btn-t">${label}</span></button>`;

/** Ask replies carry no verdict; a reply that leads with one shows it bold. */
const bubble = (verdict: string, text: string, details?: readonly ChatDetail[]): string =>
  `<div class="msg assistant ax-t-bub"${detailsAttr(details)}>${renderMarkdown(verdict ? `**${verdict}**\n\n${text}` : text, false)}</div>`;

export class AnswersCard {
  private host: HTMLElement | null = null;
  private items: AnswerItem[] = [];
  private side: AnswerSide = emptySide();
  private loadedFor: string | null = null;
  private loadingFor: string | null = null;
  /** The answer on the card; null = All caught up; undefined = not picked yet. */
  private cur: string | null | undefined = undefined;
  private open = false;
  /** The answer whose thread fills the card, or a `new:<n>` key for a + question with no answer yet. */
  private thread: string | null = null;
  private newSeq = 0;
  /** Question in flight per thread key. */
  private readonly pending = new Map<string, string>();
  private readonly errors = new Map<string, string>();
  /** A question whose send failed twice, by thread key: kept so the thread still shows what was
   *  asked and Try again can send it; leaving the thread puts a follow-up's text back in its box. */
  private readonly failedAsk = new Map<string, string>();
  /** Answers whose unread-reply dot has been drawn, so only its first draw pops in. */
  private readonly dotShown = new Set<string>();
  /** An unread answer that landed while Joe was in a thread: Back shows it. */
  private landedInThread: string | null = null;
  /** Threads asked from a question card, by thread key: the card's question,
   *  drawn at the top of the thread. A + key's entry moves to its answer's key
   *  once the reply lands. In memory: the rewritten question carries it after. */
  private readonly about = new Map<string, QuestionAsk>();
  /** The open thread came from a question card's Ask, so Back reopens that card. */
  private fromCard = false;
  /** Focus the thread's box once the zone draws it (the zone may not exist yet). */
  private focusOnDraw = false;
  /** Unsent text of a thread a question card's Ask switched away from, by key. */
  private readonly drafts = new Map<string, string>();
  private readonly seen = new Set<string>();
  /** Answers whose short question was asked for in this window, win or lose: a failed call is not retried until a reload. */
  private readonly rewriteTried = new Set<string>();
  private rewriteBusy = false;
  /** Counts the chats this window has shown, so a call still running for an old one cannot release the current chat's turn. */
  private rewriteEpoch = 0;
  /** Joe has used the card since it loaded: a late load must not move it under him. */
  private touched = false;
  private anim = "";
  private gotBusy = false;
  private lastHtml = "";
  private wire: ComposerFieldWiring | null = null;
  private wiredFor: string | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /** Threads handed to the chat, by key: the thread's message count then, so the
   *  button reads Sent until the thread grows. In memory: it only spares a double click. */
  private readonly handedOff = new Map<string, number>();
  private readonly handingOff = new Set<string>();
  /** The reply so far of a question in flight, per thread key, as it streams. */
  private streaming = new Map<string, string>();
  /** Refits a tall thread when the dashboard's height changes. */
  private roomWatch: ResizeObserver | null = null;
  /** Answers whose "N more points" Joe opened; `toggle` does not bubble, so it is heard in capture. */
  private readonly pointsOpen = new Set<string>();
  private readonly onPointsToggle = (e: Event): void => {
    const d = e.target as HTMLElement;
    const key = d.closest<HTMLElement>("[data-ans]")?.dataset.ans;
    if (!key || !d.matches("details.mc-points")) return;
    if ((d as HTMLDetailsElement).open) this.pointsOpen.add(key); else this.pointsOpen.delete(key);
  };
  private readonly onClick = (e: MouseEvent): void => this.click(e);
  private readonly onFocus = (): void => this.refresh();

  constructor(private readonly deps: AnswersCardDeps) {
    if (typeof window !== "undefined") window.addEventListener("focus", this.onFocus);
  }

  /** What the dashboard's derive reads for the zone. */
  sideData(): AnswerSide {
    return this.side;
  }

  /** Called after every derive that draws the zone, with the zone's fixed host. */
  update(host: HTMLElement, state: ZoneState<"answers">): void {
    if (this.disposed) return;
    if (host !== this.host) {
      this.host?.removeEventListener("click", this.onClick);
      this.host?.removeEventListener("toggle", this.onPointsToggle, true);
      this.destroyWire();
      this.host = host;
      host.classList.add("ax-quiet-got", "ax-icon-acts");
      host.addEventListener("click", this.onClick);
      host.addEventListener("toggle", this.onPointsToggle, true);
      this.lastHtml = "";
      this.watchRoom(host);
    }
    this.items = state.items;
    this.ensureLoaded();
    if (!this.ready()) return;
    this.reconcile();
    this.render();
    if (this.focusOnDraw && this.wire) {
      this.focusOnDraw = false;
      this.focusInput();
    }
    this.pumpRewrites();
  }

  /** A question card's Ask: a thread about that question, Joe's first message the
   *  question. Asking about the same card again goes back to its thread. */
  askAbout(ask: QuestionAsk): void {
    if (this.disposed || !privateAskEnabled()) return;
    this.touched = true;
    let key = [...this.about.entries()].find(([k, a]) => a.card === ask.card && (isNew(k) || this.item(k)))?.[0];
    if (!key) {
      key = `${NEW_PREFIX}${++this.newSeq}`;
      this.about.set(key, ask);
    }
    // Another thread's half-typed message waits for that thread to open again.
    const typed = this.wire?.textarea.value ?? "";
    if (this.wiredFor && this.wiredFor !== key && typed.trim()) this.drafts.set(this.wiredFor, typed);
    this.thread = key;
    this.fromCard = true;
    // Same as openThread: the reply Joe is about to see is the only unread part of a read answer.
    const known = this.item(key);
    if (known && this.unread(known) && this.wasRead(known)) this.markRead([key]);
    this.anim = "ax-t-slide-open";
    this.lastHtml = "";
    this.focusOnDraw = true;
    this.render();
    if (this.wire) {
      this.focusOnDraw = false;
      this.focusInput();
    }
    this.prewarm(isNew(key) ? null : key);
    this.deps.onSideChange();
  }

  /** Has the daemon write the short question for the newest answers still showing a
   *  clipped preview, one call at a time (each is a model call on Joe's subscription).
   *  Only the newest few: older rows keep their preview rather than costing a call each. */
  private pumpRewrites(): void {
    const sid = this.deps.sessionId();
    if (!sid || this.rewriteBusy || this.disposed) return;
    const next = this.items.slice(-REWRITE_WINDOW).reverse().find((i) => i.provisional && !this.rewriteTried.has(i.key));
    if (!next) return;
    this.rewriteTried.add(next.key);
    this.rewriteBusy = true;
    const epoch = this.rewriteEpoch;
    const answer = [next.verdict, next.text].filter(Boolean).join("\n");
    answersApi().rewrite(sid, next.key, next.typed, answer)
      .then((store) => {
        if (this.disposed || this.deps.sessionId() !== sid) return;
        this.side = { store: mergeStore(store, this.side.store), threads: this.side.threads };
        rememberSide(sid, this.side);
        this.deps.onSideChange();
      })
      .catch((err) => console.warn("[answers-card] writing the short question failed; the preview stays", err))
      .finally(() => {
        if (epoch !== this.rewriteEpoch) return;
        this.rewriteBusy = false;
        this.pumpRewrites();
      });
  }

  /** The zone stopped drawing (no answers): forget the DOM, keep the state. */
  detach(): void {
    this.host?.removeEventListener("click", this.onClick);
    this.host?.removeEventListener("toggle", this.onPointsToggle, true);
    this.roomWatch?.disconnect();
    this.roomWatch = null;
    this.destroyWire();
    this.host = null;
    this.lastHtml = "";
  }

  dispose(): void {
    this.disposed = true;
    this.detach();
    if (this.graceTimer !== null) clearTimeout(this.graceTimer);
    if (typeof window !== "undefined") window.removeEventListener("focus", this.onFocus);
  }

  // ---- Data ------------------------------------------------------------------------

  private ready(): boolean {
    const sid = this.deps.sessionId();
    return !sid || this.loadedFor === sid;
  }

  private ensureLoaded(): void {
    const sid = this.deps.sessionId();
    if (!sid || this.loadedFor === sid || this.loadingFor === sid) return;
    if (this.loadedFor !== null) {
      // The window moved to another chat's id: nothing of the old chat carries over.
      this.cur = undefined;
      this.seen.clear();
      this.touched = false;
      this.side = emptySide();
      this.thread = null;
      this.landedInThread = null;
      this.about.clear();
      this.drafts.clear();
      this.fromCard = false;
      this.pending.clear();
      this.errors.clear();
      this.failedAsk.clear();
      this.dotShown.clear();
      this.rewriteTried.clear();
      this.rewriteBusy = false;
      this.rewriteEpoch++;
    }
    const cached = cachedSide(sid);
    if (cached) {
      this.side = cached;
      this.loadedFor = sid;
    }
    this.loadingFor = sid;
    if (!cached) {
      this.graceTimer = setTimeout(() => {
        this.graceTimer = null;
        if (this.loadingFor !== sid || this.disposed) return;
        this.loadedFor = sid;
        this.deps.onSideChange();
      }, LOAD_GRACE_MS);
    }
    answersApi().load(sid)
      .then((side) => {
        if (this.disposed || this.deps.sessionId() !== sid) return;
        // Merged, not replaced: a Got it or a thread reply may have landed while it loaded.
        this.side = { store: mergeStore(side.store, this.side.store), threads: mergeThreads(side.threads, this.side.threads) };
        rememberSide(sid, this.side);
        // A draw before the load used no read marks: pick again unless Joe acted.
        if (!this.touched) {
          this.cur = undefined;
          this.seen.clear();
        }
      })
      .catch((err) => console.warn("[answers-card] load failed; read marks stay in memory", err))
      .finally(() => {
        if (this.loadingFor !== sid || this.disposed) return;
        this.loadingFor = null;
        this.loadedFor = sid;
        if (this.graceTimer !== null) clearTimeout(this.graceTimer);
        this.graceTimer = null;
        this.deps.onSideChange();
      });
  }

  /** Another window (the pop-out, the other machine) may have read or replied. */
  private refresh(): void {
    const sid = this.deps.sessionId();
    if (!sid || this.loadedFor !== sid || this.loadingFor) return;
    answersApi().load(sid)
      .then((side) => {
        if (this.disposed || this.deps.sessionId() !== sid) return;
        this.side = { store: mergeStore(side.store, this.side.store), threads: mergeThreads(side.threads, this.side.threads) };
        rememberSide(sid, this.side);
        this.deps.onSideChange();
      })
      .catch(() => { /* the card keeps what it has */ });
  }

  private store(): AnswerStore {
    return this.side.store;
  }

  private item(key: string | null | undefined): AnswerItem | null {
    if (!key) return null;
    return this.items.find((i) => i.key === key) ?? null;
  }

  private unread(item: AnswerItem): boolean {
    return isUnread(item, this.store());
  }

  /** The answer itself was read before (a Got it, or Joe's later chat message), so only a newer
   *  reply makes it unread again. A never-read answer is unread by itself and gets no reply dot. */
  private wasRead(item: AnswerItem): boolean {
    return Math.max(this.store().read[item.key] ?? 0, item.seenAt ?? 0) > 0;
  }

  private markRead(keys: string[]): void {
    if (keys.length === 0) return;
    const now = Date.now();
    for (const k of keys) this.side.store.read[k] = now;
    const sid = this.deps.sessionId();
    if (sid) {
      rememberSide(sid, this.side);
      answersApi().mark(sid, keys, true).catch((err) => console.warn("[answers-card] marking read failed", err));
    }
  }

  private upsertThread(thread: AskThread, store: AnswerStore): void {
    const threads = [...this.side.threads];
    const i = threads.findIndex((t) => t.id === thread.id);
    if (i >= 0) threads[i] = thread;
    else threads.unshift(thread);
    this.side = { store: mergeStore(store, this.side.store), threads };
    const sid = this.deps.sessionId();
    if (sid) rememberSide(sid, this.side);
  }

  /** Picks the answer to show, and brings a newly landed unread one in. */
  private reconcile(): void {
    if (this.cur === undefined) {
      this.cur = nextWaiting(this.items, this.store())?.key ?? null;
      for (const i of this.items) this.seen.add(i.key);
      return;
    }
    const fresh = this.items.filter((i) => !this.seen.has(i.key));
    for (const i of fresh) this.seen.add(i.key);
    // A handed-off question's answer fills the row that stood for it: only the text moves.
    if (this.cur !== null && !this.item(this.cur)) {
      const filled = this.items.find((i) => i.handoff === this.cur);
      if (filled) {
        this.cur = filled.key;
        this.anim = "mid:ax-g-rise-in";
      }
    }
    const shown = this.item(this.cur);
    if (this.cur !== null && !shown) this.cur = nextWaiting(this.items, this.store())?.key ?? null;
    if (this.thread && !isNew(this.thread) && !this.item(this.thread)) this.thread = null;
    // A question just handed to a sub lands like an answer, so Joe sees at once that it is being checked.
    const landed = fresh.filter((i) => isWaiting(i, this.store())).at(-1);
    if (landed && this.thread !== null) this.landedInThread = landed.key;
    // The newest answer always takes the card, even over an older unread one,
    // which waits behind History's badge and the Next button. Only a thread holds
    // it back. An older answer surfacing late (an earlier history page) never
    // displaces the one on the card, and while Got it's text leaves, its own timer
    // picks the newest unread, which is this one.
    if (landed && landed.key !== this.cur && this.thread === null && this.isNewerThanCur(landed) && !this.gotBusy) {
      this.cur = landed.key;
      this.anim = "ax-fade";
    }
  }

  private isNewerThanCur(item: AnswerItem): boolean {
    const cur = this.item(this.cur);
    return !cur || item.at >= cur.at;
  }

  // ---- Rendering -----------------------------------------------------------------------

  private otherUnread(): number {
    return this.items.filter((i) => i.key !== this.cur && this.unread(i)).length;
  }

  private historyBtn(): string {
    const u = this.otherUnread();
    const n = this.items.length;
    return `<button type="button" class="ax-icon${u ? " ax-ubadge" : ""}" data-ax="history" title="All ${plural(n, "answer")}${u ? `, ${u} more unread` : ""}: search them"><i class="ph ph-clock-counter-clockwise"></i>${u ? `<b>${u}</b>` : ""}</button>`;
  }

  private headerRow(): string {
    // + starts a private ask thread, which is switched off (private-ask.ts).
    const plus = privateAskEnabled() ? `<button type="button" class="ax-icon" data-ax="new-q" title="New question"><i class="ph ph-plus"></i></button>` : "";
    return `<div class="ax-head"><span class="mc-label ax-kind"><i class="ph ph-chat-circle-dots"></i>Answers</span><span class="ax-hq-gap"></span>`
      + `<span class="ax-icons">${this.historyBtn()}${plus}</span></div>`;
  }

  private checkBtn(item: AnswerItem): string {
    if (this.unread(item)) return btn("gotit", "ph-check", "Got it", "Got it: mark read and show the next unread", "ax-gotit");
    // Read (by Got it, or judged from Joe's reply): with others unread the
    // check becomes the way to the next one, so the card never moves by itself.
    const more = this.otherUnread();
    return more
      ? btn("close", "ph-arrow-down", "Next", `Read. Show the next unread (${more} more)`, "ax-next", `<b class="ax-btn-n">${more} more</b>`)
      : btn("close", "ph-check", "Read", "Read. Put it away", "ax-gotit ax-checked");
  }

  private replyBtn(item: AnswerItem): string {
    // Reply opens a private ask thread, which is switched off (private-ask.ts): a reply to an
    // answer goes through the chat's own composer, to the chat that wrote it.
    if (!privateAskEnabled()) return "";
    const n = item.replies;
    const busy = this.pending.has(item.key);
    // A reply that landed on an answer Joe had already read, while its thread was closed:
    // the daemon's read mark is older than the reply, so isUnread alone says it (an answer
    // never read has Got it for that). Opening the thread marks it read again.
    const dot = !busy && this.unread(item) && this.wasRead(item);
    // A follow-up that failed twice leaves no mark (Joe: the app handles it, no error dot);
    // the thread keeps the question and the error, and the tip only says where to look.
    const failed = !busy && this.errors.has(item.key);
    if (!n && !busy && !dot && !failed) return btn("reply", "ph-chats-circle", "Reply", "Reply: ask a follow-up in a thread");
    const tip = busy
      ? `Open the thread: ${plural(n, "back-and-forth")}, Claude is replying`
      : dot ? "New reply in the thread. Open it"
        : failed ? "Your last follow-up did not send. Open the thread" : `Open the thread: ${plural(n, "back-and-forth")}`;
    // Only the dot's first draw pops in: a later redraw of the same face replays nothing.
    const pop = dot && !this.dotShown.has(item.key);
    if (dot) this.dotShown.add(item.key); else this.dotShown.delete(item.key);
    return btn("reply", "ph-chats-circle", "Open thread", tip, `ax-thbtn${busy ? " ax-busy" : ""}${dot ? " ax-unread-reply" : ""}${pop ? " ax-dot-in" : ""}`, n ? `<b class="ax-btn-n">${n}</b>` : "");
  }

  private readMoreLabel(): string {
    return this.open ? `Show less<i class="ph ph-caret-up"></i>` : `Read more<i class="ph ph-caret-down"></i>`;
  }

  /** A question handed to a sub, before its answer: the question itself, and what
   *  the sub is doing in place of the verdict. Nothing to open or reply to yet. */
  private pendingFace(item: AnswerItem): string {
    const p = item.pending!;
    const live = isLivePending(item);
    const raw = item.raw ? ` title="You wrote: ${esc(item.raw)}"` : "";
    const mark = (live && !isIdleHandoff(p.state)) || p.state === "writing" ? `<span class="ax-spin"></span>` : `<i class="ph ph-warning-circle"></i>`;
    const note = p.note ? `<div class="ax-pend-note" title="${esc(p.note)}">${esc(p.note)}</div>` : "";
    const store = this.store();
    const others = this.items.filter((i) => i.key !== item.key && isWaiting(i, store)).length;
    // Still at work, so there is nothing to mark read: Next is the way to the others.
    const acts = live
      ? (others ? btn("next", "ph-arrow-down", "Next", `Show the next one (${others} more)`, "ax-next", `<b class="ax-btn-n">${others} more</b>`) : "")
      : this.checkBtn(item);
    return `<div class="ax-face ax-pos-bottom-left ax-align-center ax-pending" data-ans="${esc(item.key)}" data-pending="${p.state}">`
      + `<div class="ax-mid"><div class="ax-tb"><div class="ax-row"><div class="ax-text ax-pend">`
      + `<time class="ax-pend-t">${esc(timeOf(item.at))}</time><div class="ax-pend-q"${raw}>${esc(item.question)}</div>`
      + `<div class="ax-pend-line">${mark}<span>${esc(p.line)}</span></div>${note}</div></div></div></div>`
      + `<div class="ax-actions ax-actions--bottom-left">${acts}</div></div>`;
  }

  /** Who answered and when, with the model and effort as words. Joe's question
   *  is not on the face: he reads the answer, and the question opens its thread
   *  (Joe, 2026-11-11). */
  private byLine(item: AnswerItem): string {
    const time = `<time>${esc(timeOf(item.at))}</time>`;
    const a = item.author;
    if (!a) return `<div class="ax-by">${time}</div>`;
    return `<div class="ax-by"${chatMenuAttr(a.subId)}><span class="ax-by-av"><span class="sx-face">${esc(subInitials(a.name))}</span></span>`
      + `<span class="ax-by-name">${esc(a.name)}</span>${modelEffortTextHtml(a.model, a.effort)}${time}</div>`;
  }

  /** The answer's own details over earlier ones of the same id (a link repeating an id reuses the newest definition). */
  private detailsFor(item: AnswerItem): readonly ChatDetail[] {
    const byId = new Map<string, ChatDetail>();
    for (const d of this.deps.earlierDetails(item.message)) byId.set(d.id, d);
    for (const d of item.message.details ?? []) byId.set(d.id, d);
    return [...byId.values()];
  }

  private answerFace(item: AnswerItem): string {
    const q = this.byLine(item);
    const rm = `<span class="ax-readmore ax-rm-bottom-right" data-ax="toggle">${this.readMoreLabel()}</span>`;
    return `<div class="ax-face ax-pos-bottom-left ax-align-center has-more${this.open ? " open" : ""}" data-ans="${esc(item.key)}">`
      + `<div class="ax-mid"><div class="ax-tb"><div class="ax-row"><div class="ax-text" data-ax="toggle">${q}${cardInner(item)}</div></div></div></div>`
      + `<div class="ax-actions ax-actions--bottom-left">${this.checkBtn(item)}${this.replyBtn(item)}${rm}</div></div>`;
  }

  /** New question starts a private ask thread, which is switched off (private-ask.ts). */
  private newQuestionBtn(): string {
    return privateAskEnabled() ? `<button type="button" class="ax-tbtn" data-ax="new-q"><i class="ph ph-plus"></i>New question</button>` : "";
  }

  private caughtFace(): string {
    return `<div class="ax-cc"><span class="ax-cc-t"><i class="ph ph-checks"></i>All caught up</span>`
      + `<span class="ax-cc-b"><button type="button" class="ax-tbtn" data-ax="history"><i class="ph ph-clock-counter-clockwise"></i>History</button>`
      + `${this.newQuestionBtn()}</span></div>`;
  }

  /** No answer yet: the card still stands, so + is there from the start. */
  private emptyFace(): string {
    return `<div class="ax-cc ax-empty"><span class="ax-cc-t"><i class="ph ph-chat-circle-dots"></i>No answers yet</span>`
      + `<span class="ax-cc-b">${this.newQuestionBtn()}</span></div>`;
  }

  private threadFace(): string {
    const fresh = isNew(this.thread);
    const item = fresh ? null : this.item(this.thread);
    const card = fresh ? this.about.get(this.thread!) : undefined;
    const title = card
      ? card.title
      : fresh ? (this.pending.get(this.thread!) ?? this.failedAsk.get(this.thread!) ?? "Ask anything; your first message is the question") : item?.question || item?.verdict || "";
    const sub = item?.verdict ? `<span class="ax-thead-s">${esc(item.verdict)}</span>` : "";
    const kind = card ? "About a question" : fresh ? "New question" : "Thread";
    const back = this.fromCard ? "Back to the question" : "Back to the answer";
    const placeholder = card ? "Ask about this question..." : fresh ? "Ask Claude a question..." : "Follow up on this answer...";
    return `<div class="ax-thread"><div class="ax-thead"><button type="button" class="ax-back" data-ax="close-thread" title="${back}"><i class="ph ph-arrow-left"></i></button>`
      + `<div class="ax-thead-t"><span class="ax-thead-k">${kind}</span><span class="ax-thead-v" title="${esc(title)}">${esc(title)}</span>${sub}</div>`
      + `<button type="button" class="ax-back ax-grow" data-ax="grow-thread" title="Taller thread (fills the window)"><i class="ph ph-arrows-out-simple"></i><i class="ph ph-arrows-in-simple"></i></button></div>`
      + `<div class="ax-tbody"></div>`
      + `<div class="ax-tcomp">${composerFieldHtml({ placeholder, inputClass: "ax-t-input", sendClass: "ax-t-send" })}</div></div>`;
  }

  private threadBodyHtml(): string {
    const key = this.thread!;
    const item = isNew(key) ? null : this.item(key);
    const parts: string[] = [];
    // A thread asked from a question card opens on that question and its options.
    const card = this.about.get(key);
    if (card) parts.push(`<div class="msg assistant ax-t-bub ax-about">${renderMarkdown(card.about, false)}</div>`);
    if (item) {
      // Every thread opens on the question and the answer it got; they are not a back-and-forth.
      const raw = item.raw ? `<span class="ax-q0-raw"><span class="ax-q0-raw-in">You wrote: ${esc(item.raw)}</span></span>` : "";
      if (item.question) parts.push(`<div class="msg user ax-q ax-q0">${renderMarkdown(item.question, true)}${raw}</div>`);
      parts.push(bubble(item.verdict, item.text, this.detailsFor(item)));
      for (const m of threadFollowUps(item)) {
        parts.push(m.role === "user"
          ? `<div class="msg user ax-q">${renderMarkdown(m.text, true)}</div>`
          : bubble("", withoutSuggestion(m.text)));
      }
    }
    const failedQ = this.failedAsk.get(key);
    if (failedQ) parts.push(`<div class="msg user ax-q">${renderMarkdown(failedQ, true)}</div>`);
    const asking = this.pending.get(key);
    if (asking) {
      parts.push(`<div class="msg user ax-q">${renderMarkdown(asking, true)}</div>`);
      // A new question's reply opens with the QUESTION/VERDICT lines the card
      // parses; they stay hidden while it streams, as they do once it lands.
      const so = this.streaming.get(key) ?? "";
      const live = isNew(key) ? parseQuestionReply(so) : { verdict: null, body: so };
      parts.push(live.body.trim()
        ? `<div class="ax-live">${bubble(live.verdict ?? "", live.body)}</div>`
        : `<div class="ax-thinking"><span class="ax-spin"></span>reading...</div>`);
    }
    const err = this.errors.get(key);
    // Quiet on purpose: the question above stays, so this only says it did not go and offers another try.
    if (err) {
      parts.push(`<div class="ax-error" role="status"><span class="ax-error-t"><i class="ph ph-warning-circle"></i><span>Not sent: ${esc(err)}</span></span>`
        + `${failedQ ? `<button type="button" class="ax-tbtn ax-retry" data-ax="retry-send"><i class="ph ph-arrow-clockwise"></i>Try again</button>` : ""}</div>`);
    }
    if (item && !asking && canHandOff(item)) parts.push(this.handOffRow(item));
    if (!parts.length) {
      return `<div class="ax-empty"><i class="ph ph-chat-teardrop-dots"></i><span>Ask anything. Your first message is the question; Claude's reply lands in Answers.</span></div>`;
    }
    return parts.join("");
  }

  /** Under the latest reply: hands the whole thread to the chat that wrote the answer. */
  private handOffRow(item: AnswerItem): string {
    const sub = item.author?.subId;
    const to = sub && this.deps.subAlive(sub) ? item.author!.name : "chat";
    const sent = this.handedOff.get(item.key) === (item.thread?.messages.length ?? 0);
    const busy = this.handingOff.has(item.key);
    const label = sent ? `Sent to ${to}` : `Send thread to ${to}`;
    const tip = sent
      ? "Sent as your message. Reply in the thread and it can be sent again"
      : `Send this whole thread to ${to === "chat" ? "the chat" : to} as your message. Text in the box below goes with it as your ask`;
    return `<div class="ax-handoff"><button type="button" class="ax-tbtn ax-handoff-btn" data-ax="handoff" title="${esc(tip)}"${sent || busy ? " disabled" : ""}>`
      + `<i class="ph ${sent ? "ph-check" : "ph-share-fat"}"></i>${esc(label)}</button></div>`;
  }

  private async handOff(): Promise<void> {
    const key = this.thread;
    const item = this.item(key);
    if (!key || !item || !canHandOff(item) || this.handingOff.has(key) || this.pending.has(key)) return;
    const box = this.wiredFor === key ? this.wire?.textarea ?? null : null;
    const ask = box?.value ?? "";
    this.handingOff.add(key);
    this.render();
    let ok = false;
    try {
      // A sub's answer that lands in this chat is not this chat's own words.
      ok = await this.deps.handOff(item.author?.subId ?? null, (onSub) => threadHandoffText(item, ask, !item.author || onSub));
    } catch (err) {
      console.warn("[answers-card] send thread to chat failed", err);
    }
    this.handingOff.delete(key);
    if (this.disposed) return;
    if (ok) {
      this.handedOff.set(key, item.thread?.messages.length ?? 0);
      // The ask went with the thread; a box Joe has since changed is his again.
      if (box && this.wire?.textarea === box && box.value === ask && ask) {
        box.value = "";
        this.wire.core.handleInput();
      }
    }
    this.render();
  }

  private destroyWire(): void {
    this.wire?.destroy();
    this.wire = null;
    this.wiredFor = null;
  }

  private render(): void {
    const host = this.host;
    // While Got it's text leaves, a flush must not redraw it back; the timer draws next.
    if (!host || !this.ready() || this.gotBusy) return;
    const anim = this.anim;
    this.anim = "";
    if (this.thread !== null) {
      // Picks up a Grow done in another chat's card since this one last drew.
      if (host.classList.contains("ax-th-tall") !== threadTall) this.fitTall();
      this.renderThread(host, anim);
      return;
    }
    this.destroyWire();
    const item = this.item(this.cur);
    const html = item
      ? shell(`${this.headerRow()}<div class="ax-in">${item.pending ? this.pendingFace(item) : this.answerFace(item)}</div>`, "", this.detailsFor(item))
      : shell(`<div class="ax-in">${this.items.length === 0 ? this.emptyFace() : this.caughtFace()}</div>`, "ax-caughtmode ax-frame-border ax-cu-both");
    // The HTML is compared without its animation class, so a flush that lands
    // mid-animation finds nothing changed and lets the motion finish.
    // The dot's pop-in class is one-shot too: its absence on the next draw is no change.
    if (html.replace(" ax-dot-in", "") === this.lastHtml.replace(" ax-dot-in", "") && !anim) return;
    this.lastHtml = html;
    host.innerHTML = html;
    // A redraw (re-derive, Got it walking back) rebuilds the <details>; Joe's open points stay open.
    if (item && this.pointsOpen.has(item.key)) host.querySelector<HTMLDetailsElement>("details.mc-points")?.setAttribute("open", "");
    this.applyAnim(host, anim);
    this.deps.decorate(host);
  }

  private renderThread(host: HTMLElement, anim: string): void {
    const key = this.thread!;
    const frame = shell(`<div class="ax-in">${this.threadFace()}</div>`, "ax-threadmode");
    if (frame !== this.lastHtml || this.wiredFor !== key) {
      const kept = this.drafts.get(key) ?? "";
      this.drafts.delete(key);
      const draft = this.wiredFor === key ? this.wire?.textarea.value ?? "" : kept;
      const hadFocus = !!this.wire && document.activeElement === this.wire.textarea;
      this.destroyWire();
      this.lastHtml = frame;
      host.innerHTML = frame;
      const row = host.querySelector<HTMLElement>(".ax-tcomp .composer-field");
      if (row) {
        this.wire = wireComposerField(row, {
          onSend: (text) => this.sendInThread(text),
          canSend: () => !this.pending.has(this.thread ?? ""),
        });
        this.wiredFor = key;
        if (draft && this.wire) {
          this.wire.textarea.value = draft;
          this.wire.core.handleInput();
        }
        if (hadFocus) this.wire?.textarea.focus({ preventScroll: true });
      }
      this.applyAnim(host, anim);
    }
    const body = host.querySelector<HTMLElement>(".ax-tbody");
    if (body) {
      const html = this.threadBodyHtml();
      // Only new content scrolls to the bottom, so a flush never yanks Joe back while he reads up.
      if (body.dataset.html !== html) {
        // A streaming reply redraws often: follow it down only if Joe was at the bottom.
        const following = !body.dataset.html || body.scrollHeight - body.scrollTop - body.clientHeight < 40;
        body.dataset.html = html;
        body.innerHTML = html;
        this.deps.decorate(body);
        if (following) body.scrollTop = body.scrollHeight;
      }
    }
    this.wire?.sync();
  }

  /** "mid:" animates only the answer's text block, so the header and the buttons stay still. */
  private applyAnim(host: HTMLElement, anim: string): void {
    if (!anim) return;
    const mid = anim.startsWith("mid:");
    const target = host.querySelector(mid ? ".ax-mid" : ".ax-in");
    target?.classList.add(mid ? anim.slice(4) : anim);
    // While anything moves the card clips instead of scrolling, so no scrollbar flashes on its edge.
    const sh = host.querySelector<HTMLElement>(".ax-shell");
    sh?.classList.add("ax-animating");
    setTimeout(() => sh?.classList.remove("ax-animating"), 700);
  }

  // ---- Actions -------------------------------------------------------------------------

  private click(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>("[data-ax]")?.dataset.ax;
    const selecting = !!window.getSelection?.()?.toString();
    switch (act) {
      case "gotit": return this.gotIt();
      case "close": return this.putAway();
      case "next": return this.nextOne();
      case "reply": return privateAskEnabled() ? this.openThread() : undefined;
      case "new-q": return privateAskEnabled() ? this.newQuestion() : undefined;
      case "close-thread": return this.closeThread();
      case "grow-thread": return this.growThread();
      case "handoff": return void this.handOff();
      case "retry-send": return this.tryAgain();
      case "history": return this.history();
      case "toggle":
        // The "N more points" summary opens its own <details> in place; letting it reach
        // toggleOpen would fold the whole card (and hide the points it just opened).
        if (t.closest("a, button, summary, details, .attachment-chip, [data-file-ref]") && !t.closest(".ax-readmore")) return;
        if (!selecting) this.toggleOpen();
        return;
    }
    // Anywhere on the answer that is not a control opens or folds it, the header included.
    if (this.thread === null && this.host?.querySelector(".ax-face:not(.ax-pending)") && t.closest(".ax-shell")
      && !t.closest("a, button, summary, input, textarea, .attachment-chip, [role='button']") && !selecting) {
      this.toggleOpen();
    }
  }

  /** Opens and folds in place: each part grows its own height and fades in through
   *  CSS, so no re-render and nothing flickers. An open card stays open across Got it. */
  private toggleOpen(): void {
    const host = this.host;
    const face = host?.querySelector<HTMLElement>(".ax-face:not(.ax-pending)");
    if (!host || !face) return;
    this.touched = true;
    this.open = !this.open;
    const parts = foldParts(face);
    freezeHeights(parts);
    face.classList.toggle("open", this.open);
    growHeights(parts, this.open);
    const rm = face.querySelector(".ax-readmore");
    if (rm) rm.innerHTML = this.readMoreLabel();
    const item = this.item(this.cur);
    if (item) this.lastHtml = shell(`${this.headerRow()}<div class="ax-in">${this.answerFace(item)}</div>`, "", this.detailsFor(item));
    const sh = host.querySelector<HTMLElement>(".ax-shell");
    sh?.classList.add("ax-animating");
    setTimeout(() => sh?.classList.remove("ax-animating"), 450);
  }

  private gotIt(): void {
    const item = this.item(this.cur);
    if (!item || !this.unread(item) || this.gotBusy) return;
    this.touched = true;
    this.markRead([item.key]);
    this.gotBusy = true;
    // Only the answer's text leaves and arrives; the header and the buttons stay put.
    this.host?.querySelector(".ax-mid")?.classList.add("ax-g-rise-out");
    setTimeout(() => {
      this.gotBusy = false;
      if (this.disposed) return;
      // Walk back: the next newest unread comes in, then a question still being
      // checked; with none left, All caught up fades in.
      const next = nextWaiting(this.items, this.store());
      this.cur = next?.key ?? null;
      this.anim = next ? "mid:ax-g-rise-in" : "ax-c-fade";
      this.lastHtml = "";
      this.render();
    }, GOT_OUT_MS);
  }

  /** The grey check on a read answer puts it away: the next unread, or All caught up. */
  private putAway(): void {
    this.touched = true;
    this.cur = nextWaiting(this.items, this.store())?.key ?? null;
    this.anim = "ax-fade";
    this.render();
  }

  /** From a question still being checked to the next unread answer or question. */
  private nextOne(): void {
    const next = nextWaiting(this.items, this.store(), this.cur ?? undefined);
    if (!next) return;
    this.touched = true;
    this.cur = next.key;
    this.anim = "ax-fade";
    this.render();
  }

  private show(key: string): void {
    closePalette();
    this.touched = true;
    this.forgetSeenError();
    this.thread = null;
    this.cur = key;
    this.anim = "mid:ax-g-rise-in";
    this.lastHtml = "";
    this.render();
  }

  /** Leaving the open thread by any route but Back: its failure has been seen, so the thread
   *  stops showing it. A failed + question stays, so + reopens it with its error. */
  private forgetSeenError(): void {
    if (this.thread && !isNew(this.thread)) this.seenFailure(this.thread);
  }

  /** A failure Joe has seen: its error goes, and a follow-up's question goes back into the
   *  thread's box (unless he typed something there since, in the saved draft or the live box)
   *  so leaving never loses it. */
  private seenFailure(key: string): void {
    if (isNew(key)) {
      // A + question's failure, once seen, lets the next + start fresh.
      this.failedAsk.delete(key);
      this.errors.delete(key);
      return;
    }
    // Whatever Joe typed since stays as the thread's draft (the box is torn down by the next
    // render), and the failed question only fills an empty box.
    const live = this.wiredFor === key ? (this.wire?.textarea.value ?? "") : "";
    if (live.trim()) this.drafts.set(key, live);
    const lost = this.failedAsk.get(key);
    if (lost && !this.drafts.get(key)) this.drafts.set(key, lost);
    this.failedAsk.delete(key);
    this.errors.delete(key);
  }

  /** Try again on the kept question, from the thread's own error line. */
  private tryAgain(): void {
    const key = this.thread;
    const q = key ? this.failedAsk.get(key) : undefined;
    if (q) this.sendInThread(q, false);
  }

  private openThread(): void {
    const item = this.item(this.cur);
    if (!item || this.thread !== null) return;
    this.touched = true;
    this.fromCard = false;
    this.thread = item.key;
    // The unread-reply dot is cleared by opening: the answer itself was read before, so the
    // reply Joe is about to see is the only unread part. A never-read answer keeps Got it.
    if (this.unread(item) && this.wasRead(item)) this.markRead([item.key]);
    this.anim = "ax-t-slide-open";
    this.render();
    this.focusInput();
    this.prewarm(item.key);
  }

  /** Opening a thread starts its warm process while Joe types (daemon ask/warm.rs). */
  private prewarm(key: string | null): void {
    const sid = this.deps.sessionId();
    if (!sid) return;
    answersApi().prewarm?.(sid, key)?.catch((err) => console.warn("[answers-card] prewarm failed", err));
  }

  private newQuestion(): void {
    if (this.thread !== null) return;
    this.touched = true;
    this.fromCard = false;
    // A + question whose send failed after Joe left it reopens, with its error,
    // so it never vanishes silently; otherwise + starts a fresh one. A question
    // card's failed ask stays with that card's Ask.
    const failed = [...this.failedAsk.keys()].filter((k) => isNew(k) && !this.about.has(k)).at(-1);
    this.thread = failed ?? `${NEW_PREFIX}${++this.newSeq}`;
    this.anim = "ax-t-slide-open";
    this.render();
    this.focusInput();
    this.prewarm(null);
  }

  /** Set on the zone's own host, so the thread grows without a re-render and its
   *  message box (and anything typed in it) stays put. */
  private growThread(): void {
    // From what this card shows, not the shared flag, which another chat may have flipped since.
    threadTall = !this.host?.classList.contains("ax-th-tall");
    this.fitTall();
    if (threadTall) this.host?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  /** Tall = the dashboard's visible height, so the message box stays on screen;
   *  the window's height would push it under the chat's own composer. */
  private fitTall(): void {
    const host = this.host;
    if (!host) return;
    host.classList.toggle("ax-th-tall", threadTall);
    const room = host.closest<HTMLElement>(".cdash-body")?.clientHeight ?? 0;
    if (threadTall && room) host.style.setProperty("--ax-th", `${Math.max(TALL_MIN, room - TALL_AIR)}px`);
    else host.style.removeProperty("--ax-th");
  }

  private watchRoom(host: HTMLElement): void {
    this.roomWatch?.disconnect();
    this.roomWatch = null;
    const body = host.closest<HTMLElement>(".cdash-body");
    if (body && typeof ResizeObserver !== "undefined") {
      this.roomWatch = new ResizeObserver(() => this.fitTall());
      this.roomWatch.observe(body);
    }
    this.fitTall();
  }

  private closeThread(): void {
    // A failed follow-up goes back into the thread's box once its error has been seen, so
    // leaving never loses what Joe typed.
    if (this.thread) this.seenFailure(this.thread);
    const reopenCard = this.fromCard;
    const askedPrompt = this.thread ? this.about.get(this.thread)?.promptId : undefined;
    this.fromCard = false;
    this.thread = null;
    this.anim = "ax-t-slide-close";
    // Back returns to the answer Joe was on, unless a newer one landed while he
    // was in the thread: the newest always takes the card.
    const curItem = this.item(this.cur);
    const landed = this.item(this.landedInThread);
    this.landedInThread = null;
    if (landed && isWaiting(landed, this.store()) && this.isNewerThanCur(landed)) this.cur = landed.key;
    else if (!curItem) this.cur = nextWaiting(this.items, this.store())?.key ?? null;
    this.lastHtml = "";
    this.render();
    // The card was minimized for the thread; leaving it brings the card back.
    if (reopenCard) this.deps.expandQuestion(askedPrompt);
    // A thread that was the zone's only reason to draw is gone.
    if (this.items.length === 0) this.deps.onSideChange();
  }

  private focusInput(): void {
    this.wire?.textarea.focus({ preventScroll: true });
  }

  /** `fromBox`: the text came out of the message box, which then empties; Try again leaves the box alone. */
  private sendInThread(text: string, fromBox = true): void {
    const key = this.thread;
    const sid = this.deps.sessionId();
    const q = text.trim();
    if (!key || !sid || !q || this.pending.has(key)) return;
    if (fromBox) this.wire?.clear();
    this.errors.delete(key);
    this.failedAsk.delete(key);
    this.pending.set(key, q);
    const item = isNew(key) ? null : this.item(key);
    const wasRead = item ? !this.unread(item) : false;
    const card = isNew(key) ? this.about.get(key) : undefined;
    this.render();
    const onDelta = (text: string): void => {
      if (this.disposed || this.deps.sessionId() !== sid || !this.pending.has(key)) return;
      this.streaming.set(key, text);
      if (this.thread === key) this.render();
    };
    void sendWithRetry(answersApi(), {
      sessionId: sid,
      key: isNew(key) ? null : key,
      question: q,
      cwd: this.deps.cwd(),
      // On a new thread this is the question card it was asked from; a clipped preview
      // would tell the Ask sidecar a truncated question.
      aboutQuestion: card?.about ?? (item?.provisional ? item.typed : item?.question),
      aboutAnswer: item ? [item.verdict, item.text].filter(Boolean).join("\n") : undefined,
    }, onDelta, () => !this.disposed && this.deps.sessionId() === sid)
      .then(({ thread, state }) => {
        this.streaming.delete(key);
        if (this.disposed || this.deps.sessionId() !== sid) return;
        this.pending.delete(key);
        this.upsertThread(thread, state);
        if (isNew(key)) {
          const answerKey = `ask:${thread.id}`;
          // Still in the thread: it becomes this answer's thread, and the answer
          // waits unread for Back. Left already: it lands like any new answer.
          if (card) {
            this.about.delete(key);
            this.about.set(answerKey, card);
          }
          // A follow-up typed while it was pending, kept when Ask switched away, follows the thread.
          const kept = this.drafts.get(key);
          if (kept !== undefined) {
            this.drafts.delete(key);
            this.drafts.set(answerKey, kept);
          }
          if (this.thread === key) {
            // The thread keeps its message box (and any follow-up being typed) across the key change.
            if (this.wiredFor === key) this.wiredFor = answerKey;
            this.thread = answerKey;
            this.cur = answerKey;
            this.seen.add(answerKey);
          }
        } else if (this.thread === key && wasRead) {
          // Read while Joe watched it arrive: it stays read.
          this.markRead([key]);
        } else if (this.thread === null && !this.gotBusy) {
          // A reply after leaving the thread makes the answer unread again, and
          // like any newer answer it takes the card.
          this.cur = key;
          this.anim = "ax-fade";
          this.lastHtml = "";
        }
        this.deps.onSideChange();
      })
      .catch((err) => {
        this.streaming.delete(key);
        if (this.disposed) return;
        this.pending.delete(key);
        // A failure that arrives after the chat switched belongs to the old chat's keys.
        if (this.deps.sessionId() !== sid) return;
        this.errors.set(key, String((err as { message?: string })?.message ?? err));
        this.failedAsk.set(key, q);
        this.render();
      });
  }

  // ---- History -------------------------------------------------------------------------

  private markAllRead(): void {
    const keys = this.items.filter((i) => this.unread(i)).map((i) => i.key);
    this.touched = true;
    this.markRead(keys);
    // A question still being checked stays on the card; it has nothing to mark read.
    const live = nextWaiting(this.items, this.store());
    this.cur = live?.key ?? null;
    this.forgetSeenError();
    this.thread = null;
    this.anim = live ? "ax-fade" : "ax-c-fade";
    this.lastHtml = "";
    this.render();
  }

  /** One command-palette list: Mark all N as read, then Unread / Read with a
   *  thread / Read, newest first. Rows show the verdict, the answer Joe reads; search
   *  covers the question and the threads too. */
  private history(): void {
    const store = this.store();
    const { groups, headings } = historyGroups(this.items, store);
    const byId = new Map<string, AnswerItem>();
    const groupOf = new Map<string, string>();
    const rows: PaletteCommand[] = [];
    const unread = this.items.filter((i) => isUnread(i, store)).length;
    if (unread) rows.push({ id: "answers-mark-all", title: `Mark all ${unread} as read`, icon: "checks", group: "", run: () => this.markAllRead() });
    for (const g of groups) {
      for (const it of g.items) {
        const id = `answer:${it.key}`;
        byId.set(id, it);
        groupOf.set(id, g.label);
        rows.push({
          id,
          // A row still being checked has no verdict of its own yet, only its status line.
          title: it.pending ? it.question || it.verdict : it.verdict || it.question,
          icon: g.id === "pending" ? "hourglass-medium" : g.id === "unread" ? "circle-wavy" : "check",
          group: timeOf(it.at),
          // Thread text rides keywords, which the ranker scores below a hit in the
          // title, so a hit in the verdict always outranks one found only in a thread.
          keywords: [it.question, it.raw ?? "", it.text, threadText(it)],
          run: () => this.show(it.key),
        });
      }
    }
    openPalette({
      sync: () => rows,
      later: [],
      remember: false,
      placeholder: `Search ${plural(this.items.length, "answer")} and their threads`,
      // The ranker's fuzzy tier matches scattered letters ("toast" in "tracker or
      // start"), which is noise when looking for one answer: only literal hits stay.
      match: (c, query) => {
        const it = byId.get(c.id);
        if (!it) return true;
        const q = query.toLowerCase();
        return ownText(it).toLowerCase().includes(q) || threadText(it).toLowerCase().includes(q);
      },
      decorate: (list, shown, query) => decorateHistory(list, shown, query, byId, groupOf, headings),
    });
  }
}
