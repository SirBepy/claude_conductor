// A sub's avatar button: its chat type icon in a state ring and the corner glyph of a sub that
// is not progressing. Drawn by the Done card. The model and effort are words in the
// card and hover card, not a corner glyph.

import { escapeHtml } from "../../../shared/escape-html";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import type { SubCardItem } from "../../../shared/chat/dashboard/subs-model";
import { chatKindGlyphHtml } from "../chat-kind-glyph";
import { subGlyphHtml } from "../sub-list";
import "./sub-avatar.css";

/** No native `title`: the hover card (sub-hover.ts) says it, and two tooltips on one avatar would stack. */
export function avatarHtml(it: SubCardItem, ring: string, selected: boolean): string {
  const name = escapeHtml(it.name);
  return `<button type="button" class="sx-av${selected ? " on" : ""}" data-sub="${escapeHtml(it.id)}" data-kind="${it.kind}"${chatMenuAttr(it.id)} aria-pressed="${selected}" aria-label="${name}, ${escapeHtml(it.progress)}">`
    + `<span class="sx-face">${chatKindGlyphHtml(it.id, it.name, true)}${ring}</span>${subGlyphHtml(it.kind)}</button>`;
}
