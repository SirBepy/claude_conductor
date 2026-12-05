// How much of a chat every transcript draws, a PC setting in Settings > Chat
// defaults, kept in settings.json's extra map (so it needs no Rust field).
// Detailed shows what Claude typed and hides the send_message cards it already
// said (chat-card-echo.ts); Normal shows the cards only. The phone is always
// Normal. The choice is one attribute on <html>, so open chats switch in place
// and chat-messages.css does the rest.

import { getSettings } from "../state";
import { isRemote } from "../transport";

export const CHAT_DETAIL_KEY = "chatDetail";

export type ChatDetailView = "detailed" | "normal";

/** Detailed unless the setting says Normal (Joe's default, 2026-12-05). */
export function readChatDetail(settings: Record<string, unknown>): ChatDetailView {
  return settings[CHAT_DETAIL_KEY] === "normal" ? "normal" : "detailed";
}

/** The view this window draws. */
export function isDetailedView(): boolean {
  return !isRemote() && readChatDetail(getSettings()) === "detailed";
}

export function paintChatDetail(): void {
  document.documentElement.dataset.chatDetail = isDetailedView() ? "detailed" : "normal";
}

// Node tests stub `document` with only what they use.
if (typeof document !== "undefined" && document.documentElement && typeof document.addEventListener === "function") {
  // setSettings (state.ts) fires this for boot, a save and another window's save.
  document.addEventListener("cc-settings-set", paintChatDetail);
  paintChatDetail();
}
