// A box that takes a refused message back puts it above whatever is in it, so two
// refusals in typed order (a dropped link refuses every queued send at once) would
// leave the newer one on top. This keeps what came back in the order it was sent.

let sends = 0;

/** Taken when a send clears its box; a later send gets a higher number. */
export function nextSendOrder(): number {
  return ++sends;
}

export interface BoxContent<A, P> {
  text: string;
  attachments: readonly A[];
  pasted: readonly P[];
}

const stack = (...texts: string[]): string => texts.filter(Boolean).join("\n\n");

export class PutBack<A, P> {
  /** The refused sends now at the top of the box. */
  private top: (BoxContent<A, P> & { order: number }) | null = null;

  /** The box was emptied, so nothing that came back is in it any more. */
  reset(): void {
    this.top = null;
  }

  /** What the box should hold once `lost` is back in it. */
  merge(order: number, lost: BoxContent<A, P>, box: BoxContent<A, P>): { text: string; attachments: A[]; pasted: P[] } {
    const earlier = this.top && this.top.order < order && box.text.startsWith(this.top.text) ? this.top : null;
    let kept = "";
    let typed = box.text;
    if (earlier?.text) {
      // Text added on a restored message's last line is an edit of it; a new
      // paragraph was typed on its own.
      const end = box.text.indexOf("\n\n", earlier.text.length);
      kept = end < 0 ? box.text : box.text.slice(0, end);
      typed = box.text.slice(kept.length).replace(/^\n+/, "");
    }
    // A chip removed from the box since it came back stays removed.
    const still = <T>(came: readonly T[], now: readonly T[]): T[] => came.filter((x) => now.includes(x));
    const top = {
      order,
      text: stack(kept, lost.text),
      attachments: [...still(earlier?.attachments ?? [], box.attachments), ...lost.attachments],
      pasted: [...still(earlier?.pasted ?? [], box.pasted), ...lost.pasted],
    };
    this.top = top;
    return {
      text: typed.trim() ? stack(top.text, typed) : top.text,
      attachments: [...top.attachments, ...box.attachments.filter((a) => !top.attachments.includes(a))],
      pasted: [...top.pasted, ...box.pasted.filter((p) => !top.pasted.includes(p))],
    };
  }
}
