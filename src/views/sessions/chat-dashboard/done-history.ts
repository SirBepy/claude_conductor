// The finished subs the daemon still knows after their chats are gone (`list_done_history`), read for
// the Plan card's Done lines: the latest ones with the card, every one when "Full history" opens.

import { invoke } from "../../../shared/ipc";
import type { CallOptions } from "../../../shared/transport";
import type { DoneSubRecord } from "../../../shared/chat/dashboard/features-model";

/** Records read for the card: enough to fill its twenty lines when features took several subs each. */
const CARD_LIMIT = 150;
/** After a failed read, the next derive may try again only this much later. */
const RETRY_MS = 30_000;

export interface DoneRead {
  records: DoneSubRecord[];
  /** The daemon holds older records than the `limit` let through. */
  more: boolean;
}

export async function readDoneHistory(sessionId: string, limit?: number, opts?: CallOptions): Promise<DoneRead> {
  const res = await invoke<{ subs?: DoneSubRecord[]; total?: number }>("list_done_history", { sessionId, ...(limit ? { limit } : {}) }, opts);
  const subs = res?.subs ?? [];
  return { records: subs.filter((r) => typeof r?.sub_id === "string" && typeof r.finished_at === "number"), more: (res?.total ?? 0) > subs.length };
}

export class DoneHistory {
  private read: DoneRead | null = null;
  private failed = false;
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
    // The card reads by itself, so a slow answer must not raise the phone's "Waiting for your PC".
    void readDoneHistory(sid, CARD_LIMIT, { background: true }).then((read) => {
      if (req !== this.req) return;
      this.read = read;
      this.deps.changed();
    }, (e) => {
      console.warn("[done-history] list_done_history failed:", e);
      if (req !== this.req) return;
      // What was read before stays on the card.
      this.sig = null;
      this.retryAt = Date.now() + RETRY_MS;
      this.failed = true;
      this.deps.changed();
    });
  }

  data(): DoneSubRecord[] | null {
    return this.read?.records ?? null;
  }

  /** The card's read may not be the whole history. A read that never worked cannot say, so it counts
   *  as more: the full history stays reachable and reads again. */
  more(): boolean {
    return this.read ? this.read.more : this.failed;
  }

  dispose(): void {
    this.req++;
  }
}
