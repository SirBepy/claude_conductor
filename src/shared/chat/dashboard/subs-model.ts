// What the dashboard knows about a chat's subs, pure so it tests on plain arrays:
// each sub's state, the counts the Plan card's foot says, and the words for a time.

/** The sub list keeps a finished sub for an hour after it finished, then folds it. A DISPLAY rule
 *  only: nothing here closes a sub, so a folded sub stays resumable and keeps its context. */
export const FINISHED_KEEP_MS = 60 * 60 * 1000;

/** What a sub is doing, honestly: `working` means a turn is running. Queued (no
 *  process yet), waiting (it said what it waits for and ended its turn), paused, at
 *  its usage limit and stopped-without-finishing are the five ways a sub is NOT
 *  making progress (docs/chat-dashboard-design.md, "Seeing what subs are doing");
 *  each draws a dim ring and a corner glyph. */
export type SubCardKind = "asking" | "working" | "queued" | "waiting" | "paused" | "limited" | "stopped" | "finished";

/** The kinds that are not progressing and not asking: the dim ring plus glyph. */
export const IDLE_KINDS: ReadonlySet<SubCardKind> = new Set<SubCardKind>(["queued", "waiting", "paused", "limited", "stopped"]);

/** What the avatar's hover card says about a sub. Plain data so the card is a
 *  pure string function (views/sessions/sidebar-hover-card-html.ts). */
export interface SubHover {
  /** The state in words: "Working", "Queued", "Paused", "Usage limit", "Stopped without finishing". */
  stateWord: string;
  /** The plan step it is on: `{ n: 3, total: 6, text: "Wire the footer" }`. */
  step: { n: number; total: number; text: string } | null;
  /** Its latest tool call in words and when (epoch ms): "Editing footer.css". */
  action: { text: string; at: number } | null;
  /** A queued sub: what it waits for, its place in the writer line (1 = next) and who holds the slot. */
  queue: { waitingFor: string | null; place: number | null; behind: string | null } | null;
  /** Epoch ms a usage-limited sub resumes, or null when unknown. */
  resetsAt: number | null;
  /** Gaming mode parked it rather than Joe pausing it. */
  gaming: boolean;
  /** A waiting sub: what it said it waits for, a sibling's name or its own words. */
  waitsFor?: string | null;
}

export interface SubCardItem {
  id: string;
  name: string;
  kind: SubCardKind;
  /** Being closed: it reads green like a finished one but is not finished yet. */
  closing: boolean;
  model: string;
  effort: string;
  /** "step 3 of 6", "needs your input": the state in words. */
  progress: string;
  /** ISO start of the sub's row, for the run time. */
  startedAt: string | null;
  /** Epoch ms of the sub's latest finish, or null when nothing dates it. */
  finishedAt: number | null;
  /** The ring the avatar draws (a RingSpec of views/sessions/sidebar-ring.ts;
   *  opaque here, the model never reads it). */
  ring: unknown;
  /** The hover card's lines. Absent on an item built by a caller that only needs the state. */
  hover?: SubHover;
  /** Joe paused it himself (a freeze the app did not set), whatever its `kind` says: a queued sub
   *  stays queued under his pause. Absent otherwise. */
  pausedByYou?: boolean;
  /** The ids of the subs a queued or waiting sub waits for. Absent when it waits for no sub. */
  waitsOn?: string[];
  /** Every step of the sub's own plan, whatever its state, so a finished chat on the Plan card can
   *  still open its steps. */
  steps?: { text: string; status: string }[] | null;
}

/** A finished sub is past its hour only when its finish time is KNOWN to be old.
 *  One with no date is kept out of the way (older than anything we can prove),
 *  except while it is still closing. */
export function isFolded(it: Pick<SubCardItem, "kind" | "closing" | "finishedAt">, now: number): boolean {
  if (it.kind !== "finished" || it.closing) return false;
  if (it.finishedAt === null) return true;
  return now - it.finishedAt >= FINISHED_KEEP_MS;
}

/** What a queued sub's row words name: the daemon writes "waiting for header". */
export const waitTarget = (words: string): string => words.trim().replace(/^waiting (?:for|on) /i, "");

/** The one line saying why a sub is not progressing, or what a working one last did. */
export function subWhy(it: Pick<SubCardItem, "kind" | "progress" | "hover">, now: number = Date.now()): string {
  const h = it.hover;
  switch (it.kind) {
    case "asking":
      return "Needs your answer";
    case "queued": {
      const q = h?.queue;
      if (!q) return "Queued";
      const who = q.waitingFor === null ? q.behind : waitTarget(q.waitingFor);
      const place = q.place === null ? "" : q.place === 1 ? "next in line" : `${q.place} in line`;
      return who ? `Waits for ${who}${place ? `, ${place}` : ""}` : place ? `Queued, ${place}` : "Queued";
    }
    case "waiting":
      return h?.waitsFor ? `Waits for ${h.waitsFor}` : "Waiting";
    case "paused":
      return h?.gaming ? "Paused while you game" : "Paused";
    case "limited": {
      const t = h?.resetsAt ?? null;
      if (t === null || t <= now) return "At its usage limit";
      return `Usage limit, back at ${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    }
    case "stopped":
      return "Stopped without finishing";
    default:
      return h?.action?.text ?? it.progress;
  }
}

// ---- Counts ------------------------------------------------------------------------

/** How many subs are in each unfinished state. */
export type SubCounts = Record<Exclude<SubCardKind, "finished">, number>;

/** The counts of a chat's unfinished subs, or null when it has none (every sub finished, or no
 *  subs), which is when the Plan card's foot keeps its plain idle line. */
export function countSubs(items: ReadonlyArray<Pick<SubCardItem, "kind">>): SubCounts | null {
  const c: SubCounts = { working: 0, asking: 0, queued: 0, waiting: 0, paused: 0, limited: 0, stopped: 0 };
  let any = false;
  for (const i of items) {
    if (i.kind === "finished") continue;
    c[i.kind] += 1;
    any = true;
  }
  return any ? c : null;
}

const COUNT_WORDS: ReadonlyArray<readonly [keyof SubCounts, string]> = [
  ["working", "working"], ["asking", "asking"], ["queued", "queued"], ["waiting", "waiting"], ["paused", "paused"], ["limited", "at usage limit"], ["stopped", "stopped"],
];

/** "2 working · 2 asking · 2 queued · 3 stopped": the states with nobody in them are left out. */
export function subCountsText(c: SubCounts): string {
  return COUNT_WORDS.filter(([k]) => c[k] > 0).map(([k, word]) => `${c[k]} ${word}`).join(" · ");
}

/** "18s ago", "4m ago", "2h ago": how long since a sub's last action. */
export function formatActionAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

/** "mm:ss" under an hour, "h:mm:ss" past it. */
export function formatRunTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
