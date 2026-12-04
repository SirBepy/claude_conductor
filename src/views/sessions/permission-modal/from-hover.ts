// The chat card behind a card header's chat name: a sub gets the sub hover card
// (chat-dashboard/sub-hover.ts), any other chat (the main chat) its sidebar row card.
// Desktop only, like both of those (attachSubHover decides).

import { attachSubHover, type SubHoverResolver } from "../chat-dashboard/sub-hover";
import { mainChatInfo } from "../main-chat";
import { rowCardHtml } from "../sidebar-hover-card";
import { state } from "../state";

const chatNameHover: SubHoverResolver = (id) => {
  const row = state.sessions.find((s) => s.session_id === id);
  if (!row) return null;
  const main = state.sessions.find((s) => s.session_id === row.subchat_of);
  const sub = main ? mainChatInfo(main, state.sessions).subs.find((x) => x.id === id) : undefined;
  if (sub) {
    return {
      name: sub.name, tier: sub.tier, kind: sub.kind, hover: sub.hover, startedAt: sub.startedAt,
      machine: sub.machine ? `on ${sub.machine.label}` : null,
    };
  }
  const li = [...document.querySelectorAll<HTMLElement>("#sessions-list li[data-session-id]")]
    .find((el) => el.dataset.sessionId === id) ?? null;
  const html = rowCardHtml(li, id);
  return html === null ? null : { html };
};

const wired = new WeakSet<HTMLElement>();

/** Wires a card host once. The host, not the header or the chip: both are replaced on a redraw,
 *  and the card has to follow the name to its new element. Safe to call on every redraw. */
export function wireChatNameHover(host: HTMLElement): void {
  if (wired.has(host)) return;
  wired.add(host);
  attachSubHover(host, chatNameHover, { selector: ".prompt-card__header .prompt-from", idOf: (el) => el.dataset.chatMenuId });
}
