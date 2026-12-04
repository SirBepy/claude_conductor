// What the daemon remembers for the chat's answers (answers-api.ts), kept for the dashboard's derive:
// the Feed turns Claude's answers into rows and reads the read marks to clear them. Loaded once per
// chat id, shared with the chat head's unread number through the api's cache, and read again when
// the window regains focus (another window or machine may have marked something).

import { cachedSide, emptySide, rememberSide, answersApi } from "./answers-api";
import type { AnswerSide } from "../../../shared/chat/dashboard/answers-model";

export interface AnswersSideDeps {
  sessionId(): string | null | undefined;
  /** The dashboard derives again (the marks arrived or changed). */
  onChange(): void;
}

export class AnswersSource {
  private side: AnswerSide = emptySide();
  private loadedFor: string | null = null;
  private loadingFor: string | null = null;
  private disposed = false;
  private readonly onFocus = (): void => this.refresh();

  constructor(private readonly deps: AnswersSideDeps) {
    if (typeof window !== "undefined") window.addEventListener("focus", this.onFocus);
  }

  /** What the dashboard's derive reads; empty until the first read lands. */
  sideData(): AnswerSide {
    this.ensureLoaded();
    return this.side;
  }

  dispose(): void {
    this.disposed = true;
    if (typeof window !== "undefined") window.removeEventListener("focus", this.onFocus);
  }

  private ensureLoaded(): void {
    const sid = this.deps.sessionId();
    if (!sid || this.loadedFor === sid || this.loadingFor === sid || this.disposed) return;
    // The window moved to another chat's id: nothing of the old chat carries over.
    this.side = cachedSide(sid) ?? emptySide();
    this.loadingFor = sid;
    answersApi().load(sid)
      .then((side) => {
        if (this.disposed || this.deps.sessionId() !== sid) return;
        this.side = side;
        rememberSide(sid, side);
      })
      .catch((err) => console.warn("[answers] load failed; the marks stay as cached", err))
      .finally(() => {
        if (this.loadingFor !== sid) return;
        this.loadingFor = null;
        this.loadedFor = sid;
        if (!this.disposed) this.deps.onChange();
      });
  }

  private refresh(): void {
    const sid = this.deps.sessionId();
    if (!sid || this.loadedFor !== sid || this.loadingFor || this.disposed) return;
    answersApi().load(sid, { background: true })
      .then((side) => {
        if (this.disposed || this.deps.sessionId() !== sid) return;
        this.side = side;
        rememberSide(sid, side);
        this.deps.onChange();
      })
      .catch(() => { /* keeps what it has */ });
  }
}
