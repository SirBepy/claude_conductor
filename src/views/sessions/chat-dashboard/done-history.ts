// The finished subs the daemon still knows after their chats are gone (`list_done_history`), read for
// the Plan card's Done lines: the latest ones with the card, every one when "Full history" opens.

import { invoke } from "../../../shared/ipc";
import type { DoneSubRecord } from "../../../shared/chat/dashboard/features-model";

/** Records read for the card: enough to fill its twenty lines when features took several subs each. */
const CARD_LIMIT = 150;
/** After a failed read, the next derive may try again only this much later. */
const RETRY_MS = 30_000;

export async function readDoneHistory(sessionId: string, limit?: number): Promise<DoneSubRecord[]> {
  const res = await invoke<{ subs?: DoneSubRecord[] }>("list_done_history", { sessionId, ...(limit ? { limit } : {}) });
  return (res?.subs ?? []).filter((r) => typeof r?.sub_id === "string" && typeof r.finished_at === "number");
}

export class DoneHistory {
  private records: DoneSubRecord[] | null = null;
  private sig: string | null = null;
  private retryAt = 0;
  private req = 0;

  constructor(private readonly deps: { sessionId(): string | null; changed(): void }) {}

  /** `finished` names the subs finished right now and when: a change in it reads the history again. */
  ensure(finished: string): void {
    const sid = this.deps.sessionId();
    if (!sid) return;
    const sig = `${sid}|${finished}`;
    if (sig === this.sig || Date.now() < this.retryAt) return;
    this.sig = sig;
    const req = ++this.req;
    void readDoneHistory(sid, CARD_LIMIT).then((records) => {
      if (req !== this.req) return;
      this.records = records;
      this.deps.changed();
    }, (e) => {
      console.warn("[done-history] list_done_history failed:", e);
      if (req !== this.req) return;
      // What was read before stays on the card.
      this.sig = null;
      this.retryAt = Date.now() + RETRY_MS;
    });
  }

  data(): DoneSubRecord[] | null {
    return this.records;
  }

  dispose(): void {
    this.req++;
  }
}
