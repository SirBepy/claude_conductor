import { registerOverlayBack } from "../../../shared/back-button";
import { showToast } from "../../../shared/toast";
import { isSettingsPopupOpen } from "../../../shared/settings-popup";
import { clearHost, ensureHost } from "./host";
import { createAuqAttachments, draftUploads } from "./attachments";
import { createAuqAnswerFields } from "./answer-field";
import { LIGHTBOX_OVERLAY_CLASS } from "../../../shared/chat/lightbox";
import { createQuestionCardRenderer } from "./question-ui-render";
import { REPLY_TAB } from "./question-ui-templates";
import { autoOpenRelatedPreview } from "./related-preview";
import { withOpenableSlug } from "./linked-page";
import { cardPaddedScroller } from "./question-ui-layout";
import type { QuestionRenderState } from "./question-ui-render";
import { handleQuestionCardKey } from "./question-keyboard";
import type { Answers, OptionNotes, Question, QuestionDraft, QuestionUIOpts, Selection } from "./types";
import {
  isQuestionAnswered,
  computeAnswer,
  isDraftForPrompt,
  setActiveCard,
  clearActiveCardIfCurrent,
  announceActiveCard,
  NO_ANSWER_TEXT,
} from "./question-state";
import { flushAuqPush, cancelAuqPush, pollRemoteAuqChange } from "./auq-draft-sync";
import { serializeQuestionDraft } from "./draft-persistence";
import { invoke } from "../../../shared/ipc";
import { isTextEntryElement } from "../../../shared/text-entry";
import { isKeyForElsewhere } from "./card-keys";
import { visibleInterval } from "../../../shared/visible-interval";
import { onMobileViewportChange } from "../../../shared/mobile-viewport";

// Cadence for the live cross-device reconcile poll below - matches the order
// of magnitude of the phone's 700ms poll and the Rust adaptive poll (500-2000ms).
const LIVE_DRAFT_POLL_MS = 1000;

/** Tells `on_question_request` a client committed to this question's fate, so
 *  its ack can mean "reached a client" (todo 735) - DISTINCT from
 *  `respond_question`, which resolves only on a real answer. Fire-and-forget;
 *  exported so index.ts's "parked" branch can fire it too. */
export function confirmQuestionRendered(id: string | undefined, sessionId?: string): void {
  if (!id) return;
  void invoke("confirm_question_rendered", { id, sessionId }).catch((e) => {
    console.warn("[perm-relay] confirm_question_rendered failed:", e);
  });
}

// Payload normalization, the active-card draft registry, the pure
// answer-completeness check, and the pure question-text helpers now live in
// ./question-state.ts; re-exported here so existing importers of this file
// keep working unchanged.
export { isQuestionAnswered, computeAnswer, formatAnswersAsMessage, extractQuestions, dismissQuestionCard, snapshotActiveCardDraft, splitAsk, questionTextHtml } from "./question-state";

// Synthetic option appended to every multiSelect question so "nothing
// applies" is an explicit, selectable answer instead of an implicit
// zero-selections state - lets isQuestionAnswered require a real choice
// (checkbox or free text) instead of treating an untouched question as done.
const NONE_LABEL = "None of the above";

export function renderQuestionUI(opts: QuestionUIOpts): void {
  const { host } = ensureHost();
  // showQuestionCard seeds a new card from whatever card is still live in the
  // same chat, so another prompt's draft can land here - and its activeTab
  // opened this card on the review panel, with no options to answer (todo 718).
  const initialDraft = isDraftForPrompt(opts.initialDraft, opts.id) ? opts.initialDraft : undefined;
  const questions: Question[] = opts.questions.map((q) => {
    // An ordered question is a multi-select whose Set order is the rank, so every
    // multiSelect path below (picks, drafts, keyboard) serves it. It has no
    // "None of the above": an empty order is simply nothing placed.
    if (q.ordered) return { ...q, multiSelect: true };
    if (!q.multiSelect || !q.options?.length) return q;
    if (q.options.some((o) => o.label === NONE_LABEL)) return q;
    return { ...q, options: [...q.options, { label: NONE_LABEL }] };
  });

  // The recap/review step is only worth a panel when there's more than one
  // question to review (ai_todo 821) - a single question, extras or not,
  // inlines the extra-message box under its own panel and goes to Submit.
  const hasSummary = questions.length > 1;
  const totalPanels = questions.length + (hasSummary ? 1 : 0);
  const firstTab = opts.reply ? REPLY_TAB : 0;

  const selections = new Map<number, Selection>();
  const freeText = new Map<number, string>();
  const notes: OptionNotes = new Map();
  const adoptNotes = (from: OptionNotes | undefined, skip?: { qi: number; label: string } | null): void => {
    // A note box being typed into keeps its local text over a remote copy.
    const kept = skip ? notes.get(skip.qi)?.get(skip.label) : undefined;
    notes.clear();
    from?.forEach((m, qi) => notes.set(qi, new Map(m)));
    if (skip && kept !== undefined) {
      const forQ = notes.get(skip.qi) ?? new Map<string, string>();
      forQ.set(skip.label, kept);
      notes.set(skip.qi, forQ);
    }
  };
  if (initialDraft) {
    adoptNotes(initialDraft.notes);
    initialDraft.freeText.forEach((v, k) => freeText.set(k, v));
    initialDraft.selections.forEach((v, k) => {
      selections.set(k, v instanceof Set ? new Set(v) : v);
    });
  }
  questions.forEach((q, i) => {
    if (q.multiSelect && !selections.has(i)) selections.set(i, new Set<string>());
  });

  // Fields the renderer mutates per-render but that setup/teardown/
  // triggerPrimaryShortcut below also need - one shared box instead of
  // three loose closure variables now that render lives in another module.
  const state: QuestionRenderState = {
    activeTab: Math.min(Math.max(initialDraft?.activeTab ?? firstTab, firstTab), totalPanels - 1),
    firstTab,
    additionalMessage: initialDraft?.additionalMessage ?? "",
    editingNote: null,
    resizeObs: null,
    panelResizeObs: null,
  };

  // The one answer box on screen: the active question's, or review's message.
  const answerField = (): HTMLTextAreaElement | null =>
    renderer.answerBar()?.querySelector<HTMLTextAreaElement>(".prompt-q__other-input, .prompt-extra-input") ?? null;

  // The focused element when it is the card's own, fullscreen preview included.
  const focusedHere = (): HTMLElement | null => {
    const el = document.activeElement as HTMLElement | null;
    return el && (host.contains(el) || renderer.previewContains(el)) ? el : null;
  };

  // Review-step extra message + pasted-image attachments. Only ever populated
  // when opts.supportsExtras (the async MCP flow) - see QuestionUIOpts doc.
  const auqAttachments = createAuqAttachments({
    sessionId: opts.sessionId,
    supportsExtras: opts.supportsExtras,
    initial: initialDraft?.attachments,
    initialUploads: initialDraft ? draftUploads.get(initialDraft) : undefined,
    currentPanel: () => state.activeTab,
    captionBridge: {
      getDraftText: () => answerField()?.value ?? "",
      setDraftText: (text) => {
        const field = answerField();
        if (!field || field.value === text) return;
        field.value = text;
        // The card's own input handlers (freeText, answered dot, draft) key off "input".
        field.dispatchEvent(new Event("input", { bubbles: true }));
      },
      getCwd: () => opts.cwd ?? null,
      send: () => host.querySelector<HTMLButtonElement>('[data-act="primary"]')?.click(),
      attachments: opts.supportsExtras
        ? {
            paste: (e) => { void auqAttachments.handleAttachmentPaste(e).then((msg) => { if (msg) showToast(msg); }); },
            addFiles: (files) => {
              for (const file of files) {
                void auqAttachments.attachBlob(file, file.name).then((msg) => { if (msg) showToast(msg); });
              }
            },
            mirror: (strip) => auqAttachments.mirror(strip),
          }
        : undefined,
    },
    // A full render() would recreate the answer-bar textarea and drop focus/
    // cursor - exactly the class of bug mergeFreshDraft's isTyping guard
    // avoids below. A paste is typed FROM that same field, so patch just the
    // attachments strip instead when it still owns focus.
    onChange: () => {
      // An upload can finish after the card was answered or closed.
      if (tornDown) return;
      const active = focusedHere();
      const isTyping = Boolean(active)
        && (active!.classList.contains("prompt-q__other-input") || active!.classList.contains("prompt-extra-input")
          || active!.classList.contains("prompt-opt__note-input"));
      if (isTyping) renderer.refreshAttachments();
      else renderer.render();
    },
  });

  // The answer box is the shared message box, so "/", paste, "+" and Send behave as in the chat.
  const answerFields = createAuqAnswerFields(opts.cwd);

  const messagesEl = cardPaddedScroller(host);
  const savedScrollTop = messagesEl?.scrollTop ?? 0;
  const savedPaddingBottom = messagesEl?.style.paddingBottom ?? "";

  // Phone back button never answers or skips the question - it falls through
  // to the mobile-pane handler. Registered below once `cancel` exists;
  // disposed on teardown.
  let backDisposer: (() => void) | null = null;

  // Declared and wired BEFORE `teardown` (which closes over it) so there is no
  // forward reference in either direction - teardown used to be handed to
  // setActiveCard while keydownHandler was still ~70 lines below it in the
  // temporal dead zone, safe today only because nothing calls teardown
  // synchronously during setup.
  const keydownHandler = (e: KeyboardEvent) => {
    // The Settings popup covers this card: Ctrl+Enter or an arrow typed there
    // must not answer or page a question nobody can see.
    if (isSettingsPopupOpen()) return;
    if (e.key === "Escape") {
      handleEscape();
      return;
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      // Another box with focus sends its own text; the card stays as it is.
      if (!renderer.previewContains(e.target) && isKeyForElsewhere(e, host)) return;
      // A card held back while Joe types is only its bar: his Ctrl+Enter belongs to
      // the composer, and must not answer a question nobody has seen.
      if (renderer.isMinimized()) return;
      e.preventDefault();
      triggerPrimaryShortcut();
      return;
    }
    handleQuestionCardKey(e, {
      host,
      questions,
      hasSummary,
      totalPanels,
      state,
      answeredAt,
      goToTab: renderer.goToTab,
      togglePick: renderer.togglePick,
      previewOpen: renderer.previewOpen,
      previewContains: renderer.previewContains,
    });
  };
  document.addEventListener("keydown", keydownHandler);

  // The answer bar textarea swaps per active tab (one shared node), so at
  // most one field can ever be focused - "per field" reduces to "skip that
  // one field and the tab advance", every other field adopts freely.
  const draftSyncTargets = { sessionId: opts.sessionId, promptId: opts.id };

  /** Snapshot for the no-op check below - livePollTimer fires every second
   *  regardless of whether the draft actually moved, and an unconditional
   *  render() was recreating the primary button's DOM node each tick,
   *  flashing its hover state under the cursor once a second. */
  const draftSignature = (): string => JSON.stringify({
    freeText: Array.from(freeText.entries()),
    selections: Array.from(selections.entries(), ([k, v]) => [k, v instanceof Set ? Array.from(v) : v]),
    activeTab: state.activeTab,
    additionalMessage: state.additionalMessage,
    notes: Array.from(notes, ([qi, m]) => [qi, Array.from(m)]),
  });

  /** Merge another client's draft (pollRemoteAuqChange) into the live card. A full
   *  render() rebuilds the DOM (new textarea node, dropped cursor - see
   *  fb230ef3's scroll-yank incident), so typing and any tab advance are
   *  skipped while a field is focused; everything else adopts freely. */
  const mergeFreshDraft = (remote: QuestionDraft): void => {
    const active = focusedHere();
    const typingOther = Boolean(active) && active!.classList.contains("prompt-q__other-input");
    const typingExtra = Boolean(active) && active!.classList.contains("prompt-extra-input");
    const typingNote = Boolean(active) && active!.classList.contains("prompt-opt__note-input");
    const isTyping = typingOther || typingExtra || typingNote;
    const before = draftSignature();

    remote.freeText.forEach((v, i) => {
      if (typingOther && i === state.activeTab) return;
      freeText.set(i, v);
    });
    remote.selections.forEach((v, i) => selections.set(i, v instanceof Set ? new Set(v) : v));
    questions.forEach((q, i) => { if (q.multiSelect && !selections.has(i)) selections.set(i, new Set<string>()); });
    if (!typingExtra) state.additionalMessage = remote.additionalMessage;
    adoptNotes(remote.notes, typingNote ? state.editingNote : null);
    // Nor while a preview is open: another device paging would swap the picture being read.
    if (!isTyping && !renderer.previewOpen()) state.activeTab = Math.min(Math.max(remote.activeTab, firstTab), totalPanels - 1);

    if (!isTyping && draftSignature() !== before) renderer.render();
  };

  // Flush the debounced daemon push on hidden (last reliable save point - see
  // debounce.ts's doc); reconcile on regaining visibility.
  const visibilityHandler = () => {
    if (document.visibilityState === "hidden") {
      flushAuqPush();
      return;
    }
    if (document.visibilityState !== "visible" || !draftSyncTargets.sessionId || !draftSyncTargets.promptId) return;
    void pollRemoteAuqChange(draftSyncTargets.sessionId, draftSyncTargets.promptId).then((fresh) => {
      if (fresh && !tornDown) mergeFreshDraft(fresh);
    });
  };
  document.addEventListener("visibilitychange", visibilityHandler);

  // Live cross-device sync: piggybacks get_session_drafts instead of a new
  // transport, while this card is open only - stopped on teardown below.
  // PAUSE-WHEN-HIDDEN (todo 1008): nothing to sync into while the card isn't
  // on screen. visibilityHandler above already reconciles once on regaining
  // visibility (unconditionally, not gated on a full hidden period) and also
  // flushes the debounced push on hidden - a distinct concern from this
  // poll's own pause/flush, so it stays.
  let disposeLivePoll: (() => void) | null = null;
  if (draftSyncTargets.sessionId && draftSyncTargets.promptId) {
    const sid = draftSyncTargets.sessionId;
    const pid = draftSyncTargets.promptId;
    disposeLivePoll = visibleInterval(() => {
      void pollRemoteAuqChange(sid, pid).then((fresh) => {
        if (fresh && !tornDown) mergeFreshDraft(fresh);
      });
    }, LIVE_DRAFT_POLL_MS);
  }

  void opts.lateDraft?.().then((fresh) => {
    if (fresh && !tornDown) mergeFreshDraft(fresh);
  });

  // Set once the renderer exists (bottom of this function).
  let disposeViewportWatch: (() => void) | null = null;

  // Idempotent: a swap-triggered teardown races the normal dismiss one, and a
  // second pass would cancel the NEXT card's debounced push and restore this
  // card's saved scroll/padding over the live one.
  let tornDown = false;
  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    backDisposer?.();
    backDisposer = null;
    answerFields.destroyAll();
    answerFields.stop();
    renderer.dispose();
    clearHost();
    document.removeEventListener("keydown", keydownHandler);
    document.removeEventListener("visibilitychange", visibilityHandler);
    if (disposeLivePoll !== null) disposeLivePoll();
    disposeViewportWatch?.();
    cancelAuqPush();
    if (state.resizeObs) { try { state.resizeObs.disconnect(); } catch { /* ignore */ } state.resizeObs = null; }
    if (state.panelResizeObs) { try { state.panelResizeObs.disconnect(); } catch { /* ignore */ } state.panelResizeObs = null; }
    if (messagesEl) {
      messagesEl.style.paddingBottom = savedPaddingBottom;
      messagesEl.scrollTop = savedScrollTop;
    }
    clearActiveCardIfCurrent(teardown);
  };
  const currentDraft = (): QuestionDraft => {
    const draft: QuestionDraft = {
      freeText: new Map(freeText),
      selections: new Map(
        Array.from(selections.entries()).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])
      ),
      activeTab: state.activeTab,
      additionalMessage: state.additionalMessage,
      attachments: [...auqAttachments.attachments],
      notes: new Map(Array.from(notes, ([qi, m]) => [qi, new Map(m)])),
    };
    // A rebuilt card seeded from this draft keeps waiting on the same uploads.
    draftUploads.set(draft, auqAttachments.pendingUploads());
    return draft;
  };
  // A card that mounted on this device's copy while the daemon's is still on its way
  // (lateDraft) holds nothing of its own until its answers differ from what it mounted
  // with: saved or pushed as it is, that copy would count as newest and overwrite the
  // daemon's. Paging between questions is not an answer.
  let awaitingEdit = Boolean(opts.lateDraft);
  let mountedWith: string | null = null;
  const isDraftUntouched = (): boolean => {
    if (!awaitingEdit) return false;
    const now = JSON.stringify({ ...(serializeQuestionDraft(currentDraft()) as object), activeTab: 0 });
    mountedWith ??= now;
    awaitingEdit = now === mountedWith;
    return awaitingEdit;
  };
  if (opts.id) {
    setActiveCard({
      id: opts.id,
      questions: questions.map((q) => q.question),
      sessionId: opts.sessionId,
      displayId: opts.displayId ?? opts.sessionId,
      teardown,
      getDraft: currentDraft,
      isDraftUntouched,
      expand: () => renderer.expand(),
      isMinimized: () => renderer.isMinimized(),
      refreshAskers: () => renderer.refreshAskers(),
    });
  }

  // Per-question answer, normalized: multiSelect -> string[] (possibly empty,
  // always present), single-select/free-text -> string, string[] (pick +
  // typed combined), or null if unanswered. See computeAnswer for the rule.
  const answerFor = (qi: number): string | string[] | null =>
    computeAnswer(questions[qi], freeText.get(qi) ?? "", selections.get(qi), notes.get(qi));

  let awaitingUploads = false;
  const submit = () => {
    // A pasted image still uploading has no path yet and would be dropped
    // from the answer, so hold the submit until it lands. The card stays up
    // meanwhile with the chip's spinner showing why.
    if (auqAttachments.isUploading()) {
      if (awaitingUploads) return;
      awaitingUploads = true;
      void auqAttachments.whenUploaded().then(() => {
        awaitingUploads = false;
        // Answered or expired elsewhere while waiting: nothing left to submit.
        if (!tornDown) submit();
      });
      return;
    }
    const answers: Answers = {};
    questions.forEach((q, i) => {
      const a = answerFor(i);
      if (q.multiSelect) {
        answers[q.question] = a as string[];
      } else {
        answers[q.question] = a ?? NO_ANSWER_TEXT;
      }
    });
    const extras = { additionalMessage: state.additionalMessage.trim(), attachments: [...auqAttachments.attachments] };
    teardown();
    void opts.onSubmit(answers, extras);
  };

  const cancel = () => {
    teardown();
    void opts.onCancel();
  };

  // Escape must never skip the question: a skipped card sends NO answer at
  // all (onCancel), and Escape is reflexive enough to spend a whole prompt on
  // by accident. First press only drops focus out of a text field, and with
  // nothing focused it does nothing. The footer's "Skip" button stays the one
  // explicit route to answering nothing.
  //
  // A lightbox on top of this card has no overlay registration of its own, so
  // it still gets checked first and consumes the press outright.
  const handleEscape = () => {
    if (document.querySelector(`.${LIGHTBOX_OVERLAY_CLASS}`)) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && isTextEntryElement(focused)) focused.blur();
  };

  backDisposer = registerOverlayBack(() => {
    // A lightbox above the card owns the press even when it skipped its own
    // registration; consume it so the fall-through below can't step the
    // view-navigation stack behind the open image.
    if (document.querySelector(`.${LIGHTBOX_OVERLAY_CLASS}`)) return true;
    // Back must never skip the question: a skipped card sends NO answer, and
    // Android's back is far too easy to hit by accident to spend a prompt on.
    // It collapses the card to its bar instead, back to the chat with the
    // question still waiting. Once collapsed it falls through (false) to
    // main.ts's mobile-pane handler, which returns to the session list. The
    // keyboard needs no press of its own here: the IME eats the one that
    // hides it, and handleBack blurs any lingering focus.
    return renderer.minimize();
  });

  const answeredAt = (qi: number): boolean =>
    isQuestionAnswered(questions[qi], freeText.get(qi) ?? "", selections.get(qi));

  // Bare labels: review lists each option's note on its own line instead.
  const answerPreview = (qi: number): string => {
    const a = computeAnswer(questions[qi], freeText.get(qi) ?? "", selections.get(qi));
    if (Array.isArray(a)) return a.length ? a.join(", ") : "Not answered";
    return typeof a === "string" && a ? a : "Not answered";
  };

  const renderer = createQuestionCardRenderer({
    host,
    opts,
    questions,
    hasSummary,
    totalPanels,
    noneLabel: NONE_LABEL,
    selections,
    freeText,
    notes,
    state,
    auqAttachments,
    answerFields,
    messagesEl,
    answeredAt,
    answerPreview,
    submit,
    cancel,
    notifyDraftChange: () => { if (!isDraftUntouched()) opts.onDraftChange?.(currentDraft()); },
    onMinimizedChange: announceActiveCard,
  });

  // Ctrl/Cmd+Enter never skips review: it submits only from the review panel,
  // or when there is no review panel at all (single bare question).
  // The footer button may send an empty card, as a deliberate click; a key never does.
  const submitIfAnswered = () => {
    // Judged once uploads settle: a rejected one drops its chip and can leave nothing to send.
    if (auqAttachments.isUploading()) {
      void auqAttachments.whenUploaded().then(() => { if (!tornDown) submitIfAnswered(); });
      return;
    }
    const empty = !questions.some((_, i) => answeredAt(i)) && !state.additionalMessage.trim()
      && !auqAttachments.attachments.length;
    if (!empty) submit();
  };
  const triggerPrimaryShortcut = () => {
    // From the reply slide it only turns the page: nothing there to send.
    if (state.activeTab === REPLY_TAB) { renderer.advance(); return; }
    if (!hasSummary || state.activeTab === questions.length) { submitIfAnswered(); return; }
    if (!answeredAt(state.activeTab)) return;
    const next = questions.findIndex((_, i) => !answeredAt(i));
    renderer.goToTab(next >= 0 ? next : questions.length);
  };

  renderer.render();
  // Pins what the card mounted with, so the first edit is never taken for the baseline.
  isDraftUntouched();
  disposeViewportWatch = onMobileViewportChange(() => renderer.onViewportCrossing());
  confirmQuestionRendered(opts.id, opts.sessionId);
  // After the first render, which gave the card the keyboard: the open is a
  // background one and sessions.ts hands focus back if the panel took it.
  // A card held back while Joe types opens its page when the card itself opens.
  const { id } = opts;
  if (id && !opts.startMinimized) {
    withOpenableSlug(opts.sessionId, opts.questions[0]?.preview_slug, opts.previewSlug, (slug) => { autoOpenRelatedPreview(id, slug, opts.displayId ?? opts.sessionId); });
  }
}
