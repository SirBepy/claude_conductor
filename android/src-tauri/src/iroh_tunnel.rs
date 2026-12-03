//! Iroh client half of the remote-access tunnel, serving a per-PC loopback port.
//! Inverts `src-tauri/src/daemon/iroh_tunnel.rs::forward`: the daemon splices a
//! QUIC bi-stream onto a fresh TCP connection, here it is the other way round.
//!
//! Every loopback TCP connection is one stream to the PC: a logical stream of the
//! `/1` session (`session`), or, for a PC without it, a bi-stream of ONE shared
//! `/0` QUIC connection, which is what the rest of this file manages.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use iroh::endpoint::{presets, Connection, RecvStream, SendStream, VarInt};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayUrl, TransportAddr};
use log::{error, info, warn};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

use crate::forward::{accept_loop, journal_accept_loop};
use crate::journal::{self, Journal};
use crate::path_strikes::{self, PathStrikes, Stage};
use crate::score::{ConnSample, DropCause, PathKind, Score, MIN_WINDOW_MS};
use crate::quiet_watch::{read_traffic, QuietVerdict, QuietWatch, Sending, Traffic, QUIET_DEAD, QUIET_NUDGE, UPLINK_NUDGE};
use crate::tunnel_ports::{bind_journal_listener, bind_loopback, port_candidates, LIVE_PORTS};

mod session;
pub(crate) use session::{SessionStream, StreamLink};

pub(crate) type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Must match `src-tauri/src/daemon/iroh_tunnel.rs::ALPN` exactly.
pub(crate) const ALPN: &[u8] = b"conductor/remote/0";

/// Upper bound on the FIRST dial attempt of a `connection()` call. Without one,
/// a connect made while iroh still holds pre-sleep network state hangs the
/// WebView request forever. Short on purpose: a Pixel 7 measured a fresh endpoint
/// dialing in 272ms while a stale one burned 15s per try (the 2026-12-01 loop's
/// redials took 130-450ms). A call that follows a lost connection binds a fresh
/// endpoint before this attempt, so a slow one here means a slow link, not stale
/// state; 3s is already ten times a healthy dial, and what is still unanswered
/// then moves on to the longer retry instead of holding every request behind it.
pub(crate) const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(3);

/// Upper bound on the SECOND attempt. It runs on the same endpoint as the first
/// one, which by then has its relay connection and address lookup under way, so
/// it only needs time. On a slow link a cold dial needs more than
/// `ATTEMPT_TIMEOUT`, and abandoning every attempt at that mark never connects.
pub(crate) const RETRY_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(12);
/// Dials per `connection()` call.
const DIAL_ATTEMPTS: u32 = 2;

/// Upper bound on binding a replacement endpoint. Binding is local socket
/// setup, so only a wedged runtime reaches this; the call then dials the old
/// endpoint instead.
const REBIND_TIMEOUT: Duration = Duration::from_secs(3);

/// Opening a stream is local bookkeeping and only waits when the peer's
/// concurrent-stream limit is used up - a busy connection, not a dead one, so
/// a timeout fails just this socket and never tears the connection down.
const OPEN_STREAM_TIMEOUT: Duration = Duration::from_secs(5);


pub(crate) const WATCHDOG_TICK: Duration = Duration::from_secs(2);

/// A forwarded request still unanswered after this long is journaled as
/// `stream_slow` with the connection's counters. Below the page's 15s silence
/// limit so the line exists for every request that ends in a "silence" failure.
const SLOW_STREAM: Duration = Duration::from_secs(5);

/// How much later than `WATCHDOG_TICK` a tick may arrive on the wall clock
/// before it is journaled as late; scheduler jitter stays far below it.
const TICK_LATE_SLACK: Duration = Duration::from_secs(3);

/// A wall-clock gap this much longer than one watchdog tick means the process
/// was frozen or the phone slept. `tokio::time` runs on CLOCK_MONOTONIC, which
/// stops during device suspend, so only the wall clock shows the gap.
/// `connection()` stamps `last_alive` on every exit, so time spent inside a dial
/// never counts toward this gap; only time between calls does.
const RESUME_GAP: Duration = Duration::from_secs(20);

/// How often a dial in flight checks the wall clock for a stopped process.
const STOP_TICK: Duration = Duration::from_millis(250);

/// Wall-clock distance between two consecutive `STOP_TICK`s that means the
/// process was stopped. Far above scheduler jitter, far below what a user waits.
const STOP_GAP: Duration = Duration::from_secs(5);

/// A dial that sleeps restarts on a fresh endpoint; this bounds the restarts per
/// call so a wall clock that keeps jumping cannot loop forever.
const MAX_SLEEP_RESTARTS: u32 = 2;

/// How long `remote_known` waits on iroh's remote-state actor. It sits under the
/// connection lock, so a wedged actor must not stall every socket.
const REMOTE_INFO_TIMEOUT: Duration = Duration::from_millis(250);

/// Upper bound on one `Endpoint::network_change` call. iroh only enqueues a
/// message to its socket actor there, so it is fast unless that actor is wedged;
/// `connection()` runs it under the connection lock, and a stall must not hold
/// every socket behind it.
const NETWORK_CHANGE_TIMEOUT: Duration = Duration::from_millis(500);

/// A running tunnel plus what is needed to stop it.
struct RunningTunnel {
    port: u16,
    /// The dedicated journal port, when it could be bound. Never in `LIVE_PORTS`:
    /// it serves JSON only, never a page the app may navigate to.
    journal_port: Option<u16>,
    tunnel: Arc<Tunnel>,
    tasks: Vec<tokio::task::AbortHandle>,
}

impl RunningTunnel {
    #[cfg(test)]
    fn spawn(listener: TcpListener, port: u16, tunnel: Arc<Tunnel>) -> Self {
        Self::spawn_with_journal(listener, port, tunnel, None)
    }

    fn spawn_with_journal(listener: TcpListener, port: u16, tunnel: Arc<Tunnel>, journal_listener: Option<TcpListener>) -> Self {
        let watchdog = tokio::spawn(resume_watchdog(tunnel.clone())).abort_handle();
        let accept = tokio::spawn(accept_loop(listener, tunnel.clone())).abort_handle();
        let mut tasks = vec![watchdog, accept];
        let mut journal_port = None;
        if let Some(journal_listener) = journal_listener {
            journal_port = journal_listener.local_addr().ok().map(|a| a.port());
            tasks.push(tokio::spawn(journal_accept_loop(journal_listener, tunnel.clone(), port)).abort_handle());
        }
        if let Ok(mut ports) = LIVE_PORTS.write() {
            ports.insert(port);
        }
        Self { port, journal_port, tunnel, tasks }
    }

    /// Whether `port` is one of this tunnel's two loopback ports.
    fn holds_port(&self, port: u16) -> bool {
        self.port == port || self.journal_port == Some(port)
    }

    /// Aborting the accept task drops the listener, freeing the port; removing
    /// it from `LIVE_PORTS` makes the navigation guard refuse the old origin.
    async fn shutdown(self) {
        if let Ok(mut ports) = LIVE_PORTS.write() {
            ports.remove(&self.port);
        }
        for task in &self.tasks {
            task.abort();
        }
        self.tunnel.close_session().await;
        self.tunnel.endpoint().close().await;
    }
}

/// One running tunnel per endpoint id, keyed by id so a call for a second PC
/// never gets the first PC's port back. Only the PC currently being connected
/// keeps a tunnel: switching PCs shuts the others down.
#[derive(Default)]
pub struct IrohTunnelState(Mutex<std::collections::HashMap<EndpointId, RunningTunnel>>);

impl IrohTunnelState {
    /// The running tunnel and its page port, for native code that talks to the PC
    /// without the WebView (the voice uploader). Only one PC keeps a tunnel at a
    /// time (`shut_down_all`), so there is at most one to return.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) async fn live_tunnel(&self) -> Option<(u16, Arc<Tunnel>)> {
        self.0.lock().await.values().next().map(|running| (running.port, running.tunnel.clone()))
    }
}

#[tauri::command]
pub async fn start_iroh_tunnel(
    state: tauri::State<'_, IrohTunnelState>,
    endpoint_id: String,
    legacy: Option<bool>,
) -> Result<u16, String> {
    let remote_id: EndpointId = endpoint_id.parse().map_err(|e| {
        let msg = format!("bad endpoint id: {e}");
        error!("{}", msg);
        msg
    })?;
    let mut running = state.0.lock().await;
    if let Some(live) = running.get(&remote_id) {
        // Logged so a reopen can be told apart in logcat: this line means the
        // shell reloaded in a live process, "listener successfully bound"
        // means a fresh one.
        info!("start_iroh_tunnel: reusing live tunnel on port {}", live.port);
        return Ok(live.port);
    }
    // The old PC's tunnel stays up until the new one is bound, so a failed
    // switch leaves the phone on a working tunnel instead of none.
    let bind_started = Instant::now();
    let endpoint = bind_endpoint(false).await.map_err(|e| {
        let msg = format!("iroh bind failed: {e}");
        error!("{}", msg);
        msg
    })?;
    info!("iroh bound in {}ms", bind_started.elapsed().as_millis());
    journal::global().record(
        ms_of(SystemTime::now()),
        "bind",
        &format!("id={} ms={}", short_id(&endpoint.id()), bind_started.elapsed().as_millis()),
    );
    let candidates = port_candidates(&remote_id, legacy.unwrap_or(false));
    // A candidate held by an old tunnel is freed first, so the new PC still
    // lands on its own deterministic port and keeps that origin's token.
    if running.values().any(|old| candidates.iter().any(|c| old.holds_port(*c))) {
        shut_down_all(&mut running).await;
    }
    let (listener, port) = bind_loopback(&candidates).await?;
    shut_down_all(&mut running).await;

    info!("iroh tunnel listener successfully bound on 127.0.0.1:{}", port);
    // A bare EndpointAddr (id only, no direct addrs) makes the first connect() go
    // through the N0 preset's pkarr lookup, matching the desktop's ticket; later
    // dials add the relay the PC was last reached on (`Tunnel::dial_addr`).
    let mut tunnel = Tunnel::new(endpoint, remote_id.into(), Box::new(|| Box::pin(bind_endpoint(false))));
    tunnel.relay_only_rebuild = Some(Box::new(|| Box::pin(bind_endpoint(true))));
    let tunnel = Arc::new(tunnel);
    let journal_listener = bind_journal_listener(port, &tunnel).await;
    running.insert(remote_id, RunningTunnel::spawn_with_journal(listener, port, tunnel, journal_listener));
    Ok(port)
}

/// Dials the PC through the running tunnel for `endpoint_id` and returns the
/// milliseconds it took, so the shell can tell a reachable PC from a dead one
/// before it navigates the WebView (a failed page load has no retry).
#[tauri::command]
pub async fn probe_iroh_tunnel(state: tauri::State<'_, IrohTunnelState>, endpoint_id: String) -> Result<u64, String> {
    probe_in(&state, &endpoint_id).await
}

async fn probe_in(state: &IrohTunnelState, endpoint_id: &str) -> Result<u64, String> {
    let remote_id: EndpointId = endpoint_id.parse().map_err(|e| format!("bad endpoint id: {e}"))?;
    // Cloned out so the state lock is not held across the dial.
    let tunnel = state.0.lock().await.get(&remote_id).map(|running| running.tunnel.clone());
    let tunnel = tunnel.ok_or_else(|| "no tunnel for this PC".to_string())?;
    let started = Instant::now();
    match tunnel.session_up().await {
        Ok(true) => {}
        Ok(false) => drop(tunnel.connection().await.map_err(|e| e.to_string())?),
        Err(e) if !tunnel.has_live_plain() => return Err(e.to_string()),
        Err(_) => {}
    }
    Ok(started.elapsed().as_millis() as u64)
}

async fn bind_endpoint(relay_only: bool) -> Result<Endpoint, String> {
    relay_only_if(Endpoint::builder(presets::N0).alpns(vec![ALPN.to_vec()]), relay_only).bind().await.map_err(|e| e.to_string())
}

/// With `relay_only` the endpoint binds no UDP socket of its own to dial from, so
/// every path to the PC is the relay (a direct address cannot be picked).
pub(crate) fn relay_only_if(builder: iroh::endpoint::Builder, relay_only: bool) -> iroh::endpoint::Builder {
    if relay_only {
        builder.clear_ip_transports()
    } else {
        builder
    }
}

async fn shut_down_all(running: &mut std::collections::HashMap<EndpointId, RunningTunnel>) {
    for (old_id, old) in running.drain() {
        info!("shutting down tunnel to {old_id} on port {}", old.port);
        old.shutdown().await;
    }
}

/// The shared QUIC connection to the PC, dialed lazily and redialed whenever
/// it closes or gets invalidated.
pub(crate) struct Tunnel {
    /// Swapped by `rebind`; read through `endpoint()` so no guard is held across an await.
    endpoint: std::sync::Mutex<Endpoint>,
    rebuild: Rebuild,
    remote: EndpointAddr,
    pub(crate) conn: Mutex<Slot>,
    /// Wall-clock seconds of the last gap check. Starts at "now" so a fresh
    /// tunnel's first dial is not mistaken for a wake-up.
    last_alive: AtomicU64,
    /// Injectable so tests can move the wall clock; `SystemTime::now` in production.
    pub(crate) clock: Clock,
    /// The relay the PC was last reached through. The phone dials a bare endpoint
    /// id, so a fresh endpoint would otherwise wait on n0's address lookup before
    /// it could start the handshake.
    relay_hint: std::sync::Mutex<Option<RelayUrl>>,
    /// The process-wide journal (`journal::global`); a field so a test can read a private one.
    pub(crate) journal: Arc<Journal>,
    /// Forwarded streams open right now; the received-traffic watch only judges a connection somebody is waiting on.
    pub(crate) open_streams: std::sync::atomic::AtomicUsize,
    /// Page sockets that asked for or ride a `/0` stream, counted from before the
    /// connection is asked for. Only `retire_plain` reads it.
    pub(crate) plain_claims: std::sync::atomic::AtomicUsize,
    /// The `/1` session is attached (`session_attached`).
    session_serving: std::sync::atomic::AtomicBool,
    /// Wall-clock milliseconds since a `/1` session that had served was lost, or
    /// 0 while it is attached or there is none (`link_state_json`'s `detached`).
    session_detached_since: AtomicU64,
    /// Written by the watchdog tick alone; a std mutex held for one step, never across an await.
    quiet: std::sync::Mutex<QuietWatch>,
    /// How long a forwarded request may wait for its first answer byte before
    /// it is journaled as slow; a field so a test need not wait the real time.
    pub(crate) slow_stream_after: Duration,
    /// The first and the second dial attempt's timeouts ([`ATTEMPT_TIMEOUT`],
    /// [`RETRY_ATTEMPT_TIMEOUT`]); fields so a test need not wait the real time.
    pub(crate) attempt_timeouts: (Duration, Duration),
    /// Binds an endpoint with no IP transport (`bind_endpoint(true)`); used by
    /// `rebind` while a path is quarantined. `None` (tests) falls back to `rebuild`.
    pub(crate) relay_only_rebuild: Option<Rebuild>,
    /// The deaf-direct-path ladder, process-wide; a field so a test can use a private one.
    pub(crate) strikes: Arc<PathStrikes>,
    /// Whether the endpoint in place was bound relay-only, so a redial after the
    /// quarantine ended (or began) knows it must bind a different one.
    endpoint_relay_only: std::sync::atomic::AtomicBool,
    /// Wall-clock milliseconds since no connection to the PC was usable, or 0
    /// while one is. What the page reads (`link_state_json`) to tell a link that
    /// is really down from one that only had a request or a stream fail, so its
    /// "Reconnecting" strip shows only while no path works.
    link_down_since: AtomicU64,
    /// The window counters behind the `score` journal line (`score.rs`).
    pub(crate) score: Score,
    /// The same for the `/1` session connection (`session.rs`).
    pub(crate) session_score: Score,
    /// How the `/1` link's watch reads its connection's counters ([`read_traffic`]);
    /// a field because that watch runs inside the link's own task, where a test
    /// cannot pass a reader in as `watchdog_tick_with` takes one.
    pub(crate) session_traffic: TrafficReader,
    /// The running `/1` session link, if a call asked for one.
    session: Mutex<session::SessionSlot>,
    /// Which PCs refused `/1` lately; process-wide, a field so a test can read a private one.
    pub(crate) no_session: Arc<session::NoSessionMemo>,
    /// How long the `/1` connection outlives its last stream; a field so a test need not wait.
    pub(crate) session_idle: Duration,
}

pub(crate) type Clock = Arc<dyn Fn() -> SystemTime + Send + Sync>;
pub(crate) type TrafficReader = Arc<dyn Fn(&Connection) -> Traffic + Send + Sync>;

/// What the connection lock guards: the cached connection, the last failed
/// dial, and whether the next dial must start on a fresh endpoint. The failure
/// is kept so every caller that queued on the lock while that dial ran gets its
/// error at once instead of running a full dial of its own.
#[derive(Default)]
pub(crate) struct Slot {
    conn: Option<Connection>,
    failure: Option<(Instant, String)>,
    /// Set when a connection existed and is gone (wake-up, close, invalidation)
    /// or a call failed: the endpoint may hold dead relay state. Cleared on success.
    needs_fresh_endpoint: bool,
}

/// How one dial attempt ended.
enum Dialed {
    Connected(Connection),
    Failed(BoxError),
    TimedOut,
    /// The process was stopped for this many seconds while the attempt ran.
    Slept(u64),
}

/// Binds a replacement endpoint. A parameter, not a hard-coded `bind_endpoint`,
/// so tests rebind offline (`presets::Minimal`).
pub(crate) type Rebuild = Box<dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Endpoint, String>> + Send>> + Send + Sync>;

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub(crate) fn ms_of(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The first 8 hex characters of an endpoint id: enough for a PC log line to be
/// matched to this phone, never the whole id.
fn short_id(id: &EndpointId) -> String {
    id.as_bytes()[..4].iter().map(|b| format!("{b:02x}")).collect()
}

/// `relay`, `direct` or `none` for the path QUIC sends on; never an address.
fn selected_path_kind(paths: &[(bool, TransportAddr)]) -> &'static str {
    match paths.iter().find(|(selected, _)| *selected) {
        Some((_, TransportAddr::Relay(_))) => "relay",
        Some((_, TransportAddr::Ip(_))) => "direct",
        _ => "none",
    }
}

/// The address to dial: the PC's own, plus the relay it was last reached on.
/// iroh still runs its address lookup next to an app-supplied address
/// (`remote_state.rs::handle_msg_resolve_remote` inserts it as `Source::App` and
/// then triggers the lookup), so a stale hint cannot strand the dial.
fn build_dial_addr(remote: &EndpointAddr, hint: Option<RelayUrl>) -> EndpointAddr {
    match hint {
        Some(url) => remote.clone().with_relay_url(url),
        None => remote.clone(),
    }
}

/// Every path of a connection, `true` on the one QUIC sends on.
fn conn_paths(conn: &Connection) -> Vec<(bool, TransportAddr)> {
    conn.paths().iter().map(|p| (p.is_selected(), p.remote_addr().clone())).collect()
}

/// The relay among a connection's paths, if any.
fn relay_of(paths: &[(bool, TransportAddr)]) -> Option<RelayUrl> {
    paths.iter().find_map(|(_, addr)| match addr {
        TransportAddr::Relay(url) => Some(url.clone()),
        _ => None,
    })
}

/// The wall-clock distance between two consecutive ticks when it exceeds `STOP_GAP`.
/// A clock stepping backwards is not a stop.
fn stop_gap(prev: SystemTime, now: SystemTime) -> Option<Duration> {
    now.duration_since(prev).ok().filter(|gap| *gap > STOP_GAP)
}

/// Resolves with the stopped seconds once two consecutive wall-clock reads
/// `STOP_TICK` apart are more than `STOP_GAP` apart. Needs no lock, so a dial
/// that slept is noticed while the connection lock is still held by it.
async fn watch_for_stop(clock: Clock) -> u64 {
    let mut prev = clock();
    loop {
        tokio::time::sleep(STOP_TICK).await;
        let now = clock();
        if let Some(gap) = stop_gap(prev, now) {
            return gap.as_secs();
        }
        prev = now;
    }
}

/// `*` marks the path QUIC currently sends on. Takes owned data because a
/// live `Path` borrows its connection and cannot be built in a test.
fn path_summary(paths: &[(bool, TransportAddr)]) -> String {
    paths
        .iter()
        .map(|(selected, addr)| format!("{}{addr}", if *selected { "*" } else { "" }))
        .collect::<Vec<_>>()
        .join(",")
}

impl Tunnel {
    pub(crate) fn new(endpoint: Endpoint, remote: EndpointAddr, rebuild: Rebuild) -> Self {
        Self {
            endpoint: std::sync::Mutex::new(endpoint),
            rebuild,
            remote,
            conn: Mutex::new(Slot::default()),
            last_alive: AtomicU64::new(now_secs()),
            clock: Arc::new(SystemTime::now),
            relay_hint: std::sync::Mutex::new(None),
            journal: journal::global(),
            open_streams: std::sync::atomic::AtomicUsize::new(0),
            plain_claims: std::sync::atomic::AtomicUsize::new(0),
            session_serving: std::sync::atomic::AtomicBool::new(false),
            session_detached_since: AtomicU64::new(0),
            quiet: std::sync::Mutex::new(QuietWatch::default()),
            slow_stream_after: SLOW_STREAM,
            attempt_timeouts: (ATTEMPT_TIMEOUT, RETRY_ATTEMPT_TIMEOUT),
            relay_only_rebuild: None,
            strikes: path_strikes::global(),
            endpoint_relay_only: std::sync::atomic::AtomicBool::new(false),
            // Down until the first dial lands.
            link_down_since: AtomicU64::new(ms_of(SystemTime::now()).max(1)),
            score: Score::new(ms_of(SystemTime::now())),
            session_score: Score::session(ms_of(SystemTime::now())),
            session_traffic: Arc::new(read_traffic),
            session: Mutex::new(session::SessionSlot::default()),
            no_session: session::global_memo(),
            session_idle: session::SESSION_IDLE,
        }
    }

    /// Tells the page no connection is usable now; the earliest moment is kept.
    fn page_down(&self) {
        let now = ms_of((self.clock)()).max(1);
        let _ = self.link_down_since.compare_exchange(0, now, Ordering::SeqCst, Ordering::SeqCst);
    }

    fn page_up(&self) {
        self.link_down_since.store(0, Ordering::SeqCst);
    }

    /// `page_down` and `page_up` for the `/0` connection, which also count its detached time.
    fn mark_link_down(&self) {
        // Beside a serving session this connection carries nothing the page waits on.
        if self.session_serving.load(Ordering::SeqCst) {
            return;
        }
        self.page_down();
        self.score.link_down(ms_of((self.clock)()).max(1));
    }

    fn mark_link_up(&self) {
        self.page_up();
        self.score.link_up(ms_of((self.clock)()));
    }

    /// The `/1` session carries the page from here until `session_lost`: the page
    /// reads the link as up, and `/0`'s detached time ends.
    fn session_attached(&self) {
        self.session_serving.store(true, Ordering::SeqCst);
        self.session_over();
        self.mark_link_up();
    }

    fn session_lost(&self) {
        self.session_serving.store(false, Ordering::SeqCst);
    }

    /// A session the page was on is away; the earliest moment is kept, so a
    /// redial that fails or a refused resume does not restart the count.
    fn session_detached(&self) {
        let now = ms_of((self.clock)()).max(1);
        let _ = self.session_detached_since.compare_exchange(0, now, Ordering::SeqCst, Ordering::SeqCst);
    }

    /// Nothing is detached: the session is back, or the page is no longer on one.
    fn session_over(&self) {
        self.session_detached_since.store(0, Ordering::SeqCst);
    }

    /// Whether this PC answered lately that it does not serve `/1`.
    pub(crate) fn plain_only(&self) -> bool {
        self.no_session.holds(&self.remote.id, (self.clock)())
    }

    /// Whether an open `/0` connection is cached. Never waits for a dial.
    pub(crate) fn has_live_plain(&self) -> bool {
        self.conn.try_lock().is_ok_and(|slot| slot.conn.as_ref().is_some_and(|c| c.close_reason().is_none()))
    }

    /// A PC that serves `/1` gets that one connection: a `/0` one left from before
    /// is closed once no socket rides it; an attached link keeps asking.
    fn retire_plain(&self) {
        let Ok(mut slot) = self.conn.try_lock() else { return };
        // Read under the lock: a socket claims before it asks for the connection,
        // so one not counted here dials after this and never holds the closed one.
        if self.open_streams.load(Ordering::SeqCst) > 0 || self.plain_claims.load(Ordering::SeqCst) > 0 {
            return;
        }
        if let Some(conn) = slot.conn.take() {
            conn.close(VarInt::from_u32(0), b"served on /1");
            slot.needs_fresh_endpoint = true;
            self.note_session("plain_closed", "this PC serves /1");
        }
    }

    /// The link as the page's strip needs it:
    /// `{"v":1,"up":bool,"down_ms":n,"session":s,"detached_ms":n}`, where `s` is
    /// `attached`, `detached` (for `detached_ms`) or `none`.
    /// A connection that closed by itself (idle timeout, the PC's close) and has
    /// not been asked for since counts as down here too, without waiting for the
    /// next request to find out. Never waits on the connection lock.
    pub(crate) fn link_state_json(&self) -> String {
        if self.link_down_since.load(Ordering::SeqCst) == 0 {
            if let Ok(slot) = self.conn.try_lock() {
                if slot.conn.as_ref().is_some_and(|c| c.close_reason().is_some()) {
                    self.mark_link_down();
                }
            }
        }
        let since = self.link_down_since.load(Ordering::SeqCst);
        let down_ms = if since == 0 { 0 } else { ms_of((self.clock)()).saturating_sub(since) };
        let detached_since = self.session_detached_since.load(Ordering::SeqCst);
        let (session, detached_ms) = if self.session_serving.load(Ordering::SeqCst) {
            ("attached", 0)
        } else if detached_since != 0 {
            ("detached", ms_of((self.clock)()).saturating_sub(detached_since))
        } else {
            ("none", 0)
        };
        format!("{{\"v\":1,\"up\":{},\"down_ms\":{down_ms},\"session\":\"{session}\",\"detached_ms\":{detached_ms}}}", since == 0)
    }

    fn path_stage(&self) -> Stage {
        self.strikes.stage(&self.remote.id, (self.clock)())
    }

    /// Whether new connections must stay on the relay.
    pub(crate) fn quarantined(&self) -> bool {
        self.path_stage() == Stage::Quarantined
    }

    /// Whether the next `/1` dial binds without IP transports. An `idle` one (no
    /// stream wants it) also leaves an owed probation alone: nobody would judge
    /// the direct path it moved to, and the first request after would find out.
    fn session_relay_only(&self, idle: bool) -> bool {
        match self.path_stage() {
            Stage::Quarantined => true,
            Stage::Probation => idle,
            Stage::Clear => false,
        }
    }

    /// What the watches are told QUIC sends `conn` on.
    fn sending(&self, conn: &Connection) -> Sending {
        if selected_path_kind(&conn_paths(conn)) != "direct" {
            Sending::Elsewhere
        } else if self.path_stage() == Stage::Probation {
            Sending::Probation
        } else {
            Sending::Direct
        }
    }

    /// A deaf direct path, found by the watch `after` names: the next rung of the
    /// relay-only stretch, for both connections; `score` is the one that found
    /// it. The `/0` caller holds the connection lock, so no redial can bind a
    /// direct-capable endpoint between the drop and this call.
    fn strike_direct(&self, score: &Score, after: &str) {
        let Some(strike) = self.strikes.strike(&self.remote.id, (self.clock)()) else { return };
        score.strike();
        let failed = if strike.failed_probation { " probation=failed" } else { "" };
        self.note("path_quarantine", &format!("start secs={} after={after} strike={}{failed}", strike.quarantine.as_secs(), strike.strikes));
    }

    /// A dial on either ALPN reached nothing; says whether that took a strike
    /// back (`path_strikes.rs`). Only a `relay_only` dial can: one that could
    /// have gone direct, or was never made, says nothing about the network.
    fn dial_reached_nothing(&self, relay_only: bool) -> bool {
        if !relay_only {
            return false;
        }
        let Some(left) = self.strikes.unreached(&self.remote.id, (self.clock)()) else { return false };
        self.note("path_quarantine", &format!("withdrawn strikes={left} why=redial reached nothing"));
        true
    }

    fn probation_passed(&self) {
        if let Some(left) = self.strikes.passed(&self.remote.id, (self.clock)()) {
            self.note("path_probation", &format!("pass strikes={left}"));
        }
    }

    fn wall_secs(&self) -> u64 {
        (self.clock)().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
    }

    /// `note` for a line about the `/1` session connection.
    pub(crate) fn note_session(&self, kind: &str, detail: &str) {
        self.journal.record_session(ms_of((self.clock)()), kind, detail);
    }

    /// Journal entry stamped by the tunnel's own (injectable) wall clock.
    pub(crate) fn note(&self, kind: &str, detail: &str) {
        self.journal.record(ms_of((self.clock)()), kind, detail);
    }

    fn dial_addr(&self) -> EndpointAddr {
        let hint = self.relay_hint.lock().unwrap_or_else(|p| p.into_inner()).clone();
        build_dial_addr(&self.remote, hint)
    }

    fn endpoint(&self) -> Endpoint {
        self.endpoint.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// A freshly bound endpoint, relay-only while `relay_only` and this tunnel can bind one.
    fn build_endpoint(&self, relay_only: bool) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Endpoint, String>> + Send>> {
        match (&self.relay_only_rebuild, relay_only) {
            (Some(relay_only_build), true) => relay_only_build(),
            _ => (self.rebuild)(),
        }
    }

    /// Replaces the endpoint with a freshly bound one. A stale endpoint keeps
    /// timing out against the PC after the relay path flaps (Pixel 7, 2026-10-30:
    /// four 15s timeouts, then a 14s dial, against 272ms on a fresh endpoint), and
    /// `network_change` alone did not cure it. The old one closes in the background
    /// so its shutdown never counts against the connection lock.
    /// Returns whether a fresh endpoint is now in place.
    async fn rebind(&self) -> bool {
        let started = Instant::now();
        let relay_only = self.quarantined();
        match tokio::time::timeout(REBIND_TIMEOUT, self.build_endpoint(relay_only)).await {
            Ok(Ok(fresh)) => {
                let old = std::mem::replace(&mut *self.endpoint.lock().unwrap_or_else(|p| p.into_inner()), fresh);
                if self.endpoint_relay_only.swap(relay_only, Ordering::SeqCst) != relay_only {
                    self.note("path_quarantine", if relay_only { "relay_only endpoint" } else { "end direct allowed again" });
                }
                tokio::spawn(async move { old.close().await });
                info!("rebound a fresh iroh endpoint in {}ms", started.elapsed().as_millis());
                self.note("rebind", &format!("ok id={} ms={}", short_id(&self.endpoint().id()), started.elapsed().as_millis()));
                true
            }
            Ok(Err(e)) => {
                warn!("rebind failed after {}ms: {e}", started.elapsed().as_millis());
                self.note("rebind", &format!("fail {e}"));
                false
            }
            Err(_) => {
                warn!("rebind timed out after {}s", REBIND_TIMEOUT.as_secs());
                self.note("rebind", &format!("fail timed out after {}s", REBIND_TIMEOUT.as_secs()));
                false
            }
        }
    }

    /// Returns the length of the gap when the process was frozen or the phone
    /// slept since the previous call, `None` otherwise. The swap makes exactly
    /// one caller see each gap; callers hold the connection lock around it so
    /// the gap and the cached connection are handled together.
    fn take_resume(&self) -> Option<u64> {
        let now = self.wall_secs();
        let prev = self.last_alive.swap(now, Ordering::SeqCst);
        is_resume_gap(UNIX_EPOCH + Duration::from_secs(prev), UNIX_EPOCH + Duration::from_secs(now))
            .then(|| now.saturating_sub(prev))
    }

    /// Closes and clears the cached connection. Takes the guard's contents, not
    /// `invalidate`: the connection mutex is not reentrant.
    fn drop_locked(&self, guard: &mut Option<Connection>, why: &str, cause: DropCause) {
        if let Some(conn) = guard.take() {
            info!("dropping tunnel connection: {why}");
            self.note("drop", why);
            self.score.dropped(cause);
            self.mark_link_down();
            conn.close(VarInt::from_u32(0), why.as_bytes());
        }
    }

    /// `Endpoint::network_change` bounded by `NETWORK_CHANGE_TIMEOUT`, so a stalled
    /// iroh actor cannot hold the connection lock for long.
    async fn network_change(&self) {
        if tokio::time::timeout(NETWORK_CHANGE_TIMEOUT, self.endpoint().network_change()).await.is_err() {
            warn!("network_change did not return within {}ms", NETWORK_CHANGE_TIMEOUT.as_millis());
        }
    }

    /// Whether iroh already holds state for the PC (a warm redial), as opposed
    /// to a cold lookup. Bounded: it waits on iroh's remote-state actor.
    async fn remote_known(&self) -> bool {
        tokio::time::timeout(REMOTE_INFO_TIMEOUT, self.endpoint().remote_info(self.remote.id))
            .await
            .ok()
            .flatten()
            .is_some()
    }

    /// The lock is held across the dial on purpose: a burst of WebView sockets
    /// on resume waits for one connect instead of racing several. `last_alive` is
    /// stamped on every exit, so whatever time the call took (or slept through)
    /// is never seen by the next caller as a gap.
    async fn connection(&self) -> Result<Connection, BoxError> {
        let waiting_since = Instant::now();
        let mut slot = self.conn.lock().await;
        let result = self.connection_locked(&mut slot, waiting_since).await;
        self.last_alive.store(self.wall_secs(), Ordering::SeqCst);
        result
    }

    async fn connection_locked(&self, slot: &mut Slot, waiting_since: Instant) -> Result<Connection, BoxError> {
        // A dial that failed while this caller was queued already answered for
        // it: dialing again would only repeat the same wait and bind yet another
        // endpoint.
        if let Some((failed_at, msg)) = &slot.failure {
            if *failed_at >= waiting_since {
                return Err(msg.clone().into());
            }
        }
        // A cached connection that sat through a freeze can look open while
        // every byte on it disappears, so a gap is checked before it is
        // handed out, not left to the watchdog's next tick.
        let resumed = self.take_resume();
        if let Some(secs) = resumed {
            self.note("resume", &format!("secs={secs} by=connection"));
            self.drop_locked(&mut slot.conn, &format!("resumed after {secs}s asleep (seen by connection())"), DropCause::App);
            slot.needs_fresh_endpoint = true;
        } else if let Some(conn) = slot.conn.as_ref() {
            match conn.close_reason() {
                None => return Ok(conn.clone()),
                Some(reason) => {
                    info!("tunnel connection closed ({reason}), redialing");
                    self.note("closed", &reason.to_string());
                    self.score.dropped(closed_cause(&reason));
                    self.mark_link_down();
                    slot.needs_fresh_endpoint = true;
                }
            }
        }
        // Measured on a Pixel 7 (2026-10-30): redials on the same iroh state timed
        // out four times in a row (15s each) and the first success took 14s, while
        // a fresh endpoint dialed in 272ms. So a lost connection is redialed on a
        // fresh endpoint first; the old one is only the fallback, where
        // `network_change` is the best that can be done for it (iroh cannot see
        // network changes on Android).
        let mut rebound = false;
        // A quarantine that began or ended since the endpoint was bound is a
        // reason to bind another one, even for a connection that closed cleanly.
        if self.quarantined() != self.endpoint_relay_only.load(Ordering::SeqCst) {
            slot.needs_fresh_endpoint = true;
        }
        if slot.needs_fresh_endpoint {
            rebound = true;
            if !self.rebind().await {
                self.network_change().await;
            }
        }
        let warm = self.remote_known().await;
        let started = Instant::now();
        let hint = self.relay_hint.lock().unwrap_or_else(|p| p.into_inner()).is_some();
        let mut dialed = None;
        let mut last_err: BoxError = "no dial attempted".into();
        let mut sleeps = 0;
        let mut attempt = 1;
        while attempt <= DIAL_ATTEMPTS {
            let timeout = if attempt == 1 { self.attempt_timeouts.0 } else { self.attempt_timeouts.1 };
            let mut excused = false;
            match self.dial_attempt(timeout).await {
                Dialed::Connected(conn) => {
                    self.strikes.reached(&self.remote.id);
                    dialed = Some(conn);
                    break;
                }
                Dialed::Slept(secs) if sleeps < MAX_SLEEP_RESTARTS => {
                    info!("dial slept {secs}s, restarting on a fresh endpoint");
                    self.note("slept", &format!("secs={secs}"));
                    // This stop is the wake-up; nobody else reports it again.
                    self.last_alive.store(self.wall_secs(), Ordering::SeqCst);
                    sleeps += 1;
                    rebound = true;
                    if !self.rebind().await {
                        self.network_change().await;
                    }
                    continue;
                }
                Dialed::Slept(secs) => {
                    warn!("tunnel connect {attempt}/{DIAL_ATTEMPTS} slept {secs}s again, giving up on it");
                    self.note("slept", &format!("secs={secs}"));
                    self.note("dial_fail", &format!("attempt={attempt} slept"));
                    last_err = "tunnel connect slept".into();
                }
                Dialed::Failed(e) => {
                    warn!("tunnel connect {attempt}/{DIAL_ATTEMPTS} failed after {}ms warm={warm}: {e}", started.elapsed().as_millis());
                    self.note("dial_fail", &format!("attempt={attempt} {e}"));
                    last_err = e;
                    excused = self.dial_reached_nothing(self.endpoint_relay_only.load(Ordering::SeqCst));
                }
                Dialed::TimedOut => {
                    warn!("tunnel connect {attempt}/{DIAL_ATTEMPTS} timed out after {}s warm={warm}", timeout.as_secs());
                    self.note("dial_fail", &format!("attempt={attempt} timed out"));
                    last_err = "tunnel connect timed out".into();
                    excused = self.dial_reached_nothing(self.endpoint_relay_only.load(Ordering::SeqCst));
                }
            }
            // One rebind per call: the retry stays on the endpoint the first
            // attempt warmed up (relay connection, address lookup under way).
            // A strike taken back ends its relay-only endpoint, so that retry
            // gets another one.
            if attempt < DIAL_ATTEMPTS && (excused || !rebound) {
                rebound = true;
                self.rebind().await;
            }
            attempt += 1;
        }
        let Some(conn) = dialed else {
            slot.conn = None;
            slot.needs_fresh_endpoint = true;
            self.mark_link_down();
            // Stamped after the last await so every caller queued during this
            // dial counts as having waited through it.
            slot.failure = Some((Instant::now(), last_err.to_string()));
            return Err(last_err);
        };
        let paths = conn_paths(&conn);
        if let Some(url) = relay_of(&paths) {
            *self.relay_hint.lock().unwrap_or_else(|p| p.into_inner()) = Some(url);
        }
        info!(
            "tunnel connected in {}ms warm={warm} hint={hint} paths=[{}] resumed={}",
            started.elapsed().as_millis(),
            path_summary(&paths),
            resumed.is_some()
        );
        self.note(
            "dial_ok",
            &format!(
                "ms={} attempt={attempt} warm={warm} hint={hint} resumed={} path={} relay_only={}",
                started.elapsed().as_millis(),
                resumed.is_some(),
                selected_path_kind(&paths),
                self.endpoint_relay_only.load(Ordering::SeqCst)
            ),
        );
        self.score.dial(started.elapsed().as_millis() as u64);
        slot.conn = Some(conn.clone());
        slot.failure = None;
        slot.needs_fresh_endpoint = false;
        self.mark_link_up();
        Ok(conn)
    }

    /// One dial on the current endpoint, abandoned at once if the process stops
    /// meanwhile: the monotonic clock behind the timeout does not run while the
    /// phone sleeps, so without the wall-clock watch a stale attempt would
    /// outlive the whole sleep.
    async fn dial_attempt(&self, timeout: Duration) -> Dialed {
        self.dial_on(&self.endpoint(), ALPN, timeout).await
    }

    /// `dial_attempt` on any endpoint and protocol.
    async fn dial_on(&self, endpoint: &Endpoint, alpn: &[u8], timeout: Duration) -> Dialed {
        let addr = self.dial_addr();
        tokio::select! {
            dialed = tokio::time::timeout(timeout, endpoint.connect(addr, alpn)) => match dialed {
                Ok(Ok(conn)) => Dialed::Connected(conn),
                Ok(Err(e)) => Dialed::Failed(e.into()),
                Err(_) => Dialed::TimedOut,
            },
            secs = watch_for_stop(self.clock.clone()) => Dialed::Slept(secs),
        }
    }

    /// Drops the shared connection so the next stream redials, but only when it
    /// is still the one that failed (`failed`, a `stable_id`): another task may
    /// have redialed already, and closing that fresh connection would kill every
    /// stream on it. Also tells iroh the network may have changed: on Android it
    /// cannot detect that by itself (see `Endpoint::network_change`'s docs), so a
    /// Wi-Fi/LTE switch during sleep would otherwise keep it on stale sockets and
    /// relay state.
    async fn invalidate(&self, failed: usize, why: &str) {
        {
            let mut slot = self.conn.lock().await;
            if slot.conn.as_ref().map(Connection::stable_id) != Some(failed) {
                return;
            }
            self.drop_locked(&mut slot.conn, why, DropCause::Net);
            slot.needs_fresh_endpoint = true;
        }
        self.network_change().await;
    }

    /// Notes a watchdog tick that arrived much later than its period on the wall
    /// clock: the one line that tells a frozen or suspended process from an awake
    /// one. Needs no lock, and `prev` moves to the new tick either way.
    fn check_tick_late(&self, prev: &mut SystemTime) {
        let now = (self.clock)();
        if let Ok(gap) = now.duration_since(*prev) {
            if gap > WATCHDOG_TICK + TICK_LATE_SLACK {
                self.note("tick_late", &format!("late_ms={}", (gap - WATCHDOG_TICK).as_millis()));
            }
        }
        *prev = now;
    }

    /// Feeds the window counters from the connection in use: the path QUIC
    /// sends on, and the packet counters. Bounded, lock-free reads.
    fn sample_score(&self, conn: &Connection) {
        self.sample_into(&self.score, conn);
    }

    fn sample_into(&self, score: &Score, conn: &Connection) {
        let now = ms_of((self.clock)());
        let paths = conn_paths(conn);
        score.path_tick(
            match selected_path_kind(&paths) {
                "direct" => PathKind::Direct,
                "relay" => PathKind::Relay,
                _ => PathKind::None,
            },
            now,
        );
        let stats = conn.stats();
        let mut mtu = 0u16;
        let mut black_holes = 0u64;
        for path in conn.paths().iter() {
            let path_stats = path.stats();
            if path_stats.current_mtu > 0 && (mtu == 0 || path_stats.current_mtu < mtu) {
                mtu = path_stats.current_mtu;
            }
            black_holes += path_stats.black_holes_detected;
        }
        score.observe_conn(ConnSample { id: conn.stable_id(), datagrams_tx: stats.udp_tx.datagrams, lost_packets: stats.lost_packets, mtu, black_holes });
    }

    /// Journals the window's `score` line when `min_ms` of it has run (a window
    /// that is due runs `WINDOW_MS`). Called by the watchdog loop with the full
    /// window and by the journal port's score request (the page going hidden)
    /// with `MIN_WINDOW_MS`.
    pub(crate) fn flush_score(&self, only_if_due: bool) {
        let now = ms_of((self.clock)());
        for score in [&self.score, &self.session_score] {
            if only_if_due && !score.due(now) {
                continue;
            }
            if let Some(line) = score.take_line(now, MIN_WINDOW_MS) {
                self.note("score", &line);
            }
        }
    }

    /// One watchdog tick. The lock is taken BEFORE the gap is consumed: if the
    /// gap were consumed first, a `connection()` call racing in would see no
    /// gap and hand out the dead connection, or the late drop would close a
    /// connection dialed after the gap.
    async fn watchdog_tick(&self) {
        self.watchdog_tick_with(&read_traffic).await;
    }

    /// `read` returns a connection's counters (all paths, relay included:
    /// `ConnectionStats` sums every path), a parameter so a test can control it.
    async fn watchdog_tick_with(&self, read: &(dyn Fn(&Connection) -> Traffic + Sync)) {
        let mut guard = self.conn.lock().await;
        if let Some(secs) = self.take_resume() {
            self.note("resume", &format!("secs={secs} by=watchdog"));
            self.drop_locked(&mut guard.conn, &format!("resumed after {secs}s asleep"), DropCause::App);
            guard.needs_fresh_endpoint = true;
            drop(guard);
            *self.quiet.lock().unwrap_or_else(|p| p.into_inner()) = QuietWatch::default();
            self.network_change().await;
            return;
        }
        // Only a cached, open connection is judged. The lock is released before
        // the counter is read, so nothing here waits on iroh while holding it.
        let conn = guard.conn.as_ref().filter(|c| c.close_reason().is_none()).cloned();
        drop(guard);
        let Some(conn) = conn else {
            *self.quiet.lock().unwrap_or_else(|p| p.into_inner()) = QuietWatch::default();
            return;
        };
        let traffic = read(&conn);
        self.sample_score(&conn);
        let streams = self.open_streams.load(Ordering::SeqCst);
        let sending = self.sending(&conn);
        let verdicts = self.quiet.lock().unwrap_or_else(|p| p.into_inner()).step(conn.stable_id(), traffic, streams, sending);
        if verdicts.proven {
            self.probation_passed();
        }
        // A direct path that went deaf either way is a strike against it
        // (`on_direct`); a deaf relay path says nothing against direct ones.
        // `Drop` from either watch wins; a nudge is the same call to iroh whichever
        // watch asked, journaled under the watch's own name.
        if verdicts.downlink == QuietVerdict::Drop {
            self.drop_dead(&conn, "dead", &format!("secs={}", QUIET_DEAD.as_secs()), &format!("no packets for {}s", QUIET_DEAD.as_secs()), verdicts.on_direct).await;
        } else if verdicts.uplink == QuietVerdict::Drop {
            let after = verdicts.uplink_limit;
            let detail = self.uplink_detail(&conn, after, traffic);
            self.drop_dead(&conn, "uplink_dead", &detail, &format!("nothing acknowledged for {}s", after.as_secs()), verdicts.on_direct).await;
        } else if verdicts.downlink == QuietVerdict::Nudge {
            self.note("quiet", &format!("secs={}", QUIET_NUDGE.as_secs()));
            self.network_change().await;
        } else if verdicts.uplink == QuietVerdict::Nudge {
            self.note("unacked", &self.uplink_detail(&conn, UPLINK_NUDGE, traffic));
            self.network_change().await;
        }
    }

    /// The journal detail of an uplink verdict. `paths` names every path of the
    /// connection with `*` on the one QUIC sends on: a direct address there,
    /// beside a relay, is the path that swallowed the requests.
    fn uplink_detail(&self, conn: &Connection, after: Duration, traffic: Traffic) -> String {
        let paths = conn_paths(conn);
        format!(
            "secs={} sent={} acked={} rx={} paths=[{}]",
            after.as_secs(),
            traffic.sent,
            traffic.acked,
            traffic.rx,
            path_summary(&paths)
        )
    }

    /// Drops `conn` as dead and arms a fresh-endpoint redial. Re-checked under
    /// the lock: a request may have redialed since the counters were read, and
    /// that fresh connection must stay.
    /// `direct`: it was sending on a direct path, which this counts against.
    async fn drop_dead(&self, conn: &Connection, kind: &str, detail: &str, why: &str, direct: bool) {
        let mut guard = self.conn.lock().await;
        if guard.conn.as_ref().map(Connection::stable_id) == Some(conn.stable_id()) {
            self.note(kind, detail);
            if direct {
                self.strike_direct(&self.score, kind);
            }
            self.drop_locked(&mut guard.conn, why, if kind == "uplink_dead" { DropCause::Uplink } else { DropCause::Quiet });
            guard.needs_fresh_endpoint = true;
        }
        drop(guard);
        *self.quiet.lock().unwrap_or_else(|p| p.into_inner()) = QuietWatch::default();
    }

    /// Journals one request that has gone unanswered for `slow_stream_after`:
    /// the connection's counters (datagrams received, ack-eliciting frames sent,
    /// ACKs received) and the packets QUIC counts lost. Datagrams moving with ACKs flat
    /// is an uplink that swallows requests; everything moving means the PC got
    /// them and has not answered. Never waits for the connection lock: a dial in
    /// progress is itself the reason, and is said so.
    pub(crate) async fn note_slow_stream(&self) {
        let open = self.open_streams.load(Ordering::SeqCst);
        let conn = match self.conn.try_lock() {
            Ok(slot) => slot.conn.clone(),
            Err(_) => {
                self.note("stream_slow", &format!("after={}s open={open} dialing", self.slow_stream_after.as_secs()));
                return;
            }
        };
        self.note("stream_slow", &self.slow_detail(open, conn.as_ref()));
    }

    /// The `stream_slow` detail for a request on `conn`, one of `open` streams.
    fn slow_detail(&self, open: usize, conn: Option<&Connection>) -> String {
        let after = self.slow_stream_after.as_secs();
        let Some(conn) = conn.filter(|c| c.close_reason().is_none()) else {
            return format!("after={after}s open={open} no_connection");
        };
        let t = read_traffic(conn);
        let lost = conn.stats().lost_packets;
        // `id` tells a line's counters apart across a redial: they are the
        // cached connection's, which may not be the one the stalled stream rides.
        format!("after={after}s open={open} rx={} sent={} acked={} lost={lost} id={}", t.rx, t.sent, t.acked, conn.stable_id())
    }

    pub(crate) async fn open_stream(&self) -> Result<(SendStream, RecvStream), BoxError> {
        self.open_stream_on().await.map(|(_, send, recv)| (send, recv))
    }

    /// Like `open_stream`, with the connection the stream rides, so a caller whose
    /// stream fails can tell a lost connection (`close_reason`) from a peer that
    /// reset only that stream.
    pub(crate) async fn open_stream_on(&self) -> Result<(Connection, SendStream, RecvStream), BoxError> {
        let mut last_err: BoxError = "no attempt made".into();
        for _ in 0..2 {
            let conn = self.connection().await?;
            match tokio::time::timeout(OPEN_STREAM_TIMEOUT, conn.open_bi()).await {
                Ok(Ok((send, recv))) => return Ok((conn, send, recv)),
                // A connection-level error: this connection is gone for every
                // stream, so redial once.
                Ok(Err(e)) => {
                    warn!("open_bi failed: {e}");
                    self.note("stream_fail", &format!("open_bi {e}"));
                    last_err = e.into();
                    self.invalidate(conn.stable_id(), "could not open a stream").await;
                }
                Err(_) => {
                    warn!("open_bi timed out: stream limit reached");
                    self.note("stream_fail", "open_bi timed out");
                    return Err("open_bi timed out".into());
                }
            }
        }
        Err(last_err)
    }
}

/// Which of the scoreboard's drop causes a connection that closed by itself was.
/// QUIC's idle timeout is the only one that is not the network or the PC.
fn closed_cause(reason: &iroh::endpoint::ConnectionError) -> DropCause {
    if matches!(reason, iroh::endpoint::ConnectionError::TimedOut) {
        DropCause::Idle
    } else {
        DropCause::Net
    }
}

fn is_resume_gap(prev: SystemTime, now: SystemTime) -> bool {
    now.duration_since(prev).is_ok_and(|gap| gap > RESUME_GAP)
}

/// A connection that sat through a freeze or sleep may look open while every
/// byte sent on it disappears until the idle timeout. Dropping it on resume
/// makes the WebView's first requests redial instead of hanging.
async fn resume_watchdog(tunnel: Arc<Tunnel>) {
    let mut prev = (tunnel.clock)();
    loop {
        tokio::time::sleep(WATCHDOG_TICK).await;
        tunnel.check_tick_late(&mut prev);
        tunnel.watchdog_tick().await;
        tunnel.flush_score(true);
    }
}

#[cfg(test)]
mod tests;
