// Exposes the currently-mounted ChatRenderer's messages/messageEls to `this`-less
// consumers: attachment-hydrator.ts's thumb click, and the statusbar images chip.
// Module-singleton provider.
// Wired once per session by active-session-mount.ts's wireRenderer.

import type { RenderedMessage } from "./chat-transforms";

export interface ChatRendererSnapshot {
  messages: RenderedMessage[];
  messageEls: HTMLElement[];
  /** Null for a not-yet-started (draft) session, which has no history to page. */
  sessionId: string | null;
  /** The paginator's cwd hint - same value ChatPaginator.fetchOlder passes to loadOlder. */
  cwd: string | undefined;
}

let provider: (() => ChatRendererSnapshot) | null = null;

export function setChatImageDataProvider(fn: (() => ChatRendererSnapshot) | null): void {
  provider = fn;
}

const scoped = new WeakMap<Element, () => ChatRendererSnapshot>();

/** For a second transcript in the window (the Plan card's Chat view): what is inside `box` belongs to
 *  its chat, not the mounted one. */
export function setScopedChatImageProvider(box: Element, fn: () => ChatRendererSnapshot): void {
  scoped.set(box, fn);
}

/** The mounted chat's, unless `from` (the clicked element) sits in a transcript of its own. */
export function getChatRendererSnapshot(from?: Element): ChatRendererSnapshot | null {
  for (let el: Element | null | undefined = from; el; el = el.parentElement) {
    const own = scoped.get(el);
    if (own) return own();
  }
  return provider ? provider() : null;
}
