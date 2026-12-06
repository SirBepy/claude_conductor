// Non-rendering concerns split out of question-ui.ts (ai_todo 262): payload
// normalization, the module-level "active card" draft registry, and the pure
// answer-completeness check. question-ui.ts re-exports these so existing
// importers (permission-card.ts, permission-modal/index.ts, gating.ts,
// active-session.ts) keep working unchanged.

import { renderMarkdown } from "../../../shared/chat/chat-transforms";
import { BADGES, DOMAINS } from "./types";
import type { Answers, OptionBadge, Question, QuestionDomain, QuestionDraft, Selection } from "./types";

/**
 * Pure "is this question answered" check, shared between the floating card's
 * own gating (via a per-index wrapper in question-ui.ts) and external callers
 * - e.g. the chat-transcript live-progress sync - that only have a raw
 * QuestionDraft, not question-ui.ts's closures.
 */
export function isQuestionAnswered(q: Question | undefined, freeText: string, selection: Selection | undefined): boolean {
  if (freeText.trim()) return true;
  // An options-less question is free-text-only, not exempt from answering -
  // it just has no selection to fall back on if nothing was typed.
  if (!q?.options?.length) return false;
  if (isMultiSelect(q)) return (selection instanceof Set ? selection.size : 0) > 0;
  return typeof selection === "string";
}

/** True when the question's pick is a Set rather than one label: a multi-select,
 *  or an ordered one (whose Set insertion order is the rank). */
export function isMultiSelect(q: Question | undefined): boolean {
  return q?.multiSelect === true || q?.ordered === true;
}

/** True for a preview value worth drawing: a non-blank string. The one test the
 *  payload normaliser, a question's picture and an option's picture all share. */
export function isPreviewHtml(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/** Wire text for a question left unanswered at submit time - keeps the
 *  question visible to Claude (formatAnswersAsMessage/Answers payload)
 *  instead of the key silently vanishing. */
export const NO_ANSWER_TEXT = "(No answer provided)";

/**
 * Pure "what did the user answer" computation, shared between the floating
 * card's answerFor/answerPreview (question-ui.ts) so the combine rule has one
 * implementation. multiSelect always returns an array (checked boxes + typed
 * text appended); single-select returns the typed text ALONE only if nothing
 * was picked, the picked label ALONE only if nothing was typed, or both
 * combined as a 2-item array when the user did both - a bare radio pick no
 * longer gets silently discarded just because they also wrote something.
 */
export function computeAnswer(
  q: Question | undefined,
  freeText: string,
  selection: Selection | undefined,
  notes?: Map<string, string>,
): string | string[] | null {
  const typed = freeText.trim();
  const noted = (label: string): string => withOptionNote(label, notes?.get(label));
  if (q?.ordered) return orderedAnswer(q, selection instanceof Set ? selection : new Set<string>(), typed);
  if (q?.multiSelect) {
    const set = Array.from((selection instanceof Set ? selection : new Set<string>()), noted);
    if (typed) set.push(typed);
    return set;
  }
  if (typeof selection === "string" && typed) return [noted(selection), typed];
  if (typed) return typed;
  if (typeof selection === "string") return noted(selection);
  return null;
}

/** Prefix of the last element of an ordered answer, which names every option
 *  Joe left out of the order. Written once so the card, the transcript and the
 *  tool description say the same word. */
export const UNMARKED_PREFIX = "Unmarked: ";

/** An ordered question's answer, as the strings `Answers` carries: the placed
 *  options as "1. label", "2. label" in the order Joe tapped them, then one
 *  "Unmarked: a, b" element naming the options left out (omitted when nothing
 *  was left out), then any typed text. The asking chat reads it as prose, and
 *  the decisions log joins the array, so no new answer shape is needed. */
function orderedAnswer(q: Question, picked: Set<string>, typed: string): string[] {
  const placed = Array.from(picked);
  const out = placed.map((label, i) => `${i + 1}. ${label}`);
  const left = (q.options ?? []).map((o) => o.label).filter((l) => !picked.has(l));
  // Submit is never blocked, so an empty order still has to say something: it
  // reads "everything unmarked", not a bare empty list.
  if (left.length > 0 && (placed.length > 0 || !typed)) out.push(`${UNMARKED_PREFIX}${left.join(", ")}`);
  if (typed) out.push(typed);
  return out;
}

/** Wire form of a ticked option carrying a note: the note rides inside the
 *  answer string because `Answers` (and the daemon's respond_question) only
 *  carry strings per question, and Claude reads the result as prose anyway. */
export function withOptionNote(label: string, note: string | undefined): string {
  const text = note?.trim();
  return text ? `${label} (note: ${text})` : label;
}

/** Splits a body into context + the final "?"-terminated ask (cut at the
 *  nearest paragraph/sentence break before it), so the card can dim the
 *  former and highlight the latter. No "?", or a negligible context, falls
 *  back to {context: "", ask: whole string} - keeps terse questions as-is. */
export function splitAsk(question: string): { context: string; ask: string } {
  const trimmed = question.trim();
  const lastQ = trimmed.lastIndexOf("?");
  if (lastQ === -1) return { context: "", ask: trimmed };
  const beforeAsk = trimmed.slice(0, lastQ);
  const paraBreak = beforeAsk.lastIndexOf("\n\n");
  const sentenceBreak = beforeAsk.lastIndexOf(". ");
  const cut = Math.max(paraBreak, sentenceBreak);
  const askStart = cut === -1 ? 0 : cut + 2;
  const context = trimmed.slice(0, askStart).trim();
  const ask = trimmed.slice(askStart, lastQ + 1).trim();
  if (!context || ask.length > trimmed.length * 0.85) return { context: "", ask: trimmed };
  return { context, ask };
}

/** Renders a question's body: markdown throughout, plus (when splitAsk finds
 *  a clear final ask) a dimmed context block above a highlighted ask line. */
export function questionTextHtml(question: string): string {
  const { context, ask } = splitAsk(question);
  if (!context) return `<div class="prompt-q__text">${renderMarkdown(question)}</div>`;
  return `
    <div class="prompt-q__context">${renderMarkdown(context)}</div>
    <div class="prompt-q__ask"><i class="ph ph-arrow-bend-down-right"></i>${renderMarkdown(ask)}</div>
  `;
}

/**
 * Format answers as plain text so claude can read them in the permission
 * tool's `deny.message` field. Headless `claude -p` has no native way to
 * receive structured answers from the built-in `AskUserQuestion` tool, but
 * a denied-permission message is surfaced to claude as user feedback.
 */
export function formatAnswersAsMessage(questions: Question[], answers: Answers): string {
  const lines: string[] = ["User answered the question(s):"];
  for (const q of questions) {
    const a = answers[q.question];
    if (a == null) continue;
    const formatted = Array.isArray(a) ? a.join(", ") : a;
    lines.push(`Q: ${q.question}`);
    lines.push(`A: ${formatted}`);
  }
  return lines.join("\n");
}

/** One image repeated on every option adds nothing and costs the card half its
 *  height (Joe, 2026-11-19, a ux card whose body already showed the screenshot).
 *  When every previewed option carries the same picture (two or more of them, or
 *  one that is also the question's own), it is drawn once as the question's
 *  picture and dropped from the options. Options whose pictures differ, or a
 *  question picture that differs from the shared one, are left as asked. */
export function dedupeSharedPreview(q: Question): Question {
  const options = q.options ?? [];
  const pictured = options.filter((o) => isPreviewHtml(o.preview));
  if (pictured.length === 0) return q;
  const shared = pictured[0]!.preview!.trim();
  if (!pictured.every((o) => o.preview!.trim() === shared)) return q;
  const own = isPreviewHtml(q.preview) ? q.preview.trim() : null;
  if (own !== null ? own !== shared : pictured.length < 2) return q;
  return {
    ...q,
    preview: q.preview ?? pictured[0]!.preview,
    options: options.map((o) => (isPreviewHtml(o.preview) ? { ...o, preview: undefined } : o)),
  };
}

/**
 * If `input` looks like an AskUserQuestion payload (`{questions: [...]}` with
 * at least one well-formed question), return the normalized array. Otherwise
 * null. Used to route permission requests for question-shaped tools through
 * the question UI instead of a JSON dump + Allow/Deny.
 */
export function extractQuestions(input: unknown): Question[] | null {
  if (!input || typeof input !== "object") return null;
  const raw = (input as { questions?: unknown }).questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: Question[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const q = item as Record<string, unknown>;
    if (typeof q.question !== "string") return null;
    out.push(dedupeSharedPreview({
      question: q.question,
      header: typeof q.header === "string" ? q.header : undefined,
      domain: DOMAINS.has(q.domain as string) ? (q.domain as QuestionDomain) : undefined,
      multiSelect: q.multiSelect === true,
      ordered: q.ordered === true ? true : undefined,
      preview: isPreviewHtml(q.preview) ? q.preview : undefined,
      options: Array.isArray(q.options)
        ? (q.options as unknown[]).flatMap((o) => {
            if (!o || typeof o !== "object") return [];
            const oo = o as Record<string, unknown>;
            if (typeof oo.label !== "string") return [];
            return [{
              label: oo.label,
              description: typeof oo.description === "string" ? oo.description : undefined,
              badges: Array.isArray(oo.badges)
                ? (oo.badges as unknown[]).filter((b): b is OptionBadge => BADGES.has(b as string))
                : undefined,
              preview: isPreviewHtml(oo.preview) ? oo.preview : undefined,
            }];
          })
        : undefined,
    }));
  }
  return out;
}

// ── Module-level draft registry ─────────────────────────────────────────────
// The currently-shown question card, so a daemon "prompt-resolved" / expiry
// event can dismiss it from outside (e.g. it timed out, or was answered on
// another device). Only one card shows at a time. Owned here; question-ui.ts
// registers/clears it via setActiveCard/clearActiveCardIfCurrent rather than
// touching module state directly.
export interface ActiveQuestionCard {
  id: string;
  /** The question strings it asks, to find its transcript card by what it asks
   *  when the ids differ (a prompt from before they matched). */
  questions?: readonly string[];
  /** The asker, which is also where the answer goes. */
  sessionId?: string;
  /** The chat whose window shows the card: a sub's main chat, else the asker. */
  displayId?: string;
  teardown: () => void;
  getDraft: () => QuestionDraft;
  /** True while the card shows a stand-in for a draft still on its way from the
   *  daemon and nobody has answered in it: there is nothing to keep of it. */
  isDraftUntouched?: () => boolean;
  /** Re-opens the card if it is collapsed to its bar; false when already open. */
  expand: () => boolean;
  /** True while the card is collapsed to its bar. */
  isMinimized?: () => boolean;
  /** Repaints the asker picker in place after another chat's question arrived
   *  or was settled, without rebuilding the card under a typing cursor. */
  refreshAskers?: () => void;
}

let activeCard: ActiveQuestionCard | null = null;

/** Register (or clear, with `null`) the live question card. Called by
 * question-ui.ts's renderQuestionUI once the card's teardown/getDraft
 * closures exist. */
export function setActiveCard(card: ActiveQuestionCard | null): void {
  activeCard = card;
  announceActiveCard();
}

/** Fired on `window` whenever the answer card on screen changes, collapses to
 *  its bar, opens again or goes away, so the chat dashboard can leave the
 *  question it shows out of the Plan card's missed-question lines. */
export const ACTIVE_QUESTION_EVENT = "cc-active-question-changed";

export function announceActiveCard(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(ACTIVE_QUESTION_EVENT));
}

/** The answer card open on screen when it was asked by `sessionId`: its prompt
 *  id and question strings. Null when no card is up, it belongs to another
 *  chat, or it is collapsed to its bar (which does not show the question). */
export function activeCardFor(sessionId: string): { id: string; questions: readonly string[] } | null {
  if (!activeCard || activeCard.sessionId !== sessionId || activeCard.isMinimized?.()) return null;
  return { id: activeCard.id, questions: activeCard.questions ?? [] };
}

/** Clear the registry only if it's still pointing at `teardown` - guards
 * against a stale card's own teardown() (e.g. fired after a newer card
 * already replaced it) wiping out that newer card. */
export function clearActiveCardIfCurrent(teardown: () => void): void {
  if (activeCard?.teardown === teardown) {
    activeCard = null;
    announceActiveCard();
  }
}

// ── Live secret card ────────────────────────────────────────────────────────
// A secret card is one card among the others: it is the window's card on screen
// like a question's, so another asker's prompt arriving behind it parks (and shows
// in the picker) instead of tearing it down with its half-typed value. It stays
// apart from `activeCard` because that registry carries a question's draft and
// answers, none of which a secret has, and the value it does hold must never reach
// a registry (secret-card.ts).
export interface ActiveSecretCard {
  id: string;
  /** The asker, which is also where the answer goes. */
  askerId?: string;
  /** The chat whose window shows the card: a sub's main chat, else the asker. */
  displayId?: string;
  teardown: () => void;
  /** Repaints the picker in place; it never rebuilds the input. */
  refreshAskers: () => void;
  /** Re-opens the card if it is folded to its bar; false when already open. */
  expand: () => boolean;
}

let activeSecret: ActiveSecretCard | null = null;

export function setActiveSecretCard(card: ActiveSecretCard | null): void {
  activeSecret = card;
}

/** Clear the secret registry only if it still points at `teardown`. */
export function clearActiveSecretCardIfCurrent(teardown: () => void): void {
  if (activeSecret?.teardown === teardown) activeSecret = null;
}

/** The prompt id of the secret card on screen, or null. */
export function getActiveSecretId(): string | null {
  return activeSecret?.id ?? null;
}

/** Re-open the secret card if it is folded to its bar. `id` narrows it to one prompt. */
export function expandActiveSecretCard(id?: string): boolean {
  if (!activeSecret || (id !== undefined && activeSecret.id !== id)) return false;
  return activeSecret.expand();
}

/**
 * Dismiss the live question card if it matches `id` (or unconditionally when no
 * id is given). No-op if nothing matches - safe to call for an already-closed
 * or different card. Does NOT fire onCancel (the prompt already resolved).
 */
export function dismissQuestionCard(id?: string): void {
  // A secret card is dismissed the same way: leaving its chat replaces the pane
  // under it, and a registry still pointing at the detached card would make
  // every other chat's live prompt look covered by a card that is not there.
  if (activeSecret && (!id || activeSecret.id === id)) activeSecret.teardown();
  if (!activeCard) return;
  if (id && activeCard.id !== id) return;
  activeCard.teardown();
}

/** True iff `id` is the currently-displayed card. Used by handlePromptResolved
 *  to scope its side effects to the card actually on screen, rather than any
 *  backgrounded/stale prompt that happens to share the resolve event's id. */
export function isActiveCardId(id: string): boolean {
  return activeCard?.id === id;
}

/** Re-open the live card if it is collapsed to its bar. `match` narrows it to
 *  one prompt id or one chat; omit it to expand whatever is up. False when no
 *  card matches or the matching one is already open. */
export function expandActiveCard(match: { id?: string; sessionId?: string } = {}): boolean {
  if (!activeCard) {
    // A secret card folds to its bar the same way.
    const secret = activeSecret;
    if (!secret) return false;
    if (match.id !== undefined && secret.id !== match.id) return false;
    if (match.sessionId !== undefined && secret.askerId !== match.sessionId && secret.displayId !== match.sessionId) return false;
    return secret.expand();
  }
  if (match.id !== undefined && activeCard.id !== match.id) return false;
  if (match.sessionId !== undefined && !cardIsInWindowOf(activeCard, match.sessionId)) return false;
  return activeCard.expand();
}

/** A card belongs to a chat's window when that chat asked it or, for a hidden
 *  sub's card, is the main chat that shows it. */
function cardIsInWindowOf(card: ActiveQuestionCard, sessionId: string): boolean {
  return card.sessionId === sessionId || card.displayId === sessionId;
}

/** True when the live card (open or collapsed) shows in `sessionId`'s window. */
export function hasActiveCardForSession(sessionId: string): boolean {
  if (activeSecret && (activeSecret.askerId === sessionId || activeSecret.displayId === sessionId)) return true;
  return activeCard !== null && cardIsInWindowOf(activeCard, sessionId);
}

/** The session the live card's answer goes to, or null if no card is up. */
export function getActiveCardAsker(): string | null {
  return activeCard?.sessionId ?? activeSecret?.askerId ?? null;
}

/** The id prefix of a card that corrects an answered question (question-correct.ts): Joe's own,
 *  backed by no prompt, so a real card waits behind it even when its own chat sends it. */
export const CORRECTION_ID_PREFIX = "correct:";

export function isCorrectionOnScreen(): boolean {
  return activeCard?.id.startsWith(CORRECTION_ID_PREFIX) === true;
}

/** Corrections written but not sent, by card id. Apart from the prompts' parked slots, which hold
 *  one real prompt each: a correction saved there would replace a half-answered card. */
const correctionDrafts = new Map<string, QuestionDraft>();

export function keepCorrectionDraft(id: string, draft: QuestionDraft): void {
  correctionDrafts.set(id, draft);
}

export function keptCorrectionDraft(id: string): QuestionDraft | undefined {
  return correctionDrafts.get(id);
}

export function dropCorrectionDraft(id: string): void {
  correctionDrafts.delete(id);
}

/** True while any card (a question, or a permission/secret/replay card) is up,
 *  so code that wants to surface the next one never mounts over it. */
export function hasAnyCardUp(): boolean {
  return activeCard !== null || activePermissionCardTeardown !== null;
}

/** Repaint the live card's asker picker, if it has one. */
export function refreshActiveCardAskers(): void {
  activeCard?.refreshAskers?.();
  activeSecret?.refreshAskers();
}

/** The currently-displayed card's prompt id, or null if none. Used by the
 *  regained-visibility reconcile to know which live card to re-check against
 *  the daemon's pending set (see index.ts). */
export function getActiveCardId(): string | null {
  return activeCard?.id ?? null;
}

/** True while card `id` is the live one and collapsed to its bar. */
export function isActiveCardMinimized(id: string): boolean {
  return activeCard?.id === id && activeCard.isMinimized?.() === true;
}

// Which prompt each live-card snapshot came from. The snapshot below is keyed
// by SESSION only, so it also reaches a DIFFERENT question in the same chat.
const snapshotSource = new WeakMap<QuestionDraft, string>();

/**
 * Return a snapshot of the active card's current answer state if it belongs to
 * the given session, without tearing it down. Returns null if no card is up or
 * the card belongs to a different session. `promptId` (todo 731) narrows the
 * match to that exact prompt; omit it for the session-only check.
 */
export function snapshotActiveCardDraft(sessionId: string, promptId?: string): QuestionDraft | null {
  if (!activeCard || activeCard.sessionId !== sessionId) return null;
  if (promptId !== undefined && activeCard.id !== promptId) return null;
  if (activeCard.isDraftUntouched?.()) return null;
  const draft = activeCard.getDraft();
  // Kept under the correction's own id, so no caller parks it as a prompt's draft.
  if (isCorrectionOnScreen()) {
    keepCorrectionDraft(activeCard.id, draft);
    return null;
  }
  snapshotSource.set(draft, activeCard.id);
  return draft;
}

/** The live card showing in `windowId`'s window (its own, or a sub's), with the
 *  asker its draft belongs to. Leaving the chat saves the draft under that
 *  asker's parked slot, not under the main chat's. */
export function snapshotActiveCardDraftIn(windowId: string): { askerId: string; draft: QuestionDraft } | null {
  if (!activeCard?.sessionId || !cardIsInWindowOf(activeCard, windowId)) return null;
  const draft = snapshotActiveCardDraft(activeCard.sessionId);
  return draft ? { askerId: activeCard.sessionId, draft } : null;
}

// ── Permission-card teardown registry ───────────────────────────────────────
// Same leak class as the registry above (todo 680), for the Allow/Deny
// card's document-level Escape listener instead of a question card (todo 731).
let activePermissionCardTeardown: (() => void) | null = null;
/** The live Allow/Deny card's prompt id and its full close (card off screen, Escape
 *  listener off), so a resolve that arrives from elsewhere can take it down. The
 *  teardown above only removes the listener: the card's own buttons do the rest. */
let activePermissionCardCloser: { id: string; close: () => void } | null = null;

export function setActivePermissionCard(teardown: (() => void) | null, closer?: { id: string; close: () => void }): void {
  activePermissionCardTeardown = teardown;
  activePermissionCardCloser = closer ?? null;
}

export function clearActivePermissionCardIfCurrent(teardown: () => void): void {
  if (activePermissionCardTeardown === teardown) {
    activePermissionCardTeardown = null;
    activePermissionCardCloser = null;
  }
}

/** Takes the Allow/Deny card for `id` off screen when it is the one up. True when it was.
 *  A permission card holds no draft, so a prompt answered on another surface (the phone)
 *  has nothing to lose by leaving at once. */
export function dismissPermissionCardById(id: string): boolean {
  const closer = activePermissionCardCloser;
  if (!closer || closer.id !== id) return false;
  closer.close();
  return true;
}

export function dismissPermissionCard(): void {
  activePermissionCardTeardown?.();
}

/** False only for a live-card snapshot belonging to another prompt (todo 718:
 *  a second question inherited the first's answers and its activeTab, opening
 *  on the review panel, which has no options at all). Daemon/localStorage
 *  drafts are prompt-keyed already, so they stay untagged and always pass. */
export function isDraftForPrompt(draft: QuestionDraft | undefined, promptId: string | undefined): boolean {
  if (!draft) return false;
  const source = snapshotSource.get(draft);
  return source === undefined || source === promptId;
}
