// The chat card's Chat view: the shown chat's own transcript, drawn by the app's ChatRenderer in a
// scroller of its own. It loads and follows like the pane's transcript; only the box and the note over
// an empty one belong to the card.

import { ChatRenderer } from "../../../shared/chat/chat-renderer";
import { sessionEvents } from "../../../shared/chat/event-store";
import { isTodoRefClick } from "../../../shared/chat/chat-click-handlers";
import { closeDrillWithin } from "../../../shared/chat/drill-links";

/** The card's transcript box. Its rows are another chat's, so a handler that acts on the window's own
 *  chat (the dashboard's card handlers, the pane's question-card click) leaves clicks inside it alone. */
const BOX = "pf-chatview";

export const inCardTranscript = (target: EventTarget | null): boolean => target instanceof Element && !!target.closest(`.${BOX}`);

export const CARD_TRANSCRIPT_HTML = `<div class="${BOX}"></div>`;

/** How long after a failed read before a draw tries it again. */
const RETRY_MS = 5_000;

export interface CardTranscriptDeps {
  cwd: string | undefined;
  busy: boolean;
  /** The chat has finished: nothing more arrives, so an unread transcript is a failure, not a quiet start. */
  finished(): boolean;
  /** A click on a question card still waiting. */
  answer(cardId: string): void;
}

export class CardTranscript {
  private readonly msgs = document.createElement("div");
  private readonly note = document.createElement("div");
  private readonly renderer: ChatRenderer;
  /** When the last read came back; null until the first one has. */
  private loadedAt: number | null = null;
  private loading = false;
  private dead = false;
  private fits = true;
  /** Older rows prepended into rows that did not fill the band leave the scroller at its top: the
   *  renderer's pagination only holds the offset of a scroller that already overflows. So the first
   *  overflow lands on the newest row. */
  private readonly overflow = new MutationObserver(() => {
    const over = this.msgs.scrollHeight > this.msgs.clientHeight;
    if (over && this.fits && this.msgs.scrollTop === 0) this.msgs.scrollTop = this.msgs.scrollHeight;
    this.fits = !over;
  });

  /** `box` is the drawn `CARD_TRANSCRIPT_HTML` element, already in the document: the renderer finds its
   *  scroller from there. */
  constructor(readonly chatId: string, readonly box: HTMLElement, private readonly deps: CardTranscriptDeps) {
    this.msgs.className = "pf-msgs";
    this.note.className = "pf-empty";
    this.note.hidden = true;
    box.append(this.msgs, this.note);
    this.renderer = new ChatRenderer(this.msgs);
    this.renderer.onFlushed = () => this.syncNote();
    this.msgs.addEventListener("click", (e) => {
      if (isTodoRefClick(e)) return;
      const card = (e.target as HTMLElement).closest<HTMLElement>(".msg.question-card");
      if (card?.querySelector(".tool-qa-a--pending")) deps.answer(card.dataset.questionId ?? "");
    });
    // A drill popover is fixed over the dashboard, so scrolling these rows would strand it off its chip.
    this.msgs.addEventListener("scroll", () => closeDrillWithin(this.msgs), { passive: true });
    this.overflow.observe(this.msgs, { childList: true, subtree: true });
    void this.load();
  }

  /** Called on every draw of the card: a read that failed with nothing to show is tried again. */
  refresh(): void {
    const due = !this.loading && this.loadedAt !== null && Date.now() - this.loadedAt >= RETRY_MS;
    if (due && this.empty() && sessionEvents.historyLoadFailed(this.chatId)) void this.load();
    else this.syncNote();
  }

  destroy(): void {
    this.dead = true;
    this.overflow.disconnect();
    this.renderer.detach();
  }

  /** A retry leaves the note up while it reads, so an unreadable chat does not blink. */
  private async load(): Promise<void> {
    this.loading = true;
    try {
      await this.renderer.attach(this.chatId);
      if (this.dead) return this.renderer.detach();
      await this.renderer.loadFromStore(this.deps.cwd, { resumeLiveTicking: this.deps.busy });
    } catch (e) {
      console.warn("[chat-card] loading the transcript failed:", e);
    }
    if (this.dead) return;
    this.loading = false;
    this.loadedAt = Date.now();
    this.syncNote();
    // A turn that ended while nothing watched this chat may be missing from the cached events.
    void sessionEvents.reconcileLatest(this.chatId, this.deps.cwd);
  }

  private empty(): boolean {
    return !this.msgs.querySelector(".msg");
  }

  private syncNote(): void {
    // The rows fade in once the first read is back, so they never pop into the band.
    this.box.classList.toggle("is-loaded", this.loadedAt !== null);
    const show = this.loadedAt !== null && this.empty();
    this.note.hidden = !show;
    if (!show) return;
    const unread = this.deps.finished() && sessionEvents.historyLoadFailed(this.chatId);
    const html = unread
      ? `<i class="ph ph-warning"></i><span>Could not read the messages.</span>`
      : `<i class="ph ph-chat-text"></i><span>No messages yet.</span>`;
    if (this.note.innerHTML !== html) this.note.innerHTML = html;
  }
}
