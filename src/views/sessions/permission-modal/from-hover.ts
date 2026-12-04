// The chat card behind a card header's chat name: a sub gets the card its Subchats
// avatar shows, any other chat (the main chat) its sidebar row card. Desktop only,
// like both of those (attachSubHover decides).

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

/** Call after every redraw of a card shell: the header is a new element each time. It is the
 *  host, not the chip, because the askers picker can add the chip to a header already drawn. */
export function wireChatNameHover(card: HTMLElement): void {
  const head = card.querySelector<HTMLElement>(".prompt-card__header");
  if (head) attachSubHover(head, chatNameHover, { selector: ".prompt-from", idOf: (el) => el.dataset.chatMenuId });
}
