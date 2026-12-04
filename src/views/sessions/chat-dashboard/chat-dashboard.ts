// The chat dashboard for one chat window (docs/chat-dashboard-design.md):
// mounted beside the transcript, never inside it. The ChatRenderer keeps
// building its transcript exactly as in Messages view (hidden by CSS while the
// dashboard shows), so switching views is instant and nothing that reads the
// transcript (pagination, the image gallery, Code mode, the statusbar) changes.
// After every flush the renderer fires onFlushed; this re-derives the zones
// (dashboard-model.ts) and redraws only the zones whose HTML changed.

import type { ChatRenderer } from "../../../shared/chat/chat-renderer";
import { QUESTION_SETTLED_EVENT, QuestionLiveness } from "./question-liveness";
import { reopenQuestionCard } from "../question-reopen";
import { QUESTION_LINE_PREFIX } from "./plan-card";
import { cardQuestionTexts } from "../../../shared/chat/question-texts";
import { AUQ_SKIPPED_TEXT } from "../../../shared/chat/chat-event-to-message";
import { flushRenderNow } from "../../../shared/chat/flush-scheduler";
import { attachTabOf, deriveDashboard, deriveStrip, isOpenQuestion, sectionOn, type DashboardInput, type DashboardState, type DoneTask, type ZoneId } from "../../../shared/chat/dashboard/dashboard-model";
import { HistoryPrefixSource } from "./history-prefix-source";
import type { DashboardRows } from "../../../shared/chat/dashboard/history-prefix";
import { handleAttachmentClick, handleCopyClick, handlePastedLogClick, handleSlashClick, handleTableFullscreen } from "../../../shared/chat/chat-click-handlers";
import { createHandleBlockImageClick } from "../../../shared/chat/chat-renderer-click-handlers";
import { handleCommitRefClick, handleCommitRefKeydown, resolveCommitRefs } from "../../../shared/chat/commit-refs";
import { linkifyTickets } from "../../../shared/chat/ticket-refs";
import { hydrateAttachments } from "../../../shared/chat/attachment-hydrator";
import { clampUserMessages } from "../../../shared/chat/turn-collapse";
import { state } from "../state";
import { handleDrillAnchorClick, handleDrillClick, linkifyDrillRefs } from "../../../shared/chat/drill-links";
import { handleFileRefClick, handleFileRefContextMenu, handleFileRefKeydown, linkifyFilePaths } from "../../../shared/chat/file-refs";
import { createShownBadlyContextMenu } from "../../../shared/chat/shown-badly";
import { highlightCodeBlocks, highlightInlineCode } from "../../../shared/chat/code-highlighter";
import { scrollToBottom } from "../../../shared/chat/chat-dom-renderer";
import { initialUi, renderStrip, renderZone, type DashUi, type QuickViewId } from "./dashboard-zones";
import { filterPlanList, idleLine, syncPlanListFade } from "./plan-card";
import type { PlanState } from "../../../shared/chat/dashboard/dashboard-model";
import { AnswersSource } from "./answers-side";
import type { FeedRow } from "../../../shared/chat/dashboard/feed-model";
import { FeedCard } from "./feed-card";
import { mergedSubs, planReply, replyTargetFor, subReachable } from "./feed-reply";
import { sendToSub } from "./sub-composer";
import { sendRevision } from "../drafts-revise";
import { PicksCard } from "./picks-card";
import { TestProgressCard } from "./test-progress-card";
import { FeaturesCard } from "./features-card";
import { featuresDeps } from "./features-wiring";
import { inCardTranscript, outsideCardTranscript } from "./chat-card-transcript";
import type { FeaturesDeps } from "./features-card";
import { fillShortAgo } from "./features-html";
import { DoneHistory } from "./done-history";
import { SubKinds } from "./sub-kinds";
import { featureLinesEnabled } from "./plan-card-features-switch";
import { showsSubs } from "../main-chat";
import { collectSubItems } from "./subs-source";
import { countSubs, type SubCounts } from "../../../shared/chat/dashboard/subs-model";
import { fetchSubCards } from "../../../shared/chat/subchat-cards";
import type { SubCardItem } from "../../../shared/chat/dashboard/subs-model";
import { CHAT_VIEW_CHANGED, dashboardLayout, readPhoneCard, readSections, type DashLayout, type PhoneCard } from "./chat-view-pref";
import { PhoneStrip } from "./phone-strip";
import { PHONE_PAGE, PHONE_VIEW, PhonePages } from "./phone-pages";
import { waitsOnJoe } from "../../../shared/chat/dashboard/phone-counts";
import { onSubchatsChange } from "../permission-modal/gating";
import { onMobileViewportChange } from "../../../shared/mobile-viewport";
import { PreviewTiles } from "./preview-tiles";
import { AttachmentImages } from "./attachment-images";
import { ATTACHMENT_SETTLED_EVENT } from "../../../shared/chat/attachment-hydrator";
import { handleFileRowEvent } from "./file-row-preview";
import { QuickViews } from "./quick-views";
import { invoke } from "../../../shared/ipc";
import { getSettings } from "../../../shared/state";
import { getTransport, isRemote } from "../../../shared/transport";
import { PREVIEW_OPEN_EVENT } from "../../../shared/chat/chat-preview-card";
import type { MessageDraft } from "../../../types/ipc.generated";
import { draftIdsOf, type DraftStoreSide } from "../../../shared/chat/dashboard/drafts-model";
import { ACTIVE_QUESTION_EVENT, activeCardFor } from "../permission-modal/question-state";
import { feedPending, markFeedUploaded } from "./feed-legacy-marks";
import { attachSubHover, type SubHoverResolver } from "./sub-hover";
import { closeChat } from "../close-chat";
import { requestTodoOpen } from "../backlog-panel/backlog-open-event";
import { ctxPctOf, ctxStatusCache } from "../session-statusbar-helpers";
import { contextChipHtml } from "../statusbar-chips";
import { tierLabel } from "../../../shared/model-name";
import type { ContextStatus } from "../../../types/ipc.generated";
import { fillAgo } from "./done-card";
import "./chat-dashboard.css";
import "./dashboard-extras.css";

/** How often the Done rows' age text is re-read; a label changes once a minute, so a quarter
 *  minute keeps "just now" from lingering past its minute. */
const AGO_TICK_MS = 15_000;

/** How long a dismissed Done row animates out before it leaves the derive (done-card.css, dn-leave). */
const DONE_LEAVE_MS = 200;

/** Set on the pane while the dashboard shows; on "dashboard" the CSS hides the transcript off it. */
export const DASH_ATTR = "data-chat-view";

/** The chat is a project's main chat, not a sub: its Plan card lists the subs as features. */
function isDashboardMainChat(sid: string | null | undefined): boolean {
  if (!sid || !featureLinesEnabled()) return false;
  const inst = state.sessions.find((x) => x.session_id === sid);
  return !inst?.subchat_of && showsSubs(sid, state.sessions);
}

/** The phone card's look as last read, so the next chat's first frame does not guess again. */
let lastPhoneCard: PhoneCard | undefined;

export class ChatDashboard {
  /** How long after a failed drafts store read the next one may run. A static
   *  so a test can shorten it. */
  static draftRetryMs = 5000;
  readonly el: HTMLElement;
  private readonly stripEl: HTMLElement;
  private readonly bodyEl: HTMLElement;
  private readonly leftEl: HTMLElement;
  private readonly rightEl: HTMLElement;
  private readonly zoneEls = new Map<ZoneId, { el: HTMLElement; html: string }>();
  private stripHtml = "";
  private phoneStrips: PhoneStrip[] = [];
  private phoneCard: PhoneCard = "two-line";
  private ui: DashUi = initialUi();
  /** The Plan zone's last derive: the pager steps through its jobs. */
  private plan: PlanState | null = null;
  /** When this view saw the last turn end: live rows can carry no stamp, so
   *  the idle footer's "since" comes from here when it is later. */
  private idleAt: number | null = null;
  /** A main chat's resting line ("Idle since 04:20 PM"), drawn above the message box (placeIdle). */
  private idleEl: HTMLElement | null = null;
  /** The Plan card's foot counts these; null when the chat has no unfinished sub. */
  private subCounts: SubCounts | null = null;
  private wasBusy = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private barObserver: MutationObserver | null = null;
  /** The chat's status line, and where it lives when the Plan card is not drawn. */
  private readonly bar: HTMLElement | null;
  private readonly barHome: HTMLElement | null;
  private disposed = false;
  /** Patches the Done rows' "20 min ago" in place; no redraw, so no motion replays. */
  private agoTimer: ReturnType<typeof setInterval> | null = null;
  /** What the daemon remembers for the chat's answers, read by the Feed's derive (answers-side.ts). */
  private readonly answers: AnswersSource;
  /** The Feed zone keeps its rows inside its own host (feed-card.ts). */
  private readonly feed: FeedCard;
  /** The Autopilot picks card (picks-card.ts). */
  private readonly picks: PicksCard;
  /** The Test progress card (test-progress-card.ts). */
  private readonly tests: TestProgressCard;
  /** A main chat's feature lines in the Plan card (features-card.ts), the finished subs the daemon still
   *  knows (done-history.ts) and the kinds it stored on the subs. */
  private readonly features: FeaturesCard;
  private readonly featureDeps: FeaturesDeps;
  private readonly doneHistory: DoneHistory;
  private readonly subKinds: SubKinds;
  private lastInput: DashboardInput | null = null;
  /** The phone's three swipe pages (phone-pages.ts); null on the desktop. */
  private readonly phone: PhonePages | null = null;
  /** The rows from above the loaded history page (history-prefix-source.ts). */
  private readonly history: HistoryPrefixSource;
  /** Settles open question cards no daemon prompt answers for (question-liveness.ts). */
  private readonly liveness: QuestionLiveness;
  /** When each sub last finished, from the main chat's finish cards. */
  private finishedAt: ReadonlyMap<string, number> = new Map();
  private finishedSig = "";
  /** The Done card's subs as last drawn, for the avatar hover card. */
  private finishedSubs = new Map<string, SubCardItem>();
  /** The Done card's tasks as last drawn, by key: what a dismiss closes. */
  private doneTasks = new Map<string, DoneTask>();
  /** Subs Joe dismissed whose close is in flight or done: left out of the derive until the
   *  instance list drops them, or put back when the close fails. */
  private doneHidden = new Set<string>();
  /** The finish time each finished sub's context was read for: a sub that finishes
   *  again is read again, so the chip says what it ended with this time. */
  private ctxReadFor = new Map<string, number | null>();
  /** The Previews tab's list and tiles (preview-tiles.ts). */
  private readonly previews: PreviewTiles;
  /** The Images tab's gallery collection and thumbnails (attachment-images.ts). */
  private readonly images: AttachmentImages;
  /** The quick-view buttons (quick-views.ts). */
  private readonly quickViews: QuickViews;
  /** The drafts store as last read, for the Feed's draft rows (drafts-model.ts). */
  private draftStore: DraftStoreSide | undefined;
  /** The draft ids the chat's rows named at the last read: a new one reads again.
   *  Null until the first read, which runs even with no draft row in view, since
   *  the chat's drafts can sit on an older history page. */
  private draftSig: string | null = null;
  /** After a failed read, when to try again (a read is cheap, a loop is not). */
  private draftRetryAt = 0;
  /** Reads failed in a row. A chat the daemon does not know (a paired
   *  machine's mirrored one) fails every time, so retries stop after a few. */
  private draftFails = 0;
  /** Numbers each store read, so an older read that answers late never
   *  replaces a newer one. */
  private draftReq = 0;
  private unlistenDrafts: (() => void) | null = null;
  private draftsTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onFlushed = (): void => this.schedule();
  /** A card settled by a click on it (sessions.ts): drop it from the derive now, whichever page of history holds its row. */
  private readonly onSettled = (e: Event): void => {
    const d = (e as CustomEvent<{ sessionId?: string; id?: string }>).detail;
    if (!d?.id || d.sessionId !== this.renderer.sessionId) return;
    this.liveness.settled.add(d.id);
    this.schedule();
  };
  private readonly onDocClick = (e: MouseEvent): void => {
    const strip = (e.target as Element).closest?.<HTMLElement>(".cdash-strip");
    if (!this.ui.earlierOpen || (strip && (strip === this.stripEl || this.phone?.strips.includes(strip)))) return;
    this.ui.earlierOpen = false;
    this.render();
  };
  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && this.ui.earlierOpen) {
      this.ui.earlierOpen = false;
      this.render();
    } else if (e.key === "Escape" && this.ui.planList && this.ownsFocus()) {
      // Only Esc meant for the dashboard: not one pressed in the composer or a
      // modal. A window holds one dashboard (attachChatDashboard disposes the
      // last), so no hidden chat's list closes with it.
      this.act("plan-list", this.el);
    }
  };

  constructor(readonly pane: HTMLElement, readonly renderer: ChatRenderer, readonly layout: DashLayout = "desktop") {
    this.el = document.createElement("div");
    this.el.className = "cdash";
    this.el.innerHTML = `<div class="cdash-strip" hidden></div><div class="cdash-body"><div class="cdash-grid"><div class="cdash-col cdash-left"></div><div class="cdash-col cdash-right"></div></div></div>`;
    this.stripEl = this.el.querySelector(".cdash-strip")!;
    this.bodyEl = this.el.querySelector(".cdash-body")!;
    this.leftEl = this.el.querySelector(".cdash-left")!;
    this.rightEl = this.el.querySelector(".cdash-right")!;
    this.bar = pane.querySelector<HTMLElement>(".session-thinking");
    this.answers = new AnswersSource({ sessionId: () => renderer.sessionId, onChange: () => this.schedule() });
    this.feed = new FeedCard({
      sessionId: () => renderer.sessionId ?? null,
      task: (id) => this.subKinds.tasks.get(id) ?? "",
      previews: () => this.previews.list,
      openSub: async (subId) => {
        const { subchatNavFor } = await import("../active-session");
        await subchatNavFor(pane).open(subId);
      },
      schedule: () => this.schedule(),
      decorate: (root) => this.decorate(root),
      mountPreviews: () => this.previews.mount(this.el),
      reply: (row, sent) => this.replyToRow(row, sent),
      legacy: (sid) => ({ keys: feedPending(sid), done: () => markFeedUploaded(sid) }),
    });
    this.picks = new PicksCard({
      sessionId: () => renderer.sessionId ?? null,
      schedule: () => this.schedule(),
      // The owner twice: a gone owner must not fall back to a sub, which cannot act on a pick.
      send: (text, ownerId) => sendRevision(ownerId, ownerId, text),
    });
    this.tests = new TestProgressCard({ sessionId: () => renderer.sessionId ?? null, schedule: () => this.schedule() });
    this.previews = new PreviewTiles({ sessionId: () => renderer.sessionId ?? null, schedule: () => this.schedule() });
    this.subKinds = new SubKinds(() => this.schedule());
    this.featureDeps = featuresDeps({
      pane,
      renderer,
      previews: () => this.previews.list,
      drawn: () => this.previews.mount(this.el),
      input: () => this.lastInput,
    });
    this.features = new FeaturesCard(this.featureDeps);
    this.doneHistory = new DoneHistory({ sessionId: () => renderer.sessionId ?? null, changed: () => this.schedule() });
    this.images = new AttachmentImages(renderer);
    this.quickViews = new QuickViews({ sessionId: () => renderer.sessionId ?? null, schedule: () => this.schedule() });
    this.barHome = this.bar?.parentElement ?? null;
    this.history = new HistoryPrefixSource(renderer, () => this.schedule());
    this.liveness = new QuestionLiveness({
      sessionId: () => renderer.sessionId ?? null,
      mirrored: () => !!state.sessions.find((s) => s.session_id === renderer.sessionId)?.machine,
      onScreenId: () => (renderer.sessionId ? activeCardFor(renderer.sessionId)?.id ?? null : null),
      skipMarksPendingSince: () => renderer.sidesPendingSince,
      settle: async (card) => {
        const sid = renderer.sessionId;
        if (!sid || !card.id) return;
        const { settleQuestionCard } = await import("../permission-modal/dismiss-open-questions");
        if (await settleQuestionCard(renderer, sid, card.id, cardQuestionTexts(card), card.id)) flushRenderNow(renderer);
      },
      changed: () => this.schedule(),
    });

    // The cards are the transcript's own, so they get the transcript's own
    // click handlers for what they carry: copy buttons, detail links, file refs,
    // tables, commit refs, and the chips in Joe's own message. The Plan card's Chat view is left out:
    // it holds another chat's transcript, whose own renderer already handles these.
    const onCards = <K extends "click" | "keydown" | "contextmenu">(type: K, handle: (e: HTMLElementEventMap[K]) => void): void =>
      this.el.addEventListener(type, (e) => {
        if (!inCardTranscript(e.target)) handle(e);
      });
    onCards("click", handleCopyClick);
    onCards("click", handleAttachmentClick);
    onCards("click", handlePastedLogClick);
    onCards("click", handleSlashClick);
    onCards("click", handleCommitRefClick);
    onCards("keydown", handleCommitRefKeydown);
    onCards("click", handleDrillClick);
    onCards("click", handleDrillAnchorClick);
    // Before the shared handlers: a Links and files row opens in the Preview panel.
    onCards("click", (e) => handleFileRowEvent(e, () => renderer.sessionId ?? null));
    onCards("keydown", (e) => handleFileRowEvent(e, () => renderer.sessionId ?? null));
    onCards("click", handleFileRefClick);
    onCards("contextmenu", handleFileRefContextMenu);
    // Its cards are the transcript's rows, so "Shown badly" finds them in the same list.
    onCards("contextmenu", createShownBadlyContextMenu(() => this.renderer));
    onCards("keydown", handleFileRefKeydown);
    onCards("click", handleTableFullscreen);
    // An image in a card opens the chat-wide gallery, like one in the transcript.
    onCards("click", createHandleBlockImageClick(renderer));
    onCards("click", (e) => this.onClick(e));
    // On an earlier plan the Plan card's foot is the way back. The chat's own
    // status line may sit inside it, and its click would open its detail
    // block, so this runs first, on the way down.
    this.el.addEventListener("click", (e) => {
      const away = (e.target as HTMLElement).closest<HTMLElement>(".cdash-status.is-away");
      if (!away) return;
      e.stopPropagation();
      e.preventDefault();
      this.act("plan-current", away);
    }, true);
    this.el.addEventListener("input", (e) => {
      const t = e.target;
      if (!(t instanceof HTMLInputElement) || !t.closest(".cdash-pl-search")) return;
      this.ui.planSearch = t.value;
      const card = t.closest<HTMLElement>(".cdash-plan");
      if (card) {
        filterPlanList(card, t.value);
        syncPlanListFade(card);
      }
    });
    this.el.addEventListener("scroll", (e) => {
      const t = e.target as HTMLElement;
      if (t.classList?.contains("cdash-pl")) syncPlanListFade(t.closest<HTMLElement>(".cdash-plan") ?? t);
    }, true);
    this.el.addEventListener("keydown", (e) => {
      const t = e.target as HTMLElement;
      if ((e.key === "Enter" || e.key === " ") && t.matches(".cdash-status.is-away")) {
        e.preventDefault();
        this.act("plan-current", t);
      } else if ((e.key === "Enter" || e.key === " ") && t.matches("[data-act='strip-expand']")) {
        e.preventDefault();
        this.act("strip-expand", t);
      } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && t.matches(".cdash-ltab")) {
        this.tabKey(e, t);
      } else if ((e.key === "Enter" || e.key === " ") && t.matches(".pf-row")) {
        // The feature line is a div with a button's role: Enter and Space open it, and Space is not typed into the composer.
        e.preventDefault();
        e.stopPropagation();
        this.act(t.dataset.act ?? "pf-feat", t);
      } else if (e.key === " " && t.matches(".cdash-done button, .cdash-links button, .cdash-plan .pf-top button, .cdash-plan .pf-host button")) {
        // Space presses the focused Done row, feature line or Attachments tab and row; stopping it here keeps the composer's stray-input
        // relay (a document listener) from typing the space into the message box and cancelling the click.
        e.stopPropagation();
      }
    });
    document.addEventListener("click", this.onDocClick, true);
    document.addEventListener("keydown", this.onKey);
    window.addEventListener(ACTIVE_QUESTION_EVENT, this.onFlushed);
    window.addEventListener(QUESTION_SETTLED_EVENT, this.onSettled);
    window.addEventListener(ATTACHMENT_SETTLED_EVENT, this.onFlushed);

    const msgs = pane.querySelector<HTMLElement>(".session-messages");
    if (msgs) msgs.before(this.el);
    else pane.appendChild(this.el);
    pane.setAttribute(DASH_ATTR, layout === "pages" ? PHONE_VIEW : "dashboard");
    if (layout === "pages") {
      this.phone = new PhonePages({
        pane, dash: this.el, strip: this.stripEl, left: this.leftEl, right: this.rightEl,
        onDropped: () => { if (current?.dash === this) detachChatDashboard(); else this.dispose(); },
      });
      this.phoneStrips = this.phone.strips.map((el) => new PhoneStrip(el));
      this.readCard();
    }

    if (this.bar && typeof MutationObserver !== "undefined") {
      // The status line shows and hides itself (session-thinking-bar.ts); a
      // running turn with no plan yet still gets a Plan card to host it.
      // Its Stop button's `hidden` also flips when messages get held, which
      // decides whether the line may leave the composer (see barMayMove). Its
      // `busy` class is what the foot reads (see barBusy).
      this.barObserver = new MutationObserver(() => this.schedule());
      this.barObserver.observe(this.bar, { attributes: true, attributeFilter: ["hidden", "class"], subtree: true });
    }
    renderer.onFlushed = this.onFlushed;
    this.agoTimer = setInterval(() => {
      fillAgo(this.el);
      fillShortAgo(this.el);
    }, AGO_TICK_MS);
    if (!this.phone) builtHidden.add(renderer);
    void this.previews.subscribe();
    void this.picks.subscribe();
    void this.tests.subscribe();
    void this.subscribeDrafts();
    this.render();
  }

  /** Coalesces a burst of flushes into one derive. setTimeout, not rAF, for the
   *  same reason as flush-scheduler.ts: rAF stalls in a hidden window. */
  schedule(): void {
    if (this.timer !== null || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.render();
    }, 0);
  }

  /** The status line is up and says a turn runs. session-thinking-bar.ts decides
   *  (its `busy` class) and is the one authority: the foot's resting line and this
   *  flag read the same fact, so the foot never says "idle" beside a running line.
   *  The line is also up, not busy, to anchor held messages ("Waiting to send");
   *  that is no status, so the foot keeps its own line then. */
  private barBusy(): boolean {
    return !!this.bar && !this.bar.hasAttribute("hidden") && this.bar.classList.contains("busy");
  }

  /** The running line may sit in the Plan card. Held messages pin it above the
   *  message box: their list opens out of the line itself (held-messages-render.ts)
   *  and belongs by the composer they are sent from. The foot then draws nothing,
   *  so one status line shows, not two. */
  private barMayMove(): boolean {
    if (!this.bar || this.bar.hasAttribute("hidden")) return false;
    return !state.heldMessages?.hasItemsForActive();
  }

  render(): void {
    if (this.disposed) return;
    // The pane was rebuilt for another chat (selectSession wipes it): this
    // dashboard is gone with it, so stop listening.
    if (!this.el.isConnected) {
      this.dispose();
      return;
    }
    // A history replay flushes once per chunk; drawing those half-built states
    // would flash zones the finished replay drops. Its last flush lands after
    // `hydrating` clears, so nothing is missed.
    if (this.renderer.hydrating) return;
    const busy = this.barBusy();
    const now = Date.now();
    if (this.wasBusy && !busy) this.idleAt = now;
    this.wasBusy = busy;
    // The zones read the chat's whole history (older rows rebuilt from the
    // transcript's digest); Joe's strip keeps to the loaded rows, whose pasted
    // images are whole, where the digest's large ones are elided.
    const rows = this.history.rows();
    this.ensureDrafts(rows.messages);
    // A card nothing can answer any more is settled, and read as skipped at once, and a card old on arrival
    // draws only once its read says it is held (question-liveness.ts): check first, so apply knows the cards.
    this.liveness.check(this.unreachableOpenCards(rows.messages), now);
    const messages = this.liveness.apply(rows.messages, AUQ_SKIPPED_TEXT, now);
    const subItems = collectSubItems(this.renderer.sessionId ?? "", state.sessions, this.finishedAt);
    // A project's main chat always draws the merged Plan card, its Doing and its Done lines, whether or
    // not a sub is still going.
    const shownSubs = this.withoutHidden(subItems);
    const mainChat = isDashboardMainChat(this.renderer.sessionId);
    if (mainChat) {
      this.subKinds.ensure(subItems.map((i) => i.id));
      this.doneHistory.ensure(subItems.filter((i) => i.kind === "finished").map((i) => `${i.id}:${i.finishedAt ?? ""}`).sort().join(","));
    }
    const subsWaiting = mainChat ? this.subKinds.waiting(subItems.map((i) => i.id)) : undefined;
    this.subCounts = countSubs(subItems);
    this.refreshFinishTimes(subItems);
    const input: DashboardInput = {
      messages,
      plans: rows.plans,
      busy,
      answers: this.answers.sideData(),
      // Not loaded yet is not "no subs": the Feed would call every handed-off sub gone.
      subs: state.sessions.some((s) => s.session_id === this.renderer.sessionId) ? shownSubs : undefined,
      now,
      previews: this.previews.list,
      // Reading the gallery's collection walks every message, so a chat that switched the tab off skips it.
      images: sectionOn(readSections(getSettings()), "images") ? this.images.collect() : [],
      picks: this.picks.sideData(),
      testProgress: this.tests.sideData(),
      sessionId: this.renderer.sessionId,
      draftStore: this.draftStore,
      sections: readSections(getSettings()),
      openCard: this.renderer.sessionId ? activeCardFor(this.renderer.sessionId) : null,
      feed: this.feed.marks(),
      subCards: this.renderer.subCardPool,
      mainChat,
      doneHistory: mainChat ? this.doneHistory.data() : null,
      doneHistoryMore: mainChat && this.doneHistory.more(),
      subKinds: this.subKinds.kinds,
      subFeatures: this.subKinds.features,
      subsWaiting,
    };
    this.lastInput = input;
    const derived = deriveDashboard(input);
    if (rows.messages !== this.renderer.messages) derived.strip = deriveStrip({ messages: this.renderer.messages, plans: [] });
    this.applyUiRules(derived);
    this.renderStripPart(derived);
    this.renderZones(derived, busy);
    this.renderFeed(derived);
    this.renderPicks(derived);
    this.renderTests(derived);
    this.renderFeatures(derived);
    this.ensureFinishedCtx(derived);
    // The phone's status line stays above the message box, on the Chat page.
    this.placeBar(!this.phone && this.barMayMove());
    this.placeIdle(derived, busy);
    this.phone?.setCounts(waitsOnJoe(derived, input), this.subCounts?.working ?? 0);
    this.phone?.drawn();
    const planEl = this.zoneEls.get("plan")?.el;
    if (planEl) syncPlanListFade(planEl);
    this.previews.ensureLoaded();
    this.picks.ensureLoaded();
    this.previews.mount(this.el);
    this.images.mount(this.el);
    this.quickViews.ensure(derived);
  }

  /** The open question cards a click cannot bring back: reopening rebuilds a card from the
   *  loaded transcript, so only a card above the loaded page (a row of the history prefix)
   *  is out of reach once the daemon holds no prompt for it. */
  private unreachableOpenCards(messages: DashboardRows["messages"]): DashboardRows["messages"] {
    const open = messages.filter(isOpenQuestion);
    if (open.length === 0) return open;
    const loaded = new Set(this.renderer.messages.filter((m) => m.kind === "question").map((m) => m.id));
    return open.filter((m) => !loaded.has(m.id));
  }

  // ---- Draft rows of the Feed ----------------------------------------------------------

  /** Reads the drafts store whenever the chat names a draft the last read did
   *  not know, so a new draft shows the store's own version label at once. */
  private ensureDrafts(messages: DashboardRows["messages"]): void {
    const sid = this.renderer.sessionId;
    if (!sid) return;
    // Every row the Feed's draft rows read, those above the loaded page too: a draft
    // deleted from the store is told apart by its id being asked for.
    const ids = draftIdsOf(messages);
    const sig = ids.join(",");
    if (sig === this.draftSig || Date.now() < this.draftRetryAt) return;
    this.draftSig = sig;
    void this.loadDrafts(ids);
  }

  private async loadDrafts(ids: readonly string[]): Promise<void> {
    const sid = this.renderer.sessionId;
    if (!sid) return;
    const req = ++this.draftReq;
    try {
      const view = await invoke<{ drafts: MessageDraft[] }>("list_message_drafts", { sessionId: sid }, { background: true });
      if (this.disposed || req !== this.draftReq) return;
      this.draftFails = 0;
      this.draftStore = { drafts: Array.isArray(view?.drafts) ? view.drafts : [], ids: [...ids], sessionId: sid };
      this.schedule();
    } catch (err) {
      console.warn("[chat-dashboard] list_message_drafts failed", err);
      if (req !== this.draftReq || ++this.draftFails >= 3) return;
      const delay = ChatDashboard.draftRetryMs * 2 ** (this.draftFails - 1);
      this.draftSig = null;
      this.draftRetryAt = Date.now() + delay;
      setTimeout(() => this.schedule(), delay + 50);
    }
  }

  /** A copy, a panel edit or a later revise changes the store: read it again.
   *  Kebab, not the snake_case name the daemon publishes (see chat-draft-card.ts). */
  private async subscribeDrafts(): Promise<void> {
    try {
      const un = await getTransport().listen("message-drafts-changed", () => {
        if (this.draftsTimer !== null) return;
        this.draftsTimer = setTimeout(() => {
          this.draftsTimer = null;
          void this.loadDrafts(draftIdsOf(this.history.rows().messages));
        }, 150);
      });
      if (this.disposed) un();
      else this.unlistenDrafts = un;
    } catch (err) {
      console.warn("[chat-dashboard] listen(message-drafts-changed) failed", err);
    }
  }

  /** The Done lines of every day (done-history-modal.ts): the phone menu's History. */
  openHistory(): void {
    this.featureDeps.openHistory();
  }

  /** The instance list changed (sessions-wiring.ts's syncInstances): a sub's
   *  state, model or pin may have moved. */
  onSessionsChanged(): void {
    this.schedule();
  }

  /** Finish times come from the main chat's finish cards (the log outlives a
   *  restart), fetched again only when the set of finished subs changes. */
  private refreshFinishTimes(items: readonly SubCardItem[]): void {
    const sig = items.filter((i) => i.kind === "finished").map((i) => i.id).sort().join(",");
    if (sig === this.finishedSig) return;
    this.finishedSig = sig;
    const sid = this.renderer.sessionId;
    if (!sid || sig === "") return;
    void fetchSubCards(sid).then((cards) => {
      if (this.disposed) return;
      const times = new Map<string, number>();
      for (const c of cards) if (c.kind === "finish" && c.sub_id) times.set(c.sub_id, Math.max(times.get(c.sub_id) ?? 0, c.ts));
      this.finishedAt = times;
      this.schedule();
    });
  }

  private renderPicks(state: DashboardState): void {
    const zone = state.left.find((z) => z.id === "picks");
    const host = this.zoneEls.get("picks")?.el.querySelector<HTMLElement>(".pk-host") ?? null;
    if (zone && zone.id === "picks" && host) this.picks.update(host, zone.state);
    else this.picks.detach();
  }

  private renderTests(state: DashboardState): void {
    const zone = state.right.find((z) => z.id === "tests");
    const host = this.zoneEls.get("tests")?.el.querySelector<HTMLElement>(".tp-host") ?? null;
    if (zone && zone.id === "tests" && host) this.tests.update(host, zone.state);
    else this.tests.detach();
  }

  private renderFeatures(state: DashboardState): void {
    const zone = state.right.find((z) => z.id === "plan");
    const features = zone && zone.id === "plan" ? zone.state.features : null;
    const el = this.zoneEls.get("plan")?.el;
    if (el && features && !features.pending) this.features.update(el, features);
    else this.features.detach();
  }

  /** What each finished sub ended with: its context figure, read once per finish
   *  (context_status; a sub whose transcript cannot be read just shows no chip). */
  private ensureFinishedCtx(state: DashboardState): void {
    const zone = state.right.find((z) => z.id === "done");
    const tasks = zone && zone.id === "done" ? zone.state.tasks : [];
    this.doneTasks = new Map(tasks.map((t) => [t.key, t]));
    const items = tasks.flatMap((t) => t.subs);
    this.finishedSubs = new Map(items.map((it) => [it.sub.id, it.sub]));
    for (const { sub } of items) {
      if (this.ctxReadFor.has(sub.id) && this.ctxReadFor.get(sub.id) === sub.finishedAt) continue;
      this.ctxReadFor.set(sub.id, sub.finishedAt);
      void invoke<ContextStatus | null>("context_status", { sessionId: sub.id }, { background: true })
        .then((c) => {
          if (!c || this.disposed) return;
          ctxStatusCache.set(sub.id, c);
          this.schedule();
        })
        .catch(() => { /* no transcript to measure: the row shows no chip */ });
    }
  }

  private ctxPct = (subId: string): number | null => ctxPctOf(ctxStatusCache.get(subId));

  private ctxChip = (subId: string): string => {
    const c = ctxStatusCache.get(subId);
    return c ? contextChipHtml(c, false) : "";
  };

  /** The tray's avatar hover card: the name and state of the sub. */
  private finishedHover: SubHoverResolver = (id) => {
    const it = this.finishedSubs.get(id);
    if (!it?.hover) return null;
    return { name: it.name, tier: tierLabel(it.model, it.effort), kind: it.kind, hover: it.hover, startedAt: it.startedAt };
  };

  /** UI state that a new derive invalidates. */
  private applyUiRules(state: DashboardState): void {
    const plan = state.right.find((z) => z.id === "plan");
    this.plan = plan && plan.id === "plan" ? plan.state : null;
    const earlier = this.plan?.earlier ?? [];
    // An earlier plan that is gone (a reload of a shorter page) falls back to the current one.
    if (this.ui.planSel !== null && !earlier.some((j) => j.key === this.ui.planSel)) this.ui.planSel = null;
    if (earlier.length === 0) this.ui.planList = false;
    const count = state.strip?.messages.length ?? 0;
    if (this.ui.stripPick !== null && this.ui.stripPick >= count) this.ui.stripPick = null;
  }

  /** The cached settings draw the first frame; a fresh read follows, since the
   *  card's look is picked on the desktop after this page loaded. */
  private readCard(): void {
    this.phoneCard = lastPhoneCard ?? readPhoneCard(getSettings());
    void invoke<Record<string, unknown> | null>("get_settings", undefined, { background: true })
      .then((fresh) => {
        const card = readPhoneCard(fresh ?? {});
        lastPhoneCard = card;
        if (card === this.phoneCard) return;
        this.phoneCard = card;
        this.schedule();
      })
      .catch((err) => console.error("[chat-dashboard] reading the latest-message card setting failed", err));
  }

  private renderStripPart(state: DashboardState): void {
    if (this.phoneStrips.length) {
      for (const strip of this.phoneStrips) strip.draw(state.strip, this.ui, this.phoneCard, (root) => this.decorate(root));
      return;
    }
    const html = renderStrip(state.strip, this.ui);
    if (html === this.stripHtml) return;
    this.stripHtml = html;
    this.stripEl.hidden = html === "";
    this.stripEl.innerHTML = html;
    this.decorate(this.stripEl);
  }

  /** This chat's id and name, for the Plan card's missed-question lines. */
  private chatRef(): { id: string; name: string } | null {
    const sid = this.renderer.sessionId;
    return sid ? { id: sid, name: state.sessions.find((s) => s.session_id === sid)?.name ?? "" } : null;
  }

  private renderZones(state: DashboardState, busy: boolean): void {
    const ctx = { ui: this.ui, busy, quick: this.quickViews.has, idleAt: this.idleAt, subs: this.subCounts, previewOwner: this.previews.ownerName, ctxChip: this.ctxChip, ctxPct: this.ctxPct, chat: this.chatRef() };
    const live = new Set<ZoneId>();
    for (const [col, zones] of [[this.leftEl, state.left], [this.rightEl, state.right]] as const) {
      zones.forEach((z, i) => {
        live.add(z.id);
        const html = renderZone(z.id, z.state as never, ctx);
        let entry = this.zoneEls.get(z.id);
        if (!entry) {
          const el = document.createElement("div");
          el.className = "cdash-slot";
          el.dataset.zone = z.id;
          entry = { el, html: "" };
          this.zoneEls.set(z.id, entry);
          // The slot outlives its redraws, so the hover card is wired once per slot.
          if (z.id === "done") attachSubHover(el, (id) => this.finishedHover(id), { selector: ".sx-av", idOf: (n) => n.dataset.sub });
          // A line's trail icons carry the chat menu's id; the hover card hangs on them.
          if (z.id === "plan") attachSubHover(el, this.features.hoverOf, { selector: ".pf-host .pf-ti[data-chat-menu-id]", idOf: (n) => n.dataset.chatMenuId });
        }
        if (entry.html !== html) {
          // Lift the status line out first: replacing the Plan card's HTML would
          // otherwise drop it from the document along with the old card.
          if (this.bar && entry.el.contains(this.bar)) this.sendBarHome();
          // A redraw mid-typing must not take the plan search box from under Joe.
          const active = document.activeElement;
          const caret = active instanceof HTMLInputElement && entry.el.contains(active) ? active.selectionStart : null;
          // The Links and files list scrolls inside its card: a redraw of the same tab
          // keeps Joe's place in it instead of jumping back to the top.
          const list = entry.el.querySelector<HTMLElement>(".cdash-llist");
          const listAt = list ? { tab: list.dataset.tab, top: list.scrollTop } : null;
          const done = entry.el.querySelector<HTMLElement>(".dn-list");
          const doneTop = done ? done.scrollTop : null;
          // The Doing | Done switch and the feature lines patch their own DOM inside fixed hosts, so a
          // redraw of the Plan card carries those over: rebuilding them would drop an open line and a hover.
          const hosts = z.id === "plan" ? [".pf-top", ".pf-host"].map((sel) => ({ sel, host: entry!.el.querySelector<HTMLElement>(sel) })) : [];
          const hostFocus = hosts.some((h) => h.host?.contains(active)) ? (active as HTMLElement) : null;
          // Moving a node out of the document resets the scroll offsets inside it.
          const hostScroll = hosts.flatMap((h) => [...(h.host?.querySelectorAll<HTMLElement>("*") ?? [])])
            .filter((n) => n.scrollTop > 0 || n.scrollLeft > 0)
            .map((n) => ({ n, top: n.scrollTop, left: n.scrollLeft }));
          entry.el.innerHTML = html;
          entry.html = html;
          for (const { sel, host } of hosts) {
            const fresh = host ? entry.el.querySelector<HTMLElement>(sel) : null;
            if (host && fresh) fresh.replaceWith(host);
          }
          for (const s of hostScroll) {
            s.n.scrollTop = s.top;
            s.n.scrollLeft = s.left;
          }
          hostFocus?.focus({ preventScroll: true });
          const doneNow = doneTop !== null ? entry.el.querySelector<HTMLElement>(".dn-list") : null;
          if (doneNow && doneTop !== null) doneNow.scrollTop = doneTop;
          const redrawn = listAt && entry.el.querySelector<HTMLElement>(".cdash-llist");
          if (redrawn && redrawn.dataset.tab === listAt.tab) redrawn.scrollTop = listAt.top;
          this.decorate(entry.el);
          if (z.id === "plan") {
            // The question lines carry their age as data-ms: filled now, the minute tick keeps it current.
            fillAgo(entry.el);
            fillShortAgo(entry.el);
            filterPlanList(entry.el, this.ui.planSearch);
            const input = entry.el.querySelector<HTMLInputElement>(".cdash-pl-search input");
            if (input && caret !== null) {
              input.focus();
              input.setSelectionRange(caret, caret);
            }
          }
        }
        if (col.children[i] !== entry.el) col.insertBefore(entry.el, col.children[i] ?? null);
      });
    }
    for (const [id, entry] of this.zoneEls) {
      if (live.has(id)) continue;
      if (this.bar && entry.el.contains(this.bar)) this.sendBarHome();
      entry.el.remove();
      this.zoneEls.delete(id);
    }
  }

  private renderFeed(state: DashboardState): void {
    const zone = state.left.find((z) => z.id === "feed");
    const host = this.zoneEls.get("feed")?.el.querySelector<HTMLElement>(".fd-host") ?? null;
    if (zone && zone.id === "feed" && host) this.feed.update(host, zone.state);
    else this.feed.detach();
  }

  /** Reply on a Feed row: the message box quotes it, and the next send goes where the row's writer
   *  is (feed-reply.ts): this chat, the sub alone, or this chat when the sub is closed or gone. */
  private replyToRow(row: FeedRow, sent: () => void): void {
    const composer = state.composer;
    const mainId = this.renderer.sessionId;
    if (!composer || !mainId) return;
    const reachable = (id: string): boolean => subReachable(state.sessions.find((s) => s.session_id === id), mainId, mergedSubs(this.renderer.subCardPool).has(id));
    const plan = planReply(row, reachable);
    this.phone?.go(PHONE_PAGE.chat);
    composer.setReply(replyTargetFor(row, plan, {
      sendToSub: async (subId, blocks) => {
        // The sub can close or merge between the click and the send: a send then would wake it. The strip
        // is re-planned (now falling back to this chat) and the text goes back to the box for another Enter.
        if (!reachable(subId)) {
          this.replyToRow(row, sent);
          throw new Error("The sub is no longer open");
        }
        const name = plan.to === "sub" ? plan.name : "That sub";
        const cwd = String(state.sessions.find((s) => s.session_id === subId)?.cwd ?? this.renderer.paginator.cwdHint ?? ".");
        return sendToSub(subId, cwd, blocks, () => `${name} is mid-turn. Your message goes out when it finishes.`);
      },
      onSent: sent,
    }));
  }

  /** The status line sits at the foot of the Plan card while that card is
   *  drawn, and back above the message box otherwise. Moving the node keeps its
   *  own listeners (Stop, the detail block) and session-thinking-bar.ts finds it
   *  in the pane wherever it is. */
  private placeBar(mayMove: boolean): void {
    if (!this.bar) return;
    const slot = this.el.querySelector<HTMLElement>("[data-slot='status']");
    // The earlier-plans list hides the foot; a running turn's line (and its
    // Stop) then waits above the message box instead of vanishing with it.
    if (slot && mayMove && !slot.hidden) {
      if (this.bar.parentElement !== slot) slot.appendChild(this.bar);
    } else {
      this.sendBarHome();
    }
  }

  /** A main chat's Plan card is only its lines, so its resting line lives above the message box, where
   *  a running turn's status line also sits (Joe, 2026-11-24). It shows while no turn runs and the
   *  status line (or its held messages) is not up; any other chat keeps the line in its Plan card. */
  private placeIdle(state: DashboardState, busy: boolean): void {
    const home = this.barHome;
    if (!home) return;
    const zone = state.right.find((z) => z.id === "plan");
    const plan = zone && zone.id === "plan" ? zone.state : null;
    const barUp = !!this.bar && !this.bar.hasAttribute("hidden");
    const html = plan?.features && !busy && !barUp ? idleLine(plan.status, this.idleAt) : "";
    if (!html) {
      if (this.idleEl) this.idleEl.hidden = true;
      return;
    }
    if (!this.idleEl) {
      this.idleEl = document.createElement("div");
      this.idleEl.className = "cdash-idle";
    }
    const el = this.idleEl;
    const composer = home.querySelector(".session-composer");
    if (el.parentElement !== home) home.insertBefore(el, composer);
    if (el.innerHTML !== html) el.innerHTML = html;
    el.hidden = false;
  }

  /** Focus is in this dashboard, or nowhere in particular. */
  private ownsFocus(): boolean {
    if (!this.el.isConnected) return false;
    const a = document.activeElement;
    return !a || a === document.body || this.el.contains(a);
  }

  private sendBarHome(): void {
    if (!this.bar || !this.barHome || this.bar.parentElement === this.barHome) return;
    this.barHome.insertBefore(this.bar, this.barHome.querySelector(".session-composer"));
  }

  /** The passes the transcript runs on a freshly built row (chat-dom-renderer.ts). */
  private decorate(root: HTMLElement): void {
    const cwd = this.renderer.paginator.cwdHint;
    for (const part of outsideCardTranscript(root)) {
      void highlightCodeBlocks(part);
      highlightInlineCode(part);
      linkifyDrillRefs(part, part);
      linkifyFilePaths(part);
      void resolveCommitRefs(part, cwd);
      void linkifyTickets(part, cwd);
      if (part.querySelector(".attachment-chip[data-attachment-path]")) void hydrateAttachments(part, this.renderer.sessionId);
    }
  }

  private onClick(e: MouseEvent): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!t || !this.el.contains(t)) return;
    // A link or chip inside Joe's message keeps its own click.
    if (t.dataset.act === "strip-expand" && (e.target as HTMLElement).closest("a, button, .attachment-chip")) return;
    this.act(t.dataset.act!, t);
  }

  /** The subs the derive sees: those Joe dismissed are gone at once, whatever the
   *  daemon has answered. An entry leaves the set once the instance list dropped the
   *  sub, so it cannot outlive the row it hid. */
  private withoutHidden(items: readonly SubCardItem[]): SubCardItem[] {
    const present = new Set(items.map((i) => i.id));
    for (const id of this.doneHidden) if (!present.has(id)) this.doneHidden.delete(id);
    return items.filter((i) => !this.doneHidden.has(i.id));
  }

  /** Dismiss closes a task's finished subs (the app's own Close each: the process stops and
   *  the chat stays in history, so a message to it wakes it again). Optimistic: the row
   *  animates out at once and the closes run in the background; a close that fails
   *  puts its row back. */
  private dismissDone(keys: string[]): void {
    // A sub already leaving or hidden is closing in flight: a second dismiss must not close it twice.
    const ids = keys.flatMap((k) => (this.doneTasks.get(k)?.subs ?? [])
      .filter((i) => !i.sub.closing && !this.ui.doneLeaving.has(i.sub.id) && !this.doneHidden.has(i.sub.id))
      .map((i) => i.sub.id));
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const failed = new Set<string>();
    const putBack = (id: string): void => {
      failed.add(id);
      this.ui.doneLeaving.delete(id);
      this.doneHidden.delete(id);
      this.schedule();
    };
    if (this.ui.doneOpen && keys.includes(this.ui.doneOpen)) this.ui.doneOpen = null;
    if (this.ui.doneCard && idSet.has(this.ui.doneCard)) this.ui.doneCard = null;
    for (const id of ids) this.ui.doneLeaving.add(id);
    this.render();
    // The exit animation's length: the rows leave the derive after it.
    window.setTimeout(() => {
      for (const id of ids) {
        // A close that already failed put its row back, and a newer dismiss may own `doneLeaving` now.
        if (failed.has(id)) continue;
        this.ui.doneLeaving.delete(id);
        this.doneHidden.add(id);
      }
      this.schedule();
    }, DONE_LEAVE_MS);
    for (const id of ids) {
      void closeChat(id).then((ok) => { if (!ok) putBack(id); }, () => putBack(id));
    }
  }

  private act(name: string, t: HTMLElement): void {
    const ui = this.ui;
    const shownTab = this.el.querySelector<HTMLElement>(".cdash-ltab.on")?.dataset.tab;
    if (name.startsWith("pf-")) {
      this.features.act(name, t);
      return;
    }
    if (name === "pq-open") {
      // A missed question's line brings the answerable card back, as a click on its transcript card does.
      const sid = this.renderer.sessionId;
      const id = (t.dataset.feat ?? "").slice(QUESTION_LINE_PREFIX.length);
      if (sid && id) void reopenQuestionCard(sid, id);
      return;
    }
    // These two open something else and change nothing drawn here.
    if (name === "quick-view") {
      void this.quickViews.open(t.dataset.view as QuickViewId);
      return;
    }
    if (name === "open-image") {
      this.images.open(Number(t.dataset.index));
      return;
    }
    if (name === "open-preview") {
      window.dispatchEvent(new CustomEvent(PREVIEW_OPEN_EVENT, { detail: { slug: t.dataset.slug ?? "" } }));
      return;
    }
    if (name === "done-dismiss") {
      this.dismissDone([t.dataset.task ?? ""]);
      return;
    }
    if (name === "done-clear") {
      this.dismissDone([...this.doneTasks.keys()]);
      return;
    }
    if (name === "done-todo") {
      requestTodoOpen(t.dataset.todo ?? "");
      return;
    }
    switch (name) {
      case "strip-expand":
        ui.stripExpanded = !ui.stripExpanded;
        // The phone's card has no "Back to latest": closing an older message returns to the latest.
        if (this.phone && !ui.stripExpanded) ui.stripPick = null;
        break;
      case "strip-earlier": ui.earlierOpen = !ui.earlierOpen; break;
      case "strip-pick": ui.stripPick = Number(t.dataset.i); ui.earlierOpen = false; ui.stripExpanded = true; break;
      case "strip-latest": ui.stripPick = null; ui.stripExpanded = false; break;
      case "pv-others": ui.pvOthersOpen = !ui.pvOthersOpen; break;
      case "links-tab": ui.linksTab = attachTabOf(t.dataset.tab); break;
      case "done-open": ui.doneOpen = ui.doneOpen === t.dataset.task ? null : (t.dataset.task ?? null); break;
      case "done-card": ui.doneCard = ui.doneCard === t.dataset.sub ? null : (t.dataset.sub ?? null); break;
      case "step": ui.openStep = ui.openStep === t.dataset.step ? null : (t.dataset.step ?? null); break;
      case "plan-prev":
      case "plan-next":
      case "plan-pick":
      case "plan-list":
      case "plan-current":
        this.planNav(name, t);
        return;
      default: return;
    }
    // The redraw replaces the control that was used; keyboard users keep their place.
    const hadFocus = document.activeElement === t;
    // The phone has a card per page, so focus stays with the one that was used.
    const home: HTMLElement = (name === "strip-pick" ? t.closest<HTMLElement>(".cdash-strip") : null) ?? this.el;
    // The phone's cards patch in place: a control that survived the draw keeps focus itself.
    const kept = this.phone !== null && name.startsWith("strip-") && name !== "strip-pick";
    // A chat's finish card and its avatar share one action: the focusable one is the row's button.
    const key = name === "done-card" ? `.dn-sub-main[data-act='done-card'][data-sub="${CSS.escape(t.dataset.sub ?? "")}"]` : t.dataset.task !== undefined ? `[data-act='${name}'][data-task="${t.dataset.task.replace(/["\\]/g, "\\$&")}"]` : name === "strip-pick" ? "[data-act='strip-expand']" : t.dataset.step !== undefined
      ? `[data-act='step'][data-step="${t.dataset.step.replace(/["\\]/g, "\\$&")}"]`
      // The two tabs share one action, so the picked one is found by its tab id.
      : name === "links-tab" ? `[data-act='links-tab'][data-tab="${ui.linksTab}"]` : `[data-act='${name}']`;
    this.render();
    if (hadFocus && !kept) home.querySelector<HTMLElement>(key)?.focus({ preventScroll: this.phone !== null });
    // The redraw is a new element, so the incoming list plays its one-shot fade here, not from the
    // card's HTML (which would differ on the next draw and replace the card for nothing).
    if (name === "links-tab" && t.dataset.tab !== shownTab) this.playTabIn();
  }

  /** Fades the Attachments list in after a tab switch; the class leaves at `animationend` so no later
   *  class change replays it. */
  private playTabIn(): void {
    const list = this.el.querySelector<HTMLElement>(".cdash-links .cdash-llist");
    if (!list) return;
    list.classList.add("is-in");
    list.addEventListener("animationend", () => list.classList.remove("is-in"), { once: true });
  }

  /** Arrow keys, Home and End move between the Attachments tabs the way a tab list does. */
  private tabKey(e: KeyboardEvent, t: HTMLElement): void {
    const tabs = [...(t.closest(".cdash-ltabs")?.querySelectorAll<HTMLElement>(".cdash-ltab") ?? [])];
    const at = tabs.indexOf(t);
    if (at < 0) return;
    const to = e.key === "ArrowRight" ? tabs[(at + 1) % tabs.length] : e.key === "ArrowLeft" ? tabs[(at - 1 + tabs.length) % tabs.length] : e.key === "Home" ? tabs[0] : tabs[tabs.length - 1];
    if (!to || to === t) return;
    e.preventDefault();
    to.focus();
    this.act("links-tab", to);
  }

  /** The Plan card's pager: older, newer, a pick from the list, the list itself
   *  (a toggle back to what it was opened over), and back to the current plan.
   *  The body slides the way Joe moved. */
  private planNav(name: string, t: HTMLElement): void {
    const ui = this.ui;
    const earlier = this.plan?.earlier ?? [];
    const idx = ui.planSel === null ? earlier.length : earlier.findIndex((j) => j.key === ui.planSel);
    let dir: "in-l" | "in-r" = "in-r";
    switch (name) {
      case "plan-prev":
        if (idx <= 0) return;
        ui.planSel = earlier[idx - 1]!.key;
        dir = "in-l";
        break;
      case "plan-next":
        ui.planSel = idx + 1 < earlier.length ? earlier[idx + 1]!.key : null;
        break;
      case "plan-pick":
        ui.planSel = t.dataset.key ?? null;
        ui.planList = false;
        break;
      case "plan-list":
        if (ui.planList) {
          ui.planList = false;
          ui.planSel = ui.planListFrom;
          dir = "in-l";
        } else {
          if (earlier.length === 0) return;
          ui.planListFrom = ui.planSel;
          ui.planList = true;
        }
        break;
      case "plan-current":
        ui.planSel = null;
        ui.planList = false;
        dir = "in-l";
        break;
    }
    ui.openStep = null;
    const hadFocus = document.activeElement === t;
    this.render();
    const body = this.el.querySelector<HTMLElement>(".cdash-plan .cdash-pbody");
    if (body) {
      body.classList.remove("in-l", "in-r");
      void body.offsetWidth;
      body.classList.add(dir);
    }
    if (ui.planList) this.el.querySelector<HTMLInputElement>(".cdash-pl-search input")?.focus();
    else if (hadFocus) {
      const keep = name === "plan-prev" || name === "plan-next" ? name : "plan-list";
      this.el.querySelector<HTMLElement>(`.cdash-plan [data-act='${keep}']:not([disabled])`)?.focus();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.agoTimer !== null) clearInterval(this.agoTimer);
    this.agoTimer = null;
    this.barObserver?.disconnect();
    this.answers.dispose();
    this.feed.dispose();
    this.picks.dispose();
    this.tests.dispose();
    this.features.dispose();
    this.doneHistory.dispose();
    this.subKinds.dispose();
    this.liveness.dispose();
    this.previews.dispose();
    this.quickViews.dispose();
    this.history.dispose();
    this.unlistenDrafts?.();
    this.unlistenDrafts = null;
    if (this.draftsTimer !== null) clearTimeout(this.draftsTimer);
    this.draftsTimer = null;
    this.sendBarHome();
    this.phone?.dispose();
    this.idleEl?.remove();
    this.idleEl = null;
    document.removeEventListener("click", this.onDocClick, true);
    document.removeEventListener("keydown", this.onKey);
    window.removeEventListener(ACTIVE_QUESTION_EVENT, this.onFlushed);
    window.removeEventListener(QUESTION_SETTLED_EVENT, this.onSettled);
    window.removeEventListener(ATTACHMENT_SETTLED_EVENT, this.onFlushed);
    if (this.renderer.onFlushed === this.onFlushed) this.renderer.onFlushed = null;
    this.el.remove();
    if (!this.pane.querySelector(".cdash")) this.pane.removeAttribute(DASH_ATTR);
    if (current?.dash === this) current = { ...current, dash: null };
  }

  /** Test seam: the body element the zones scroll in. */
  get body(): HTMLElement {
    return this.bodyEl;
  }
}

/** The chat window the dashboard currently belongs to (one per app window). */
let current: { pane: HTMLElement; renderer: ChatRenderer; sessionId: string | null; dash: ChatDashboard | null; transcriptOnly: boolean } | null = null;

/** The chat pane was emptied (no chat open): the dashboard goes with it. */
export function detachChatDashboard(): void {
  current?.dash?.dispose();
  current = null;
}

/** Which dashboard the open chat gets, null for plain Messages. */
function layoutFor(chat: NonNullable<typeof current>): DashLayout | null {
  return chat.transcriptOnly ? null : dashboardLayout(isDashboardMainChat(chat.renderer.sessionId ?? chat.sessionId));
}

/** Called whenever a renderer is pointed at a pane (active-session-mount.ts's
 *  wireRenderer): draws the dashboard there when the setting says so, or the
 *  phone's three pages on a main chat. In Messages view nothing is added to the pane. */
export function attachChatDashboard(pane: HTMLElement, renderer: ChatRenderer, opts: { sessionId?: string; transcriptOnly?: boolean } = {}): ChatDashboard | null {
  current?.dash?.dispose();
  // The previous chat's renderer may be retained off-screen; it must not keep
  // driving a dashboard that is no longer on screen.
  if (current && current.renderer !== renderer && current.renderer.onFlushed) current.renderer.onFlushed = null;
  // A read-only external or automated session talks in plain transcript text,
  // with no send_message cards for the zones to read, so it keeps Messages.
  // A cold open wires the renderer before it is attached, so it names no chat yet.
  current = { pane, renderer, sessionId: opts.sessionId ?? null, dash: null, transcriptOnly: !!opts.transcriptOnly };
  const layout = layoutFor(current);
  if (!layout) {
    showTranscript(renderer);
    return null;
  }
  current.dash = new ChatDashboard(pane, renderer, layout);
  return current.dash;
}

/** The dashboard on screen, if any. */
export function currentChatDashboard(): ChatDashboard | null {
  return current?.dash ?? null;
}

/** The chat list changed: the open dashboard redraws. On the phone it may also only
 *  now be known that the open chat is a main chat, which is what draws the pages. */
export function chatDashboardSessionsChanged(): void {
  applyPhoneLayout();
  current?.dash?.onSessionsChanged();
}

/** Re-applies the setting to the open chat after a change in Settings. */
export function applyChatViewSetting(): void {
  // The pane outlives its chat (a dismount leaves the empty state in it), so
  // the transcript being on screen is what says the chat is still open.
  if (!current || !current.renderer.container.isConnected) return;
  const want = layoutFor(current);
  if (current.dash && current.dash.layout !== want) {
    current.dash.dispose();
    if (!want) showTranscript(current.renderer);
  }
  if (want && !current.dash) current.dash = new ChatDashboard(current.pane, current.renderer, want);
  // The same event carries a section switch: redraw so it shows or hides at once.
  else if (want) current.dash?.schedule();
}

/** Renderers that built rows while the dashboard hid their transcript. */
const builtHidden = new WeakSet<ChatRenderer>();

/** Readies a transcript built while hidden for being seen. A long user message
 *  is measured to decide its "Show more" clamp, and a hidden row measures 0, so
 *  those rows are measured again (a row already clamped keeps its clamp). The
 *  transcript also never kept its place at the bottom. */
export function showTranscript(renderer: ChatRenderer): void {
  if (!builtHidden.has(renderer)) return;
  builtHidden.delete(renderer);
  renderer.messages.forEach((m, i) => {
    const el = renderer.messageEls[i];
    if (m.kind === "user" && el && !el.classList.contains("has-clamp")) delete el.dataset.clampChecked;
  });
  clampUserMessages(renderer.messages, renderer.messageEls);
  scrollToBottom(renderer);
}

/** The phone's pages depend on the chat being a main chat and on the window being
 *  phone-sized, and either can change under an open chat. The desktop's depends on neither. */
function applyPhoneLayout(): void {
  if (isRemote()) applyChatViewSetting();
}

if (typeof document !== "undefined") {
  document.addEventListener(CHAT_VIEW_CHANGED, applyChatViewSetting);
  onSubchatsChange(applyPhoneLayout);
  onMobileViewportChange(applyPhoneLayout);
}
