// The merged Plan card's rows (docs/architecture/chat-dashboard.md, "Plan card features"): a main
// chat's subs grouped into one line per feature, each drawn as a trail of one icon per chat. Pure,
// so it tests on plain arrays; dashboard-model.ts feeds it the subs and the facts it reads off the
// transcript (todo ids, finish verdicts), the view feeds it the kinds the daemon stored.

import { guessKind, type ChatKind } from "../chat-kinds";
import { ticketIdIn, type TrackerMark } from "../../tracker-icons";
import { subWhy, waitTarget, type SubCardItem, type SubCardKind } from "./subs-model";

/** What a chat's icon says. The colour tokens only know four states; a waiting, paused, usage-limited
 *  or stopped chat is `idle` (drawn grey like a queued one, its tooltip names the real state). */
export type ChatState = "queued" | "working" | "asking" | "done" | "idle";

const STATE_OF: Record<SubCardKind, ChatState> = {
  asking: "asking", working: "working", queued: "queued", finished: "done", waiting: "idle", paused: "idle", limited: "idle", stopped: "idle",
};

export interface FeatureChat {
  id: string;
  name: string;
  kind: ChatKind;
  state: ChatState;
  /** What the chat is doing, or what it waits on, in a line ("Waits for header, next in line"). */
  why: string;
  /** Its own plan, in order, or null when it has none. */
  steps: { text: string; status: string }[] | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** The sub item the row came from, for the hover card and the menu. */
  item: SubCardItem;
  /** Its latest finish verdict, the line a Done chat row ends with; null while it has none. */
  verdict: string | null;
  /** Only the done history still knows it: the sub's chat was dismissed (or auto-closed), so it has
   *  no live card, hover or context menu, and opening it goes through history. */
  gone: boolean;
}

export interface FeatureTicket {
  id: string;
  tracker: TrackerMark;
  /** The ticket's address when the chat's links name it, else null (the icon then copies the id). */
  url: string | null;
}

export interface FeatureRow {
  /** `todo:<id>`, `ticket:<id>`, `feature:<name>`, `task:<name>` or `chat:<id>`: stable across redraws. */
  key: string;
  title: string;
  todoId: string | null;
  ticket: FeatureTicket | null;
  /** Finished, asking, working, then queued or paused; start order within each (`byTrailOrder`). */
  chats: FeatureChat[];
  /** The line sits under Queued, without a time: a chat of it is queued or waiting, none works or
   *  asks, and Joe did not pause it. */
  inQueue: boolean;
  /** Joe paused an unfinished chat of it and nothing in it works: the time column shows a pause mark. */
  paused: boolean;
  /** A Queued line: the keys of the Doing lines holding the subs it waits for. */
  after?: string[];
  /** A Queued line: what it waits for that no Doing line holds, in words. */
  outside?: string[];
  /** When the feature started: its earliest chat's start, null while all are queued with no date. */
  startedAt: number | null;
  /** When the feature finished: its latest chat's finish once EVERY chat has finished (a Done line),
   *  else null. A feature whose finished chats all lack a date leaves it null, so the line sorts last. */
  doneAt: number | null;
  /** A Done line's local day (its midnight, 0 when no finish time is known); unset on a Doing line. */
  day?: number;
}

export interface FeaturesState {
  /** The Doing lines: the running ones, oldest start first, then the Queued ones in queue order. */
  rows: FeatureRow[];
  /** The Done lines, newest first (`buildDoneFeatures`). */
  done?: FeatureRow[];
  /** The daemon holds finished subs older than the ones `done` was built from. */
  olderDone?: boolean;
  /** No row yet only because a sub's brief is still being read: the Plan card is not drawn (an empty
   *  note would flash before the lines), where `rows: []` alone is "no chats in progress". */
  pending?: boolean;
}

/** One finished sub as the daemon's history lists it (`list_done_history`, `daemon/subchats/done_history.rs`).
 *  It outlives the chat: a sub dismissed or auto-closed is still here. */
export interface DoneSubRecord {
  sub_id: string;
  name: string;
  finished_at: number;
  verdict: string;
  tone?: string | null;
  model?: string | null;
  effort?: string | null;
  kind?: string | null;
  feature?: string | null;
}

/** What the builder needs to know about one sub besides its card item. */
export interface FeatureSource {
  item: SubCardItem;
  /** The todo id its name or finish verdict carries (dashboard-model.ts `todoIdOf`). */
  todoId: string | null;
  /** The feature's name: the sub's own name with ids and separators dropped. */
  title: string;
  /** The kind the daemon stored on the sub's brief, once read. */
  storedKind?: ChatKind | null;
  /** The feature the main chat named on the sub's brief (`spawn_chat`'s `feature`), once read: every sub
   *  with the same one is one line, titled with it, whatever the subs are called. */
  storedFeature?: string | null;
  /** The sub's latest finish verdict, a second place a ticket id is named. */
  verdict?: string | null;
  /** The item was made from the done history alone (`FeatureChat.gone`). */
  gone?: boolean;
}

const ms = (iso: string | null): number | null => {
  const t = Date.parse(iso ?? "");
  return Number.isNaN(t) ? null : t;
};

/** A feature's name without its ticket id: the id is an icon under the name, and taskTitle has already
 *  read the id's dash as a space ("Sc 56709 Invite modal"). The title stays whole when nothing else is left. */
function withoutTicket(title: string, id: string | null): string {
  if (!id) return title;
  const spelled = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[-\\s]");
  const plain = title.replace(new RegExp(`(?<![A-Za-z0-9])${spelled}(?![0-9A-Za-z])`, "i"), " ").replace(/\s+/g, " ").replace(/^[\s:.,-]+|[\s:.,-]+$/g, "");
  return plain ? plain[0]!.toUpperCase() + plain.slice(1) : title;
}

type TicketUrl = (ticket: { id: string; tracker: TrackerMark }) => string | null;

/** The words a name shares with its siblings before a numbering marker: "bridge sub 3 detector" and
 *  "Bridge-sub-4" both lead with "bridge". The markers are "sub N", "step N", "part N", "round N" and
 *  "N of M"; a name that starts with its marker, or has none, has no leading phrase. */
const MARKERS = [/(?<![a-z0-9])(?:sub|step|part|round)\s*\d+(?![a-z0-9])/i, /(?<![a-z0-9])\d+\s*of\s*\d+(?![a-z0-9])/i];

/** A lone job-type word is no feature name: "review round 2" and "fix sub 3" of two jobs must not meet. */
const GENERIC = new Set(["review", "fix", "build", "test", "update", "plan", "research", "release", "gate", "triage", "errand", "talk", "check", "refactor", "docs"]);

export function leadingPhrase(name: string): string | null {
  const plain = name.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  let end = -1;
  for (const re of MARKERS) {
    const at = plain.search(re);
    if (at > 0 && (end < 0 || at < end)) end = at;
  }
  if (end < 0) return null;
  const phrase = plain.slice(0, end).replace(/^[\s:.,]+|[\s:.,]+$/g, "");
  // "Step 3 of 5 bridge" has a marker first: the "Step" before "3 of 5" is no feature.
  return phrase.length >= 2 && !/^(?:sub|step|part|round)$/i.test(phrase) && !GENERIC.has(phrase.toLowerCase()) ? phrase[0]!.toUpperCase() + phrase.slice(1) : null;
}

/** Where a sub's line comes from, strongest first: the feature its brief names, else its todo or
 *  ticket id, the phrase its name shares with its siblings, its own title, else nothing (it stands alone). */
interface Placement {
  /** Its todo or ticket id. */
  hard: string | null;
  soft: string;
  /** The line's title when this sub says what the feature is called; null leaves it to the first chat. */
  label: string | null;
  /** How strong `label` is: a named feature outranks a phrase read off a name. */
  named: boolean;
}

function placeOf(s: FeatureSource): Placement {
  const ticket = ticketIdIn(s.item.name) ?? ticketIdIn(s.verdict ?? "");
  const hard = s.todoId ? `todo:${s.todoId}` : ticket ? `ticket:${ticket.id.toLowerCase()}` : null;
  const feature = (s.storedFeature ?? "").replace(/\s+/g, " ").trim();
  if (feature) return { hard, soft: `feature:${feature.toLowerCase()}`, label: feature, named: true };
  const phrase = leadingPhrase(s.item.name);
  if (phrase) return { hard, soft: `task:${phrase.toLowerCase()}`, label: phrase, named: false };
  const named = s.title.toLowerCase();
  // An unnamed chat shows as "New chat": that is no feature name, so each stands alone.
  return { hard, soft: named && named !== "new chat" ? `task:${named}` : `chat:${s.item.id}`, label: null, named: false };
}

const URGENCY: Record<ChatState, number> = { asking: 0, working: 1, queued: 2, idle: 2, done: 3 };

/** A chat's own time: when it started, or when it finished for one only the history knows. */
const timeOf = (c: FeatureChat): number => c.startedAt ?? c.finishedAt ?? Number.MAX_SAFE_INTEGER;

const TRAIL_PLACE: Record<ChatState, number> = { done: 0, asking: 1, working: 2, queued: 3, idle: 3 };

/** The order of a line's trail and of its chat dropdown: done (oldest first), asking, working, queued
 *  (Joe, 2026-12-04, replacing his done-last order of 2026-12-02). */
const byTrailOrder = (a: FeatureChat, b: FeatureChat): number => TRAIL_PLACE[a.state] - TRAIL_PLACE[b.state] || timeOf(a) - timeOf(b) || a.name.localeCompare(b.name);

const isFeatureKey = (key: string): boolean => key.startsWith("feature:");

/** The key of the line each sub goes on. A sub that names a feature is on that feature's line whatever
 *  todo and ticket ids it carries (Joe, 2026-12-05), and a sub with none joins the feature of a sub
 *  carrying its id. Two features never merge through an id: one a verdict only mentions is no proof
 *  they are one job. `byStart` is oldest first, so the first sub to claim an id or phrase keeps it. */
function lineKeys(byStart: readonly FeatureSource[], places: ReadonlyMap<FeatureSource, Placement>): Map<FeatureSource, string> {
  // A todo or ticket id names the job for every unfeatured sub that shares its leading phrase, so a sub
  // whose finish verdict is the only place the id appears does not split off from its siblings.
  const idOfSoft = new Map<string, string>();
  for (const s of byStart) {
    const p = places.get(s)!;
    if (p.hard && p.label !== null && !idOfSoft.has(p.soft)) idOfSoft.set(p.soft, p.hard);
  }
  // A main chat that names the feature on only some subs: a sub with no feature joins the feature line
  // of a sibling whose name leads with the same phrase.
  const featureOfPhrase = new Map<string, string>();
  for (const s of byStart) {
    const p = places.get(s)!;
    const phrase = p.named ? leadingPhrase(s.item.name) : null;
    if (phrase && !featureOfPhrase.has(`task:${phrase.toLowerCase()}`)) featureOfPhrase.set(`task:${phrase.toLowerCase()}`, p.soft);
  }
  const softOf = new Map(byStart.map((s) => {
    const p = places.get(s)!;
    return [s, p.named ? p.soft : (featureOfPhrase.get(p.soft) ?? p.soft)] as const;
  }));
  // An id in a name claims ahead of one only a verdict mentions: a verdict often names a follow-up.
  const inName = (s: FeatureSource): boolean => (s.todoId ? s.item.name.toLowerCase().includes(s.todoId) : ticketIdIn(s.item.name) !== null);
  const featureOfId = new Map<string, string>();
  for (const s of [...byStart].sort((a, b) => Number(inName(b)) - Number(inName(a)))) {
    const hard = places.get(s)!.hard;
    const soft = softOf.get(s)!;
    if (hard && isFeatureKey(soft) && !featureOfId.has(hard)) featureOfId.set(hard, soft);
  }
  return new Map(byStart.map((s) => {
    const soft = softOf.get(s)!;
    if (isFeatureKey(soft)) return [s, soft] as const;
    const base = places.get(s)!.hard ?? idOfSoft.get(soft) ?? soft;
    return [s, featureOfId.get(base) ?? base] as const;
  }));
}

/** Every group of subs as a row, finished or not: Doing keeps the ones with a chat left to follow and
 *  Done the ones whose every chat finished, so a feature keeps its title and ids when it moves. */
function groupRows(sources: readonly FeatureSource[], ticketUrl: TicketUrl): FeatureRow[] {
  const startOf = (s: FeatureSource): number => ms(s.item.startedAt) ?? Number.MAX_SAFE_INTEGER;
  const places = new Map(sources.map((s) => [s, placeOf(s)] as const));
  // A sub only the history knows has no start, so its finish places it: one that started after that
  // finish never claims an id or phrase ahead of it.
  const claimOf = (s: FeatureSource): number => ms(s.item.startedAt) ?? s.item.finishedAt ?? Number.MAX_SAFE_INTEGER;
  const keys = lineKeys([...sources].sort((a, b) => claimOf(a) - claimOf(b)), places);
  const groups = new Map<string, FeatureSource[]>();
  for (const s of sources) {
    const key = keys.get(s)!;
    const g = groups.get(key);
    if (g) g.push(s);
    else groups.set(key, [s]);
  }
  const rows: FeatureRow[] = [];
  for (const [key, g] of groups) {
    const chats = g.map((s): FeatureChat => ({
      id: s.item.id,
      name: s.item.name,
      kind: s.storedKind ?? guessKind(s.item.name),
      state: STATE_OF[s.item.kind],
      why: subWhy(s.item),
      steps: s.item.steps && s.item.steps.length > 0 ? s.item.steps : null,
      startedAt: ms(s.item.startedAt),
      finishedAt: s.item.finishedAt,
      item: s.item,
      verdict: s.verdict?.trim() || null,
      gone: s.gone === true,
    })).sort(byTrailOrder);
    const byStart = [...g].sort((a, b) => startOf(a) - startOf(b));
    // The first chat to start names the feature: a later review or fix chat is the same job. A name the
    // main chat gave the feature outranks that, and a phrase read off the names outranks a lone title,
    // but only on a line whose key is that phrase: a todo's line with no named feature keeps the title it always had.
    const first = byStart[0]!;
    const labelled = byStart.find((s) => places.get(s)!.named) ?? (key.startsWith("task:") ? byStart.find((s) => places.get(s)!.label) : undefined);
    const label = labelled ? places.get(labelled)!.label : null;
    const named = g.map((s) => ticketIdIn(s.item.name) ?? ticketIdIn(s.verdict ?? "")).find((t) => t !== null) ?? null;
    const ticket = named ? { ...named, url: ticketUrl(named) } : null;
    const starts = chats.map((c) => c.startedAt).filter((t): t is number => t !== null);
    const finished = g.every((s) => s.item.kind === "finished");
    const ends = chats.map((c) => c.finishedAt).filter((t): t is number => t !== null);
    const paused = chats.some((c) => c.state !== "done" && c.item.pausedByYou === true) && !chats.some((c) => c.state === "working");
    rows.push({
      key,
      title: withoutTicket(label || first.title || first.item.name, named?.id ?? null),
      todoId: g.find((s) => s.todoId)?.todoId ?? null,
      ticket,
      chats,
      inQueue: !paused && !chats.some((c) => c.state === "working" || c.state === "asking") && chats.some(waits),
      paused,
      startedAt: starts.length > 0 ? Math.min(...starts) : null,
      doneAt: finished && ends.length > 0 ? Math.max(...ends) : null,
    });
  }
  return rows;
}

const isFinishedRow = (r: FeatureRow): boolean => r.chats.every((c) => c.state === "done");

/** Queued, or waiting for something it named. */
const waits = (c: FeatureChat): boolean => c.item.kind === "queued" || c.item.kind === "waiting";

/** The words for a chat's wait, for when no line can be lit for it. */
function waitWords(item: SubCardItem): string | null {
  if (item.kind === "waiting") return item.hover?.waitsFor ?? null;
  const q = item.hover?.queue;
  return q?.waitingFor ? waitTarget(q.waitingFor) : (q?.behind ?? null);
}

/** Writes onto every Queued line what it waits for: the other lines holding the subs its chats
 *  named, and in words a wait no line holds (outside the app, or a sub of another chat). */
function linkWaits(rows: readonly FeatureRow[]): void {
  const lineOf = new Map(rows.flatMap((r) => r.chats.map((c) => [c.id, r.key] as const)));
  // A start that waits for several subs still names the ones that finished.
  const done = new Set(rows.flatMap((r) => r.chats.filter((c) => c.state === "done").map((c) => c.id)));
  for (const row of rows) {
    if (!row.inQueue) continue;
    const after = new Set<string>();
    const outside = new Set<string>();
    for (const c of row.chats.filter(waits)) {
      const ids = c.item.waitsOn ?? [];
      for (const id of ids) {
        const line = lineOf.get(id);
        if (line && line !== row.key && !done.has(id)) after.add(line);
      }
      const words = ids.some((id) => lineOf.has(id)) ? null : waitWords(c.item);
      if (words) outside.add(words);
    }
    row.after = [...after];
    row.outside = [...outside];
  }
}

/** What pointing at a line shows: the lines it waits for, with a tip for a wait no line holds; for a
 *  line that waits for nothing, the lines queued up behind it. */
export function waitsOf(rows: readonly FeatureRow[], key: string): { lit: FeatureRow[]; tip: string | null } {
  const row = rows.find((r) => r.key === key);
  if (!row) return { lit: [], tip: null };
  const after = row.after ?? [];
  const outside = row.outside ?? [];
  if (after.length === 0 && outside.length === 0) return { lit: rows.filter((r) => r.after?.includes(key)), tip: null };
  return { lit: rows.filter((r) => after.includes(r.key)), tip: outside.length > 0 ? `Waits for ${outside.join(", ")}` : null };
}

/** A named feature's line holds every chat it ever had, the ones only the history knows included, so it
 *  says at a glance whether the whole job is done (Joe, 2026-12-05). Those lines, and the subs and
 *  history that are on none of them. */
function splitFeatured(live: readonly FeatureSource[], history: readonly FeatureSource[], ticketUrl: TicketUrl): { featured: FeatureRow[]; live: FeatureSource[]; history: FeatureSource[] } {
  const featured = groupRows([...live, ...history], ticketUrl).filter((r) => isFeatureKey(r.key));
  const taken = new Set(featured.flatMap((r) => r.chats.map((c) => c.id)));
  const rest = (list: readonly FeatureSource[]): FeatureSource[] => list.filter((s) => !taken.has(s.item.id));
  return { featured, live: rest(live), history: rest(history) };
}

/** Features that still have a chat to follow: one whose every chat finished is a Done line. */
export function buildFeatures(sources: readonly FeatureSource[], ticketUrl: TicketUrl = () => null, history: readonly FeatureSource[] = []): FeaturesState | null {
  const split = splitFeatured(sources, history, ticketUrl);
  const rows = [...split.featured, ...groupRows(split.live, ticketUrl)].filter((r) => !isFinishedRow(r));
  if (rows.length === 0) return null;
  const place = (r: FeatureRow): number => Math.min(...r.chats.map((c) => c.item.hover?.queue?.place ?? Number.MAX_SAFE_INTEGER));
  const byStart = (a: FeatureRow, b: FeatureRow): number => (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER);
  const queued = rows.filter((r) => r.inQueue).sort((a, b) => place(a) - place(b) || byStart(a, b));
  const running = rows.filter((r) => !r.inQueue).sort(byStart);
  const ordered = [...running, ...queued];
  linkWaits(ordered);
  return { rows: ordered };
}

/** The local midnight of a time, 0 for none: the key a Done line's day goes by. */
export function dayOf(at: number | null): number {
  return at === null ? 0 : new Date(at).setHours(0, 0, 0, 0);
}

/** The Done lines, newest first, an unknown day last. A named feature is one line, under the day its
 *  last chat finished, once every chat of it has. Any other line is one per day it finished chats on,
 *  so a day shows what was done that day however long ago (Joe, 2026-12-02). `live` are the main
 *  chat's subs, `history` the finished ones only the daemon still knows. A live sub of a line that is
 *  still going stays on its Doing line. */
export function buildDoneFeatures(live: readonly FeatureSource[], ticketUrl: TicketUrl = () => null, history: readonly FeatureSource[] = []): FeatureRow[] {
  const split = splitFeatured(live, history, ticketUrl);
  const finished = new Set(groupRows(split.live, ticketUrl).filter(isFinishedRow).flatMap((r) => r.chats.map((c) => c.id)));
  const days = new Map<number, FeatureSource[]>();
  for (const s of [...split.live.filter((x) => finished.has(x.item.id)), ...split.history]) {
    const day = dayOf(s.item.finishedAt);
    const list = days.get(day);
    if (list) list.push(s);
    else days.set(day, [s]);
  }
  const onDay = (r: FeatureRow, day: number): FeatureRow => ({ ...r, key: `done:${day}:${r.key}`, day });
  return [
    ...split.featured.filter(isFinishedRow).map((r) => onDay(r, dayOf(r.doneAt))),
    ...[...days].flatMap(([day, sources]) => groupRows(sources, ticketUrl).map((r) => onDay(r, day))),
  ].sort((a, b) => b.day! - a.day! || (b.doneAt ?? 0) - (a.doneAt ?? 0) || a.title.localeCompare(b.title));
}

/** The chat a feature shows when Joe has not picked one: the one needing him, then a working one,
 *  then a paused or queued one, else the one that finished last. */
export function activeChatOf(row: FeatureRow): FeatureChat {
  const by = (st: ChatState): FeatureChat | undefined => row.chats.find((c) => c.state === st);
  const latest = (): FeatureChat => row.chats.reduce((a, c) => ((c.finishedAt ?? 0) >= (a.finishedAt ?? 0) ? c : a));
  return by("asking") ?? by("working") ?? by("idle") ?? by("queued") ?? latest();
}

/** A line's age in the 31px time column: "now", "12m", "5h", "1d", then months and years. */
export function shortAge(at: number, now: number): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}h`;
  const days = Math.floor(min / (24 * 60));
  if (days < 60) return `${days}d`;
  return days < 365 ? `${Math.floor(days / 30)}mo` : `${Math.floor(days / 365)}y`;
}

/** Icon slots a feature line's trail has at the card's width, a +N chip counting as one. The board's
 *  three sizes leave the name about 100px at each (506, 386 and 326px of line). Unmeasured (0, a
 *  detached host) reads as the widest. */
export function trailSlots(lineWidth: number): number {
  if (lineWidth <= 0 || lineWidth >= 450) return 8;
  return lineWidth >= 360 ? 7 : 5;
}

/** What a trail draws: `rest` is folded into the one +N at its start, `shown` are the icons after it. */
export interface TrailFold {
  shown: FeatureChat[];
  rest: FeatureChat[];
}

/** The state a +N takes its colour from: the most urgent chat inside it. */
export function mostUrgent(chats: readonly FeatureChat[]): ChatState {
  return chats.reduce<ChatState>((a, c) => (URGENCY[c.state] < URGENCY[a] ? c.state : a), "done");
}

/** A line with more chats than fit `slots` folds the surplus into one +N, which takes a slot itself.
 *  The finished fold first, oldest first, then the queued or paused from the end of the order, then the
 *  working, and a question only when nothing else is left (Joe, 2026-12-04). */
export function foldTrail(chats: readonly FeatureChat[], slots: number): TrailFold {
  if (chats.length <= slots) return { shown: [...chats], rest: [] };
  const of = (...states: ChatState[]): FeatureChat[] => chats.filter((c) => states.includes(c.state));
  const foldFirst = [...of("done"), ...of("queued", "idle").reverse(), ...of("working").reverse(), ...of("asking").reverse()];
  const folded = new Set(foldFirst.slice(0, chats.length - Math.max(slots - 1, 0)));
  return { shown: chats.filter((c) => !folded.has(c)), rest: chats.filter((c) => folded.has(c)) };
}
