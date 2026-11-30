// What the daemon stored on each sub's brief that the Plan card draws: its kind (the icon), its
// feature (which line it belongs to) and its task (the line under a queued chat's header). Read once per sub through `get_sub_brief`, the way
// the Subchats card's queued popup reads a task; until a read lands the card draws the kind the
// sub's name suggests (chat-kinds.ts `guessKind`), so a row never waits on it. The feature is different:
// it decides which line a chat is on, so the Plan and Done lines leave a sub out until its read settled
// (`waiting`) instead of drawing it on a line of its own that a moment later merges.

import { invoke } from "../../../shared/ipc";
import { normalizeKind, type ChatKind } from "../../../shared/chat/chat-kinds";

interface BriefReply {
  brief: { task?: string; kind?: string; feature?: string | null } | null;
}

/** How long the Plan card waits for a brief that has not answered before it groups by names. */
const READ_GIVE_UP_MS = 2500;

export class SubKinds {
  /** Sub id to its stored kind; a sub whose brief names none (a chat the user started) has no entry. */
  readonly kinds = new Map<string, ChatKind>();
  /** Sub id to the feature its brief named; a sub whose brief names none has no entry. */
  readonly features = new Map<string, string>();
  /** Sub id to the first line of its brief's task, "" when it has none. */
  readonly tasks = new Map<string, string>();
  private readonly asked = new Set<string>();
  /** Subs whose read ended (landed, failed or timed out): their feature is as known as it will get. */
  private readonly settled = new Set<string>();
  /** The subs of the first non-empty `ensure`: the first draw waits for all of them, so no line is drawn from a
   *  half-read set and later re-keyed into a merged one. Null before the first call. */
  private initial: Set<string> | null = null;
  private disposed = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly onRead: () => void, private readonly giveUpMs = READ_GIVE_UP_MS) {}

  /** Reads every sub not asked about yet. A failed read is not retried: the guess stands. */
  ensure(ids: readonly string[]): void {
    // An empty call (the session list not loaded, a chat with no subs yet) is no batch: the first real one is.
    if (this.initial === null && ids.length > 0) this.initial = new Set(ids);
    const fresh = ids.filter((id) => !this.asked.has(id));
    for (const id of fresh) {
      this.asked.add(id);
      void invoke<BriefReply>("get_sub_brief", { sessionId: id })
        .then((r) => {
          if (this.disposed) return;
          const kind = normalizeKind(r?.brief?.kind);
          if (kind) this.kinds.set(id, kind);
          const feature = (r?.brief?.feature ?? "").trim();
          if (feature) this.features.set(id, feature);
          this.tasks.set(id, (r?.brief?.task ?? "").split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "");
          this.settle([id]);
        })
        .catch(() => this.settle([id])); // no brief: the name's kind stands
    }
    if (fresh.length === 0) return;
    // A read that never answers must not hide the card for good.
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.settle(fresh);
    }, this.giveUpMs);
    this.timers.add(timer);
  }

  private settle(ids: readonly string[]): void {
    if (this.disposed) return;
    const before = this.settled.size;
    for (const id of ids) this.settled.add(id);
    if (this.settled.size !== before) this.onRead();
  }

  /** The subs the Plan and Done cards must not group yet: while the first batch is still being read,
   *  every sub (the first draw groups them all at once); after it, only a sub whose own read is out. */
  waiting(ids: readonly string[]): ReadonlySet<string> {
    const firstDone = this.initial === null || [...this.initial].every((id) => this.settled.has(id));
    return new Set(firstDone ? ids.filter((id) => !this.settled.has(id)) : ids);
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
