// Who waits for whom, shown only while a Plan card line is pointed at (or focused by keyboard): the
// lines it waits for light up, or for a line that waits for nothing the lines queued up behind it.
// Lines inside the folded Queued section are named on its header instead. Mouse and pen only: a
// finger has no hover, and the opened chat card says what a chat waits for.

import { waitsOf, type FeatureRow } from "../../../shared/chat/dashboard/features-model";

export class WaitLights {
  private key: string | null = null;
  /** A trail icon opens its chat's own hover card, which already says the wait. */
  private onIcon = false;
  private list: HTMLElement | null = null;
  private tip: HTMLElement | null = null;

  constructor(private readonly rows: () => readonly FeatureRow[]) {}

  /** Listens on a newly built list. */
  attach(list: HTMLElement): void {
    this.list = list;
    this.key = null;
    this.tip = null;
    list.addEventListener("pointerover", (e) => {
      if (e.pointerType !== "touch") this.point(e.target);
    });
    list.addEventListener("pointerleave", () => this.point(null));
    list.addEventListener("focusin", (e) => {
      if ((e.target as Element).matches(":focus-visible")) this.point(e.target);
    });
    list.addEventListener("focusout", () => this.point(null));
  }

  private point(target: EventTarget | null): void {
    const key = lineKey(target);
    const onIcon = !!(target as Element | null)?.closest?.(".pf-ti");
    if (key === this.key && onIcon === this.onIcon) return;
    if (key !== this.key) this.dropTip();
    this.key = key;
    this.onIcon = onIcon;
    this.paint();
  }

  /** The tip fades out where it stands, then leaves the list. */
  private dropTip(): void {
    const tip = this.tip;
    if (!tip) return;
    this.tip = null;
    tip.classList.add("is-leaving");
    const fading = tip.getAnimations?.() ?? [];
    if (fading.length === 0) tip.remove();
    else void Promise.allSettled(fading.map((a) => a.finished)).then(() => tip.remove());
  }

  /** Writes the current lights onto the drawn lines; run again after every redraw. */
  paint(): void {
    const list = this.list;
    if (!list) return;
    const shown = this.key === null ? { lit: [], tip: null } : waitsOf(this.rows(), this.key);
    const lit = new Set(shown.lit.map((r) => r.key));
    let source: HTMLElement | null = null;
    for (const feat of list.querySelectorAll<HTMLElement>(".pf-feat")) {
      feat.classList.toggle("is-lit", lit.has(feat.dataset.feat!));
      if (feat.dataset.feat === this.key) source = feat;
    }
    const queue = list.querySelector<HTMLElement>(".pf-queue");
    if (queue) {
      const hidden = queue.classList.contains("is-open") ? [] : shown.lit.filter((r) => r.inQueue);
      queue.querySelector(".pf-qhd")!.classList.toggle("is-lit", hidden.length > 0);
      // The words stay while they fade out.
      if (hidden.length > 0) queue.querySelector(".pf-qnext")!.textContent = `Next: ${hidden.map((r) => r.title).join(", ")}`;
    }
    if (!shown.tip || !source || this.onIcon) {
      this.dropTip();
      return;
    }
    // One element carried across redraws, so a data update never fades it in again.
    if (!this.tip) {
      this.tip = document.createElement("div");
      this.tip.className = "pf-wtip";
      this.tip.setAttribute("role", "tooltip");
      this.tip.innerHTML = `<i class="ph ph-hourglass"></i><span></span>`;
    }
    this.tip.querySelector("span")!.textContent = shown.tip;
    if (this.tip.parentElement !== list) list.append(this.tip);
    this.tip.style.top = `${source.getBoundingClientRect().top - list.getBoundingClientRect().top - 18}px`;
  }
}

/** The line under an event's target, by its key; null off every line. */
function lineKey(target: EventTarget | null): string | null {
  const row = (target as Element | null)?.closest?.(".pf-row");
  return row?.closest<HTMLElement>(".pf-feat")?.dataset.feat ?? null;
}
