// The Feed's calls to the daemon (daemon/methods/answers.rs: `answers_state` for the marks,
// `feed_mark`, `feed_context`, and feed_recap.rs: `feed_recap`, `feed_recap_keep`). Swappable so the unit tests and the view harness can drive the
// card without a daemon.

import { invoke } from "../../../shared/ipc";
import type { FeedKind, FeedRecapCard, FeedSource, FeedTone } from "../../../shared/chat/dashboard/feed-model";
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
  /** The cards of the chat's recaps. */
  recaps?: FeedRecapCard[];
}

/** One Feed row as `feed_recap` reads it. */
export interface FeedRecapRow {
  key: string;
  at: number;
  from: string;
  sub_id: string | null;
  verdict: string;
  text: string;
  more: string;
}

/** One subject of a recap and the rows it stands for. */
export interface FeedRecapItem {
  title: string;
  line: string;
  urgent: boolean;
  keys: string[];
}

export interface FeedRecap {
  /** Still worth reading. */
  read: FeedRecapItem[];
  /** Already dealt with. */
  settled: FeedRecapItem[];
}

export interface FeedApi {
  load(sessionId: string, opts?: CallOptions): Promise<FeedMarkMaps>;
  mark(sessionId: string, keys: string[], state: "dismissed" | "restored"): Promise<FeedMarkMaps>;
  context(sessionId: string, key: string, before: number, limit: number): Promise<FeedContextData>;
  recap(sessionId: string, rows: FeedRecapRow[]): Promise<FeedRecap>;
  /** Stores a recap's cards and dismisses `keys`, or (`undo`) drops the cards and restores them. */
  keepRecap(sessionId: string, cards: FeedRecapCard[], keys: string[], undo: boolean): Promise<FeedMarkMaps>;
}

const KINDS: readonly FeedKind[] = ["answer", "blocker", "do_this", "draft", "preview", "report", "recap", "other"];
const TONES: readonly FeedTone[] = ["primary", "danger", "border", "warning", "success"];

/** A stored message. The daemon keeps it unread, and a phone or a paired machine can write one, so
 *  nothing reaches the markup unchecked: `kind` and `tone` go into attributes. */
function source(x: Partial<FeedSource> | null): FeedSource[] {
  if (!x || typeof x.key !== "string" || !x.writer) return [];
  const strings = (["draftId", "draftRecipient", "draftBody", "previewSlug"] as const)
    .flatMap((k) => (typeof x[k] === "string" ? [[k, x[k]]] : []));
  return [{
    ...(Object.fromEntries(strings) as Partial<FeedSource>),
    key: x.key,
    kind: KINDS.includes(x.kind as FeedKind) ? (x.kind as FeedKind) : "other",
    tone: TONES.includes(x.tone as FeedTone) ? (x.tone as FeedTone) : "primary",
    verdict: String(x.verdict ?? ""),
    text: String(x.text ?? ""),
    at: Number(x.at ?? 0),
    writer: { id: typeof x.writer.id === "string" ? x.writer.id : null, name: String(x.writer.name ?? ""), own: x.writer.own === true },
    details: Array.isArray(x.details) ? x.details.filter((d) => !!d && [d.id, d.label, d.body_md].every((v) => typeof v === "string")) : [],
  }];
}

/** The daemon answers with serde's shape; anything missing reads as empty. */
export function normaliseMarks(raw: unknown): FeedMarkMaps {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<FeedMarkMaps>;
  const map = (v: unknown): Record<string, number> => (v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, number>) } : {});
  const recaps = (Array.isArray(s.recaps) ? s.recaps : []).flatMap((c: Partial<FeedRecapCard> | null) =>
    c && typeof c.key === "string"
      ? [{
          key: c.key, at: Number(c.at ?? 0), title: String(c.title ?? ""), line: String(c.line ?? ""), urgent: c.urgent === true, settled: c.settled === true,
          covers: Array.isArray(c.covers) ? c.covers.map(String) : [],
          sources: Array.isArray(c.sources) ? c.sources.flatMap(source) : [],
        }]
      : [],
  );
  return { dismissed: map(s.dismissed), restored: map(s.restored), recaps };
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

/** A reply with no item at all throws: the rows must not be dismissed with nothing in their place. */
export function normaliseRecap(raw: unknown): FeedRecap {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<FeedRecap>;
  const items = (v: unknown): FeedRecapItem[] =>
    (Array.isArray(v) ? v : []).flatMap((x: Partial<FeedRecapItem> | null) =>
      x && typeof x.title === "string"
        ? [{ title: x.title, line: String(x.line ?? ""), urgent: x.urgent === true, keys: Array.isArray(x.keys) ? x.keys.map(String) : [] }]
        : [],
    );
  const out = { read: items(r.read), settled: items(r.settled) };
  if (out.read.length === 0 && out.settled.length === 0) throw new Error("the recap came back empty");
  return out;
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
  async recap(sessionId, rows) {
    return normaliseRecap(await invoke<unknown>("feed_recap", { sessionId, rows }));
  },
  async keepRecap(sessionId, cards, keys, undo) {
    return normaliseMarks(await invoke<unknown>("feed_recap_keep", { sessionId, cards, keys, undo }));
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
