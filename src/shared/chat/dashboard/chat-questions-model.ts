// The questions of one chat as the chat card's Questions view slides through them: one slide per
// question card, and each answer read back into the options Joe picked and what he wrote beside
// them. Pure; the data comes from `list_chat_questions` (project_dashboard/question_scan.rs).

export interface ChatQuestion {
  /** The ask's tool_use id, which is also the card's prompt id; empty for an old answer that names none. */
  card_id: string;
  question: string;
  header?: string | null;
  /** The labels the card offered; absent or empty for a free-text question. */
  options?: string[] | null;
  answer?: string | null;
  /** What Joe wrote in the card's own free-text box, the same on each of its questions. */
  note?: string | null;
  state: "answered" | "skipped" | "open" | "unanswered";
  asked_at_ms: number;
  answered_at_ms?: number | null;
  /** `answer` is a later correction of what Joe first said. */
  corrected?: boolean;
}

export interface QuestionCardSlide {
  /** Tells this slide from the chat's others (`slideKey`). */
  key: string;
  cardId: string;
  /** The card is still on screen, waiting for Joe. */
  waiting: boolean;
  askedAt: number;
  questions: ChatQuestion[];
  note: string | null;
}

/** The card a question belongs to. Old answers name none; the ones asked in one moment are one card. */
export const slideKey = (q: Pick<ChatQuestion, "card_id" | "asked_at_ms">): string => q.card_id || `t${q.asked_at_ms}`;

/** One slide per card: the waiting ones first, then newest first (the order the daemon lists). */
export function questionSlides(list: readonly ChatQuestion[]): QuestionCardSlide[] {
  const slides: QuestionCardSlide[] = [];
  const byKey = new Map<string, QuestionCardSlide>();
  for (const q of list) {
    const key = slideKey(q);
    let s = byKey.get(key);
    if (!s) {
      s = { key, cardId: q.card_id, waiting: false, askedAt: q.asked_at_ms, questions: [], note: null };
      slides.push(s);
      byKey.set(key, s);
    }
    s.questions.push(q);
    s.waiting ||= q.state === "open";
    s.note ??= q.note?.trim() || null;
  }
  return slides.sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.askedAt - a.askedAt);
}

export interface ParsedAnswer {
  /** The offered options Joe picked, in the order the answer names them. */
  picks: string[];
  /** What he wrote beside a pick. */
  notes: string[];
  /** The part of the answer that is no offered option: what he typed himself. */
  own: string;
}

const NOTE = /\s*\(note: ([\s\S]*?)\)(?=$|, )/g;

/** The note written beside one picked option, "" for none. */
export function noteBeside(answer: string, label: string): string {
  const head = `${label} (note: `;
  const at = answer.indexOf(head);
  if (at < 0) return "";
  const rest = answer.slice(at + head.length);
  const end = rest.search(/\)(?=$|, )/);
  return end < 0 ? "" : rest.slice(0, end).trim();
}

/** Reads an answer back against the options it was picked from (`formatAnswersAsMessage` and
 *  `withOptionNote`, question-state.ts): "a", "a, b", "a (note: x)", or an ordered list
 *  "1. a, 2. b, Unmarked: c". */
export function parseAnswer(answer: string, options: readonly string[]): ParsedAnswer {
  const notes: string[] = [];
  let rest = answer.trim().replace(NOTE, (_m, note: string) => {
    notes.push(note.trim());
    return "";
  });
  const ordered = /^1\. /.test(rest);
  if (ordered) rest = rest.replace(/(?:^|, )Unmarked: [\s\S]*$/, "");
  const byLength = [...options].sort((a, b) => b.length - a.length);
  const picks: string[] = [];
  while (rest) {
    const at = ordered ? rest.replace(/^\d+\. /, "") : rest;
    const hit = byLength.find((o) => at === o || at.startsWith(`${o}, `));
    if (hit === undefined) break;
    picks.push(hit);
    rest = at.slice(hit.length + 2);
  }
  return { picks, notes, own: rest.trim() };
}
