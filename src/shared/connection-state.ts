/**
 * Phone-to-PC link health, fed by the HTTP transport and the global stream and
 * read by the reconnect strip (reconnect-strip.ts). Remote-only by
 * construction: only the phone's transport ever reports into it.
 *
 * Two failure shapes matter after the phone resumes, and they look different:
 *  - the live stream dropped, or requests are erroring/timing out: the link is
 *    down and the strip says it is reconnecting;
 *  - the link looks fine but a request has been in flight for a while: that
 *    request's own progress is shown, so a slow load never looks like a hang.
 */

import type { LoadSnapshot, LoadTracker } from "./load-progress";

/** How long a request may run before the strip mentions it. Warm requests
 *  finish well inside this, so the strip stays out of normal use. */
export const SLOW_REQUEST_MS = 4_000;

/** Methods only ever polled, never waited on by the user. They still report
 *  failures, but a slow one must never raise the "Waiting for your PC" strip.
 *  A method the user ALSO waits on (`list_instances`, `get_session_drafts`)
 *  is not listed: its pollers pass `{ background: true }` per call instead
 *  (CallOptions in transport.ts), so a user-waited load of it still reads as slow. */
export const BACKGROUND_READS: ReadonlySet<string> = new Set([
  // fallback prompt poll (views/sessions/permission-modal/index.ts)
  "list_pending_prompts",
  // refetch on every visibilitychange to visible (views/sessions/hidden-sessions-sync.ts)
  "get_hidden_chats",
  // usage header re-render on a timer and on visibilitychange (views/sessions/usage-dials.ts)
  "get_usage_map",
  "list_accounts",
  // servers chip poll every 8s (views/sessions/statusbar-data.ts, servers-popover.ts)
  "list_project_servers",
  // project face on a sidebar row or card (shared/projects.ts): decoration that
  // fills in whenever it arrives. For a row of a paired machine the PC asks that
  // machine first, so one that is asleep answers seconds late.
  "get_project_icon",
  "get_project_tech",
  // the viewed marks of the chats on screen, re-read every few seconds (views/sessions/chat-seen.ts)
  "chat_seen_list",
]);

/** How long the link must stay ok before a still-pending chat load is called
 *  stalled. Counted only while the link is ok: a down or slow link already has
 *  the strip as its message. */
export const LOAD_STALL_MS = 8_000;

/** What put the link in "reconnecting": the live stream is down, requests are
 *  getting no answer, both, the phone's tunnel itself says no connection to the
 *  PC works, or its session has been detached too long. The strip skips its own
 *  grace for `session`; otherwise only the journal reads it. */
export type DownCause = "stream" | "requests" | "stream+requests" | "tunnel" | "session";

/** How long the phone's session may be detached before the strip says so. The
 *  session holds the page's sockets and requests across the gap, so a redial and
 *  resume inside this is nothing the user has to know about. */
export const SESSION_DETACHED_SHOW_MS = 6_000;

/** How long a reading of the tunnel's state is trusted. It is only read while
 *  something looks wrong, so an old reading says nothing about now. */
export const TUNNEL_STATE_TTL_MS = 3_000;

/** How long failing requests or a down stream are excused while the tunnel says
 *  it is up. A redial plus a replay finishes well inside this. */
export const TUNNEL_UP_TRUST_MS = 30_000;

/** What the Android shell's tunnel last said about the path to the PC. */
export interface TunnelState {
  /** A connection to the PC is open and working. */
  up: boolean;
  /** How long no connection has worked, when `up` is false. */
  downMs: number;
  /** How the tunnel's session to the PC stands; `none` while no session carries
   *  the page. Absent from a shell older than the session states. */
  session?: "attached" | "detached" | "none";
  /** How long the session has been detached, when `session` is `detached`. */
  detachedMs?: number;
}

export type LinkSnapshot =
  | { kind: "ok" }
  | { kind: "reconnecting"; elapsedMs: number; cause: DownCause }
  | { kind: "slow"; elapsedMs: number; method: string; load: LoadSnapshot };

let everLive = false;
let liveDown = false;
let failing = false;
let downSince: number | null = null;
let tunnelState: (TunnelState & { at: number }) | null = null;
let wasDetached = false;
/** When the page last became visible again; 0 if it was never hidden. */
let visibleSince = 0;
const inFlight = new Set<{ method: string; tracker: LoadTracker; startedAt: number }>();

function refreshDownSince(now: number): void {
  const down = (liveDown && everLive) || failing;
  if (down && downSince === null) downSince = now;
  if (!down) downSince = null;
}

/** The global stream opened (or a frame arrived on it). */
export function markLiveUp(now = Date.now()): void {
  everLive = true;
  liveDown = false;
  refreshDownSince(now);
}

/** The global stream closed or went stale. Ignored until it has been up once,
 *  so the cold-boot overlay is never doubled by a "reconnecting" strip. */
export function markLiveDown(now = Date.now()): void {
  liveDown = true;
  refreshDownSince(now);
}

/** A request failed at the network level (no HTTP response, or it timed out). */
export function reportRequestFailure(now = Date.now()): void {
  failing = true;
  refreshDownSince(now);
}

/** Any HTTP response at all proves the PC is reachable again. */
export function reportRequestSuccess(now = Date.now()): void {
  failing = false;
  refreshDownSince(now);
}

function restartClocks(now: number): void {
  if (downSince !== null) downSince = now;
  for (const entry of inFlight) entry.startedAt = now;
}

/** The page became visible again. Time spent hidden says nothing about the
 *  link (timers were frozen, the strip's tick was paused), so every running
 *  clock restarts from now, and a detach is counted from now at most. */
export function noteResumed(now = Date.now()): void {
  visibleSince = now;
  restartClocks(now);
}

/** True once the link has been ok for LOAD_STALL_MS in a row; feed it from a
 *  timer. Any non-ok reading restarts the count. */
export function createStallClock(start = Date.now()): (now?: number) => boolean {
  let okSince: number | null = linkSnapshot(start).kind === "ok" ? start : null;
  return (now = Date.now()) => {
    // A short detach reads as ok for the strip, but nothing loads through it.
    if (linkSnapshot(now).kind !== "ok" || sessionDetach(now) !== null) {
      okSince = null;
      return false;
    }
    okSince ??= now;
    return now - okSince >= LOAD_STALL_MS;
  };
}

/** The tunnel's own answer to "does any path to the PC work right now", or null
 *  when it could not be asked (a browser, an older shell). While it says the
 *  tunnel is up, a failed request or a reopening stream is not a lost link, and
 *  while it says the tunnel is down, a slow request is a reconnect. */
export function reportTunnelState(state: TunnelState | null, now = Date.now()): void {
  tunnelState = state ? { ...state, at: now } : null;
  if (!state) return;
  // Requests and streams parked by a detach carry on from the resume: the time
  // away was not the PC being slow to answer them.
  if (wasDetached && state.session === "attached") restartClocks(now);
  wasDetached = state.session === "detached";
}

function freshTunnelState(now: number): (TunnelState & { at: number }) | null {
  return tunnelState && now - tunnelState.at <= TUNNEL_STATE_TTL_MS ? tunnelState : null;
}

/** The detach the last reading described, or null when it described none.
 *  `reportedMs` is what the tunnel itself measured, which alone decides whether
 *  to show it: carried forward by the page's clock, a session that came back
 *  just under the limit would flash the strip before the next reading. */
function sessionDetach(now: number): { reportedMs: number; elapsedMs: number } | null {
  const tunnel = freshTunnelState(now);
  if (tunnel?.session !== "detached") return null;
  const detachedMs = tunnel.detachedMs ?? 0;
  return {
    reportedMs: Math.min(detachedMs, Math.max(0, tunnel.at - visibleSince)),
    elapsedMs: Math.min(detachedMs + (now - tunnel.at), now - visibleSince),
  };
}

/** Whether the page should ask the tunnel for its state often: the session is
 *  detached, a stream or request looks broken, or a request somebody waits for
 *  is already slow. */
export function linkNeedsTunnelCheck(now = Date.now()): boolean {
  if (sessionDetach(now) !== null) return true;
  if ((liveDown && everLive) || failing) return true;
  for (const entry of inFlight) {
    if (now - entry.startedAt >= SLOW_REQUEST_MS) return true;
  }
  return false;
}

/** Registers an in-flight request; call the returned function when it settles. */
export function trackRequest(method: string, tracker: LoadTracker, now = Date.now()): () => void {
  const entry = { method, tracker, startedAt: now };
  inFlight.add(entry);
  return () => { inFlight.delete(entry); };
}

export function linkSnapshot(now = Date.now()): LinkSnapshot {
  // While the session is detached its length is the whole answer: a failed
  // request, a reopening stream or a waiting load all follow from it.
  const detach = sessionDetach(now);
  if (detach) {
    return detach.reportedMs > SESSION_DETACHED_SHOW_MS
      ? { kind: "reconnecting", elapsedMs: detach.elapsedMs, cause: "session" }
      : { kind: "ok" };
  }
  const tunnel = freshTunnelState(now);
  // "Reconnecting" means no path works. The tunnel knows that first-hand; a
  // stream that is reopening or one request that failed does not say it.
  if (tunnel && !tunnel.up) {
    return { kind: "reconnecting", elapsedMs: tunnel.downMs + (now - tunnel.at), cause: "tunnel" };
  }
  // An up tunnel excuses a failed request or a reopening stream only for a while:
  // past TUNNEL_UP_TRUST_MS the QUIC connection is fine but nothing on the PC
  // answers (its daemon is down), which is still "cannot reach your PC".
  if (downSince !== null && (tunnel?.up !== true || now - downSince >= TUNNEL_UP_TRUST_MS)) {
    const streamDown = liveDown && everLive;
    const cause: DownCause = streamDown && failing ? "stream+requests" : streamDown ? "stream" : "requests";
    return { kind: "reconnecting", elapsedMs: now - downSince, cause };
  }
  let oldest: { method: string; tracker: LoadTracker; startedAt: number } | null = null;
  for (const entry of inFlight) {
    if (!oldest || entry.startedAt < oldest.startedAt) oldest = entry;
  }
  if (!oldest || now - oldest.startedAt < SLOW_REQUEST_MS) return { kind: "ok" };
  return { kind: "slow", elapsedMs: now - oldest.startedAt, method: oldest.method, load: oldest.tracker.snapshot(now) };
}

/** Test seam. */
export function resetConnectionState(): void {
  everLive = false;
  liveDown = false;
  failing = false;
  downSince = null;
  tunnelState = null;
  wasDetached = false;
  visibleSince = 0;
  inFlight.clear();
}
