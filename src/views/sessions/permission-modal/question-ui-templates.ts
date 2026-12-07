import { factsHtml } from "../../../shared/chat/chat-subchat-card";
// Pure HTML builders for the AUQ question card, split out of
// question-ui-render.ts (ai_todo 600) so the stateful half stays under the
// project's ~300-line file-size guidance. No DOM reads/writes, no closures -
// every input the old closures read is now an explicit param.

import { escapeHtml } from "../../../shared/escape-html";
import { privateAskEnabled } from "../private-ask";
import { renderMarkdown } from "../../../shared/chat/chat-transforms";
import { composerFieldHtml } from "../../../shared/chat/composer-field";
import { splitAsk } from "./question-state";
import { previewLayout, previewedOptions, questionPictureHtml, replyAsQuestion, stageHtml, tilePictureHtml, type PictureOwner } from "./option-previews";
import type { PreviewLayout } from "./option-previews";
import { BADGE_META, DOMAIN_META } from "./types";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import type { AuqAttachmentsController } from "./attachments";
import type { AskerChip, AskerFace, AuqAttachment, CardReply, OptionBadge, Question, QuestionDomain, QuestionUIOpts, Selection } from "./types";
import { chatKindGlyphHtml } from "../chat-kind-glyph";
import { headlineOf } from "../../../shared/chat/chat-message-kinds";

/** Fields the renderer mutates that question-ui.ts also reads/writes
 *  directly (initial clamp, teardown, draft snapshots). One shared box. */
export interface QuestionRenderState {
  activeTab: number;
  /** -1 when the card has a reply slide in front of question 1, else 0. */
  firstTab: number;
  additionalMessage: string;
  /** The ticked option whose note box is open, if any. View state only, never
   *  part of the draft: a reload shows the saved note, not an open box. */
  editingNote: { qi: number; label: string } | null;
  resizeObs: ResizeObserver | null;
  panelResizeObs: ResizeObserver | null;
}

export function domainVar(domain?: QuestionDomain): string {
  return domain ? `var(--color-domain-${domain})` : "var(--color-primary)";
}

export function domainChipHtml(domain?: QuestionDomain): string {
  if (!domain) return "";
  const meta = DOMAIN_META[domain];
  return `<span class="prompt-domain"><i class="${meta.icon}"></i>${meta.label}</span>`;
}

export function badgesHtml(badges?: OptionBadge[]): string {
  if (!badges?.length) return "";
  const chips = badges.map((b) => {
    const m = BADGE_META[b];
    return `<span class="prompt-badge prompt-badge--${m.cls}"><i class="${m.icon}"></i>${m.label}</span>`;
  }).join("");
  return `<span class="prompt-badges">${chips}</span>`;
}

// Zones 1+2: splitAsk() already separates the leading context from the
// final ask - zone 1 (dimmed context) is omitted entirely when there's no
// separate ask to highlight. The chip sits on the context row's right when
// there is context, else on the ask band's right, so a terse one-sentence
// question still shows it. The band's Ask button is the phone page's
// copy of the header one (permission-modal-shell.css shows one or the other).
export function questionZonesHtml(q: Question): string {
  const { context, ask } = splitAsk(q.question);
  // The chip always sits at the same spot: the right of the first row's head.
  // Without context that row is a chip-only strip with the same padding and
  // head height as the context row's, so the chip does not move between the two.
  const ctxZone = context
    ? `<div class="prompt-zone prompt-zone--ctx">
        <span class="prompt-ctx__rail"><i class="ph ph-info"></i></span>
        <span class="prompt-ctx__body">
          <span class="prompt-ctx__head">
            <span class="prompt-ctx__label">Context</span>${domainChipHtml(q.domain)}
          </span>
          <div class="prompt-ctx__text prompt-q__context">${renderMarkdown(context)}</div>
        </span>
      </div>`
    : q.domain
      ? `<div class="prompt-zone prompt-zone--ctx prompt-zone--chip-only">
        <span class="prompt-ctx__body">
          <span class="prompt-ctx__head">${domainChipHtml(q.domain)}</span>
        </span>
      </div>`
      : "";
  // Ask opens a private ask thread, which is switched off (private-ask.ts).
  const askBtn = privateAskEnabled()
    ? `<button type="button" class="icon-btn-sq prompt-icon-btn prompt-ask__btn" data-act="ask-inline" title="Ask about this question"><i class="ph ph-chat-teardrop-dots"></i></button>`
    : "";
  return `
    ${ctxZone}
    <div class="prompt-zone prompt-zone--ask">
      <div class="prompt-ask__text prompt-q__text">${renderMarkdown(ask)}</div>
      ${askBtn}
    </div>
  `;
}

export function optsRowsHtml(
  q: Question,
  qi: number,
  selections: Map<number, Selection>,
  noneLabel: string,
  layout: PreviewLayout | null = null,
  owner: PictureOwner = {},
  notes?: Map<string, string>,
  editingLabel?: string | null,
): string {
  // An ordered question numbers its picks by tap order (the Set's insertion
  // order), so the rank of a ticked row is its position in that Set.
  const picked = q.ordered ? Array.from((selections.get(qi) as Set<string> | undefined) ?? []) : [];
  return (q.options ?? []).map((opt) => {
    const rank = picked.indexOf(opt.label) + 1;
    const selected = q.multiSelect
      ? (selections.get(qi) as Set<string> | undefined)?.has(opt.label) ?? false
      : selections.get(qi) === opt.label;
    const inputType = q.multiSelect ? "checkbox" : "radio";
    const desc = opt.description
      ? `<div class="prompt-opt__desc">${renderMarkdown(opt.description)}</div>`
      : "";
    const isNone = q.multiSelect && opt.label === noneLabel;
    // Notes are for ticked options only (Joe, 2026-10-26: a note on an option
    // you didn't pick has no use), and never on "None of the above".
    const notable = selected && !isNone && layout !== "tiles" && !q.ordered;
    const note = notable ? (notes?.get(opt.label) ?? "") : "";
    const editing = notable && editingLabel === opt.label;
    return `
      <label class="prompt-opt${selected ? " is-selected" : ""}${isNone ? " prompt-opt--none" : ""}${q.ordered ? " prompt-opt--ordered" : ""}">
        ${layout === "tiles" ? tilePictureHtml(opt, owner) : ""}
        <input type="${inputType}" name="q-${qi}" data-label="${escapeHtml(opt.label)}" ${selected ? "checked" : ""} />
        ${q.ordered ? `<span class="prompt-opt__rank${rank ? " is-placed" : ""}" aria-label="${rank ? `Number ${rank} in the order` : "Not in the order"}">${rank || ""}</span>` : ""}
        <span class="prompt-opt__body">
          <span class="prompt-opt__top"><span class="prompt-opt__label">${escapeHtml(opt.label)}</span>${badgesHtml(opt.badges)}</span>
          ${desc}
          ${editing ? `<textarea class="prompt-opt__note-input" rows="2" placeholder="Note on this option..." data-note-for="${escapeHtml(opt.label)}">${escapeHtml(note)}</textarea>` : ""}
          ${!editing && note.trim() ? `<span class="prompt-opt__note">${escapeHtml(note.trim())}</span>` : ""}
        </span>
        ${notable ? `<button type="button" class="icon-btn-sq prompt-icon-btn prompt-opt__pencil${editing || note.trim() ? " is-on" : ""}" data-note-toggle="${escapeHtml(opt.label)}" title="${note.trim() ? "Edit note" : "Add a note"}"><i class="${note.trim() || editing ? "ph-fill" : "ph"} ph-pencil-simple"></i></button>` : ""}
      </label>
    `;
  }).join("");
}

// The answer box is the shared message box (composer-field.ts), the same on every step, desktop
// and phone alike, and only ever rendered into `.prompt-card__answer-bar` (syncAnswerBar). The
// AUQ hook classes (.prompt-q__other-input/.prompt-extra-input) ride along on the textarea for
// the wiring that looks them up. On the phone's fullscreen page it is docked edge to edge, like
// Preview's. `attachPanel` is the step whose staged attachments the box shows inside it; null
// when the card can't take any.
function answerFieldHtml(
  hookClass: string, placeholder: string, value: string, attachPanel: number | null, page: boolean,
): string {
  return composerFieldHtml({
    rowClass: page ? "composer-field--docked pv-composer" : undefined,
    inputClass: hookClass,
    sendClass: "pv-composer-send prompt-answer-send",
    attachmentsClass: "prompt-attachments",
    attachmentsAttrs: attachPanel === null ? undefined : `data-attach-panel="${attachPanel}"`,
    placeholder,
    value,
  });
}

/** Review's optional message. */
export function extraMessageZoneHtml(additionalMessage: string, attachPanel: number | null, page = false): string {
  return answerFieldHtml("prompt-extra-input", "Anything else to add...", additionalMessage, attachPanel, page);
}

/** A question's own typed answer. */
export function ownZoneHtml(qi: number, freeText: Map<number, string>, attachPanel: number | null, page = false): string {
  return answerFieldHtml("prompt-q__other-input", "Type your own answer...", freeText.get(qi) ?? "", attachPanel, page);
}

/** The tab index of the reply slide: in front of question 1, so question indices,
 *  drafts and attachments mean the same with or without it. */
export const REPLY_TAB = -1;

export function replyPanelHtml(reply: CardReply, activeTab: number, owner: PictureOwner): string {
  return `
    <section class="prompt-panel prompt-panel--reply${activeTab === REPLY_TAB ? " is-active" : ""}" data-panel="${REPLY_TAB}" style="--dom:var(--color-primary)">
      ${questionPictureHtml(replyAsQuestion(reply)!, REPLY_TAB, owner)}
      <div class="prompt-reply">${renderMarkdown(reply.text)}</div>
    </section>
  `;
}

// Every panel renders its real content always (never virtualized) - the
// horizontal track must show real questions on a drag/swipe, not blanks.
// `.is-active` marks the current one for tests and active-only logic.
export function panelHtml(
  q: Question,
  qi: number,
  activeTab: number,
  selections: Map<number, Selection>,
  noneLabel: string,
  opts: QuestionUIOpts,
  notes?: Map<string, string>,
  editingLabel?: string | null,
): string {
  const isActive = qi === activeTab;
  const layout = previewLayout(q);
  // --tile-cols: one column per previewed option, so 2 tiles fill the width
  // instead of leaving a third column empty.
  const optsStyle = layout === "tiles" ? ` style="--tile-cols:${previewedOptions(q).length}"` : "";
  const owner = { sessionId: opts.sessionId, promptId: opts.id };
  const pickSect = q.options?.length
    ? `<div class="prompt-sect"><i class="ph ph-list-checks"></i><span class="prompt-sect__label">${q.ordered ? "Tap in order, leave out what doesn't belong" : q.multiSelect ? "Select all that apply" : "Pick one"}</span><span class="prompt-sect__rule"></span></div>
       ${layout === "stage" ? stageHtml(q, qi, owner) : ""}
       <div class="prompt-q__opts"${optsStyle}>${optsRowsHtml(q, qi, selections, noneLabel, layout, owner, notes, editingLabel)}</div>`
    : "";
  return `
    <section class="prompt-panel${isActive ? " is-active" : ""}${layout ? ` prompt-panel--preview-${layout}` : ""}" data-panel="${qi}" style="--dom:${domainVar(q.domain)}">
      ${questionPictureHtml(q, qi, owner)}
      ${qi === 0 && opts.finalStamp ? `<div class="prompt-stamp-facts">${factsHtml(opts.finalStamp.facts)}</div>` : ""}
      ${questionZonesHtml(q)}
      ${pickSect}
    </section>
  `;
}

// Review-step stand-in for a question's own thumbnail strip: the recap lists
// answers, so an attached image gets one muted chip rather than a 80px thumb.
function attachChipHtml(staged: AuqAttachment[]): string {
  if (!staged.length) return "";
  const allImages = staged.every((a) => a.mime.startsWith("image/"));
  const icon = allImages ? "ph-image" : "ph-paperclip";
  const noun = staged.length === 1 ? (allImages ? "image" : "file") : (allImages ? "images" : "files");
  return `<span class="prompt-summary-row__attach" title="${staged.length} ${noun} attached"><i class="ph ${icon}"></i>${staged.length}</span>`;
}

export function summaryPanelHtml(
  questions: Question[],
  activeTab: number,
  answeredAt: (qi: number) => boolean,
  answerPreview: (qi: number) => string,
  auqAttachments: AuqAttachmentsController,
  notesFor: (qi: number) => [string, string][] = () => [],
): string {
  const isActive = activeTab === questions.length;
  const rows = questions.map((sq, qi) => {
    const label = sq.header?.trim() || `Question ${qi + 1}`;
    const answered = answeredAt(qi);
    const noteLines = notesFor(qi)
      .map(([opt, text]) => `<span class="prompt-summary-row__note"><b>${escapeHtml(opt)}:</b> ${escapeHtml(text)}</span>`)
      .join("");
    return `
      <button type="button" class="prompt-summary-row${answered ? "" : " is-unanswered"}" data-summary-tab="${qi}">
        <span class="prompt-summary-row__main">
          <span class="prompt-summary-row__label">${escapeHtml(label)}</span>
          <span class="prompt-summary-row__answer">${escapeHtml(answerPreview(qi))}</span>
          ${noteLines}
        </span>
        ${attachChipHtml(auqAttachments.attachmentsForPanel(qi))}
        <i class="ph ph-pencil-simple"></i>
      </button>
    `;
  }).join("");

  return `
    <section class="prompt-panel${isActive ? " is-active" : ""}" data-panel="${questions.length}" style="--dom:var(--color-primary)">
      <div class="prompt-summary" role="tabpanel">
        <div class="prompt-summary__intro">Review your answers before sending:</div>
        ${rows}
      </div>
    </section>
  `;
}

// One definition of "can advance", shared by pagerHtml() and question-ui-render.ts's
// own in-place patch paths (free-text keystroke, step-only nav).
export function nextArrowDisabled(
  activeTab: number,
  totalPanels: number,
  questions: Question[],
  answeredAt: (qi: number) => boolean,
): boolean {
  // The reply slide asks nothing, so nothing holds it back.
  return activeTab >= totalPanels - 1 || (activeTab >= 0 && activeTab < questions.length && !answeredAt(activeTab));
}

export function pagerHtml(
  totalPanels: number,
  hasSummary: boolean,
  questions: Question[],
  answeredAt: (qi: number) => boolean,
  activeTab: number,
  firstTab = 0,
): string {
  // A single panel has nothing to page between, so a dot here would just be
  // a ring glyph with no meaning (there's no sibling panel to contrast
  // against) - keep the (invisible, zero-size) .prompt-pager wrapper itself,
  // since the phone's fullscreen-page CSS (permission-modal-shell.css,
  // sessions-mobile.css) keys off its presence to tell a question card apart
  // from a permission card.
  if (totalPanels - firstTab < 2) return `<span class="prompt-pager"></span>`;
  // Its own glyph rather than a dot: there is nothing to answer there.
  const replyDot = firstTab === REPLY_TAB
    ? `<button type="button" class="prompt-dot prompt-dot--reply${activeTab === REPLY_TAB ? " is-current" : ""}" data-dot="${REPLY_TAB}" aria-label="Reply"><i class="ph ph-chat-text" aria-hidden="true"></i></button>`
    : "";
  const dots = Array.from({ length: totalPanels }, (_, i) => {
    const isSummaryDot = hasSummary && i === questions.length;
    const answered = isSummaryDot ? questions.every((_, qi) => answeredAt(qi)) : answeredAt(i);
    const label = isSummaryDot ? "Review" : `Question ${i + 1}`;
    return `<button type="button" class="prompt-dot${answered ? " is-answered" : ""}${i === activeTab ? " is-current" : ""}"
      data-dot="${i}" aria-label="${label}, ${answered ? "answered" : "unanswered"}"></button>`;
  }).join("");
  const dotsHtml = `<span class="prompt-dots">${replyDot}${dots}</span>`;

  const nextDisabled = nextArrowDisabled(activeTab, totalPanels, questions, answeredAt);
  return `<span class="prompt-pager">
    <button type="button" class="icon-btn-sq prompt-icon-btn" data-nav="-1" ${activeTab === firstTab ? "disabled" : ""}><i class="ph ph-caret-left"></i></button>
    ${dotsHtml}
    <button type="button" class="icon-btn-sq prompt-icon-btn" data-nav="1" ${nextDisabled ? "disabled" : ""}><i class="ph ph-caret-right"></i></button>
  </span>`;
}

/** The picker across chats that have a question open in this window: one chip per
 *  asker with its question count, the active one marked. Empty for a lone asker,
 *  because a chat's own card needs no picker. */
export function askersStripHtml(chips: AskerChip[] | null | undefined): string {
  if (!chips || chips.length < 2) return "";
  const items = chips.map((c) => {
    const icon = c.blocking ? "ph-shield-warning" : c.secret ? "ph-lock-key" : c.isMain ? "ph-chat-circle-text" : "ph-tree-structure";
    const what = c.blocking ? "waiting for permission" : c.secret ? "secret request" : `${c.count} ${c.count === 1 ? "question" : "questions"}`;
    // A lone secret request is the lock icon's own message: a "1" beside it says nothing.
    const count = c.secret && c.count === 1 ? "" : `<span class="prompt-asker__count">${c.count}</span>`;
    return `<button type="button" class="prompt-asker${c.active ? " is-active" : ""}" data-asker="${escapeHtml(c.askerId)}"${chatMenuAttr(c.askerId)} aria-pressed="${c.active}" title="${escapeHtml(c.label)}: ${what}"><i class="ph ${icon}"></i><span class="prompt-asker__name">${escapeHtml(c.label)}</span>${count}</button>`;
  }).join("");
  // The outer wrapper is what opens and closes (grid rows 0fr -> 1fr, see
  // permission-modal-askers.css), so the strip appearing mid-card moves the card's
  // edge by an animated step instead of a jump. `.prompt-askers` is the clipped
  // grid item, and the row inside it carries the padding and hairline, which a
  // 0fr row would otherwise keep as a 15px sliver.
  return `<div class="prompt-askers-wrap"><div class="prompt-askers" role="group" aria-label="Chats with a question or a secret request"><div class="prompt-askers__row">${items}</div></div></div>`;
}

/** The header chip naming who asked: the chat's name, led by its type icon for a sub.
 *  Its state, model and effort are on the chat card that hovering the name opens (from-hover.ts).
 *  No native `title`, which would pop up over that card. */
export function fromChipHtml(from: AskerFace | undefined): string {
  if (!from?.name) return "";
  const kind = from.main ? "main" : "sub";
  const icon = from.main ? "" : chatKindGlyphHtml(from.id, from.name, true);
  return `<span class="prompt-from prompt-from--${kind}"${chatMenuAttr(from.id)}>${icon}<span class="prompt-from__name">${escapeHtml(from.name)}</span></span>`;
}

/** The header's Open preview button: the page this question is about, one click
 *  from the card. Empty when the daemon named none, so a chat with no preview
 *  draws nothing and keeps its header as it was. The slug rides on the button so
 *  a test (and the click) read what it opens from the DOM. */
export function openPreviewBtnHtml(slug: string | undefined): string {
  if (!slug) return "";
  return `<button type="button" class="icon-btn-sq prompt-icon-btn prompt-preview-btn" data-act="open-preview" data-slug="${escapeHtml(slug)}" title="Open the preview this question is about" aria-label="Open preview"><i class="ph ph-monitor-play"></i><span class="prompt-preview-btn__label">Preview</span></button>`;
}

/** The sub's one-line job, under the header. Nothing when the daemon has none. */
export function fromTaskHtml(task: string | undefined): string {
  const text = task?.trim();
  return text ? `<div class="prompt-from-task" title="${escapeHtml(text)}">${escapeHtml(text)}</div>` : "";
}

export function collapsedHtml(
  hasSummary: boolean,
  activeTab: number,
  questions: Question[],
  totalPanels: number,
  cancelLabel: string,
  reply?: CardReply,
): string {
  const isSummary = hasSummary && activeTab === questions.length;
  const q = isSummary ? undefined : questions[activeTab];
  const dom = domainVar(q?.domain);
  const firstTab = reply ? REPLY_TAB : 0;
  const text = reply && activeTab === REPLY_TAB
    // Markdown marks mean nothing on a one-line bar.
    ? headlineOf(reply.text).replace(/^[#>\-\s]+|[*_`]/g, "")
    : q ? splitAsk(q.question).ask : "Review your answers before sending";
  // Skip lives only here (Joe, 2026-10-26): it throws the whole card away, so
  // it sits where you go to set the card aside, two taps from an accident.
  return `
    <div class="prompt-collapsed" style="--dom:${dom}">
      <span class="prompt-collapsed__dot"></span>
      <span class="prompt-collapsed__q">${escapeHtml(text)}</span>
      <span class="prompt-collapsed__step">${activeTab - firstTab + 1}/${totalPanels - firstTab}</span>
      <button type="button" class="prompt-collapsed__skip" data-act="cancel">${escapeHtml(cancelLabel)}</button>
      <button type="button" class="icon-btn-sq prompt-icon-btn" data-act="restore" title="Restore"><i class="ph ph-caret-up"></i></button>
    </div>
  `;
}
