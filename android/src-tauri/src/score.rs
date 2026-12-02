//! The scoreboard line: one `score` journal event per window (5 minutes) that
//! sums up how the link behaved, so a change to the tunnel is judged by numbers
//! and not by a feeling (docs/architecture/bridge-v2-design.md, section 6).
//!
//! Everything here is plain counters behind one std mutex, held for a push or a
//! copy and never across an await. Time is passed in (wall-clock milliseconds)
//! so a test never waits. `scripts/phone-link-scoreboard.mjs` reads the line.

use std::sync::Mutex;

/// How long one window runs before the watchdog closes it.
pub(crate) const WINDOW_MS: u64 = 5 * 60 * 1000;

/// A window shorter than this is not worth a line (a page poke right after the
/// previous window closed).
pub(crate) const MIN_WINDOW_MS: u64 = 10 * 1000;

/// The longest gap a path sample may be charged for. A watchdog tick is 2 s, so
/// a longer gap means the process was frozen, and that time was not on any path.
const PATH_GAP_CAP_MS: u64 = 6 * 1000;

/// Why a connection ended, in the order the line prints them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DropCause {
    /// The network or the PC closed it, or a call on it failed.
    Net,
    /// The downlink watch found no packets (`dead`).
    Quiet,
    /// The uplink watch found nothing acknowledged (`uplink_dead`).
    Uplink,
    /// QUIC's own idle timeout.
    Idle,
    /// The app dropped it: a wake-up after a freeze.
    App,
}

impl DropCause {
    const ALL: [(DropCause, &'static str); 5] = [
        (DropCause::Net, "net"),
        (DropCause::Quiet, "quiet"),
        (DropCause::Uplink, "uplink"),
        (DropCause::Idle, "idle"),
        (DropCause::App, "app"),
    ];
}

/// Which kind of path QUIC is sending on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PathKind {
    Direct,
    Relay,
    None,
}

/// What one watchdog tick reads off the connection in use.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ConnSample {
    /// The connection's `stable_id`: counters restart from zero on a new one.
    pub id: usize,
    pub datagrams_tx: u64,
    pub lost_packets: u64,
    /// The smallest non-zero MTU among the connection's paths, 0 when unknown.
    pub mtu: u16,
    /// Black holes detected, summed over the connection's paths.
    pub black_holes: u64,
}

#[derive(Default)]
struct Window {
    start_ms: u64,
    dials: u32,
    dial_ms: Vec<u64>,
    drops: [u32; 5],
    req_ms: Vec<u64>,
    replays: u32,
    resumes_ok: u32,
    resumes_refused: u32,
    streams_reset: u32,
    offset_resets: u32,
    ring_hi_bytes: u64,
    strikes: u32,
    detached_ms: u64,
    path_direct_ms: u64,
    path_relay_ms: u64,
    datagrams_tx: u64,
    lost_packets: u64,
    black_holes: u64,
    mtu_min: u16,
}

struct Inner {
    win: Window,
    /// The last sample per connection, to turn cumulative counters into deltas.
    last_sample: Option<ConnSample>,
    /// Since when no connection was usable, if none is.
    down_since: Option<u64>,
    last_path_ms: Option<u64>,
}

impl Window {
    /// Nothing happened on this connection: no dial, no drop, no stream, no time on a path.
    fn idle(&self) -> bool {
        self.dials == 0 && self.req_ms.is_empty() && self.replays == 0 && self.drops == [0; 5] && self.resumes_ok == 0 && self.resumes_refused == 0 && self.streams_reset == 0 && self.detached_ms == 0 && self.path_direct_ms == 0 && self.path_relay_ms == 0
    }
}

pub(crate) struct Score {
    inner: Mutex<Inner>,
    /// The `/1` session connection's window (`conn=s1 alpn=1`), not the plain
    /// `/0` one. That connection exists only while something uses it, so an idle
    /// window writes no line.
    session: bool,
}

impl Score {
    pub(crate) fn new(now_ms: u64) -> Self {
        Self { inner: Mutex::new(Inner { win: Window { start_ms: now_ms, ..Window::default() }, last_sample: None, down_since: None, last_path_ms: None }), session: false }
    }

    /// The counters of the `/1` session connection.
    pub(crate) fn session(now_ms: u64) -> Self {
        Self { session: true, ..Self::new(now_ms) }
    }

    /// A redial re-attached the same session.
    pub(crate) fn resume_ok(&self) {
        self.with(|i| i.win.resumes_ok += 1);
    }

    /// The PC refused to resume: the session and its streams are gone.
    pub(crate) fn resume_refused(&self) {
        self.with(|i| i.win.resumes_refused += 1);
    }

    /// A stream was reset because the two ends' offsets disagreed.
    pub(crate) fn offset_reset(&self) {
        self.with(|i| i.win.offset_resets += 1);
    }

    /// The rings hold `bytes` now at the most; the window keeps the highest.
    pub(crate) fn ring_hi(&self, bytes: u64) {
        self.with(|i| i.win.ring_hi_bytes = i.win.ring_hi_bytes.max(bytes));
    }

    fn with<R>(&self, f: impl FnOnce(&mut Inner) -> R) -> R {
        f(&mut self.inner.lock().unwrap_or_else(|p| p.into_inner()))
    }

    /// A connection was dialed in `ms`.
    pub(crate) fn dial(&self, ms: u64) {
        self.with(|i| {
            i.win.dials += 1;
            i.win.dial_ms.push(ms);
        });
    }

    pub(crate) fn dropped(&self, cause: DropCause) {
        self.with(|i| {
            let slot = DropCause::ALL.iter().position(|(c, _)| *c == cause).unwrap_or(0);
            i.win.drops[slot] += 1;
        });
    }

    /// One request's wait from its head being complete to its first answer byte.
    pub(crate) fn request(&self, ms: u64) {
        self.with(|i| i.win.req_ms.push(ms));
    }

    /// A request was sent again on a redialed connection.
    pub(crate) fn replay(&self) {
        self.with(|i| i.win.replays += 1);
    }

    /// A page socket lost its stream with its request in flight.
    pub(crate) fn stream_reset(&self) {
        self.with(|i| i.win.streams_reset += 1);
    }

    /// The direct path was quarantined.
    pub(crate) fn strike(&self) {
        self.with(|i| i.win.strikes += 1);
    }

    /// No connection is usable from `now_ms` on (a repeat keeps the first moment).
    pub(crate) fn link_down(&self, now_ms: u64) {
        self.with(|i| {
            i.down_since.get_or_insert(now_ms);
        });
    }

    /// A connection is usable again: the time since `link_down` is detached time.
    pub(crate) fn link_up(&self, now_ms: u64) {
        self.with(|i| {
            if let Some(since) = i.down_since.take() {
                // A link that went down before this window opened counts from the window's start.
                i.win.detached_ms += now_ms.saturating_sub(since.max(i.win.start_ms));
            }
        });
    }

    /// Charges the time since the previous sample to the path in use. A gap
    /// over `PATH_GAP_CAP_MS` (a frozen process) is not charged to any path.
    pub(crate) fn path_tick(&self, kind: PathKind, now_ms: u64) {
        self.with(|i| {
            if let Some(prev) = i.last_path_ms {
                let dt = now_ms.saturating_sub(prev);
                if dt <= PATH_GAP_CAP_MS {
                    match kind {
                        PathKind::Direct => i.win.path_direct_ms += dt,
                        PathKind::Relay => i.win.path_relay_ms += dt,
                        PathKind::None => {}
                    }
                }
            }
            i.last_path_ms = Some(now_ms);
        });
    }

    /// Packet counters of the connection in use. The counters are cumulative, so
    /// only the growth since the last sample of the same connection is added; a
    /// different connection starts again from zero.
    pub(crate) fn observe_conn(&self, s: ConnSample) {
        self.with(|i| {
            let (tx0, lost0, holes0) = match i.last_sample {
                Some(prev) if prev.id == s.id => (prev.datagrams_tx, prev.lost_packets, prev.black_holes),
                _ => (0, 0, 0),
            };
            i.win.datagrams_tx += s.datagrams_tx.saturating_sub(tx0);
            i.win.lost_packets += s.lost_packets.saturating_sub(lost0);
            i.win.black_holes += s.black_holes.saturating_sub(holes0);
            if s.mtu > 0 && (i.win.mtu_min == 0 || s.mtu < i.win.mtu_min) {
                i.win.mtu_min = s.mtu;
            }
            i.last_sample = Some(s);
        });
    }

    /// Whether the window has run its length.
    pub(crate) fn due(&self, now_ms: u64) -> bool {
        self.with(|i| now_ms.saturating_sub(i.win.start_ms) >= WINDOW_MS)
    }

    /// Closes the window and returns its `score` line, or `None` when it ran
    /// shorter than `min_ms`. The next window starts at `now_ms`; a link that is
    /// down still counts as down in it.
    pub(crate) fn take_line(&self, now_ms: u64, min_ms: u64) -> Option<String> {
        self.with(|i| {
            let elapsed = now_ms.saturating_sub(i.win.start_ms);
            if elapsed < min_ms {
                return None;
            }
            if let Some(since) = i.down_since {
                i.win.detached_ms += now_ms.saturating_sub(since.max(i.win.start_ms));
                i.down_since = Some(now_ms);
            }
            let win = std::mem::replace(&mut i.win, Window { start_ms: now_ms, ..Window::default() });
            // Packet counters of the connection in use carry on into the next window as deltas.
            (!(self.session && win.idle())).then(|| line(&win, elapsed, self.session))
        })
    }
}

/// Nearest-rank percentile of `values` (0 when empty), the same rule as the
/// scoreboard script's.
pub(crate) fn percentile(values: &[u64], p: f64) -> u64 {
    if values.is_empty() {
        return 0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let rank = ((p * sorted.len() as f64).ceil() as usize).clamp(1, sorted.len());
    sorted[rank - 1]
}

/// The fields are in the order of the design's section 6. `conn` and `alpn` name
/// the connection the line is about: `z0`/0 the plain `/0` one (its session fields
/// stay 0), `s1`/1 the `/1` session one.
fn line(w: &Window, elapsed_ms: u64, session: bool) -> String {
    let (conn, alpn) = if session { ("s1", 1) } else { ("z0", 0) };
    let drops = DropCause::ALL.iter().enumerate().map(|(n, (_, name))| format!("{name}:{}", w.drops[n])).collect::<Vec<_>>().join(",");
    let lost_pct = if w.datagrams_tx == 0 { 0.0 } else { w.lost_packets as f64 * 100.0 / w.datagrams_tx as f64 };
    format!(
        "win_s={} conn={conn} conns={} dial_p95_ms={} dial_max_ms={} drops={drops} resumes_ok={} resumes_refused={} detached_ms={} streams_reset={} offset_resets={} req_p50_ms={} req_p95_ms={} replay_n={} ring_hi_kb={} path_direct_s={} path_relay_s={} direct_strikes={} mtu_min={} black_holes={} lost_pct={lost_pct:.1} alpn={alpn}",
        (elapsed_ms + 500) / 1000,
        w.dials,
        percentile(&w.dial_ms, 0.95),
        w.dial_ms.iter().copied().max().unwrap_or(0),
        w.resumes_ok,
        w.resumes_refused,
        w.detached_ms,
        w.streams_reset,
        w.offset_resets,
        percentile(&w.req_ms, 0.50),
        percentile(&w.req_ms, 0.95),
        w.replays,
        w.ring_hi_bytes.div_ceil(1024),
        (w.path_direct_ms + 500) / 1000,
        (w.path_relay_ms + 500) / 1000,
        w.strikes,
        w.mtu_min,
        w.black_holes,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIELDS: [&str; 22] = [
        "win_s", "conn", "conns", "dial_p95_ms", "dial_max_ms", "drops", "resumes_ok", "resumes_refused", "detached_ms", "streams_reset", "offset_resets", "req_p50_ms", "req_p95_ms",
        "replay_n", "ring_hi_kb", "path_direct_s", "path_relay_s", "direct_strikes", "mtu_min", "black_holes", "lost_pct", "alpn",
    ];

    fn field<'a>(line: &'a str, name: &str) -> &'a str {
        line.split(' ').find_map(|part| part.strip_prefix(&format!("{name}="))).unwrap_or_else(|| panic!("no {name} in {line}"))
    }

    #[test]
    fn score_line_has_every_field() {
        let score = Score::new(1_000);
        score.dial(1800);
        score.dial(2900);
        score.dropped(DropCause::Quiet);
        score.request(140);
        score.replay();
        score.strike();
        score.link_down(100_000);
        score.link_up(102_100);
        score.path_tick(PathKind::Direct, 200_000);
        score.path_tick(PathKind::Direct, 202_000);
        score.path_tick(PathKind::Relay, 204_000);
        score.observe_conn(ConnSample { id: 7, datagrams_tx: 1000, lost_packets: 3, mtu: 1200, black_holes: 0 });
        let line = score.take_line(301_000, MIN_WINDOW_MS).expect("a window of 300 s closes");
        // Every field the design names, in its order, and nothing else.
        let keys: Vec<&str> = line.split(' ').map(|part| part.split('=').next().unwrap()).collect();
        assert_eq!(keys, FIELDS.to_vec(), "{line}");
        assert_eq!(field(&line, "win_s"), "300");
        assert_eq!(field(&line, "conn"), "z0");
        assert_eq!(field(&line, "alpn"), "0");
        assert_eq!(field(&line, "conns"), "2");
        assert_eq!(field(&line, "dial_max_ms"), "2900");
        assert_eq!(field(&line, "detached_ms"), "2100");
        assert_eq!(field(&line, "replay_n"), "1");
        assert_eq!(field(&line, "direct_strikes"), "1");
        assert_eq!(field(&line, "path_direct_s"), "2");
        assert_eq!(field(&line, "path_relay_s"), "2");
        assert_eq!(field(&line, "mtu_min"), "1200");
        assert_eq!(field(&line, "lost_pct"), "0.3");
        // The detail has to survive the daemon's line cap (`link_journal.rs`).
        assert!(line.chars().count() + "2026-12-02T00:00:00.000Z t score ".len() <= 400, "{} chars", line.len());
    }

    #[test]
    fn score_window_counts_drops_by_cause() {
        let score = Score::new(0);
        for cause in [DropCause::Net, DropCause::Net, DropCause::Quiet, DropCause::Uplink, DropCause::Uplink, DropCause::Uplink, DropCause::Idle, DropCause::App] {
            score.dropped(cause);
        }
        let line = score.take_line(WINDOW_MS, MIN_WINDOW_MS).unwrap();
        assert_eq!(field(&line, "drops"), "net:2,quiet:1,uplink:3,idle:1,app:1");
        // A closed window starts the next one from zero.
        let next = score.take_line(2 * WINDOW_MS, MIN_WINDOW_MS).unwrap();
        assert_eq!(field(&next, "drops"), "net:0,quiet:0,uplink:0,idle:0,app:0");
    }

    #[test]
    fn score_percentiles() {
        let hundred: Vec<u64> = (1..=100).collect();
        assert_eq!(percentile(&hundred, 0.50), 50);
        assert_eq!(percentile(&hundred, 0.95), 95);
        assert_eq!(percentile(&[42], 0.95), 42);
        assert_eq!(percentile(&[], 0.95), 0);
        // Unsorted input, nearest rank: 20 values, p95 is the 19th.
        let mut twenty: Vec<u64> = (1..=20).map(|n| n * 10).collect();
        twenty.reverse();
        assert_eq!(percentile(&twenty, 0.95), 190);
        let score = Score::new(0);
        for ms in &hundred {
            score.request(*ms);
        }
        let line = score.take_line(WINDOW_MS, MIN_WINDOW_MS).unwrap();
        assert_eq!((field(&line, "req_p50_ms"), field(&line, "req_p95_ms")), ("50", "95"));
    }

    #[test]
    fn a_window_shorter_than_the_minimum_gives_no_line_and_keeps_counting() {
        let score = Score::new(0);
        score.dropped(DropCause::Net);
        assert!(score.take_line(MIN_WINDOW_MS - 1, MIN_WINDOW_MS).is_none());
        assert!(!score.due(MIN_WINDOW_MS));
        assert!(score.due(WINDOW_MS));
        let line = score.take_line(WINDOW_MS, MIN_WINDOW_MS).unwrap();
        assert_eq!(field(&line, "drops"), "net:1,quiet:0,uplink:0,idle:0,app:0");
    }

    #[test]
    fn a_link_that_stays_down_across_windows_counts_in_each() {
        let score = Score::new(0);
        score.link_down(250_000);
        let first = score.take_line(WINDOW_MS, MIN_WINDOW_MS).unwrap();
        assert_eq!(field(&first, "detached_ms"), "50000");
        score.link_up(WINDOW_MS + 7_000);
        let second = score.take_line(2 * WINDOW_MS, MIN_WINDOW_MS).unwrap();
        assert_eq!(field(&second, "detached_ms"), "7000");
    }

    #[test]
    fn packet_counters_count_growth_per_connection_and_a_frozen_gap_is_not_a_path() {
        let score = Score::new(0);
        score.observe_conn(ConnSample { id: 1, datagrams_tx: 1000, lost_packets: 10, mtu: 1400, black_holes: 1 });
        score.observe_conn(ConnSample { id: 1, datagrams_tx: 1500, lost_packets: 20, mtu: 1200, black_holes: 1 });
        // A new connection restarts from zero.
        score.observe_conn(ConnSample { id: 2, datagrams_tx: 500, lost_packets: 0, mtu: 0, black_holes: 0 });
        score.path_tick(PathKind::Relay, 1_000);
        score.path_tick(PathKind::Relay, 3_000);
        score.path_tick(PathKind::Relay, 60_000);
        let line = score.take_line(WINDOW_MS, MIN_WINDOW_MS).unwrap();
        // (10 + 10) lost of (1000 + 500 + 500) sent.
        assert_eq!(field(&line, "lost_pct"), "1.0");
        assert_eq!(field(&line, "black_holes"), "1");
        assert_eq!(field(&line, "mtu_min"), "1200");
        assert_eq!(field(&line, "path_relay_s"), "2");
    }
}
