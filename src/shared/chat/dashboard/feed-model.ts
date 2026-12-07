// The Feed zone's data (docs/chat-dashboard-feed-spec.md). Pure, and free of
// dashboard-model.ts values (types only), so that file can import it for its ZONES
// entry without a cycle. dashboard-model.ts's `deriveFeed` turns the chat's messages
// into `FeedCandidate`s with its own liveness rules (ownBlockerLive, subBlockerLive,
// the answers model); this file folds one turn's sends into one row, applies Joe's
// dismissals and says which rows are live and which sit behind the eye.

import type { ChatDetail } from "../chat-details";

/** The kind's edge colour, as a theme token name (feed-card.css maps each to `--color-*`). */
export type FeedTone = "primary" | "danger" | "border" | "warning" | "success";

export type FeedKind = "answer" | "blocker" | "do_this" | "draft" | "preview" | "report" | "other";

/** The chat that wrote a row: the right-click menu and the Context fold's link go to it. */
export interface FeedWriter {
  /** Null on a plain chat's own row, where the dashboard's own session id stands in later. */
  id: string | null;
  name: string;
  /** Written by the chat this dashboard shows (not one of its subs). */
  own: boolean;
}

export interface FeedCandidate {
  /** `waitingKey`-shaped: the send_message tool_use id or the sub card's id. The dismiss mark is stored under it. */
  key: string;
  kind: FeedKind;
  tone: FeedTone;
  verdict: string;
  text: string;
  /** When it was written (ms), 0 when nothing says. */
  at: number;
  writer: FeedWriter;
  /** A hand-off still being checked: draws a spinner and cannot be dismissed. */
  live: boolean;
  /** The row's turn: sends of one writer, one tone and one turn fold into one row. Null never folds. */
  turn: string | null;
  /** Why a rule cleared the row ("Read", "You replied", "Resolved"), null while it stands; see `staysCleared`. */
  cleared: string | null;
  /** A rule clearing this row does not hide it: it stays in the list, dimmed and marked resolved, until Joe dismisses it. */
  staysCleared?: boolean;
  /** Only a draft row: its id in the drafts store, for Open in Drafts. */
  draftId?: string | null;
  /** Only a preview row: the slug of the page to show. */
  previewSlug?: string;
  /** A reply that rode a question card: the HTML it was shown with, drawn in the open row. */
  replyPreview?: string;
  /** The key `feed_context` finds the row's turn by (a send_message tool_use id); null when the row has none. */
  contextKey: string | null;
  /** Joe's message the row answers, as the answers model read it: stands in for the transcript's when no key can find it (a sub's answer with no hand-off call). */
  joeText?: string | null;
  /** A sub's row no message of Joe's reached: the task the sub started for, which the fold shows as "Started for: ...". */
  startedFor?: string | null;
  /** Position in the chat's rows: breaks a tie between two rows with the same time. */
  order: number;
  /** The message's `details`: what its `[label](#d:id)` links open. Only the row's own message defines them. */
  details?: ChatDetail[];
}

export interface FeedRow extends FeedCandidate {
  /** How many earlier sends of the same turn folded into this row. */
  earlier: number;
  /** Those sends, newest first: never drawn, but they leave with the row, so the recap reads them. */
  folded?: FeedCandidate[];
  /** Why the row sits behind the eye ("Dismissed", "Read"); null on a live row. */
  reason: string | null;
}

export interface FeedMarks {
  /** Row keys Joe dismissed (daemon-side per chat, plus a localStorage set not yet uploaded). */
  dismissed: ReadonlySet<string>;
  /** Row keys Joe restored: they stay live even when a rule would clear them. */
  restored: ReadonlySet<string>;
}

export interface FeedState {
  /** Rows to draw, newest first. */
  live: FeedRow[];
  /** Rows behind the eye (dismissed by hand or cleared by a rule), newest first. */
  hidden: FeedRow[];
}

/** The eye never lists more than this many: it is a way back, not a history. */
export const FEED_HIDDEN_MAX = 40;

export const NO_MARKS: FeedMarks = { dismissed: new Set(), restored: new Set() };

const byNewest = (a: FeedCandidate, b: FeedCandidate): number => (b.at - a.at) || (b.order - a.order);

/** One turn's sends from one writer in one tone are one row: the latest, with a count of the rest. */
function foldTurns(cands: readonly FeedCandidate[]): FeedRow[] {
  const groups = new Map<string, FeedCandidate[]>();
  const loose: FeedCandidate[] = [];
  for (const c of cands) {
    if (c.turn === null || c.live || c.kind === "draft" || c.kind === "preview") {
      loose.push(c);
      continue;
    }
    const g = `${c.writer.id ?? "own"}|${c.turn}|${c.tone}`;
    const list = groups.get(g);
    if (list) list.push(c);
    else groups.set(g, [c]);
  }
  const rows: FeedRow[] = loose.map((c) => ({ ...c, earlier: 0, reason: null }));
  for (const list of groups.values()) {
    const sorted = [...list].sort(byNewest);
    const top = sorted[0]!;
    // The row stands while its latest send stands; the earlier ones ride in its count.
    rows.push({ ...top, earlier: sorted.length - 1, ...(sorted.length > 1 ? { folded: sorted.slice(1) } : {}), reason: null });
  }
  return rows;
}

/** Joe's marks and the rules' clears applied: live rows first, then the eye's. */
export function buildFeed(cands: readonly FeedCandidate[], marks: FeedMarks = NO_MARKS): FeedState {
  const live: FeedRow[] = [];
  const hidden: FeedRow[] = [];
  for (const row of foldTurns(cands)) {
    const restored = marks.restored.has(row.key);
    if (marks.dismissed.has(row.key) && !row.live) hidden.push({ ...row, reason: "Dismissed" });
    else if (isUnseenCleared(row)) live.push({ ...row, tone: "border" });
    else if (row.cleared && !restored && !row.live) hidden.push({ ...row, reason: row.cleared });
    else live.push(row);
  }
  live.sort(byNewest);
  hidden.sort(byNewest);
  return { live, hidden: hidden.slice(0, FEED_HIDDEN_MAX) };
}

/** A row of the list that a rule cleared and Joe has not dismissed: he sees it, but nothing waits on him. */
export function isUnseenCleared(row: FeedCandidate & { reason?: string | null }): boolean {
  return !!row.staysCleared && row.cleared !== null && !row.reason;
}

/** The header's Recap & dismiss takes these: every live row that can be dismissed. */
export function dismissableKeys(rows: readonly FeedRow[]): string[] {
  return rows.filter((r) => !r.live).map((r) => r.key);
}

/** The local day a row falls on, for the dividers: "Today", "Yesterday", else "Nov 27". */
export function dayLabel(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const d = new Date(ms);
  const n = new Date(now);
  const day = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(n) - day(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  const sameYear = d.getFullYear() === n.getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

/** The rows span more than one day, so the list draws a divider where the day changes. */
export function spansDays(rows: readonly FeedRow[], now = Date.now()): boolean {
  const days = new Set(rows.filter((r) => r.at > 0).map((r) => dayLabel(r.at, now)));
  return days.size > 1;
}
