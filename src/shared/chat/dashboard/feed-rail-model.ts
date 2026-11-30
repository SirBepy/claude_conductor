// The Feed's detail rail, pure part (docs/chat-dashboard-feed-spec.md, section 12): the key an open
// detail card goes by, and where each card sits. No DOM, so a unit test reads the placement.

/** The rail's card width and its gap to the Feed (feed-card.css's `--fd-rail-w` and `--fd-rail-gap` are the same two numbers). */
export const RAIL_W = 300;
export const RAIL_GAP = 16;
/** Space between two cards nudged apart, and how far a card sits above the link it belongs to. */
export const CARD_GAP = 8;
export const LINK_LIFT = 8;

/** One open detail: a row's key and a detail id, in a key neither can contain (U+0001). */
export function detailKey(rowKey: string, id: string): string {
  return `${rowKey}\u0001${id}`;
}

export interface CardWant {
  key: string;
  /** Where the card would like its top edge (px from the rail's top): beside its link. */
  want: number;
  height: number;
  /** Opening order: breaks a tie between two links on the same line. */
  order: number;
}

/** Top edge per card. Each card sits at its wanted place; one that would overlap the card above it
 *  is pushed down under it (cards keep the order of their links, so two never swap). */
export function nudge(items: readonly CardWant[], gap = CARD_GAP): Map<string, number> {
  const out = new Map<string, number>();
  let y = 0;
  for (const it of [...items].sort((a, b) => (a.want - b.want) || (a.order - b.order))) {
    const top = Math.max(it.want, y);
    out.set(it.key, top);
    y = top + it.height + gap;
  }
  return out;
}

/** The wanted top for a card whose link sits `linkTop` px below the rail's top. */
export function wantedTop(linkTop: number): number {
  return Math.max(0, linkTop - LINK_LIFT);
}
