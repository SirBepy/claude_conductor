// What the daemon remembers per chat about Claude's answers (`answers_state`, daemon/methods/answers.rs):
// the read marks and the Feed's dismissed and restored maps. The Feed's derive reads them, and the
// chat head's unread number reads the same copy (sidebar.ts). Swappable so the unit tests and the
// view harness can run without a daemon.

import { invoke } from "../../../shared/ipc";
import type { CallOptions } from "../../../shared/transport";
import { emptyStore, type AnswerSide, type AnswerStore } from "../../../shared/chat/dashboard/answers-model";

export interface AnswersApi {
  load(sessionId: string, opts?: CallOptions): Promise<AnswerSide>;
}

/** The daemon answers with serde's shape; anything missing reads as empty. */
export function normaliseStore(raw: unknown): AnswerStore {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<AnswerStore>;
  return {
    read: s.read && typeof s.read === "object" ? { ...s.read } : {},
    threads: s.threads && typeof s.threads === "object" ? { ...s.threads } : {},
    questions: Array.isArray(s.questions) ? s.questions.filter((q) => q && typeof q.thread_id === "string") : [],
    rewrites: s.rewrites && typeof s.rewrites === "object" ? { ...s.rewrites } : {},
    dismissed: s.dismissed && typeof s.dismissed === "object" ? { ...s.dismissed } : {},
    restored: s.restored && typeof s.restored === "object" ? { ...s.restored } : {},
  };
}

const daemonApi: AnswersApi = {
  async load(sessionId, opts) {
    // No Ask threads: the private ask chat is off and nothing starts one (docs/architecture/chat-dashboard.md).
    return { store: normaliseStore(await invoke<unknown>("answers_state", { sessionId }, opts)), threads: [] };
  },
};

let active: AnswersApi = daemonApi;

export function answersApi(): AnswersApi {
  return active;
}

/** Test seam: null puts the daemon calls back. */
export function setAnswersApi(api: AnswersApi | null): void {
  active = api ?? daemonApi;
  cache.clear();
}

/** The last state seen per chat, in memory only: reopening a chat draws its
 *  card at once instead of waiting a round trip. The daemon stays the truth. */
const cache = new Map<string, AnswerSide>();

export function cachedSide(sessionId: string): AnswerSide | undefined {
  return cache.get(sessionId);
}

export function rememberSide(sessionId: string, side: AnswerSide): void {
  cache.set(sessionId, side);
}

export function emptySide(): AnswerSide {
  return { store: emptyStore(), threads: [] };
}
