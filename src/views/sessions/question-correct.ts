// "Correct" on an answered question: the card comes back up filled in as Joe left it, and what he
// submits goes to the chat as a new message. The old answer and the transcript are never rewritten;
// the decisions log closes the entry the correction replaces (`correct_card_answer`).

import { invoke } from "../../shared/ipc";
import { showToast } from "../../shared/toast";
import { isSessionBusyError } from "../../shared/session-busy";
import { isAskQuestionTool } from "../../shared/chat/tool-meta";
import { noteBeside, parseAnswer, type ChatQuestion, type QuestionCardSlide } from "../../shared/chat/dashboard/chat-questions-model";
import type { ChatEvent, ContentBlock } from "../../types/ipc.generated";
import { replyLead } from "./chat-dashboard/feed-reply";
import { extractQuestions, formatAnswersAsMessage, renderQuestionUI } from "./permission-modal/question-ui";
import { CORRECTION_ID_PREFIX, dismissQuestionCard, hasAnyCardUp, snapshotActiveCardDraftIn } from "./permission-modal/question-state";
import { isForSelectedSession, resolveCwdForSession, savePendingPromptDraft } from "./permission-modal/gating";
import { holdWhileBusy } from "./permission-modal/question-submit";
import { replayPendingPrompt } from "./permission-modal/resurface";
import type { Answers, OptionNotes, Question, QuestionDraft, QuestionUIOpts, Selection } from "./permission-modal/types";

/** The synthetic option the card adds to a multi-select (question-ui.ts). */
const NONE_LABEL = "None of the above";
const HEAD = "Correction to my earlier answer:";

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
export function draftFromAnswers(questions: readonly Question[], asked: readonly ChatQuestion[]): QuestionDraft {
  const freeText = new Map<number, string>();
  const selections = new Map<number, Selection>();
  const notes: OptionNotes = new Map();
  questions.forEach((q, i) => {
    const answer = asked.find((a) => a.question === q.question)?.answer;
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

const joined = (a: string | string[] | undefined): string => (Array.isArray(a) ? a.join(", ") : a ?? "");

/** The message a correction sends, or null when nothing differs from what was answered before. */
export function correctionBlocks(
  t: Pick<CorrectionTarget, "reachable" | "askerName">,
  slide: QuestionCardSlide,
  questions: Question[],
  answers: Answers,
  extras: Parameters<QuestionUIOpts["onSubmit"]>[1],
): ContentBlock[] | null {
  const same = questions.every((q) => joined(answers[q.question]) === (slide.questions.find((a) => a.question === q.question)?.answer ?? ""));
  if (same && !extras.additionalMessage && extras.attachments.length === 0) return null;
  const lead = t.reachable ? "" : `${replyLead(slide.questions[0]?.question ?? "", t.askerName)}\n\n`;
  const lines = formatAnswersAsMessage(questions, answers).split("\n").slice(1);
  const tail = extras.additionalMessage ? `\n\n${extras.additionalMessage}` : "";
  const blocks: ContentBlock[] = [{ type: "text", text: `${lead}${HEAD}\n${lines.join("\n")}${tail}` }];
  for (const a of extras.attachments) {
    if (a.path) blocks.push({ type: "text", text: `<file:${a.path}::${a.filename}>` });
  }
  return blocks;
}

async function send(t: CorrectionTarget, blocks: ContentBlock[], answers: Answers): Promise<void> {
  const target = t.reachable ? t.askerId : t.windowId;
  try {
    await invoke("send_message", { sessionId: target, cwd: resolveCwdForSession(target) ?? t.cwd ?? ".", blocks });
  } catch (e) {
    if (!(isSessionBusyError(e) && (await holdWhileBusy(target, blocks)))) {
      console.warn("[question-correct] send_message failed:", e);
      showToast(`Correction not sent: ${e}`);
      return;
    }
  }
  showToast(t.reachable ? "Correction sent." : `${t.askerName} is gone: the correction went to this chat.`);
  try {
    await invoke("correct_card_answer", { sessionId: t.windowId, askerId: t.askerId, answers });
  } catch (e) {
    console.warn("[question-correct] correct_card_answer failed:", e);
    showToast(`The decisions log still holds the old answer: ${e}`);
  }
}

/** Whatever was waiting behind the correction card comes back up. */
function resume(windowId: string): void {
  if (isForSelectedSession(windowId) && !hasAnyCardUp()) replayPendingPrompt(windowId);
}

export async function openCorrectionCard(t: CorrectionTarget, slide: QuestionCardSlide): Promise<void> {
  const questions = await askedQuestions(t, slide);
  // Switched chats during the read: the card would land on the wrong window.
  if (!isForSelectedSession(t.windowId)) return;
  // A card already up keeps its half-typed answers in its parked slot.
  const up = snapshotActiveCardDraftIn(t.windowId);
  if (up) savePendingPromptDraft(up.askerId, up.draft);
  dismissQuestionCard();
  renderQuestionUI({
    id: `${CORRECTION_ID_PREFIX}${slide.cardId || slide.askedAt}`,
    sessionId: t.askerId,
    displayId: t.windowId,
    questions,
    initialDraft: draftFromAnswers(questions, slide.questions),
    cwd: resolveCwdForSession(t.askerId) ?? t.cwd,
    submitLabel: "Send correction",
    submitIcon: "ph-paper-plane-right",
    cancelLabel: "Cancel",
    supportsExtras: true,
    onSubmit: async (answers, extras) => {
      resume(t.windowId);
      const blocks = correctionBlocks(t, slide, questions, answers, extras);
      if (!blocks) {
        showToast("Nothing changed, so nothing was sent.");
        return;
      }
      await send(t, blocks, answers);
    },
    onCancel: () => resume(t.windowId),
  });
}
