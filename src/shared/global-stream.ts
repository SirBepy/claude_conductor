// Global live-state stream (singleton), split out of http-transport.ts (ai_todo
// 298) so that file stays scoped to the `HttpTransport` class itself.
//
// One shared WebSocket to `/api/global/stream`, fanning daemon-wide
// notifier events out to every `listen()` caller instead of each call opening
// its own poll. This is the remote (browser) equivalent of the desktop's
// internal `subscribe_global` pipe link (see `daemon_link.rs`): the daemon's
// notifier emits snake_case JSON-RPC-shaped frames (`{jsonrpc, method,
// params}`); this table is the same snake_case -> kebab-case translation
// `daemon_link.rs` does app-side, restricted to the daemon events that have
// an actual remote frontend consumer today (found by grepping `listen(` /
// `.on(` call sites across src/).

import type { Transport } from "./transport";
import { remoteToken } from "./http-transport";
import { visibleInterval } from "./visible-interval";
import { isAndroidShell } from "./mobile/android-shell";
import { markLiveDown, markLiveUp } from "./connection-state";
import { note } from "./link-journal";
import { readTunnelState } from "./tunnel-state";

type GlobalCallback = (payload: unknown) => void;

/** Prompt cards: the phone shows them from these frames (permission-modal/
 *  remote-prompt-poll.ts) and polls list_pending_prompts only as a fallback.
 *  Same kebab names as the desktop's Tauri events for the same prompts. */
const PROMPT_FRAMES: readonly (readonly [string, string])[] = [
  ["permission_request", "permission-requested"],
  ["question_request", "question-requested"],
  ["secret_request", "secret-requested"],
  ["question_expired", "question-expired"],
];

const GLOBAL_EVENT_MAP: Record<string, string> = {
  instances_changed: "instances-changed",
  scheduled_items_changed: "scheduled-items-changed",
  scheduled_item_fired: "scheduled-item-fired",
  turn_sound: "turn-sound",
  held_messages_delivered: "held-messages-delivered",
  session_characters_changed: "session-characters-changed",
  characters_changed: "characters-changed",
  message_drafts_changed: "message-drafts-changed",
  user_todos_changed: "user-todos-changed",
  dashboard_changed: "dashboard-changed",
  hidden_chats_changed: "hidden-chats-changed",
  machines_changed: "machines-changed",
  api_credit_status_changed: "api-credit-status-changed",
  provider_usage_changed: "provider-usage-changed",
  ram_warning: "ram-warning",
  subchat_card: "subchat-card",
  // The dashboard's Test progress and Autopilot picks cards patch themselves
  // from these. Neither frame passes a paired machine's stream.
  test_progress: "test-progress",
  autopilot_picks_changed: "autopilot-picks-changed",
  // The main chat's window opens a sub from a daemon card.
  subchat_open_requested: "subchat-open-requested",
  // A "Use subchats" flip from another surface, or a respawn successor taking the
  // mode: every client re-reads the set of mode-on chats.
  subchats_on_changed: "subchats-on-changed",
  // Same snake/kebab spelling, so this one is easy to mistake for already
  // wired up. Found by todo 946's own check (`tests/
  // notifier-event-registration-contract.test.mjs`): `preview-panel.ts` already
  // called `getTransport().listen("preview", ...)`, which reached the desktop
  // fine via `daemon_link/mod.rs`'s existing arm, but had no map entry, so the
  // phone's `HttpTransport.listen` silently no-op'd and the live push never
  // arrived there.
  preview: "preview",
  // A control value or page state saved from another window or the phone.
  preview_state: "preview-state",
  ...Object.fromEntries(PROMPT_FRAMES),
};
export const GLOBAL_KEBAB_EVENTS = new Set(Object.values(GLOBAL_EVENT_MAP));

/** How stale (ms since the last inbound frame, heartbeat or otherwise) the
 *  global stream must be before a RESUME or `online` event treats it as a
 *  zombie socket. Browsers never surface native WS ping/pong to JS, so
 *  `onclose` does not fire when the connection silently dies (e.g. after the
 *  phone's screen was off long enough for the OS to freeze it) - only a
 *  missed app-level heartbeat can detect that. Kept eager on purpose: a
 *  resume is the moment a dead socket is most likely. */
export const GLOBAL_STALE_MS = 10_000;
/** The steady-state watchdog's limit. It must stay above the daemon's
 *  heartbeat period (`GLOBAL_HEARTBEAT_INTERVAL`, 15s, in
 *  src-tauri/src/daemon/remote_ws_pump.rs) plus slack, or a healthy quiet
 *  socket whose age peaks just under 15s gets closed and redialed every
 *  cycle. It also has to outlast one missed heartbeat: the phone's tunnel
 *  rides a public relay that stalls for 7s+ (measured 2026-11-10), and a limit
 *  5s over the heartbeat closed a healthy socket on each stall and flashed
 *  "Reconnecting". Two heartbeats plus slack means two in a row must go
 *  missing. A true zombie while the page stays visible is noticed within
 *  limit + one watchdog tick; a thaw is caught by `GLOBAL_STALE_MS` instead.
 *  A contract test pins the relation. */
export const GLOBAL_WATCHDOG_STALE_MS = 35_000;
const GLOBAL_WATCHDOG_INTERVAL_MS = 5_000;
/** How long a probed socket gets to answer a ping with any frame. The daemon
 *  answers at once; an older one ignores the ping, so silence means dead. */
export const GLOBAL_PROBE_MS = 3_000;
/** Degrade-path poll cadence, matching the interval the old per-listener poll
 *  used before this singleton existed. */
const GLOBAL_DEGRADE_POLL_MS = 3_500;
/** First delay before a dropped stream is opened again. */
export const STREAM_RETRY_BASE_MS = 1_000;
/** Ceiling of that delay as it doubles. The tunnel redials in a fraction of a
 *  second, so a stream that waits longer than this after a drop is not waiting
 *  on the link: the old 30s ceiling kept a healthy link on "Reconnecting" for
 *  minutes after a flapping stretch (journal 2026-12-01). A PC that is really
 *  gone costs one failed open per tick, which the tunnel answers locally. */
export const STREAM_RETRY_CAP_MS = 2_000;

/** The delay after `current`, doubled up to {@link STREAM_RETRY_CAP_MS}. */
export function nextStreamRetryDelay(current: number): number {
  return Math.min(current * 2, STREAM_RETRY_CAP_MS);
}

let globalWs: WebSocket | null = null;
let globalWsStopped = true;
let globalRetryDelay = 1000;
let globalLastFrameAt = 0;
/** The frame stamp the journal last reported as stale. The watchdog fires every
 *  tick for as long as an outage lasts, and one line per outage is what the
 *  journal's 200 slots can afford. */
let globalStaleNotedFor = -1;
const globalListeners = new Map<string, Set<GlobalCallback>>();
const globalOpenListeners = new Set<() => void>();

/** Runs `fn` each time the global stream opens, the first time and every
 *  reconnect: a frame sent while the socket was down never comes again, so a
 *  consumer re-reads its state then. Returns the unsubscribe. */
export function onGlobalStreamOpen(fn: () => void): () => void {
  globalOpenListeners.add(fn);
  return () => { globalOpenListeners.delete(fn); };
}
let globalWatchdogTimer: (() => void) | undefined;
let globalDegradePollTimer: (() => void) | undefined;
let globalDegradePollInFlight = false;
let globalReconnectTimer: ReturnType<typeof setTimeout> | undefined;
let globalProbeTimer: ReturnType<typeof setTimeout> | undefined;
let globalResumeUnwire: (() => void) | undefined;
/** The Transport instance that registered the currently-active global
 *  listeners. Only its `call()` can be used for the degrade-path poll (it
 *  updates `HttpTransport`'s `nonStreamable` bookkeeping) - one instance lives
 *  for the whole app lifetime in practice (`getTransport()` caches it), so
 *  this is set once on the first `ensureGlobalStream()` call and reused. */
let globalStreamOwner: Transport | null = null;

/** The chat list as the open global stream last described it, or null when
 *  no stream is open or its first snapshot has not arrived. The daemon sends
 *  the whole list once per connection and then only changed rows
 *  (`instances_delta`), so this is the list `list_instances` would return. */
let streamedList: unknown[] | null = null;

/** Set by a call whose reply can beat the frame carrying its effect (a reopen puts rows back in the
 *  list): until the next chat-list frame, `list_instances` asks the PC. */
let listBehind = false;

export function awaitNextInstancesFrame(): void {
  listBehind = true;
}

function rowId(row: unknown): string | null {
  const id = (row as { session_id?: unknown } | null)?.session_id;
  return typeof id === "string" ? id : null;
}

/** `list` with each row of `changed` put in place of the row with its id, or
 *  null when a changed row has no row to replace: the daemon sends a whole
 *  list whenever rows are added, removed or reordered, so that means this
 *  side missed a snapshot and must not guess. */
export function applyInstancesDelta(list: readonly unknown[], changed: readonly unknown[]): unknown[] | null {
  const byId = new Map<string, unknown>();
  for (const row of changed) {
    const id = rowId(row);
    if (id === null) return null;
    byId.set(id, row);
  }
  let replaced = 0;
  const next = list.map((row) => {
    const id = rowId(row);
    if (id === null || !byId.has(id)) return row;
    replaced++;
    return byId.get(id);
  });
  return replaced === byId.size ? next : null;
}

/** The chat list from the open global stream, for `list_instances` to answer
 *  from instead of asking the PC again; null when there is none to trust. */
export function streamedInstances(): unknown[] | null {
  if (!globalWs || globalWs.readyState !== WebSocket.OPEN) return null;
  // A half-dead socket stays OPEN and keeps its last list, so a silent one is not
  // trusted: past the watchdog's limit the caller asks the PC, which fails if the
  // link is down and so raises "Waiting for your PC".
  if (Date.now() - globalLastFrameAt > GLOBAL_WATCHDOG_STALE_MS) return null;
  return listBehind ? null : streamedList;
}

function fireGlobal(kebabEvent: string, payload: unknown): void {
  const cbs = globalListeners.get(kebabEvent);
  if (!cbs) return;
  for (const cb of cbs) cb(payload);
}

/** True once every registered global listener set has been fully unsubscribed
 *  from; the caller uses this to decide when to tear the singleton down. */
export function allGlobalListenersEmpty(): boolean {
  for (const set of globalListeners.values()) {
    if (set.size > 0) return false;
  }
  return true;
}

/** Register a callback for a global kebab-case event (must be one of
 *  {@link GLOBAL_KEBAB_EVENTS}). */
export function addGlobalListener(event: string, cb: GlobalCallback): void {
  const cbs = globalListeners.get(event) ?? new Set<GlobalCallback>();
  cbs.add(cb);
  globalListeners.set(event, cbs);
}

/** Unregister a previously-registered global listener. */
export function removeGlobalListener(event: string, cb: GlobalCallback): void {
  globalListeners.get(event)?.delete(cb);
}

/** Stops the degrade-path poll; called as soon as a fresh WS frame arrives
 *  (WS is the fast path, poll is only the fallback while it's down/stale). */
function stopGlobalDegradePoll(): void {
  if (globalDegradePollTimer) {
    globalDegradePollTimer();
    globalDegradePollTimer = undefined;
  }
}

/** Degrade path while the global WS is down or stale: re-poll `list_instances`
 *  at the pre-WS cadence and fan it out to the "instances-changed" listeners
 *  only - that is the one event with a documented safe poll substitute
 *  (the others have no equivalent single-RPC resync and simply go stale
 *  until the WS reconnects). */
// KEEP-RUNNING (todo 1008): this is the degrade path for the same global
// event stream that drives the taskbar/tray unread indicators and
// session-completion signals - those must keep working while the window is
// hidden, which is the whole point of a taskbar icon.
const DEGRADE_POLL_REASON =
  "feeds the taskbar/tray unread indicator and session-completion signals via instances-changed, which must keep working while the window is hidden";

function startGlobalDegradePoll(): void {
  if (globalDegradePollTimer) return;
  const poll = (): void => {
    if (globalDegradePollInFlight || !globalStreamOwner) return;
    const cbs = globalListeners.get("instances-changed");
    if (!cbs || cbs.size === 0) return;
    globalDegradePollInFlight = true;
    globalStreamOwner
      .call<unknown>("list_instances", {}, { background: true })
      .then(() => { fireGlobal("instances-changed", undefined); })
      .catch(() => { /* network blip - skip this tick */ })
      .finally(() => { globalDegradePollInFlight = false; });
  };
  // The Android shell keeps polling a PC it cannot reach while hidden; the
  // resume code reconnects the stream and the daemon sends a full snapshot on
  // connect, so nothing is lost by pausing.
  globalDegradePollTimer = isAndroidShell()
    ? visibleInterval(poll, GLOBAL_DEGRADE_POLL_MS)
    : visibleInterval(poll, GLOBAL_DEGRADE_POLL_MS, { whileHidden: true, reason: DEGRADE_POLL_REASON });
}

// KEEP-RUNNING (todo 1008): same reasoning as its degrade-poll companion - a
// stuck detector while hidden means the tray/badge silently goes stale with
// no self-heal until the window is refocused.
const WATCHDOG_REASON =
  "detects a zombie global WebSocket so the degrade poll above (tray/badge unread + session-completion signals) can self-heal while the window is hidden";

function ensureGlobalWatchdog(): void {
  if (globalWatchdogTimer) return;
  globalWatchdogTimer = visibleInterval(() => {
    if (globalWsStopped) return;
    const age = Date.now() - globalLastFrameAt;
    if (age > GLOBAL_WATCHDOG_STALE_MS) {
      console.info("[global-stream] watchdog stale", { age });
      if (globalStaleNotedFor !== globalLastFrameAt) {
        globalStaleNotedFor = globalLastFrameAt;
        note("gws_stale", `silent=${Math.round(age / 1000)}s`);
      }
      // Stale: assume the socket is a zombie (half-open, no clean close).
      // Start degrading immediately and force-close so the existing
      // reconnect/backoff in onclose kicks in.
      markLiveDown();
      startGlobalDegradePoll();
      if (globalWs) {
        try { globalWs.close(); } catch { /* ignore */ }
      }
    }
  }, GLOBAL_WATCHDOG_INTERVAL_MS, { whileHidden: true, reason: WATCHDOG_REASON });
}

function connectGlobalStream(): void {
  if (globalWsStopped) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const url =
    `${proto}://${location.host}/api/global/stream?token=${encodeURIComponent(remoteToken())}&delta=1`;
  const ws = new WebSocket(url);
  globalWs = ws;
  streamedList = null;
  ws.onmessage = (e: MessageEvent) => {
    globalLastFrameAt = Date.now();
    clearGlobalProbe();
    markLiveUp();
    stopGlobalDegradePoll();
    let frame: { method?: string; params?: unknown };
    try {
      frame = JSON.parse(e.data as string);
    } catch {
      return; // ignore non-JSON frames
    }
    if (!frame.method || frame.method === "heartbeat") return; // heartbeat: freshness signal only
    if (frame.method === "instances_changed") {
      const list = (frame.params as { instances?: unknown } | undefined)?.instances;
      streamedList = Array.isArray(list) ? list : null;
      listBehind = false;
    } else if (frame.method === "instances_delta") {
      const changed = (frame.params as { changed?: unknown } | undefined)?.changed;
      const next = streamedList && Array.isArray(changed) ? applyInstancesDelta(streamedList, changed) : null;
      if (!next) {
        // No list to apply it to: a fresh socket starts with a whole one.
        streamedList = null;
        redialGlobalStream();
        return;
      }
      streamedList = next;
      listBehind = false;
      fireGlobal("instances-changed", { instances: next });
      return;
    }
    const kebab = GLOBAL_EVENT_MAP[frame.method];
    if (kebab) fireGlobal(kebab, frame.params);
  };
  ws.onopen = () => {
    globalRetryDelay = 1000;
    globalLastFrameAt = Date.now();
    note("gws_open");
    markLiveUp();
    for (const fn of [...globalOpenListeners]) fn();
    stopGlobalDegradePoll();
  };
  ws.onclose = () => {
    note("gws_close");
    if (globalWs === ws) {
      globalWs = null;
      streamedList = null;
    }
    clearGlobalProbe();
    if (globalWsStopped) return;
    // No live channel until the reconnect completes - degrade immediately
    // rather than waiting for the watchdog's next tick.
    markLiveDown();
    startGlobalDegradePoll();
    globalReconnectTimer = setTimeout(() => {
      globalReconnectTimer = undefined;
      connectGlobalStream();
    }, globalRetryDelay);
    globalRetryDelay = nextStreamRetryDelay(globalRetryDelay);
  };
}

function clearGlobalProbe(): void {
  if (globalProbeTimer) {
    clearTimeout(globalProbeTimer);
    globalProbeTimer = undefined;
  }
}

/** On resume (or the network coming back), a socket that has been silent past
 *  the stale window may be dead even if `onclose` never fired, and a pending
 *  backoff retry may be seconds away. A missing or not-open socket is
 *  replaced at once. An open one is probed first: the daemon's heartbeat is
 *  15s apart, so a healthy socket is routinely older than the stale window,
 *  and any frame within `GLOBAL_PROBE_MS` of a ping proves it alive
 *  (`armGlobalProbe` says when silence for that long does not prove it dead). */
export function reconnectGlobalStreamIfStale(): void {
  if (globalWsStopped) return;
  if (globalProbeTimer) return; // one probe at a time
  const ws = globalWs;
  if (ws && Date.now() - globalLastFrameAt <= GLOBAL_STALE_MS) return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send('{"jsonrpc":"2.0","method":"ping"}');
    } catch {
      redialGlobalStream();
      return;
    }
    note("gws_probe");
    armGlobalProbe(ws, tunnelSaysDown());
    return;
  }
  redialGlobalStream();
}

/** True only when the Android shell's tunnel says no path to the PC works. */
async function tunnelSaysDown(): Promise<boolean> {
  return (await readTunnelState())?.up === false;
}

/** Waits one window for a frame on the pinged `ws`, then replaces it, unless the
 *  tunnel explains the silence: its session holds the ping and the answer while
 *  no path works and carries the same socket on afterwards, so a new one would
 *  only fetch the whole chat list again. The wait goes on while the tunnel says
 *  down, and for one window past the first reading that says otherwise, since the
 *  answer is then still on its way. The watchdog's own limit stays in force.
 *  `wasDown` is the reading taken as this window began. */
function armGlobalProbe(ws: WebSocket, wasDown: Promise<boolean>): void {
  const timer = setTimeout(async () => {
    const [down, before] = await Promise.all([tunnelSaysDown(), wasDown]);
    // A frame, a close or a redial while the tunnel was asked ends this probe.
    if (globalProbeTimer !== timer) return;
    globalProbeTimer = undefined;
    if (globalWs !== ws) return;
    if ((down || before) && ws.readyState === WebSocket.OPEN) {
      armGlobalProbe(ws, Promise.resolve(down));
      return;
    }
    note("gws_probe_dead");
    redialGlobalStream();
  }, GLOBAL_PROBE_MS);
  globalProbeTimer = timer;
}

function redialGlobalStream(): void {
  if (globalWsStopped) return;
  clearGlobalProbe();
  markLiveDown();
  startGlobalDegradePoll();
  globalRetryDelay = 1000;
  if (globalReconnectTimer) {
    clearTimeout(globalReconnectTimer);
    globalReconnectTimer = undefined;
  }
  const dead = globalWs;
  if (dead) {
    // Detach first: this socket's own onclose would schedule a second,
    // backed-off reconnect next to the immediate one below.
    dead.onclose = null;
    dead.onmessage = null;
    try { dead.close(); } catch { /* ignore */ }
  }
  globalWs = null;
  // Counts the fresh socket as live until the watchdog says otherwise.
  globalLastFrameAt = Date.now();
  connectGlobalStream();
}

function wireResumeReconnect(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const onVisibility = (): void => {
    if (document.visibilityState === "visible") reconnectGlobalStreamIfStale();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("online", reconnectGlobalStreamIfStale);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("online", reconnectGlobalStreamIfStale);
  };
}

/** Opens the singleton global WS (no-op if already open/connecting) and
 *  starts its watchdog. Safe to call on every `listen()` for a global event.
 *  `owner` is the calling `HttpTransport` instance, kept for the degrade
 *  poll's `call("list_instances")`. */
export function ensureGlobalStream(owner: Transport): void {
  globalStreamOwner = owner;
  if (typeof WebSocket === "undefined" || typeof location === "undefined") return; // node tests
  if (!globalWsStopped && globalWs) return; // already connecting/open
  globalWsStopped = false;
  globalLastFrameAt = Date.now();
  connectGlobalStream();
  ensureGlobalWatchdog();
  globalResumeUnwire ??= wireResumeReconnect();
}

/** Tears the singleton down when the last global listener unsubscribes,
 *  matching the per-session WS's cleanup semantics (its `unlisten` also
 *  closes the socket). */
export function teardownGlobalStream(): void {
  globalWsStopped = true;
  if (globalWatchdogTimer) { globalWatchdogTimer(); globalWatchdogTimer = undefined; }
  if (globalResumeUnwire) { globalResumeUnwire(); globalResumeUnwire = undefined; }
  if (globalReconnectTimer) { clearTimeout(globalReconnectTimer); globalReconnectTimer = undefined; }
  clearGlobalProbe();
  stopGlobalDegradePoll();
  if (globalWs) {
    try { globalWs.close(); } catch { /* ignore */ }
    globalWs = null;
  }
}
