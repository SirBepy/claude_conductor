// Corrections sent from this window, laid over what `list_chat_questions` reads. The daemon sees one
// only once it is in the asking chat's transcript, and never when it went through the main chat.
// Kept in memory until a reload.

import { slideKey, type ChatQuestion } from "./chat-questions-model";

const sent = new Map<string, string>();
const listeners = new Set<(askerId: string) => void>();

const keyOf = (askerId: string, card: string, question: string): string => JSON.stringify([askerId, card, question]);

/** `answers` of the card `card` (its `slideKey`) were corrected and the message went out. */
export function noteCorrection(askerId: string, card: string, answers: Readonly<Record<string, string>>): void {
  for (const [question, answer] of Object.entries(answers)) sent.set(keyOf(askerId, card, question), answer.trim());
  for (const fn of listeners) fn(askerId);
}

export function onCorrection(fn: (askerId: string) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** `list` with the corrections this window sent that the read does not show yet. */
export function withCorrections(askerId: string, list: readonly ChatQuestion[]): ChatQuestion[] {
  return list.map((q) => {
    const key = keyOf(askerId, slideKey(q), q.question);
    const answer = sent.get(key);
    if (answer === undefined) return q;
    // The read caught up: from here on the transcript is the newer word.
    if (q.answer?.trim() === answer) {
      sent.delete(key);
      return { ...q, corrected: true };
    }
    return { ...q, answer, state: "answered", corrected: true };
  });
}
