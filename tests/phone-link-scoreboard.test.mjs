// The phone-link scoreboard turns the `[phone-link]` lines in daemon.log into
// drops and strip seconds per app-open hour: the numbers every phone-link fix is
// judged against (docs/architecture/phone-link.md).
import { describe, it, expect } from "vitest";
import { parseJournalLines, scoreboard, formatTable } from "../scripts/phone-link-scoreboard.mjs";

const DEV = "5119c3c70f364a12";
const line = (iso, src, kind, detail = "") =>
  `[2026-12-01T17:00:00Z INFO  claude_conductor_lib::daemon::methods::link_journal] [phone-link] dev=${DEV} ${iso}Z ${src} ${kind}${detail ? ` ${detail}` : ""}`;
const rows = (lines, opts) => scoreboard(parseJournalLines(lines), opts);

describe("parsing", () => {
  it("reads the phone's lines and counts a re-uploaded line once", () => {
    const l = line("2026-12-01T16:25:45.100", "t", "drop", "nothing acknowledged for 8s");
    const events = parseJournalLines([l, l, "[x] unrelated", line("2026-12-01T16:25:46.000", "p", "visible")]);
    expect(events.map((e) => e.kind)).toEqual(["drop", "visible"]);
    expect(events[0]).toMatchObject({ dev: DEV, src: "t", detail: "nothing acknowledged for 8s" });
  });
});

describe("one app-open stretch", () => {
  const stretch = [
    line("2026-12-01T16:10:00.000", "p", "visible"),
    line("2026-12-01T16:20:00.000", "t", "dial_ok", "ms=300 attempt=1 warm=true hint=true resumed=false path=relay relay_only=false"),
    line("2026-12-01T16:25:45.000", "t", "uplink_dead", "secs=8 sent=4421 acked=694 rx=9 paths=[relay:https://r/,*ip:192.168.178.67:26161]"),
    line("2026-12-01T16:25:45.001", "t", "drop", "nothing acknowledged for 8s"),
    line("2026-12-01T16:25:50.000", "p", "strip_show", "Reconnecting to your PC… 1s cause=stream"),
    line("2026-12-01T16:26:20.000", "p", "strip_hide"),
    line("2026-12-01T16:26:30.000", "p", "req_fail", "list_message_drafts silence"),
    line("2026-12-01T16:26:31.000", "p", "req_fail", "paste_attachment silence"),
    line("2026-12-01T16:27:00.000", "t", "path_quarantine", "start secs=600 after=uplink_dead"),
    line("2026-12-01T16:28:00.000", "t", "dial_ok", "ms=81136 attempt=1 warm=false hint=true resumed=true path=relay relay_only=true"),
    line("2026-12-01T16:30:00.000", "p", "hidden"),
    line("2026-12-01T16:31:00.000", "t", "drop", "resumed after 40s asleep"),
  ];

  it("counts drops, strip seconds and failures against the time the app was open", () => {
    const [r] = rows(stretch);
    expect(r).toMatchObject({
      bucket: "2026-12-01T16",
      open_s: 1200,
      drops_open: 1,
      drops_hidden: 1,
      uplink_dead_direct: 1,
      uplink_dead_relay: 0,
      quarantines: 1,
      strip_n: 1,
      strip_s: 30,
      req_fail: 2,
      req_fail_drafts: 1,
      upload_fails: 1,
      dial_slow: 1,
    });
    expect(r.drops_per_open_hour).toBe(3);
    expect(r.strip_s_per_open_hour).toBe(90);
    expect(r.dial_p95_ms).toBe(81136);
  });

  it("counts a failed photo chunk as an upload failure too", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      line("2026-12-01T16:01:00.000", "p", "req_fail", "upload fetch"),
    ]);
    expect(r.upload_fails).toBe(1);
  });

  it("separates a dead relay path from a dead direct one", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      line("2026-12-01T16:01:00.000", "t", "uplink_dead", "secs=8 paths=[*relay:https://r/,ip:1.2.3.4:5]"),
    ]);
    expect(r).toMatchObject({ uplink_dead_direct: 0, uplink_dead_relay: 1 });
  });

  it("splits a stretch that crosses the hour at the hour", () => {
    const out = rows([
      line("2026-12-01T16:50:00.000", "p", "visible"),
      line("2026-12-01T16:55:00.000", "p", "strip_show", "Waiting for your PC… 9s method=x"),
      line("2026-12-01T17:10:00.000", "p", "hidden"),
    ]);
    expect(out.map((r) => [r.bucket, r.open_s, r.strip_s])).toEqual([
      ["2026-12-01T16", 600, 300],
      ["2026-12-01T17", 600, 600],
    ]);
  });

  it("can roll up by day and filter one device", () => {
    const other = stretch.map((l) => l.replace(DEV, "aaaaaaaaaaaaaaaa"));
    const day = rows([...stretch, ...other], { by: "day", dev: DEV });
    expect(day).toHaveLength(1);
    expect(day[0].bucket).toBe("2026-12-01");
  });
});

describe("a page with no visibility events", () => {
  it("counts its own events as the app being open", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "strip_show", "Waiting for your PC… 9s"),
      line("2026-12-01T16:00:30.000", "p", "strip_hide"),
      line("2026-12-01T16:01:00.000", "t", "drop", "closed"),
    ]);
    expect(r.open_s).toBe(60);
    expect(r.drops_open).toBe(1);
    expect(r.strip_s).toBe(30);
  });
});

describe("reconnects and replays", () => {
  const dial = (iso) => line(iso, "t", "dial_ok", "ms=300 attempt=1 warm=true hint=true resumed=false path=relay relay_only=true");

  it("counts each outage from the drop to the next dial and sums how long it lasted", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      line("2026-12-01T16:10:00.000", "t", "drop", "nothing acknowledged for 8s"),
      line("2026-12-01T16:10:01.000", "t", "dial_fail", "attempt=1 timed out"),
      dial("2026-12-01T16:10:04.000"),
      line("2026-12-01T16:20:00.000", "t", "closed", "connection lost"),
      dial("2026-12-01T16:20:20.000"),
      line("2026-12-01T16:40:00.000", "p", "hidden"),
    ]);
    expect(r.reconnects).toBe(2);
    expect(r.reconnect_s).toBe(24);
    expect(r.reconnect_max_s).toBe(20);
    expect(r.reconnects_per_open_hour).toBe(3);
    expect(r.reconnect_s_per_open_hour).toBe(36);
  });

  it("ends an outage when the app is hidden and ignores a drop while it was hidden", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      line("2026-12-01T16:10:00.000", "t", "drop", "closed"),
      line("2026-12-01T16:10:30.000", "p", "hidden"),
      line("2026-12-01T16:11:00.000", "t", "drop", "closed"),
      dial("2026-12-01T16:50:00.000"),
    ]);
    expect(r.reconnects).toBe(1);
    expect(r.reconnect_s).toBe(30);
  });

  it("counts replayed requests, the replays that were answered and the stream opens that were retried", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      line("2026-12-01T16:10:00.000", "t", "replay", "n=1 after_ms=8100 why=connection lost"),
      line("2026-12-01T16:10:01.000", "t", "replay", "open_failed after_ms=9000 wait_ms=250 why=timed out"),
      line("2026-12-01T16:10:02.000", "t", "replay_ok", "n=1 after_ms=9800"),
    ]);
    expect(r).toMatchObject({ replays: 1, replays_ok: 1, replay_open_retries: 1 });
  });
});

describe("score lines (Bridge v2 scoreboard)", () => {
  const score = (iso, detail) => line(iso, "t", "score", detail);
  const W1 =
    "win_s=300 conn=z0 conns=2 dial_p95_ms=1800 dial_max_ms=2900 drops=net:1,quiet:1,uplink:2,idle:0,app:0 resumes_ok=3 resumes_refused=1 detached_ms=36000 streams_reset=2 offset_resets=0 req_p50_ms=140 req_p95_ms=900 replay_n=1 ring_hi_kb=312 path_direct_s=210 path_relay_s=90 direct_strikes=1 mtu_min=1200 black_holes=2 lost_pct=0.3 alpn=0";
  const W2 =
    "win_s=300 conn=z0 conns=1 dial_p95_ms=300 dial_max_ms=300 drops=net:0,quiet:0,uplink:1,idle:1,app:1 resumes_ok=1 resumes_refused=0 detached_ms=0 streams_reset=0 offset_resets=0 req_p50_ms=90 req_p95_ms=2400 replay_n=0 ring_hi_kb=10 path_direct_s=0 path_relay_s=300 direct_strikes=0 mtu_min=1400 black_holes=0 lost_pct=0.0 alpn=0";

  it("sums the windows of an hour into the session columns", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      score("2026-12-01T16:05:00.000", W1),
      score("2026-12-01T16:10:00.000", W2),
      line("2026-12-01T16:30:00.000", "p", "hidden"),
    ]);
    expect(r).toMatchObject({
      score_windows: 2,
      score_detached_s: 36,
      score_detached_s_per_open_hour: 72,
      score_resumes_ok: 4,
      score_resumes_refused: 1,
      score_streams_reset: 2,
      score_offset_resets: 0,
      score_req_p95_ms: 2400,
      score_strikes: 1,
      score_black_holes: 2,
      score_mtu_min: 1200,
      score_direct_pct: 35,
      score_drops: { net: 1, quiet: 1, uplink: 3, idle: 1, app: 1 },
    });
  });

  it("counts the /1 session connection as the link: its drops, redials, replays and windows", () => {
    const session = W1.replace("conn=z0", "conn=s1").replace("alpn=0", "alpn=1");
    const s1 = (iso, kind, detail) => line(iso, "t", kind, `conn=s1 alpn=1 ${detail}`);
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      s1("2026-12-01T16:01:00.000", "closed", "connection lost"),
      s1("2026-12-01T16:01:30.000", "dial_ok", "ms=9000 resumed=true streams=1 path=relay relay_only=false"),
      // The session writes the cause of its own drop alone, with no `drop` after it.
      s1("2026-12-01T16:02:00.000", "uplink_dead", "secs=8 paths=[*ip:1.2.3.4:5]"),
      s1("2026-12-01T16:02:10.000", "dial_ok", "ms=300 resumed=true streams=1 path=relay relay_only=true"),
      s1("2026-12-01T16:03:00.000", "replay", "open_failed after_ms=10 wait_ms=250 why=x"),
      s1("2026-12-01T16:03:01.000", "replay", "n=1 after_ms=900 why=x"),
      s1("2026-12-01T16:03:02.000", "replay_ok", "n=1 after_ms=950"),
      score("2026-12-01T16:05:00.000", session),
      line("2026-12-01T16:30:00.000", "p", "hidden"),
    ]);
    expect(r).toMatchObject({
      drops_open: 2,
      uplink_dead_direct: 1,
      reconnects: 2,
      reconnect_s: 40,
      replays: 1,
      replays_ok: 1,
      replay_open_retries: 1,
      dial_slow: 1,
      score_windows: 1,
      score_detached_s: 36,
      score_strikes: 1,
      score_resumes_ok: 3,
      score_streams_reset: 2,
      score_drops: { net: 1, quiet: 1, uplink: 2, idle: 0, app: 0 },
    });
  });

  it("counts a window the phone uploaded twice once, and two windows with the same numbers twice", () => {
    const first = score("2026-12-01T16:05:00.000", W1);
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      first,
      first,
      score("2026-12-01T16:10:00.000", W1),
      line("2026-12-01T16:30:00.000", "p", "hidden"),
    ]);
    expect(r.score_windows).toBe(2);
    expect(r.score_streams_reset).toBe(4);
  });

  it("reads a line an older PC cut short without inventing the missing fields", () => {
    const [r] = rows([
      line("2026-12-01T16:00:00.000", "p", "visible"),
      score("2026-12-01T16:05:00.000", W1.slice(0, W1.indexOf(" direct_strikes"))),
      line("2026-12-01T16:30:00.000", "p", "hidden"),
    ]);
    expect(r).toMatchObject({ score_windows: 1, score_strikes: 0, score_black_holes: 0, score_mtu_min: null, score_resumes_ok: 3 });
  });

  it("has no session numbers for an hour with no score line", () => {
    const [r] = rows([line("2026-12-01T16:00:00.000", "p", "visible"), line("2026-12-01T16:30:00.000", "p", "hidden")]);
    expect(r).toMatchObject({ score_windows: 0, score_req_p95_ms: null, score_direct_pct: null, score_mtu_min: null });
  });
});

describe("the table", () => {
  it("names every column the fixes are judged by", () => {
    const out = formatTable(rows([line("2026-12-01T16:00:00.000", "p", "visible"), line("2026-12-01T16:30:00.000", "p", "hidden")]));
    for (const head of ["drops/open-h", "strip s/open-h", "uplink_dead direct", "req_fail drafts", "upload fails", "reconnects/open-h", "reconnect s/open-h", "replays", "detached s/open-h", "resumes ok", "resumes refused", "streams reset", "req p95 ms", "direct s share %", "strikes", "black holes"]) expect(out).toContain(head);
  });
});
