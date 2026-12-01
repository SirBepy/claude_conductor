// What the daemon stamped on a sub's card when it stored it (daemon/subchats/joe_log.rs): the message of
// Joe's the card most likely answers, or, when no message of his ever reached that sub, the task the
// main chat started it for. The Feed's Context fold reads these instead of finding Joe's message in the
// main chat's transcript, where a hand-off call may be missing and a message Joe typed to the sub
// himself never appears.

import type { SubCardEntry } from "../subchat-cards";

export interface JoeStamp {
  /** Joe's message the card answers (what the sub was given, newest before the card). */
  joe: { at: number; text: string; source: string } | null;
  /** The sub's one-line task: why it exists when no message of Joe's reached it. */
  startedFor: string | null;
}

/** `card.joe` and `card.started_for` as the daemon wrote them; null on a card stored before the record
 *  existed (or one that is not a reply), which keeps the old way of finding Joe's message. */
export function joeStampOf(card: SubCardEntry): JoeStamp | null {
  const raw = card as SubCardEntry & { joe?: { at?: number; text?: string; source?: string } | null; started_for?: string | null };
  const text = typeof raw.joe?.text === "string" ? raw.joe.text.trim() : "";
  const startedFor = typeof raw.started_for === "string" ? raw.started_for.trim() : "";
  if (!text && !startedFor) return null;
  return {
    joe: text ? { at: raw.joe?.at ?? 0, text, source: raw.joe?.source ?? "" } : null,
    startedFor: !text && startedFor ? startedFor : null,
  };
}

/** The key `feed_context` reads a stamped card's fold under: the daemon looks the card up in this chat's
 *  card log and pages the sub's record around the message it carries. */
export function cardContextKey(cardId: string): string {
  return `card:${cardId}`;
}
