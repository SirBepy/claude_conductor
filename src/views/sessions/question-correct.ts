// "Correct" on an answered question: the card comes back up filled in as Joe left it, and what he
// submits goes to the chat as a new message. The old answer and the transcript are never rewritten;
// the decisions log closes the entry the correction replaces (`correct_card_answer`).

import { invoke } from "../../shared/ipc";
import { showToast } from "../../shared/toast";
import { isSessionBusyError } from "../../shared/session-busy";
import { isAskQuestionTool } from "../../shared/chat/tool-meta";
import { noteBeside, parseAnswer, type ChatQuestion, type QuestionCardSlide } from "../../shared/chat/dashboard/chat-questions-model";
import { noteCorrection } from "../../shared/chat/dashboard/sent-corrections";
import type { ChatEvent, ContentBlock } from "../../types/ipc.generated";
import { replyLead } from "./chat-dashboard/feed-reply";
import { extractQuestions, formatAnswersAsMessage, renderQuestionUI } from "./permission-modal/question-ui";
import { CORRECTION_ID_PREFIX, NO_ANSWER_TEXT, dismissQuestionCard, dropCorrectionDraft, getActiveSecretId, hasAnyCardUp, keepCorrectionDraft, keptCorrectionDraft, snapshotActiveCardDraftIn } from "./permission-modal/question-state";
import { isForSelectedSession, resolveCwdForSession, savePendingPromptDraft } from "./permission-modal/gating";
import { holdWhileBusy } from "./permission-modal/question-submit";
import { replayPendingPrompt } from "./permission-modal/resurface";
import type { Answers, OptionNotes, Question, QuestionDraft, QuestionUIOpts, Selection } from "./permission-modal/types";

/** The synthetic option the card adds to a multi-select (question-ui.ts). */
const NONE_LABEL = "None of the above";
/** The daemon reads the pairs under this line onto the questions of the chat that gets it
 *  (`CORRECTION_HEAD`, project_dashboard/question_scan.rs). */
const HEAD = "Correction to my earlier answer:";
/** Sent through another chat, a correction is headed in other words, so the daemon does not read it
 *  onto that chat's own questions. */
const FORWARDED_HEAD = "Correction to an answer I gave that chat:";
/** Names the card when a later one asks in the same words (`CORRECTION_CARD`, question_scan.rs). */
const CARD_LINE = "Earlier card: ";
/** Closes the pairs: a held correction joins with whatever else was held into one text
 *  (`CORRECTION_END`, question_scan.rs). */
const END = "End of correction.";

export interface CorrectionTarget {
  /** The chat that asked. */
  askerId: string;
  askerName: string;
  /** The chat whose window the card shows in. */
  windowId: string;
  /** The asker can still be written to; false sends the correction to the window's chat. */
  reachable: boolean;
  cwd: string | null;
}

/** The card as it was asked: the transcript's own tool call, with the descriptions and previews the
 *  listed questions do not carry. A transcript that cannot be read leaves the listed labels. */
async function askedQuestions(t: CorrectionTarget, slide: QuestionCardSlide): Promise<Question[]> {
  try {
    const cwd = resolveCwdForSession(t.askerId) ?? t.cwd;
    const { events } = await invoke<{ events: ChatEvent[] }>("load_dashboard_digest", { sessionId: t.askerId, ...(cwd ? { cwd } : {}) });
    const asked = events.find((e) => e.type === "tool_use" && e.id === slide.cardId && isAskQuestionTool(e.tool_name));
    if (asked?.type === "tool_use") {
      let raw = (asked.input as { questions?: unknown } | null)?.questions;
      if (typeof raw === "string") raw = JSON.parse(raw);
      const full = extractQuestions({ questions: Array.isArray(raw) ? raw : [raw] });
      if (full) return full;
    }
  } catch (e) {
    console.warn("[question-correct] the asked card could not be read:", e);
  }
  return slide.questions.map((q) => {
    const options = q.options ?? [];
    return {
      question: q.question,
      header: q.header ?? undefined,
      multiSelect: parseAnswer(q.answer ?? "", options).picks.length > 1,
      options: options.length > 0 ? options.map((label) => ({ label })) : undefined,
    };
  });
}

/** The card filled in as Joe left it: his picks, the notes beside them and what he typed. */
export function draftFromAnswers(questions: readonly Question[], asked: readonly Pick<ChatQuestion, "question" | "answer">[]): QuestionDraft {
  const freeText = new Map<number, string>();
  const selections = new Map<number, Selection>();
  const notes: OptionNotes = new Map();
  questions.forEach((q, i) => {
    const answer = said(asked.find((a) => a.question === q.question)?.answer);
    if (!answer) return;
    const multi = q.multiSelect === true || q.ordered === true;
    const labels = (q.options ?? []).map((o) => o.label);
    const { picks, own } = parseAnswer(answer, multi ? [...labels, NONE_LABEL] : labels);
    if (multi) selections.set(i, new Set(picks));
    else if (picks[0] !== undefined) selections.set(i, picks[0]);
    if (own) freeText.set(i, own);
    const beside = new Map(picks.flatMap((p) => {
      const note = noteBeside(answer, p);
      return note ? [[p, note] as const] : [];
    }));
    if (beside.size > 0) notes.set(i, beside);
  });
  return { freeText, selections, notes, activeTab: 0, additionalMessage: "", attachments: [] };
}

/** An answer as it is compared: a question left or made empty has none. */
function said(a: string | string[] | null | undefined): string {
  const text = (Array.isArray(a) ? a.join(", ") : a ?? "").trim();
  return text === NO_ANSWER_TEXT ? "" : text;
}

export interface Correction {
  blocks: ContentBlock[];
  /** The questions whose answer changed, as sent. */
  answers: Record<string, string>;
  /** What each of those said before, word for word, "" for nothing: it names the decisions-log
   *  entry to close. */
  previous: Record<string, string>;
}

type Extras = Parameters<QuestionUIOpts["onSubmit"]>[1];

/** What a correction sends, or null when nothing differs and nothing was added. */
export function buildCorrection(
  t: Pick<CorrectionTarget, "reachable" | "askerName">,
  slide: QuestionCardSlide,
  questions: Question[],
  answers: Answers,
  extras: Extras,
): Correction | null {
  const out: Correction = { blocks: [], answers: {}, previous: {} };
  const changed = questions.filter((q) => {
    const before = slide.questions.find((a) => a.question === q.question)?.answer;
    const after = said(answers[q.question]);
    if (after === said(before)) return false;
    out.answers[q.question] = after || NO_ANSWER_TEXT;
    out.previous[q.question] = (before ?? "").trim();
    return true;
  });
  if (changed.length === 0 && !extras.additionalMessage && extras.attachments.length === 0) return null;
  const from = t.reachable ? undefined : t.askerName;
  const parts: string[] = [];
  // Through another chat, or with nothing but words added, the message names what it is about.
  if (from || changed.length === 0) parts.push(replyLead(slide.questions[0]?.question ?? "", from));
  if (extras.additionalMessage) parts.push(extras.additionalMessage);
  if (changed.length > 0) {
    const pairs = formatAnswersAsMessage(changed, out.answers).split("\n").slice(1);
    const card = !from && slide.askedAgain && slide.cardId ? [`${CARD_LINE}${slide.cardId}`] : [];
    parts.push([from ? FORWARDED_HEAD : HEAD, ...card, ...pairs, END].join("\n"));
  }
  out.blocks.push({ type: "text", text: parts.join("\n\n") });
  for (const a of extras.attachments) {
    if (a.path) out.blocks.push({ type: "text", text: `<file:${a.path}::${a.filename}>` });
  }
  return out;
}

/** False when the message did not go out. */
async function send(t: CorrectionTarget, c: Correction): Promise<boolean> {
  const target = t.reachable ? t.askerId : t.windowId;
  try {
    await invoke("send_message", { sessionId: target, cwd: resolveCwdForSession(target) ?? t.cwd ?? ".", blocks: c.blocks });
  } catch (e) {
    if (!(isSessionBusyError(e) && (await holdWhileBusy(target, c.blocks)))) {
      console.warn("[question-correct] send_message failed:", e);
      showToast(`Correction not sent, and kept for the next try: ${e}`);
      return false;
    }
  }
  showToast(t.reachable ? "Correction sent." : `${t.askerName} is gone: the correction went to this chat.`);
  if (Object.keys(c.answers).length === 0) return true;
  try {
    const logged = await invoke<{ elsewhere?: boolean } | null>("correct_card_answer", { sessionId: t.windowId, askerId: t.askerId, answers: c.answers, previous: c.previous });
    if (logged?.elsewhere) showToast(`The decisions log was not updated: ${t.askerName} belongs to another main chat.`);
  } catch (e) {
    console.warn("[question-correct] correct_card_answer failed:", e);
    showToast(`The decisions log still holds the old answer: ${e}`);
  }
  return true;
}

/** Whatever was waiting behind the correction card comes back up. */
function resume(windowId: string): void {
  if (isForSelectedSession(windowId) && !hasAnyCardUp()) replayPendingPrompt(windowId);
}

function showCorrection(t: CorrectionTarget, slide: QuestionCardSlide, questions: Question[]): void {
  const id = `${CORRECTION_ID_PREFIX}${t.askerId}:${slide.key}`;
  renderQuestionUI({
    id,
    sessionId: t.askerId,
    displayId: t.windowId,
    questions,
    initialDraft: keptCorrectionDraft(id) ?? draftFromAnswers(questions, slide.questions),
    onDraftChange: (draft) => keepCorrectionDraft(id, draft),
    cwd: resolveCwdForSession(t.askerId) ?? t.cwd,
    submitLabel: "Send correction",
    submitIcon: "ph-paper-plane-right",
    cancelLabel: "Cancel",
    supportsExtras: true,
    onSubmit: async (answers, extras) => {
      const correction = buildCorrection(t, slide, questions, answers, extras);
      if (!correction) {
        dropCorrectionDraft(id);
        resume(t.windowId);
        showToast("Nothing changed, so nothing was sent.");
        return;
      }
      // Held until the message is through, so a send that fails loses nothing. The kept draft is
      // the card as typed; a pasted file can land after its last change, so `extras` goes over it.
      keepCorrectionDraft(id, { ...(keptCorrectionDraft(id) ?? draftFromAnswers(questions, slide.questions)), ...extras });
      if (await send(t, correction)) {
        dropCorrectionDraft(id);
        noteCorrection(t.askerId, slide.key, correction.answers);
        resume(t.windowId);
      } else if (isForSelectedSession(t.windowId) && !hasAnyCardUp()) showCorrection(t, slide, questions);
    },
    onCancel: () => {
      dropCorrectionDraft(id);
      resume(t.windowId);
    },
  });
}

export async function openCorrectionCard(t: CorrectionTarget, slide: QuestionCardSlide): Promise<void> {
  const questions = await askedQuestions(t, slide);
  // Switched chats during the read: the card would land on the wrong window.
  if (!isForSelectedSession(t.windowId)) return;
  // A secret card holds a half-typed value that no draft keeps.
  if (getActiveSecretId()) {
    showToast("Answer the secret request first.");
    return;
  }
  // A card already up keeps its half-typed answers in its parked slot (a correction under its own id).
  const up = snapshotActiveCardDraftIn(t.windowId);
  if (up) savePendingPromptDraft(up.askerId, up.draft);
  dismissQuestionCard();
  showCorrection(t, slide, questions);
}
