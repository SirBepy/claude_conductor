// A question card's Ask button, switched off (private-ask.ts): the ask thread it opened
// lived in the dashboard's Answers card, which the Feed replaced, so nothing takes the
// event now. Announced on `window` because the card lives in permission-modal, which
// must not import the dashboard. The event is cancelable: whatever takes it calls
// preventDefault, and only then does the card minimize, so a card with nothing to take
// it never hides itself for nothing.

import { splitAsk } from "./permission-modal/question-state";
import { privateAskEnabled } from "./private-ask";
import type { Question } from "./permission-modal/types";

export const QUESTION_ASK_EVENT = "cc-question-ask";

export interface QuestionAsk {
  /** Which card and question it is (prompt id plus question index), so asking
   *  about it again returns to its thread while a later card with the same
   *  words gets a fresh one. Falls back to `about` when the card has no id. */
  card: string;
  /** The question's final ask line: the thread's title. */
  title: string;
  /** The question and its options as markdown: the thread opens on it and the
   *  sidecar is told it is what Joe asks about. */
  about: string;
  /** The prompt the card shows, so Back brings back that card and never a newer one. */
  promptId?: string;
}

export function questionAsk(q: Question, promptId?: string, index = 0): QuestionAsk {
  const opts = (q.options ?? [])
    .map((o) => `- **${o.label}**${o.description ? `: ${o.description}` : ""}`)
    .join("\n");
  const question = q.question.trim();
  const about = opts ? `${question}\n\n${opts}` : question;
  return { card: promptId ? `${promptId}#${index}` : about, title: splitAsk(question).ask, about, ...(promptId ? { promptId } : {}) };
}

/** True when a dashboard took the ask. */
export function askAboutQuestion(q: Question, promptId?: string, index = 0): boolean {
  if (!privateAskEnabled()) return false;
  const ev = new CustomEvent<QuestionAsk>(QUESTION_ASK_EVENT, { detail: questionAsk(q, promptId, index), cancelable: true });
  window.dispatchEvent(ev);
  return ev.defaultPrevented;
}
