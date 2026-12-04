// Where a reply to a Feed row goes (docs/chat-dashboard-feed-spec.md, section 7). Pure, so the
// routing and its fallback are tested without a document:
//
//   written by this chat              -> this chat, led by `> Re: <verdict>`
//   written by a live or finished sub -> that sub only (the main chat is not told, and its
//                                        transcript gets no line)
//   written by a sub that is closed,
//   merged or gone                    -> this chat, led by `> Re: <verdict> (from <sub>)`; the sub
//                                        is never woken

import type { FeedRow, FeedTone } from "../../../shared/chat/dashboard/feed-model";
import type { ReplyTarget } from "../../../shared/chat/composer";
import type { SubCardEntry } from "../../../shared/chat/subchat-cards";
import type { ContentBlock, Instance } from "../../../types/ipc.generated";
import { rowSnippet, rowVerdict } from "./feed-html";

export type ReplyPlan =
  | { to: "own"; lead: string }
  | { to: "sub"; subId: string; name: string }
  | { to: "main"; lead: string; name: string };

/** Longest verdict a quote line carries: the row's own verdict is at most 40 chars, a text's first line is not. */
const VERDICT_MAX = 80;
/** Longest snippet the strip shows (it is one line, clipped by CSS too). */
const QUOTE_MAX = 140;

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}...` : t;
};

/** Whether a sub can still be written to: its row is open, it still belongs to this main chat (a
 *  sub moved to the sidebar is an ordinary chat now) and its branch is not already merged. A
 *  finished sub that has not landed yet still counts: the Plan card's message box writes to it the same way. */
export function subReachable(inst: Pick<Instance, "ended_at" | "subchat_of"> | undefined, mainId: string, merged: boolean): boolean {
  return !!inst && !inst.ended_at && inst.subchat_of === mainId && !merged;
}

/** The subs whose newest finish card says their commits landed. */
export function mergedSubs(cards: readonly SubCardEntry[]): Set<string> {
  const newest = new Map<string, SubCardEntry>();
  for (const c of cards) {
    if (c.kind !== "finish" || !c.sub_id) continue;
    const prev = newest.get(c.sub_id);
    if (!prev || c.ts >= prev.ts) newest.set(c.sub_id, c);
  }
  const out = new Set<string>();
  for (const [id, c] of newest) if (c.facts?.merged === true) out.add(id);
  return out;
}

/** The quote line that leads a reply sent to the main chat. `from` names a sub that is gone. */
export function replyLead(verdict: string, from?: string): string {
  const v = oneLine(verdict, VERDICT_MAX) || "your message";
  return `> Re: ${v}${from ? ` (from ${oneLine(from, 40)})` : ""}`;
}

/** Decides where a reply goes. `reachable` says whether a sub can still be written to: a live or
 *  finished one, not one that is closed, merged or gone. */
export function planReply(row: FeedRow, reachable: (subId: string) => boolean): ReplyPlan {
  const verdict = rowVerdict(row);
  const w = row.writer;
  if (w.own || !w.id) return { to: "own", lead: replyLead(verdict) };
  if (reachable(w.id)) return { to: "sub", subId: w.id, name: w.name };
  return { to: "main", lead: replyLead(verdict, w.name), name: w.name };
}

/** What the Composer's strip shows and how its send is routed. `sendToSub` is the sub message box's
 *  send-or-hold path (sub-composer.ts); `onSent` clears the row. */
export function replyTargetFor(
  row: FeedRow,
  plan: ReplyPlan,
  io: { sendToSub(subId: string, blocks: ContentBlock[]): Promise<void>; onSent(): void },
): ReplyTarget {
  const tone: FeedTone = row.tone;
  const base = { key: row.key, verdict: oneLine(rowVerdict(row), VERDICT_MAX), quote: oneLine(rowSnippet(row), QUOTE_MAX), tone, onSent: io.onSent };
  if (plan.to === "sub") {
    return { ...base, note: `to ${plan.name} only`, lead: null, sendTo: (blocks) => io.sendToSub(plan.subId, blocks) };
  }
  if (plan.to === "main") return { ...base, note: `${plan.name} is gone: to this chat`, lead: plan.lead };
  return { ...base, note: null, lead: plan.lead };
}
