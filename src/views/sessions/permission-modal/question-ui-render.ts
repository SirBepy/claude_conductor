// The AUQ card's innerHTML-building render loop. Takes its dependencies explicitly
// instead of closing over question-ui.ts's scope; HTML builders live in
// question-ui-templates.ts, so this file keeps only the stateful orchestration.

import { escapeHtml } from "../../../shared/escape-html";
import { questionIconHtml } from "../../../shared/question-icon";
import { handleTicketHover, handleTicketHoverOut, linkifyTickets } from "../../../shared/chat/ticket-refs";
import { renderCardShell } from "./host";
import {
  askersStripHtml, collapsedHtml, fromChipHtml, fromTaskHtml, nextArrowDisabled, openPreviewBtnHtml, pagerHtml, panelHtml, replyPanelHtml, REPLY_TAB, summaryPanelHtml,
} from "./question-ui-templates";
import { wireChatNameHover } from "./from-hover";
import { openRelatedPreview } from "./related-preview";
import type { QuestionRenderState } from "./question-ui-templates";
import { focusActivePanel } from "./question-keyboard";
import { createAnswerBarSync } from "./question-ui-answer-bar";
import { createOptionNotes } from "./question-ui-option-notes";
import { createQuestionCardLayout } from "./question-ui-layout";
import { attachQuestionSwipe } from "./question-swipe";
import { attachOptionPreviews, replyAsQuestion } from "./option-previews";
import { rebuildKeepingFrames } from "./preview-frame-keeper";
import { patchAskersStrip, wireRow } from "./askers-strip";
import { createPreviewFullscreen } from "./preview-fullscreen";
import { createCollapseController } from "./question-ui-collapse";
import type { AuqAttachmentsController } from "./attachments";
import type { AuqAnswerFields } from "./answer-field";
import { askAboutQuestion } from "../question-ask";
import { privateAskEnabled } from "../private-ask";
import type { OptionNotes, Question, QuestionUIOpts, Selection } from "./types";

export type { QuestionRenderState };

export interface QuestionRenderDeps {
  host: HTMLElement;
  opts: QuestionUIOpts;
  questions: Question[];
  hasSummary: boolean;
  totalPanels: number;
  noneLabel: string;
  selections: Map<number, Selection>;
  freeText: Map<number, string>;
  notes: OptionNotes;
  state: QuestionRenderState;
  auqAttachments: AuqAttachmentsController;
  answerFields: AuqAnswerFields;
  messagesEl: HTMLElement | null;
  answeredAt: (qi: number) => boolean;
  answerPreview: (qi: number) => string;
  submit: () => void;
  cancel: () => void;
  notifyDraftChange: () => void;
  /** The card collapsed to its bar or opened again. */
  onMinimizedChange?: () => void;
}

export interface QuestionCardRenderer {
  render: () => void;
  goToTab: (target: number) => void;
  /** The footer's Next: one step on, handing the keyboard to question 1 when it leaves the reply. */
  advance: () => void;
  togglePick: (qi: number, label: string) => void;
  /** Patches just the attachments strip in place - for a paste-driven attach
   *  while the free-text field is focused, where a full render() would
   *  recreate that (still-focused) textarea and drop focus/cursor mid-paste. */
  refreshAttachments: () => void;
  /** Collapses the card to its bar. Returns false when it already was one,
   *  so a back press can fall through to the next handler. */
  minimize: () => boolean;
  /** Re-opens a collapsed card. Returns false when it was already open. */
  expand: () => boolean;
  /** True while the card is collapsed to its bar. */
  isMinimized: () => boolean;
  /** Repaints the asker picker (and the header's sub chip that yields to it) in
   *  place, for when another chat's question arrived or was settled. */
  refreshAskers: () => void;
  /** Rebuilds the answer bar for the other side of the 768px breakpoint. */
  onViewportCrossing: () => void;
  /** Where the answer box is now: the card, or the fullscreen preview. */
  answerBar: () => HTMLElement | null;
  previewOpen: () => boolean;
  /** The fullscreen preview lives outside the host but is part of the card. */
  previewContains: (node: EventTarget | null) => boolean;
  /** Card teardown: drops the fullscreen preview, which lives outside the host. */
  dispose: () => void;
}

export function createQuestionCardRenderer(deps: QuestionRenderDeps): QuestionCardRenderer {
  const {
    host, opts, questions, hasSummary, totalPanels, noneLabel, selections, freeText, notes,
    state, auqAttachments, answerFields, messagesEl, answeredAt, answerPreview, submit,
    cancel, notifyDraftChange,
  } = deps;

  let minimized = opts.startMinimized === true;
  let firstRender = true;
  // The tab the card last showed (a full render or a step-only move): the card
  // body scrolls across every panel, so its scrollTop belongs to that tab and
  // must not carry into another question.
  let renderedTab = Number.NaN;
  let expanding = false;
  // Set by goToTab's review entry for the one render() that follows: that
  // rebuild replaces the track, so the slide has to start from the old panel.
  let slideFromTab: number | undefined;
  // Same ticket links + hover cards as a chat bubble. Delegated on the host,
  // which outlives every innerHTML rebuild; same function refs dedupe when a
  // later card reuses the host.
  host.addEventListener("mouseover", handleTicketHover);
  host.addEventListener("mouseout", handleTicketHoverOut);
  attachQuestionSwipe(host, state, goToTab);
  // The reply's code blocks and tables carry the chat bubble's buttons. Loaded here, not at the
  // top: that module reaches the app's navigation, which needs a window just to be imported.
  if (opts.reply) {
    void import("../../../shared/chat/chat-click-handlers").then(({ handleCopyClick, handleTableFullscreen }) => {
      host.addEventListener("click", handleCopyClick);
      host.addEventListener("click", handleTableFullscreen);
    });
  }
  // The one answer box sits on the card, or in the fullscreen view while that
  // is up. Everything that looks for it asks here.
  const answerBar = (): HTMLElement | null =>
    fullscreen.answerSlot() ?? host.querySelector<HTMLElement>(".prompt-card__answer-bar");
  // A teardown closes the fullscreen view; the box must not be rebuilt then.
  let disposed = false;
  // Picks from fullscreen skip applyPick's auto-advance: the fullscreen view
  // moves on itself, to the NEXT question rather than the next unanswered one.
  const fullscreen = createPreviewFullscreen({
    questions, selections, hasSummary, sessionId: opts.sessionId, promptId: opts.id, answeredAt,
    pick: (qi, label) => applyPick(qi, label, true, false),
    toggle: (qi, label) => {
      const set = selections.get(qi) as Set<string> | undefined;
      applyPick(qi, label, !set?.has(label), false);
    },
    goToTab: (target) => goToTab(target),
    activeTab: () => state.activeTab,
    onAnswerSlot: () => { if (!disposed) { syncAnswerBar(); syncMessagesPadding(); } },
    reply: replyAsQuestion(opts.reply),
  });
  // "Choose this" on a preview stage picks exactly like tapping the row.
  const previews = attachOptionPreviews({
    host, questions, selections, choose: (qi, label) => applyPick(qi, label, true, true),
    expand: (qi, label) => fullscreen.open(qi, label),
    expandQuestion: (qi) => fullscreen.openQuestion(qi),
    sessionId: opts.sessionId,
    promptId: opts.id,
    reply: replyAsQuestion(opts.reply),
  });
  const { showPasteHint, paintAttachmentStrips, syncMessagesPadding, positionTrack, dispose: disposeLayout } =
    createQuestionCardLayout(host, state, messagesEl, auqAttachments, () => fullscreen.answerSlot());

  // Single source for the footer's primary button: Next on any question
  // panel, Submit only on review (or on the lone question when there's no
  // review panel at all).
  function updatePrimaryButton(): void {
    const btn = host.querySelector<HTMLButtonElement>('[data-act="primary"]');
    if (!btn) return;
    const isSubmitMode = state.activeTab !== REPLY_TAB && (!hasSummary || state.activeTab === questions.length);
    // Unlike Next (which still requires the current question answered before
    // advancing), Submit is never blocked - an unanswered question becomes
    // NO_ANSWER_TEXT in the payload rather than silently vanishing.
    btn.disabled = isSubmitMode
      ? false
      : nextArrowDisabled(state.activeTab, totalPanels, questions, answeredAt);
    btn.innerHTML = `<i class="ph ${isSubmitMode ? opts.submitIcon : "ph-caret-right"}"></i> ${escapeHtml(isSubmitMode ? opts.submitLabel : "Next")}`;
    btn.onclick = isSubmitMode ? submit : advance;
    // Review's Submit is the step's only control, so it grows into a CTA
    // (permission-modal-shell.css) on the phone; on desktop it keeps a normal button's width.
    btn.classList.toggle("prompt-submit-cta", isReviewTab());
  }

  const syncAnswerBar = createAnswerBarSync({
    host, opts, questions, hasSummary, totalPanels, freeText, state, auqAttachments,
    answerFields, answeredAt, notifyDraftChange, syncMessagesPadding, showPasteHint,
    updatePrimaryButton, paintAttachmentStrips, answerBar,
    previewSlot: () => fullscreen.answerSlot(),
    onTyped: () => fullscreen.refreshAnswered(),
  });

  const { isPicked, tickedNotes, wire: wireOptionNotes } = createOptionNotes({
    host, state, notes, selections, render: () => render(), syncMessagesPadding, notifyDraftChange,
  });

  // With many questions the dots row overflows and scrolls sideways; keep the
  // current dot inside it. Sets scrollLeft directly because scrollIntoView
  // would also scroll every ancestor (the card, the page).
  function revealCurrentDot(): void {
    const dots = host.querySelector<HTMLElement>(".prompt-dots");
    const cur = dots?.querySelector<HTMLElement>(".prompt-dot.is-current");
    if (!dots || !cur) return;
    // Rect deltas, not offsetLeft: .prompt-dots is not positioned, so
    // offsetLeft would measure from the card host instead of from the row.
    const offset = cur.getBoundingClientRect().left - dots.getBoundingClientRect().left + dots.scrollLeft;
    dots.scrollLeft = offset - (dots.clientWidth - cur.offsetWidth) / 2;
  }

  // Step-only nav: patches the track/dots/arrows/footer in place instead of
  // rebuilding host.innerHTML, so .prompt-track's transition has a real "from"
  // position to slide from. Only for moves that don't change any panel's
  // rendered content - see goToTab.
  function stepTab(prevTab: number): void {
    renderedTab = state.activeTab;
    positionTrack(false);
    host.querySelector(`.prompt-panel[data-panel="${prevTab}"]`)?.classList.remove("is-active");
    host.querySelector(`.prompt-panel[data-panel="${state.activeTab}"]`)?.classList.add("is-active");
    host.querySelectorAll<HTMLElement>(".prompt-dot").forEach((dot) => {
      dot.classList.toggle("is-current", Number(dot.dataset.dot) === state.activeTab);
    });
    revealCurrentDot();
    const prevArrow = host.querySelector<HTMLButtonElement>('.prompt-pager [data-nav="-1"]');
    if (prevArrow) prevArrow.disabled = state.activeTab === state.firstTab;
    const nextArrow = host.querySelector<HTMLButtonElement>('.prompt-pager [data-nav="1"]');
    if (nextArrow) nextArrow.disabled = nextArrowDisabled(state.activeTab, totalPanels, questions, answeredAt);
    updatePrimaryButton();
    syncAnswerBar();
    fullscreen.follow();
    syncMessagesPadding();
    notifyDraftChange();
  }

  // All nav funnels through here so review - whose panel summarizes live
  // answers - always gets a full rebuild on entry, never the no-rebuild slide
  // path (which would show whatever it looked like at the last full render).
  function goToTab(target: number): void {
    const clamped = Math.min(Math.max(target, state.firstTab), totalPanels - 1);
    if (clamped === state.activeTab) return;
    if (hasSummary && clamped === questions.length) {
      slideFromTab = state.activeTab;
      state.activeTab = clamped;
      render();
      return;
    }
    const prevTab = state.activeTab;
    state.activeTab = clamped;
    stepTab(prevTab);
  }

  function advance(): void {
    const leavingReply = state.activeTab === REPLY_TAB;
    goToTab(state.activeTab + 1);
    // The footer button that was pressed gives way to the question's own box.
    // Not under an open preview, where keys would act on a card nobody can see.
    if (leavingReply && !fullscreen.isOpen()) focusActivePanel(host, state.activeTab, false);
  }

  function applyPick(qi: number, label: string, checked: boolean, autoAdvance: boolean): void {
    const q = questions[qi];
    if (!q) return;
    if (q.multiSelect) {
      const set = (selections.get(qi) as Set<string> | undefined) ?? new Set<string>();
      if (label === noneLabel) {
        // Exclusive: picking "None of the above" clears every other pick.
        set.clear();
        if (checked) set.add(noneLabel);
      } else if (checked) {
        set.delete(noneLabel);
        set.add(label);
      } else {
        set.delete(label);
      }
      selections.set(qi, set);
    } else if (checked) {
      selections.set(qi, label);
    }
    if (state.editingNote?.qi === qi && !isPicked(qi, state.editingNote.label)) state.editingNote = null;
    // Single-select: auto-advance to next unanswered panel.
    if (autoAdvance && !q.multiSelect && questions.length > 1) {
      const next = questions.findIndex((_, i) => i !== qi && !answeredAt(i));
      if (next >= 0) state.activeTab = next;
    }
    render();
  }

  // Keyboard Space: same selection rules as a click, minus the single-select
  // auto-advance, and re-picking the current single-select answer clears it
  // like a re-click does.
  function togglePick(qi: number, label: string): void {
    const q = questions[qi];
    if (!q) return;
    if (q.multiSelect) {
      const set = selections.get(qi) as Set<string> | undefined;
      applyPick(qi, label, !set?.has(label), false);
    } else if (selections.get(qi) === label) {
      selections.delete(qi);
      render();
    } else {
      applyPick(qi, label, true, false);
    }
  }

  function isReviewTab(): boolean {
    return hasSummary && state.activeTab === questions.length;
  }

  const render = () => {
    // The old answer box (and the popup anchored to it) is about to be thrown
    // away by the innerHTML rebuild below - drop its document-level listeners
    // explicitly first, since DOM removal alone doesn't do that.
    answerFields.destroyAll();
    state.activeTab = Math.min(Math.max(state.activeTab, state.firstTab), totalPanels - 1);
    // The rebuild destroys a focused option, which would drop keyboard
    // navigation back to <body> after every pick.
    const prevFocus = document.activeElement;
    const focusedOption = prevFocus instanceof HTMLInputElement && host.contains(prevFocus) && prevFocus.closest(".prompt-q__opts")
      ? { qi: Number(prevFocus.closest<HTMLElement>(".prompt-panel")?.dataset.panel), label: prevFocus.dataset.label }
      : null;

    // .prompt-card__body (overflow-y:auto) and .prompt-panel are scrollers and
    // the rebuild below replaces both, so without carrying scrollTop across,
    // every pick snaps a long card back to the top.
    const bodyScrollTop = host.querySelector<HTMLElement>(".prompt-card__body")?.scrollTop ?? 0;
    const panelScroll = new Map<number, number>();
    host.querySelectorAll<HTMLElement>(".prompt-panel").forEach((p) => {
      if (p.scrollTop > 0) panelScroll.set(Number(p.dataset.panel), p.scrollTop);
    });

    if (minimized) {
      host.innerHTML = collapsedHtml(hasSummary, state.activeTab, questions, totalPanels, opts.cancelLabel, opts.reply);
      host.querySelector(".prompt-collapsed")?.addEventListener("click", () => { expand(); });
      host.querySelector('.prompt-collapsed [data-act="cancel"]')?.addEventListener("click", (e) => {
        e.stopPropagation();
        cancel();
      });
    } else {
      // ph-flask-round is not a Phosphor 2.1.1 name and painted nothing.
      const degradedBadge = opts.degradedBuiltin
        ? `<i class="ph-fill ph-flask question-card-degraded-badge" title="Answered via the disabled legacy AskUserQuestion path"></i>`
        : "";
      // Not a NEW duplicate - an older question for this same chat was left
      // open (the model moved on, then circled back to it) and had no way to
      // say so until now.
      const olderPendingBadge = opts.hasOlderPending
        ? `<i class="ph-fill ph-clock-counter-clockwise question-card-degraded-badge" title="An earlier question in this chat is still open too - this one isn't a repeat of what you just answered"></i>`
        : "";
      // Overrides the caller's icon rather than relying on that 0.45-opacity
      // badge: unplugged glyph = this card did not come from the MCP tool.
      const titleIcon = opts.degradedBuiltin ? "ph-plugs" : null;
      // Same header on phone and desktop (Joe, 2026-10-26): minimize sits far
      // right on both, and Skip lives on the minimized bar (collapsedHtml).
      const titleHtml = `<span class="prompt-card__title">${titleIcon ? `<i class="ph ${titleIcon}"></i>` : questionIconHtml()}</span>`;
      // The picker already names every asker, so the sub's own name chip only
      // shows while it is the lone asker in this window.
      const chips = opts.askers?.() ?? null;
      const subChip = chips && chips.length > 1 ? "" : fromChipHtml(opts.from);
      // Ask opens a private ask thread, which is switched off (private-ask.ts).
      const headerAskBtn = privateAskEnabled()
        ? `<button type="button" class="icon-btn-sq prompt-icon-btn" data-act="ask" title="Ask about this question"><i class="ph ph-chat-teardrop-dots"></i></button>`
        : "";
      const headerHtml = `${titleHtml}${pagerHtml(totalPanels, hasSummary, questions, answeredAt, state.activeTab, state.firstTab)}<span class="prompt-head__spacer"></span>${opts.rightChipHtml ?? ""}${subChip}${olderPendingBadge}${degradedBadge}${openPreviewBtnHtml(opts.previewSlug)}${headerAskBtn}<button type="button" class="icon-btn-sq prompt-icon-btn" data-act="minimize" title="Minimize"><i class="ph ph-minus"></i></button>`;
      const replyHtml = opts.reply ? replyPanelHtml(opts.reply, state.activeTab, { sessionId: opts.sessionId, promptId: opts.id }) : "";
      const panelsHtml = replyHtml + questions.map((q, qi) => panelHtml(q, qi, state.activeTab, selections, noneLabel, opts, notes.get(qi), state.editingNote?.qi === qi ? state.editingNote.label : null)).join("")
        + (hasSummary ? summaryPanelHtml(questions, state.activeTab, answeredAt, answerPreview, auqAttachments, tickedNotes) : "");
      // The CTA class is baked in here, not only toggled after: .btn transitions
      // `all`, so adding it after insertion animated the button's width.
      const footerHtml = `<button type="button" class="btn btn-primary${isReviewTab() ? " prompt-submit-cta" : ""}" data-act="primary"></button>`;
      rebuildKeepingFrames(host, () => {
        host.innerHTML = renderCardShell(headerHtml, `<div class="prompt-track-viewport"><div class="prompt-track">${panelsHtml}</div></div>`, footerHtml, {
          topHtml: askersStripHtml(chips),
          afterHeaderHtml: fromTaskHtml(opts.from?.task),
        });
      });
      wireAskers();
      wireChatNameHover(host);

      void linkifyTickets(host, opts.cwd ?? undefined);

      const card = host.querySelector<HTMLElement>(".prompt-card");
      // A card coming back from the bar rises out of it instead of snapping in.
      if (expanding) card?.classList.add("prompt-card--expanding");
      else if (!firstRender) card?.classList.add("prompt-card--no-anim");

      // Flex's auto cross-size is the TALLEST sibling panel's height, so a
      // 2-option question next to a long one rendered as tall as the long
      // one - positionTrack pins the track's height to just the active
      // panel's own content instead.
      positionTrack(slideFromTab === undefined, slideFromTab);
      revealCurrentDot();
      updatePrimaryButton();

      host.querySelectorAll<HTMLButtonElement>(".prompt-dot").forEach((dot) => {
        dot.addEventListener("click", () => {
          const idx = Number(dot.dataset.dot);
          if (Number.isFinite(idx)) goToTab(idx);
        });
      });
      host.querySelector<HTMLButtonElement>('.prompt-pager [data-nav="-1"]')
        ?.addEventListener("click", () => goToTab(state.activeTab - 1));
      host.querySelector<HTMLButtonElement>('.prompt-pager [data-nav="1"]')
        ?.addEventListener("click", advance);
      // A dashboard that takes the ask opens a thread about the question and the
      // card drops to its bar; minimizing keeps a half-typed answer and the
      // pending prompt, and the thread's Back opens the card again.
      host.querySelectorAll<HTMLButtonElement>('[data-act="ask"], [data-act="ask-inline"]').forEach((btn) => {
        btn.addEventListener("click", () => {
          const index = Math.max(0, Math.min(state.activeTab, questions.length - 1));
          const q = questions[index];
          if (q && askAboutQuestion(q, opts.id, index)) minimize();
        });
      });
      // A plain click, never a minimize: Joe looks at the page and comes back to the card.
      host.querySelector<HTMLButtonElement>('[data-act="open-preview"]')
        ?.addEventListener("click", (e) => {
          const slug = (e.currentTarget as HTMLElement).dataset.slug;
          if (slug) openRelatedPreview(slug);
        });
      host.querySelector<HTMLButtonElement>('[data-act="minimize"]')
        ?.addEventListener("click", () => { minimize(); });
      wireOptionNotes();

      host.querySelectorAll<HTMLInputElement>(".prompt-q__opts input").forEach((input) => {
        input.addEventListener("change", () => {
          const qi = Number(input.closest<HTMLElement>(".prompt-panel")?.dataset.panel);
          applyPick(qi, input.dataset.label ?? "", input.checked, true);
        });
      });

      // Radios don't fire "change" when re-clicking the option that's already
      // checked (no state change to report), so re-selecting the current answer
      // is a native no-op. Listen on "click" instead to detect that specific
      // case and clear the answer, letting a re-click deselect it.
      host.querySelectorAll<HTMLInputElement>('.prompt-q__opts input[type="radio"]').forEach((input) => {
        input.addEventListener("click", () => {
          const qi = Number(input.closest<HTMLElement>(".prompt-panel")?.dataset.panel);
          const label = input.dataset.label ?? "";
          if (selections.get(qi) !== label) return;
          selections.delete(qi);
          render();
        });
      });

      syncAnswerBar();

      previews.sync();
      fullscreen.follow();
      fullscreen.sync();

      host.querySelectorAll<HTMLButtonElement>('[data-summary-tab]').forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.summaryTab);
          if (Number.isFinite(idx)) goToTab(idx);
        });
      });

      // A card that just appeared takes the keyboard from the composer, so typing
      // answers it; later rebuilds only restore focus the card already owned.
      if (firstRender) {
        focusActivePanel(host, state.activeTab, hasSummary && state.activeTab === questions.length);
      } else if (focusedOption) {
        const same = focusedOption.qi === state.activeTab
          ? Array.from(host.querySelectorAll<HTMLInputElement>(`.prompt-panel[data-panel="${state.activeTab}"] .prompt-q__opts input`))
            .find((el) => el.dataset.label === focusedOption.label)
          : undefined;
        if (same) same.focus({ preventScroll: true });
        else focusActivePanel(host, state.activeTab, hasSummary && state.activeTab === questions.length);
      }
      // After the focus calls above, which can themselves scroll the panel.
      panelScroll.forEach((top, qi) => {
        const panel = host.querySelector<HTMLElement>(`.prompt-panel[data-panel="${qi}"]`);
        if (panel) panel.scrollTop = top;
      });
      const body = host.querySelector<HTMLElement>(".prompt-card__body");
      // A pick that pages to the next question starts that question at its top.
      if (body && bodyScrollTop > 0 && renderedTab === state.activeTab) body.scrollTop = bodyScrollTop;
    }
    firstRender = false;
    renderedTab = state.activeTab;
    slideFromTab = undefined;

    requestAnimationFrame(() => syncMessagesPadding());
    // The card's rect includes its entry animation's transform, so the sync
    // above reads it offset; measure again once it has settled in place.
    host.querySelector<HTMLElement>(".prompt-card, .prompt-collapsed")
      ?.addEventListener("animationend", () => syncMessagesPadding(), { once: true });
    if (!state.resizeObs && messagesEl && typeof ResizeObserver !== "undefined") {
      const cardEl = host.querySelector<HTMLElement>(".prompt-card, .prompt-collapsed");
      if (cardEl) {
        state.resizeObs = new ResizeObserver(() => syncMessagesPadding());
        state.resizeObs.observe(cardEl);
      }
    }
    notifyDraftChange();
  };

  const refreshAttachments = (): void => { paintAttachmentStrips(); syncMessagesPadding(); };

  function wireAskers(): void {
    const wrap = host.querySelector<HTMLElement>(".prompt-askers-wrap");
    if (wrap) wireRow(wrap, (id) => opts.onPickAsker?.(id));
  }

  // Patches the picker in place: a full render() would rebuild the answer box
  // under Joe's cursor just because another chat asked something.
  const refreshAskers = (): void => {
    if (minimized || !opts.askers) return;
    const card = host.querySelector<HTMLElement>(".prompt-card");
    if (!card) return;
    const shown = patchAskersStrip(card, opts.askers(), (id) => opts.onPickAsker?.(id));
    const head = card.querySelector(".prompt-card__header");
    const chip = head?.querySelector(".prompt-from");
    if (shown) chip?.remove();
    else if (!chip && opts.from?.name) {
      const tpl = document.createElement("template");
      tpl.innerHTML = fromChipHtml(opts.from);
      const el = tpl.content.firstElementChild;
      if (el) head?.querySelector(".prompt-head__spacer")?.after(el);
    }
  };

  const { minimize, expand } = createCollapseController({
    host, fullscreen, isMinimized: () => minimized, setMinimized: (v) => {
      const changed = minimized !== v;
      minimized = v;
      if (changed) deps.onMinimizedChange?.();
    },
    setExpanding: (v) => { expanding = v; }, render: () => render(),
  });

  // The answer bar's markup is picked from the viewport when it is built, so a
  // 768px crossing with the card open rebuilds it. The typed text survives in
  // freeText / state.additionalMessage; focus and caret are carried by hand.
  const onViewportCrossing = (): void => {
    const bar = answerBar();
    if (!bar) return;
    const focused = document.activeElement;
    const caret = focused instanceof HTMLTextAreaElement && bar.contains(focused)
      ? [focused.selectionStart, focused.selectionEnd] as const
      : null;
    syncAnswerBar();
    syncMessagesPadding();
    if (!caret) return;
    const field = bar.querySelector<HTMLTextAreaElement>("textarea");
    if (!field) return;
    field.focus();
    field.setSelectionRange(caret[0], caret[1]);
  };

  return {
    render, goToTab, advance, togglePick, refreshAttachments, refreshAskers, minimize, expand,
    isMinimized: () => minimized, onViewportCrossing, answerBar,
    previewOpen: () => fullscreen.isOpen(),
    previewContains: (node) => fullscreen.contains(node),
    dispose: () => { disposed = true; fullscreen.close(); disposeLayout(); },
  };
}
