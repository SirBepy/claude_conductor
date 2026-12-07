// The AUQ card's answer box (the footer's bottom row, on every step): fills and wires the
// shared message box for the active tab. Split out of question-ui-render.ts.

import { extraMessageZoneHtml, nextArrowDisabled, ownZoneHtml } from "./question-ui-templates";
import type { QuestionRenderState } from "./question-ui-templates";
import type { AuqAttachmentsController } from "./attachments";
import type { AuqAnswerFields } from "./answer-field";
import type { Question, QuestionUIOpts } from "./types";
import type { ComposerFieldWiring } from "../../../shared/chat/composer-field";
import { isMobileViewport } from "../../../shared/mobile-viewport";

export interface AnswerBarDeps {
  host: HTMLElement;
  opts: QuestionUIOpts;
  questions: Question[];
  hasSummary: boolean;
  totalPanels: number;
  freeText: Map<number, string>;
  state: QuestionRenderState;
  auqAttachments: AuqAttachmentsController;
  answerFields: AuqAnswerFields;
  answeredAt: (qi: number) => boolean;
  notifyDraftChange: () => void;
  syncMessagesPadding: () => void;
  showPasteHint: (bar: HTMLElement, message: string) => void;
  updatePrimaryButton: () => void;
  /** The strips are rebuilt with the bar, so every rebuild repaints them. */
  paintAttachmentStrips: () => void;
  /** The bar the box goes in: the fullscreen preview's while that is up. */
  answerBar: () => HTMLElement | null;
  previewSlot: () => HTMLElement | null;
  onTyped: () => void;
}

// Fills + wires the answer box for the active tab: one box swapped on every tab change instead
// of one per panel, and one for the card and its fullscreen preview together. Called by both
// render() and the no-rebuild stepTab() path.
export function createAnswerBarSync(deps: AnswerBarDeps): () => void {
  const {
    host, opts, questions, hasSummary, totalPanels, freeText, state, auqAttachments,
    answerFields, answeredAt, notifyDraftChange, syncMessagesPadding, showPasteHint,
    updatePrimaryButton, paintAttachmentStrips, answerBar, previewSlot, onTyped,
  } = deps;

  const primary = (): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>('.prompt-card__footer [data-act="primary"]');

  // Looked up when the message arrives: an attach can rebuild the card while it runs.
  const hint = (message: string | null): void => {
    const bar = answerBar();
    if (message && bar) showPasteHint(bar, message);
  };

  const pasteInto = (e: ClipboardEvent): void => {
    void auqAttachments.handleAttachmentPaste(e).then(hint);
  };

  const attachFiles = async (files: File[]): Promise<void> => {
    for (const file of files) {
      const message = await auqAttachments.attachBlob(file, file.name);
      if (message) return hint(message);
    }
  };

  return function syncAnswerBar(): void {
    const bar = answerBar();
    if (!bar) return;
    const slot = previewSlot();
    // A box that moves on by its own Send keeps the keyboard in the preview, where
    // a second Enter on nothing focused would pick the shown option. Not on a
    // phone, where focusing raises the keyboard over the picture.
    const keepFocus = Boolean(slot?.contains(document.activeElement)) && !isMobileViewport();
    // The old box's popup and listeners go before its DOM node is replaced below.
    answerFields.destroyAll();
    if (slot) {
      const cardBar = host.querySelector<HTMLElement>(".prompt-card__answer-bar");
      if (cardBar) cardBar.innerHTML = "";
    }
    const isSummary = hasSummary && state.activeTab === questions.length;
    // The phone's fullscreen question page (permission-modal-shell.css's
    // :has(.prompt-pager) scope, never the --viewport fallback host) and the
    // fullscreen preview both dock the box edge to edge.
    const page = isMobileViewport() && (Boolean(slot) || !host.classList.contains("prompt-card-host--viewport"));
    // Every step has the same box on the bottom, review included, and its Send is Next / Submit
    // (Joe, 2026-12-03), so the footer button is hidden while the box is up. A daemon card has
    // no model to read a typed answer, and a card without extras cannot deliver review's
    // message: both keep the footer button instead.
    // The reply slide is read, not answered: it keeps the footer's Next.
    const hasField = !opts.daemonCard && state.activeTab >= 0 && (!isSummary || !!opts.supportsExtras);
    const panel = opts.supportsExtras ? state.activeTab : null;
    bar.innerHTML = !hasField
      ? ""
      : isSummary
        ? extraMessageZoneHtml(state.additionalMessage, panel, page)
        : ownZoneHtml(state.activeTab, freeText, panel, page);

    const row = bar.querySelector<HTMLElement>(".composer-field");
    const el = row?.querySelector<HTMLTextAreaElement>("textarea");
    if (!row || !el) return;
    const qi = state.activeTab;
    let field: ComposerFieldWiring | null = null;
    // Send mirrors the footer button's label and disabled state, so it never looks live while
    // the click would do nothing.
    const syncSend = (): void => {
      const label = primary()?.textContent?.trim();
      if (label && field?.sendBtn) {
        field.sendBtn.title = label;
        field.sendBtn.setAttribute("aria-label", label);
      }
      field?.sync();
    };
    const onInput = (): void => {
      if (isSummary) {
        state.additionalMessage = el.value;
      } else {
        freeText.set(qi, el.value);
        host.querySelector<HTMLElement>(`.prompt-dot[data-dot="${qi}"]`)
          ?.classList.toggle("is-answered", answeredAt(qi));
        if (hasSummary) {
          const allAnsweredNow = questions.every((_, i) => answeredAt(i));
          host.querySelector<HTMLElement>(`.prompt-dot[data-dot="${questions.length}"]`)
            ?.classList.toggle("is-answered", allAnsweredNow);
        }
        const nextArrow = host.querySelector<HTMLButtonElement>('.prompt-pager [data-nav="1"]');
        if (nextArrow) nextArrow.disabled = nextArrowDisabled(state.activeTab, totalPanels, questions, answeredAt);
        updatePrimaryButton();
        syncSend();
        onTyped();
      }
      syncMessagesPadding();
      notifyDraftChange();
    };
    field = answerFields.attach(row, {
      external: opts.supportsExtras
        ? { paste: pasteInto, addFiles: (files) => void attachFiles(files) }
        : undefined,
      isReady: () => primary()?.disabled === false,
      onSubmit: () => primary()?.click(),
      // Enter is the footer button's keyboard twin, but waits for typed text, so a stray Enter
      // in an empty box never advances.
      onEnterKey: () => {
        const p = primary();
        if (p && !p.disabled && el.value.trim() !== "") p.click();
      },
      // question-ui.ts's document keydown owns Ctrl/Cmd+Enter (primary, or submit from
      // review). Without this the core would also route it to Enter and fire twice.
      onCtrlEnter: () => {},
      // The card's document-level Escape handler must not also see an Escape that only
      // closed the "/" popup.
      stopPropagationOnPopupConsume: true,
      onInput,
    });
    // A card that takes no attachments still says so when a file is pasted.
    if (!opts.supportsExtras) el.addEventListener("paste", pasteInto);
    paintAttachmentStrips();
    syncSend();
    // A fresh textarea holding saved text puts its caret at 0.
    if (keepFocus) {
      el.focus();
      el.selectionStart = el.selectionEnd = el.value.length;
    }
  };
}
