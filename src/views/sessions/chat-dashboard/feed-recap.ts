// "Recap & dismiss" (feed-card.ts presses it, daemon/methods/feed_recap.rs reads): the Feed's rows go
// to one model call, and its items come back as merged Feed cards that replace them. Nothing is
// dismissed until the cards exist, so a failed or cancelled read leaves the Feed as it was. The wait
// lives here, per chat, so looking at another chat meanwhile loses nothing.

import { sourcesOf, type FeedRecapCard, type FeedRow } from "../../../shared/chat/dashboard/feed-model";
import { feedApi, type FeedMarkMaps, type FeedRecap, type FeedRecapRow } from "./feed-api";
import { rowSnippet, rowVerdict } from "./feed-html";

/** The daemon reads at most this many (feed_recap.rs MAX_ROWS). */
export const RECAP_MAX_ROWS = 200;

/** What a row holds beyond its own line. The folded sends come first: the daemon cuts the end off a long one. */
function recapMore(r: FeedRow): string {
  const older = (r.sources ?? r.folded ?? []).map((f) => {
    const row: FeedRow = { turn: null, live: false, cleared: null, contextKey: null, order: 0, ...f, earlier: 0, reason: null, sources: undefined };
    return `[Earlier] ${rowVerdict(row)}: ${rowSnippet(row)}`;
  });
  const details = (r.sources ? [] : r.details ?? []).map((d) => `[${d.label}] ${d.body_md}`);
  return [...older, ...details].join(" ");
}

/** The rows as the recap reads them: the words Joe would see, and what is behind them. */
export function recapRows(rows: readonly FeedRow[]): FeedRecapRow[] {
  return rows.map((r) => ({
    key: r.key,
    at: r.at,
    from: r.writer.own ? "this chat" : r.writer.name,
    sub_id: r.writer.own ? null : r.writer.id,
    verdict: rowVerdict(r),
    text: rowSnippet(r),
    more: recapMore(r),
  }));
}

export interface RecapResult {
  /** One per subject: what to read first, then what was already dealt with. */
  cards: FeedRecapCard[];
  /** The rows the cards replace. */
  keys: string[];
}

/** What phone-counts.ts counts as waiting on Joe: merging it must not take it off that count. */
const waits = (r: FeedRow): boolean =>
  r.cleared === null && (r.kind === "blocker" || r.kind === "do_this" || (r.kind === "recap" && r.tone === "danger"));

export function recapCards(recap: FeedRecap, rows: readonly FeedRow[], now = Date.now()): RecapResult {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const cards: FeedRecapCard[] = [];
  for (const [items, settled] of [[recap.read, false], [recap.settled, true]] as const) {
    for (const it of items) {
      const mine = it.keys.flatMap((k) => byKey.get(k) ?? []);
      if (mine.length === 0) continue;
      cards.push({
        key: `recap:${now.toString(36)}-${cards.length}`, at: now, title: it.title, line: it.line,
        urgent: !settled && (it.urgent || mine.some(waits)), settled, covers: mine.map((r) => r.key), sources: sourcesOf(mine),
      });
    }
  }
  // Stable: the daemon's order stands within each half.
  cards.sort((a, b) => Number(b.urgent) - Number(a.urgent));
  return { cards, keys: cards.flatMap((c) => c.covers) };
}

/** A chat's recap that has not landed yet. */
export interface RecapRun {
  /** How many rows are being read. */
  count: number;
  /** Why the read failed; null while it runs. */
  failed: string | null;
}

export interface RecapWatcher {
  /** A chat's run started, failed or ended. */
  changed(sessionId: string): void;
  /** True when this window's Feed shows the chat and took the cards in itself. */
  land(sessionId: string, result: RecapResult): boolean;
  /** The run wrote with no Feed to take the cards: one that shows the chat by now reads `maps`.
   *  `result` is null when the write was taken back. */
  saved(sessionId: string, maps: FeedMarkMaps, result: RecapResult | null): void;
}

const runs = new Map<string, RecapRun>();
/** Cancelling leaves the paid call running: the same rows wait on that one. */
const calls = new Map<string, Promise<FeedRecap>>();
const watchers = new Set<RecapWatcher>();

export function recapRun(sessionId: string): RecapRun | null {
  return runs.get(sessionId) ?? null;
}

export function watchRecaps(w: RecapWatcher): () => void {
  watchers.add(w);
  return () => watchers.delete(w);
}

const tell = (sessionId: string): void => watchers.forEach((w) => w.changed(sessionId));

export function cancelRecap(sessionId: string): void {
  if (runs.delete(sessionId)) tell(sessionId);
}

/** Test seam. */
export function resetRecaps(): void {
  runs.clear();
  calls.clear();
  watchers.clear();
}

export async function startRecap(sessionId: string, rows: readonly FeedRow[]): Promise<void> {
  const before = runs.get(sessionId);
  if (rows.length === 0 || (before && before.failed === null)) return;
  const run: RecapRun = { count: rows.length, failed: null };
  runs.set(sessionId, run);
  tell(sessionId);
  // By content, not key: an edited message keeps its key and needs a fresh read.
  const payload = recapRows(rows);
  const id = JSON.stringify([sessionId, payload]);
  const call = calls.get(id) ?? feedApi().recap(sessionId, payload).finally(() => calls.delete(id));
  calls.set(id, call);
  try {
    const result = recapCards(await call, rows);
    if (runs.get(sessionId) !== run) return;
    if (result.cards.length === 0) throw new Error("the recap named none of these messages");
    runs.delete(sessionId);
    if (![...watchers].some((w) => w.land(sessionId, result))) {
      // Still a run while it saves, so a failed write can say so when Joe comes back.
      runs.set(sessionId, run);
      const maps = await feedApi().keepRecap(sessionId, result.cards, result.keys, false);
      // Cancelled while it saved: closing a recap dismisses nothing.
      if (runs.get(sessionId) !== run) {
        const back = await feedApi().keepRecap(sessionId, result.cards, result.keys, true);
        watchers.forEach((w) => w.saved(sessionId, back, null));
        return;
      }
      runs.delete(sessionId);
      watchers.forEach((w) => w.saved(sessionId, maps, result));
    }
  } catch (err) {
    console.warn("[feed] the recap failed; nothing was dismissed", err);
    if (runs.get(sessionId) !== run) return;
    runs.set(sessionId, { count: run.count, failed: err instanceof Error ? err.message : String(err) });
  }
  tell(sessionId);
}
