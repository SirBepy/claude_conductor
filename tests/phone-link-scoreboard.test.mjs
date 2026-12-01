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

describe("the table", () => {
  it("names every column the fixes are judged by", () => {
    const out = formatTable(rows([line("2026-12-01T16:00:00.000", "p", "visible"), line("2026-12-01T16:30:00.000", "p", "hidden")]));
    for (const head of ["drops/open-h", "strip s/open-h", "uplink_dead direct", "req_fail drafts", "upload fails", "reconnects/open-h", "reconnect s/open-h", "replays"]) expect(out).toContain(head);
  });
});
