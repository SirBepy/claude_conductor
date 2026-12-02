// Phone link scoreboard: how often the phone's link to the PC dropped and how
// long the "Reconnecting"/"Waiting" strip was on screen, per UTC hour, read from
// the `[phone-link]` lines the phone uploads into daemon.log (docs/architecture/
// phone-link.md). It is the success measure for the phone-link fixes: the
// numbers that must fall are `drops/open-h`, `strip s/open-h` and `uplink_dead
// direct`, and `req_fail drafts` / `upload fails` must reach 0. A reconnect is
// the tunnel's own outage: from a `drop`/`closed` while the app is open to the
// next `dial_ok` (or the page going hidden); `reconnects`, `reconnect s` and
// `reconnect max s` compare before and after the redial-survival work, and
// `replays` counts the requests the tunnel sent again on a redialed connection.
// Bridge v2's `score` lines (one per 5 minute window, docs/architecture/bridge-v2-design.md
// section 6) add the session columns: `detached s/open-h`, `resumes ok/refused`,
// `streams reset`, `req p95`, `direct s share`, `strikes`, `black holes`.
// With a PC that serves `/1` the link is the session connection (`conn=s1`), so
// its events and `score` lines count like the `/0` ones.
//
//   node scripts/phone-link-scoreboard.mjs [--log <file>]... [--since <ISO>] [--dev <id>] [--by day|hour] [--json]
//
// Default logs: %APPDATA%/claude-conductor/daemon.log.1 and daemon.log.
//
// A line is `[<log time>Z INFO ...link_journal] [phone-link] dev=<device> <event time>Z <t|p> <kind> <detail>`,
// `t` = the tunnel's own journal, `p` = the page's. The phone re-uploads its whole
// ring, so identical lines repeat and are counted once. "App open" is the stretch
// between the page's `visible` and `hidden` events: Android cuts the network
// while the app is hidden, so a drop then is harmless and counted apart.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LINE = /\[phone-link\] dev=(\S+) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)Z ([tp]) (\S+)(?: (.*))?$/;

/** Slow redial: the audit's target is none over this for a week. */
export const SLOW_DIAL_MS = 3000;

/** `[{dev, ms, src, kind, detail}]`, sorted, with the phone's repeated uploads of one line counted once. */
export function parseJournalLines(lines) {
  const seen = new Set();
  const events = [];
  for (const raw of lines) {
    const m = LINE.exec(raw.trimEnd());
    if (!m) continue;
    const [, dev, iso, src, kind, detail = ""] = m;
    const key = `${dev}|${iso}|${src}|${kind}|${detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({ dev, ms: Date.parse(`${iso}Z`), src, kind, detail });
  }
  events.sort((a, b) => a.ms - b.ms);
  return events;
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;

function bucketOf(ms, by) {
  const size = by === "day" ? DAY : HOUR;
  const start = Math.floor(ms / size) * size;
  return new Date(start).toISOString().slice(0, by === "day" ? 10 : 13);
}

/** Adds `[from, to)` to the per-bucket `field`, split where it crosses a bucket edge. */
function addInterval(rowOf, field, from, to, by) {
  const size = by === "day" ? DAY : HOUR;
  for (let t = from; t < to; ) {
    const edge = (Math.floor(t / size) + 1) * size;
    const stop = Math.min(to, edge);
    rowOf(t)[field] += (stop - t) / 1000;
    t = stop;
  }
}

function emptyRow(bucket, dev) {
  return {
    bucket,
    dev,
    open_s: 0,
    drops_open: 0,
    drops_hidden: 0,
    uplink_dead_direct: 0,
    uplink_dead_relay: 0,
    quarantines: 0,
    strip_n: 0,
    strip_s: 0,
    reconnects: 0,
    reconnect_s: 0,
    reconnect_max_s: 0,
    replays: 0,
    replays_ok: 0,
    replay_open_retries: 0,
    req_fail: 0,
    req_fail_drafts: 0,
    upload_fails: 0,
    score_windows: 0,
    score_detached_s: 0,
    score_resumes_ok: 0,
    score_resumes_refused: 0,
    score_streams_reset: 0,
    score_offset_resets: 0,
    score_req_p95_ms: null,
    score_direct_s: 0,
    score_relay_s: 0,
    score_strikes: 0,
    score_black_holes: 0,
    score_mtu_min: null,
    score_drops: { net: 0, quiet: 0, uplink: 0, idle: 0, app: 0 },
    dials: [],
  };
}

/** `k=v` pairs of a `score` line's detail; a field that is missing (a line cut short by an older PC) reads as absent. */
export function parseScoreDetail(detail) {
  const out = {};
  for (const part of detail.split(" ")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

/** What `journal.rs` (`SESSION_CONN`) puts before every event about the `/1` session connection. */
const SESSION_PREFIX = /^conn=s1 alpn=\d+ ?/;

/** Where `/0` writes `drop` after its own cause, the session writes the cause alone. */
const SESSION_DROPS = ["dead", "uplink_dead", "resume"];

/** Adds one window's counters to the bucket row. Percentiles cannot be merged, so `req p95` keeps the worst window. */
function addScore(row, detail) {
  const kv = parseScoreDetail(detail);
  const num = (name) => (/^\d+(\.\d+)?$/.test(kv[name] ?? "") ? Number(kv[name]) : 0);
  row.score_resumes_ok += num("resumes_ok");
  row.score_resumes_refused += num("resumes_refused");
  row.score_streams_reset += num("streams_reset");
  row.score_offset_resets += num("offset_resets");
  row.score_windows++;
  row.score_detached_s += num("detached_ms") / 1000;
  row.score_direct_s += num("path_direct_s");
  row.score_relay_s += num("path_relay_s");
  row.score_strikes += num("direct_strikes");
  row.score_black_holes += num("black_holes");
  if (kv.req_p95_ms !== undefined) row.score_req_p95_ms = Math.max(row.score_req_p95_ms ?? 0, num("req_p95_ms"));
  const mtu = num("mtu_min");
  if (mtu > 0) row.score_mtu_min = row.score_mtu_min === null ? mtu : Math.min(row.score_mtu_min, mtu);
  for (const part of (kv.drops ?? "").split(",")) {
    const [cause, n] = part.split(":");
    if (cause in row.score_drops && /^\d+$/.test(n ?? "")) row.score_drops[cause] += Number(n);
  }
}

/** Per-bucket rows for every device. `by` is "hour" or "day" (UTC). */
export function scoreboard(events, { by = "hour", dev = null } = {}) {
  const rows = new Map();
  const byDev = new Map();
  for (const e of events) {
    if (dev && e.dev !== dev) continue;
    if (!byDev.has(e.dev)) byDev.set(e.dev, []);
    byDev.get(e.dev).push(e);
  }
  for (const [devId, list] of byDev) {
    const rowAt = (ms) => {
      const bucket = bucketOf(ms, by);
      const key = `${bucket}|${devId}`;
      if (!rows.has(key)) rows.set(key, emptyRow(bucket, devId));
      return rows.get(key);
    };
    let open = false;
    let openSince = 0;
    let sawVisibility = false;
    let stripSince = null;
    let reconnectSince = null;
    // An outage ends at the next `dial_ok`, or when the app is hidden (nothing after that is the user's wait).
    const closeReconnect = (at) => {
      if (reconnectSince === null) return;
      const row = rowAt(reconnectSince);
      row.reconnects++;
      row.reconnect_max_s = Math.max(row.reconnect_max_s, (at - reconnectSince) / 1000);
      addInterval(rowAt, "reconnect_s", reconnectSince, at, by);
      reconnectSince = null;
    };
    const closeOpen = (at) => {
      if (open) addInterval(rowAt, "open_s", openSince, at, by);
      open = false;
    };
    const closeStrip = (at) => {
      if (stripSince !== null) addInterval(rowAt, "strip_s", stripSince, at, by);
      stripSince = null;
    };
    for (const e of list) {
      const row = rowAt(e.ms);
      if (e.src === "p" && e.kind === "visible") {
        sawVisibility = true;
        if (!open) { open = true; openSince = e.ms; }
      } else if (e.src === "p" && e.kind === "hidden") {
        // A first `hidden` with no `visible` before it: the page was open since this device's first line.
        if (!sawVisibility && !open) { open = true; openSince = list[0].ms; }
        sawVisibility = true;
        closeStrip(e.ms);
        closeReconnect(e.ms);
        closeOpen(e.ms);
      } else if (e.src === "p" && !sawVisibility && !open) {
        // Page events before any visibility signal prove the app was open.
        open = true;
        openSince = e.ms;
      }
      if (e.src === "p") {
        if (e.kind === "strip_show") {
          if (stripSince === null) { stripSince = e.ms; row.strip_n++; }
        } else if (e.kind === "strip_hide") {
          closeStrip(e.ms);
        } else if (e.kind === "req_fail") {
          const method = e.detail.split(" ")[0];
          if (open) row.req_fail++;
          if (method === "list_message_drafts") row.req_fail_drafts++;
          // `upload` is one chunk of the resumable photo upload; a chunk that fails is
          // sent again, so this counts the link losing chunks, not photos lost.
          if (method === "paste_attachment" || method === "upload") row.upload_fails++;
        }
      } else {
        const session = SESSION_PREFIX.test(e.detail);
        const detail = e.detail.replace(SESSION_PREFIX, "");
        if (e.kind === "drop" || e.kind === "closed" || (session && SESSION_DROPS.includes(e.kind))) {
          if (open) {
            row.drops_open++;
            reconnectSince ??= e.ms;
          } else row.drops_hidden++;
        }
        if (e.kind === "uplink_dead") {
          if (/\*ip:/.test(detail)) row.uplink_dead_direct++;
          else if (/\*relay:/.test(detail)) row.uplink_dead_relay++;
        } else if (e.kind === "path_quarantine" && detail.startsWith("start")) {
          row.quarantines++;
        } else if (e.kind === "replay") {
          if (detail.startsWith("open_failed")) row.replay_open_retries++;
          else row.replays++;
        } else if (e.kind === "replay_ok") {
          row.replays_ok++;
        } else if (e.kind === "score") {
          addScore(row, detail);
        } else if (e.kind === "dial_ok") {
          closeReconnect(e.ms);
          const ms = /\bms=(\d+)/.exec(detail);
          if (ms) row.dials.push(Number(ms[1]));
        }
      }
    }
    // A stretch still running at the end of the data ends at the device's last event, never later.
    const last = list[list.length - 1].ms;
    closeStrip(last);
    closeReconnect(last);
    closeOpen(last);
  }
  return [...rows.values()]
    .sort((a, b) => a.bucket.localeCompare(b.bucket) || a.dev.localeCompare(b.dev))
    .map((r) => finish(r));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

function finish(r) {
  const dials = [...r.dials].sort((a, b) => a - b);
  const openHours = r.open_s / 3600;
  const per = (n) => (openHours >= 1 / 60 ? Math.round((n / openHours) * 10) / 10 : null);
  const { dials: _drop, ...rest } = r;
  return {
    ...rest,
    open_s: Math.round(r.open_s),
    strip_s: Math.round(r.strip_s),
    reconnect_s: Math.round(r.reconnect_s),
    reconnect_max_s: Math.round(r.reconnect_max_s),
    reconnects_per_open_hour: per(r.reconnects),
    reconnect_s_per_open_hour: per(r.reconnect_s) === null ? null : Math.round(per(r.reconnect_s)),
    drops_per_open_hour: per(r.drops_open),
    strip_s_per_open_hour: per(r.strip_s) === null ? null : Math.round(per(r.strip_s)),
    score_detached_s: Math.round(r.score_detached_s),
    score_detached_s_per_open_hour: per(r.score_detached_s) === null ? null : Math.round(per(r.score_detached_s)),
    // Share of the time a path was in use that the direct one carried, as a percent.
    score_direct_pct: r.score_direct_s + r.score_relay_s > 0 ? Math.round((r.score_direct_s / (r.score_direct_s + r.score_relay_s)) * 100) : null,
    dial_p95_ms: percentile(dials, 0.95),
    dial_slow: dials.filter((ms) => ms > SLOW_DIAL_MS).length,
  };
}

export function formatTable(rows) {
  const cols = [
    ["bucket", "when (UTC)"],
    ["dev", "dev"],
    ["open_s", "open s"],
    ["drops_open", "drops open"],
    ["drops_per_open_hour", "drops/open-h"],
    ["drops_hidden", "drops hidden"],
    ["uplink_dead_direct", "uplink_dead direct"],
    ["uplink_dead_relay", "uplink_dead relay"],
    ["quarantines", "quarantines"],
    ["strip_n", "strips"],
    ["strip_s", "strip s"],
    ["strip_s_per_open_hour", "strip s/open-h"],
    ["reconnects", "reconnects"],
    ["reconnects_per_open_hour", "reconnects/open-h"],
    ["reconnect_s", "reconnect s"],
    ["reconnect_s_per_open_hour", "reconnect s/open-h"],
    ["reconnect_max_s", "reconnect max s"],
    ["replays", "replays"],
    ["replays_ok", "replays ok"],
    ["req_fail", "req_fail open"],
    ["req_fail_drafts", "req_fail drafts"],
    ["upload_fails", "upload fails"],
    ["score_windows", "score windows"],
    ["score_detached_s_per_open_hour", "detached s/open-h"],
    ["score_resumes_ok", "resumes ok"],
    ["score_resumes_refused", "resumes refused"],
    ["score_streams_reset", "streams reset"],
    ["score_req_p95_ms", "req p95 ms"],
    ["score_direct_pct", "direct s share %"],
    ["score_strikes", "strikes"],
    ["score_black_holes", "black holes"],
    ["dial_p95_ms", "dial p95 ms"],
    ["dial_slow", `dial >${SLOW_DIAL_MS}ms`],
  ];
  const cell = (v) => (v === null || v === undefined ? "-" : String(v));
  const cells = rows.map((r) => cols.map(([k]) => cell(k === "dev" ? r.dev.slice(0, 8) : r[k])));
  const widths = cols.map(([, title], i) => Math.max(title.length, ...cells.map((c) => c[i].length)));
  const line = (parts) => parts.map((p, i) => p.padStart(widths[i])).join("  ");
  return [line(cols.map(([, t]) => t)), ...cells.map(line)].join("\n");
}

function defaultLogs() {
  const dir = path.join(process.env.APPDATA ?? path.join(os.homedir(), ".config"), "claude-conductor");
  return [path.join(dir, "daemon.log.1"), path.join(dir, "daemon.log")];
}

function main(argv) {
  const logs = [];
  let since = 0;
  let dev = null;
  let by = "hour";
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--log") logs.push(argv[++i]);
    else if (a === "--since") since = Date.parse(argv[++i]);
    else if (a === "--dev") dev = argv[++i];
    else if (a === "--by") by = argv[++i];
    else if (a === "--json") json = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isFinite(since)) throw new Error("--since is not a date");
  if (by !== "hour" && by !== "day") throw new Error("--by is hour or day");
  const lines = [];
  for (const file of logs.length ? logs : defaultLogs()) {
    if (fs.existsSync(file)) lines.push(...fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.includes("[phone-link]")));
  }
  const events = parseJournalLines(lines).filter((e) => e.ms >= since);
  const rows = scoreboard(events, { by, dev });
  console.log(json ? JSON.stringify(rows, null, 2) : rows.length ? formatTable(rows) : "no [phone-link] lines in range");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main(process.argv.slice(2));
