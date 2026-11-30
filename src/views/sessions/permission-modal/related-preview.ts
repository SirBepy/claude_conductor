// A question card's link to the preview it is about. The daemon names the page
// (`preview_slug` on the payload, hooks_server/question.rs); this module opens it
// through the same window event a show_preview card's "Open in panel" uses, so
// sessions.ts resolves the slug against the chat in view.

import { PREVIEW_OPEN_EVENT } from "../../../shared/chat/chat-preview-card";
import { getSettings } from "../../../shared/state";
import { loadPopped } from "../rail-panel";

/** Settings key of "Open the related preview when a question appears". Frontend-only:
 *  the daemon never reads it, and it rides in the settings `extra` map, so no struct field. */
export const AUTO_OPEN_PREVIEW_KEY = "openRelatedPreviewOnQuestion";

/** Off until Joe turns it on: a card that opens panels by itself is a surprise. */
export function autoOpenPreviewOn(settings: Record<string, unknown>): boolean {
  return settings[AUTO_OPEN_PREVIEW_KEY] === true;
}

/** Opens `slug` in the preview panel of the chat in view. `background` is an open
 *  Joe did not ask for: sessions.ts gives the keyboard back to where it was. */
export function openRelatedPreview(slug: string, background = false, chatId?: string): boolean {
  // Cancelable so the receiving view can say it heard (preventDefault): with the
  // sessions view unmounted, or another chat in view, nobody answers and the open
  // must not count as done.
  return !window.dispatchEvent(new CustomEvent(PREVIEW_OPEN_EVENT, { detail: { slug, background, chatId }, cancelable: true }));
}

/** Card ids whose preview was already opened by itself, so a re-render, a switch
 *  away and back, or the same prompt announced twice never opens it again (and a
 *  panel Joe closed stays closed). Lives for the app run, like the card ids do. */
const autoOpened = new Set<string>();

/** Opens the card's related preview once, when the setting is on. Skipped while the
 *  chat's preview is popped out: opening it there raises that OS window, which would
 *  take the keyboard from the card. Returns whether it opened. */
export function autoOpenRelatedPreview(cardId: string, slug: string | undefined, chatId: string | undefined): boolean {
  if (!slug || autoOpened.has(cardId)) return false;
  if (!autoOpenPreviewOn(getSettings() as Record<string, unknown>)) return false;
  if (chatId && loadPopped(chatId)) return false;
  // Claimed only once a view took the event, so a card that rendered while the
  // sessions view was not mounted can still open its page when it renders again.
  if (!openRelatedPreview(slug, true, chatId)) return false;
  autoOpened.add(cardId);
  return true;
}

/** Test seam: forget which cards opened their preview. */
export function resetAutoOpenedForTests(): void {
  autoOpened.clear();
}
