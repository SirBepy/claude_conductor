// The Feed's calls to the daemon (daemon/methods/answers.rs: `answers_state` for the marks,
// `feed_mark`, `feed_context`). Swappable so the unit tests and the view harness can drive the
// card without a daemon.

import { invoke } from "../../../shared/ipc";
import type { CallOptions } from "../../../shared/transport";

/** One message of the Context fold (ask/answer_state.rs FeedMessage). */
export interface FeedContextMessage {
  role: string;
  text: string;
  at_ms: number;
  /** The first message of a sub's transcript: its brief. */
  brief: boolean;
}

export interface FeedContextData {
  started_by: FeedContextMessage | null;
  earlier: FeedContextMessage[];
  has_more: boolean;
}

/** What Joe dismissed or restored, as the daemon holds it per chat. */
export interface FeedMarkMaps {
  dismissed: Record<string, number>;
  restored: Record<string, number>;
}

export interface FeedApi {
  load(sessionId: string, opts?: CallOptions): Promise<FeedMarkMaps>;
  mark(sessionId: string, keys: string[], state: "dismissed" | "restored"): Promise<FeedMarkMaps>;
  context(sessionId: string, key: string, before: number, limit: number): Promise<FeedContextData>;
}

/** The daemon answers with serde's shape; anything missing reads as empty. */
export function normaliseMarks(raw: unknown): FeedMarkMaps {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<FeedMarkMaps>;
  const map = (v: unknown): Record<string, number> => (v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, number>) } : {});
  return { dismissed: map(s.dismissed), restored: map(s.restored) };
}

export function normaliseContext(raw: unknown): FeedContextData {
  const c = (raw && typeof raw === "object" ? raw : {}) as Partial<FeedContextData>;
  const msg = (m: unknown): FeedContextMessage | null => {
    const x = m as Partial<FeedContextMessage> | null;
    return x && typeof x.text === "string" ? { role: String(x.role ?? "claude"), text: x.text, at_ms: Number(x.at_ms ?? 0), brief: x.brief === true } : null;
  };
  return {
    started_by: msg(c.started_by),
    earlier: Array.isArray(c.earlier) ? c.earlier.flatMap((m) => msg(m) ?? []) : [],
    has_more: c.has_more === true,
  };
}

const daemonApi: FeedApi = {
  async load(sessionId, opts) {
    return normaliseMarks(await invoke<unknown>("answers_state", { sessionId }, opts));
  },
  async mark(sessionId, keys, state) {
    return normaliseMarks(await invoke<unknown>("feed_mark", { sessionId, keys, state }));
  },
  async context(sessionId, key, before, limit) {
    return normaliseContext(await invoke<unknown>("feed_context", { sessionId, key, before, limit }));
  },
};

let active: FeedApi = daemonApi;

export function feedApi(): FeedApi {
  return active;
}

/** Test seam: null puts the daemon calls back. */
export function setFeedApi(api: FeedApi | null): void {
  active = api ?? daemonApi;
}
