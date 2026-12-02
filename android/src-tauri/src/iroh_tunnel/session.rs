//! The tunnel's `/1` link: native uploads ride the Bridge v2 session
//! (docs/architecture/bridge-v2-design.md, round 6), so a call survives a redial
//! in the middle of its body. It is a second connection on an endpoint of its
//! own, so nothing the `/0` side does to itself (a drop, a rebind) touches it. It
//! is dialed when a call asks for a stream and closed `SESSION_IDLE` after the
//! last one ended. A PC that does not serve `/1` is remembered for
//! `NO_SESSION_FOR`, and its calls go over `/0`.
//!
//! One task owns the sans-IO engine (`link_session::client::Client`), as
//! `daemon/link_session/registry.rs` does on the PC, so no lock guards session
//! state. Neither the resume token nor anything else of the session's identity is
//! logged or journaled.

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use ::link_session::client::{Client, ClientConfig, ClientEvent, ClientState};
use ::link_session::wire::{RefuseReason, ResetReason, StreamKind};
use ::link_session_iroh::{BufSock, IrohCarrier, CODE_SESSION_DISABLED};
use iroh::endpoint::{Connection, ConnectionError, TransportErrorCode, VarInt};
use iroh::{Endpoint, EndpointId};
use log::info;
use tokio::io::DuplexStream;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::task::JoinHandle;

use super::{closed_cause, conn_paths, is_resume_gap, relay_of, selected_path_kind, BoxError, Dialed, Tunnel, NETWORK_CHANGE_TIMEOUT, REBIND_TIMEOUT, WATCHDOG_TICK};
use crate::quiet_watch::{read_traffic, QuietVerdict, QuietWatch, QUIET_DEAD, QUIET_NUDGE, UPLINK_DEAD, UPLINK_NUDGE};
use crate::score::DropCause;

/// How long the `/1` connection outlives its last stream.
pub(crate) const SESSION_IDLE: Duration = Duration::from_secs(30);

/// How long a PC that does not serve `/1` is not asked again.
pub(crate) const NO_SESSION_FOR: Duration = Duration::from_secs(10 * 60);

/// Bytes in flight between a caller and the session socket, each way.
const PIPE_BYTES: usize = 64 * 1024;
/// How often the engine runs with no wake while somebody waits on it.
const BUSY_TICK: Duration = Duration::from_millis(25);
/// The same while the link only waits to be closed.
const QUIET_TICK: Duration = Duration::from_millis(250);
/// Pause before dialing again after a dial failed.
const REDIAL_PAUSE: Duration = Duration::from_millis(500);
/// Failed dials a waiting call sits through before it is told so; the link takes
/// a fresh endpoint after as many in a row. Streams already open keep redialing
/// until their caller gives up.
const DIALS_PER_CALL: u32 = 2;
/// Engine polls per wake before the task yields.
const POLLS_PER_TURN: usize = 64;
/// A call that finds its link closing asks for a new one this many times.
const OPEN_TRIES: u32 = 3;
const SHUTDOWN_WAIT: Duration = Duration::from_secs(3);
/// TLS alert `no_application_protocol`: how a PC without the `/1` ALPN refuses
/// the handshake (`dial_falls_back_to_zero_when_daemon_refuses_alpn` pins it).
const NO_APPLICATION_PROTOCOL: u8 = 120;

/// Which PCs answered that they do not serve `/1`, and when.
#[derive(Default)]
pub(crate) struct NoSessionMemo(std::sync::Mutex<HashMap<EndpointId, SystemTime>>);

impl NoSessionMemo {
    fn remember(&self, pc: EndpointId, now: SystemTime) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).insert(pc, now);
    }

    /// A clock that stepped back forgets the refusal: asking again costs one dial.
    fn holds(&self, pc: &EndpointId, now: SystemTime) -> bool {
        let map = self.0.lock().unwrap_or_else(|p| p.into_inner());
        map.get(pc).is_some_and(|at| now.duration_since(*at).is_ok_and(|age| age < NO_SESSION_FOR))
    }
}

/// One memo per process: a tunnel restarted for the same PC keeps what it learned.
pub(crate) fn global_memo() -> Arc<NoSessionMemo> {
    static MEMO: OnceLock<Arc<NoSessionMemo>> = OnceLock::new();
    MEMO.get_or_init(Default::default).clone()
}

/// One logical stream of the session, as bytes to and from the PC's HTTP server.
/// Dropping it closes the stream.
pub(crate) struct SessionStream {
    pub(crate) io: DuplexStream,
    generation: u64,
    sid: u32,
    link: mpsc::UnboundedSender<Cmd>,
}

impl Drop for SessionStream {
    fn drop(&mut self) {
        let _ = self.link.send(Cmd::Close { generation: self.generation, sid: self.sid });
    }
}

enum Cmd {
    Open(oneshot::Sender<Reply>),
    /// `generation` names the engine that numbered `sid`: a new one counts from 1 again.
    Close { generation: u64, sid: u32 },
    Shutdown,
}

enum Reply {
    Stream(SessionStream),
    /// The PC does not serve `/1`.
    Plain,
    Failed(String),
}

/// What the tunnel holds of its link task.
#[derive(Default)]
pub(crate) struct SessionSlot {
    link: Option<mpsc::UnboundedSender<Cmd>>,
    task: Option<JoinHandle<()>>,
    shut: bool,
}

impl Tunnel {
    /// A stream on the `/1` session, starting the link if none runs. `Ok(None)`
    /// means this PC does not serve `/1`: use `open_stream`.
    pub(crate) async fn session_stream(self: &Arc<Self>) -> Result<Option<SessionStream>, BoxError> {
        for _ in 0..OPEN_TRIES {
            if self.no_session.holds(&self.remote.id, (self.clock)()) {
                return Ok(None);
            }
            let (reply, answer) = oneshot::channel();
            {
                let mut slot = self.session.lock().await;
                if slot.shut {
                    return Err("the tunnel is shut down".into());
                }
                if !slot.link.as_ref().is_some_and(|link| !link.is_closed()) {
                    let (tx, rx) = mpsc::unbounded_channel();
                    slot.task = Some(tokio::spawn(Link::new(self.clone(), tx.clone()).run(rx)));
                    slot.link = Some(tx);
                }
                if let Some(link) = &slot.link {
                    // A refused send drops `reply`, and the wait below tries again.
                    let _ = link.send(Cmd::Open(reply));
                }
            }
            match answer.await {
                Ok(Reply::Stream(stream)) => return Ok(Some(stream)),
                Ok(Reply::Plain) => return Ok(None),
                Ok(Reply::Failed(why)) => return Err(why.into()),
                // The link closed (idle) with this call still queued.
                Err(_) => {}
            }
        }
        Err("the session link kept closing".into())
    }

    /// Closes the link for good; part of shutting the tunnel down.
    pub(crate) async fn close_session(&self) {
        let task = {
            let mut slot = self.session.lock().await;
            slot.shut = true;
            if let Some(link) = slot.link.take() {
                let _ = link.send(Cmd::Shutdown);
            }
            slot.task.take()
        };
        if let Some(mut task) = task {
            if tokio::time::timeout(SHUTDOWN_WAIT, &mut task).await.is_err() {
                task.abort();
            }
        }
    }
}

/// How one `/1` dial ended.
enum Outcome {
    Up { conn: Connection, carrier: IrohCarrier, ms: u64 },
    /// The PC does not serve `/1`, and why it says so.
    NotServed(&'static str),
    Slept(u64),
    Failed(String),
}

/// Why a refused or closed connection means "this PC does not serve `/1`", or
/// `None` for an ordinary failure.
fn not_served(err: &ConnectionError) -> Option<&'static str> {
    match err {
        ConnectionError::ApplicationClosed(c) if c.error_code == VarInt::from_u32(CODE_SESSION_DISABLED) => Some("session_disabled"),
        ConnectionError::ConnectionClosed(c) if c.error_code == TransportErrorCode::crypto(NO_APPLICATION_PROTOCOL) => Some("alpn_refused"),
        _ => None,
    }
}

/// The QUIC error under a failed `connect`, however many wrappers sit on it.
fn connection_error<'a>(err: &'a (dyn std::error::Error + 'static)) -> Option<&'a ConnectionError> {
    std::iter::successors(Some(err), |e| e.source()).find_map(|e| e.downcast_ref::<ConnectionError>())
}

type Dial = JoinHandle<(Option<Endpoint>, Outcome)>;

/// An endpoint a dial bound, reachable while the dial still runs.
type Built = Arc<std::sync::Mutex<Option<Endpoint>>>;

/// Binds an endpoint if there is none, connects on `/1` and opens the control
/// stream. A task of its own so the link keeps taking commands meanwhile.
async fn dial_link(tunnel: Arc<Tunnel>, endpoint: Option<Endpoint>, built: Built, relay_only: bool, wake: Arc<Notify>, timeout: Duration) -> (Option<Endpoint>, Outcome) {
    let endpoint = match endpoint {
        Some(endpoint) => endpoint,
        None => match tokio::time::timeout(REBIND_TIMEOUT, tunnel.build_endpoint(relay_only)).await {
            Ok(Ok(endpoint)) => {
                *built.lock().unwrap_or_else(|p| p.into_inner()) = Some(endpoint.clone());
                endpoint
            }
            Ok(Err(e)) => return (None, Outcome::Failed(format!("bind {e}"))),
            Err(_) => return (None, Outcome::Failed("bind timed out".into())),
        },
    };
    let started = Instant::now();
    let outcome = match tunnel.dial_on(&endpoint, ::link_session::ALPN, timeout).await {
        Dialed::Connected(conn) => match tokio::time::timeout(timeout, IrohCarrier::dial(conn.clone(), wake)).await {
            Ok(Ok(carrier)) => Outcome::Up { conn, carrier, ms: started.elapsed().as_millis() as u64 },
            Ok(Err(e)) => match conn.close_reason().as_ref().and_then(not_served) {
                Some(why) => Outcome::NotServed(why),
                None => Outcome::Failed(e),
            },
            Err(_) => Outcome::Failed("no control stream in time".into()),
        },
        Dialed::Failed(e) => match connection_error(&*e).and_then(not_served) {
            Some(why) => Outcome::NotServed(why),
            None => Outcome::Failed(e.to_string()),
        },
        Dialed::TimedOut => Outcome::Failed("timed out".into()),
        Dialed::Slept(secs) => Outcome::Slept(secs),
    };
    (Some(endpoint), outcome)
}

fn new_engine() -> Client<IrohCarrier, BufSock> {
    Client::new(ClientConfig::new("android"))
}

/// The link task's state.
struct Link {
    tunnel: Arc<Tunnel>,
    /// For the streams handed out, so their drop reaches this task.
    commands: mpsc::UnboundedSender<Cmd>,
    /// Poked by the carrier and the stream sockets when their buffers move.
    wake: Arc<Notify>,
    client: Client<IrohCarrier, BufSock>,
    generation: u64,
    endpoint: Option<Endpoint>,
    /// So a link that ends mid-dial can still close what the dial bound.
    built: Built,
    endpoint_relay_only: bool,
    /// The connection the engine runs on; taken when this side drops it, so a
    /// drop is counted once.
    conn: Option<Connection>,
    /// The `Hello` on `conn` asked to resume a session.
    resuming: bool,
    /// `conn` got as far as `Welcome`.
    attached: bool,
    /// A connection was lost or a dial failed, and the session is not back up.
    down: bool,
    /// This side dropped `conn` because it sat through a sleep.
    slept: bool,
    dial_ms: u64,
    welcome_by: Instant,
    /// Calls waiting for the session to be up, each with the failed dials it
    /// has waited through.
    pending: Vec<(oneshot::Sender<Reply>, u32)>,
    failed_dials: u32,
    dial_after: Instant,
    quiet: QuietWatch,
    idle_since: Option<Instant>,
    started: Instant,
}

impl Link {
    fn new(tunnel: Arc<Tunnel>, commands: mpsc::UnboundedSender<Cmd>) -> Self {
        let now = Instant::now();
        Self {
            tunnel,
            commands,
            wake: Arc::new(Notify::new()),
            client: new_engine(),
            generation: 0,
            endpoint: None,
            built: Built::default(),
            endpoint_relay_only: false,
            conn: None,
            resuming: false,
            attached: false,
            down: false,
            slept: false,
            dial_ms: 0,
            welcome_by: now,
            pending: Vec::new(),
            failed_dials: 0,
            dial_after: now,
            quiet: QuietWatch::default(),
            idle_since: None,
            started: now,
        }
    }

    async fn run(mut self, mut commands: mpsc::UnboundedReceiver<Cmd>) {
        let wake = self.wake.clone();
        let mut dial: Option<Dial> = None;
        let mut wall = (self.tunnel.clock)();
        let mut watch_at = tokio::time::Instant::now() + WATCHDOG_TICK;
        let mut ending = "idle_close";
        loop {
            self.pending.retain(|(reply, _)| !reply.is_closed());
            let wanted = !self.pending.is_empty() || !self.client.stream_ids().is_empty();
            if self.down {
                // Detached time runs only while somebody waits for the link.
                let now = self.wall_ms();
                if wanted {
                    self.tunnel.session_score.link_down(now);
                } else {
                    self.tunnel.session_score.link_up(now);
                }
            }
            if wanted {
                self.idle_since = None;
            } else if self.idle_since.get_or_insert_with(Instant::now).elapsed() >= self.tunnel.session_idle {
                break;
            }
            if wanted && dial.is_none() && self.client.state() == ClientState::Idle && Instant::now() >= self.dial_after {
                dial = Some(self.start_dial());
            }
            let tick = if wanted { BUSY_TICK } else { QUIET_TICK };
            tokio::select! {
                command = commands.recv() => match command {
                    Some(Cmd::Open(reply)) => {
                        self.pending.retain(|(reply, _)| !reply.is_closed());
                        // The first call to wait again gets the short first timeout.
                        if self.pending.is_empty() {
                            self.failed_dials = 0;
                        }
                        self.pending.push((reply, 0));
                    }
                    Some(Cmd::Close { generation, sid }) => {
                        if generation == self.generation {
                            self.client.close_stream(sid);
                        }
                    }
                    Some(Cmd::Shutdown) | None => {
                        ending = "shutdown";
                        for (reply, _) in self.pending.drain(..) {
                            let _ = reply.send(Reply::Failed("the tunnel is shut down".into()));
                        }
                        break;
                    }
                },
                done = async { dial.as_mut().expect("guarded").await }, if dial.is_some() => {
                    dial = None;
                    match done {
                        Ok((endpoint, outcome)) => {
                            if !self.dialed(endpoint, outcome) {
                                break;
                            }
                        }
                        Err(e) => self.dial_failed(&format!("dial task {e}")),
                    }
                }
                _ = wake.notified() => {}
                _ = tokio::time::sleep(tick) => {}
                _ = tokio::time::sleep_until(watch_at) => {
                    watch_at = tokio::time::Instant::now() + WATCHDOG_TICK;
                    self.watch(&mut wall).await;
                }
            }
            // Before the engine reads anything, so no stream is ever opened on a
            // connection that sat through a sleep.
            self.drop_if_slept(&mut wall);
            if !self.drive() {
                break;
            }
        }
        // Closed before anything is awaited, so a late call starts a new link
        // instead of queueing on this one.
        commands.close();
        drop(commands);
        if let Some(dial) = dial {
            dial.abort();
            // Waited out, so a dial running on another worker cannot store an
            // endpoint after `close` has looked for one.
            let _ = dial.await;
        }
        self.close(ending).await;
    }

    /// `ending` is the journal's word for why the link goes.
    async fn close(mut self, ending: &str) {
        if let Some(conn) = self.conn.take() {
            self.tunnel.note_session(ending, &format!("streams={}", self.client.stream_ids().len()));
            conn.close(VarInt::from_u32(0), b"session closed");
        }
        // Nobody waits on a link that is not there: its detached time ends here.
        self.tunnel.session_score.link_up(self.wall_ms());
        let unfinished = self.built.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(endpoint) = self.endpoint.take().or(unfinished) {
            // Draining a connect nobody answers can outlast this wait, and a
            // cancelled close never finishes, so it runs on a task of its own.
            let closing = tokio::spawn(async move { endpoint.close().await });
            let _ = tokio::time::timeout(REBIND_TIMEOUT, closing).await;
        }
    }

    /// The engine's clock.
    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn wall_ms(&self) -> u64 {
        super::ms_of((self.tunnel.clock)())
    }

    fn went_down(&mut self) {
        self.down = true;
        self.tunnel.session_score.link_down(self.wall_ms());
    }

    fn retire_endpoint(&mut self) {
        if let Some(endpoint) = self.endpoint.take() {
            tokio::spawn(async move { endpoint.close().await });
        }
    }

    fn start_dial(&mut self) -> Dial {
        let relay_only = self.tunnel.quarantined();
        if relay_only != self.endpoint_relay_only {
            self.retire_endpoint();
            self.endpoint_relay_only = relay_only;
        }
        let (first, retry) = self.tunnel.attempt_timeouts;
        let timeout = if self.failed_dials == 0 { first } else { retry };
        tokio::spawn(dial_link(self.tunnel.clone(), self.endpoint.clone(), self.built.clone(), relay_only, self.wake.clone(), timeout))
    }

    /// Takes a finished dial; `false` ends the link.
    fn dialed(&mut self, endpoint: Option<Endpoint>, outcome: Outcome) -> bool {
        self.endpoint = endpoint;
        self.built.lock().unwrap_or_else(|p| p.into_inner()).take();
        match outcome {
            Outcome::Up { conn, carrier, ms } => {
                self.resuming = self.client.session_id().is_some();
                self.attached = false;
                self.slept = false;
                self.dial_ms = ms;
                self.welcome_by = Instant::now() + self.tunnel.attempt_timeouts.1;
                self.conn = Some(conn);
                let now = self.now();
                self.client.attach_carrier(carrier, now);
            }
            Outcome::NotServed(why) => {
                self.give_up(why);
                return false;
            }
            Outcome::Slept(secs) => {
                self.tunnel.note_session("slept", &format!("secs={secs}"));
                self.retire_endpoint();
            }
            Outcome::Failed(why) => self.dial_failed(&why),
        }
        true
    }

    /// The PC does not serve `/1`: remember it and send the waiting calls to `/0`.
    fn give_up(&mut self, why: &str) {
        self.tunnel.no_session.remember(self.tunnel.remote.id, (self.tunnel.clock)());
        info!("this PC does not serve the /1 session ({why}), using /0");
        self.tunnel.note_session("no_session", &format!("why={why} memo_secs={}", NO_SESSION_FOR.as_secs()));
        for (reply, _) in self.pending.drain(..) {
            let _ = reply.send(Reply::Plain);
        }
    }

    fn dial_failed(&mut self, why: &str) {
        self.failed_dials += 1;
        self.tunnel.note_session("dial_fail", &format!("attempt={} {why}", self.failed_dials));
        self.went_down();
        self.dial_after = Instant::now() + REDIAL_PAUSE;
        for (reply, failures) in std::mem::take(&mut self.pending) {
            if failures + 1 >= DIALS_PER_CALL {
                let _ = reply.send(Reply::Failed(format!("session dial failed: {why}")));
            } else {
                self.pending.push((reply, failures + 1));
            }
        }
        if self.failed_dials >= DIALS_PER_CALL {
            self.failed_dials = 0;
            self.retire_endpoint();
        }
    }

    /// Runs the engine and acts on what it reports; `false` ends the link.
    fn drive(&mut self) -> bool {
        let now = self.now();
        for _ in 0..POLLS_PER_TURN {
            if !self.client.poll(now) {
                break;
            }
        }
        for event in self.client.drain_events() {
            match event {
                ClientEvent::Attached { resumed } => self.on_attached(resumed),
                ClientEvent::Detached => {
                    if !self.on_detached() {
                        return false;
                    }
                }
                ClientEvent::Refused(reason) => self.on_refused(reason),
                ClientEvent::StreamReset { sid, reason } => {
                    self.tunnel.session_score.stream_reset();
                    if reason == ResetReason::Offset {
                        self.tunnel.session_score.offset_reset();
                    }
                    self.tunnel.note_session("stream_reset", &format!("sid={sid} reason={reason:?}"));
                }
            }
        }
        let ring = self.client.take_ring_hi();
        self.tunnel.session_score.ring_hi(ring);
        match self.client.state() {
            // Not on a connection this side has just dropped and the engine has yet to miss.
            ClientState::Attached if self.conn.is_some() => self.answer_pending(),
            ClientState::Handshaking if Instant::now() >= self.welcome_by => {
                self.drop_conn("dead", "no welcome", DropCause::Net);
            }
            _ => {}
        }
        true
    }

    fn on_attached(&mut self, resumed: bool) {
        self.attached = true;
        self.failed_dials = 0;
        self.tunnel.session_score.dial(self.dial_ms);
        if resumed {
            self.tunnel.session_score.resume_ok();
        }
        self.down = false;
        self.tunnel.session_score.link_up(self.wall_ms());
        let paths = self.conn.as_ref().map(conn_paths).unwrap_or_default();
        if let Some(url) = relay_of(&paths) {
            *self.tunnel.relay_hint.lock().unwrap_or_else(|p| p.into_inner()) = Some(url);
        }
        self.tunnel.note_session(
            "dial_ok",
            &format!(
                "ms={} resumed={resumed} streams={} path={} relay_only={}",
                self.dial_ms,
                self.client.stream_ids().len(),
                selected_path_kind(&paths),
                self.endpoint_relay_only
            ),
        );
    }

    /// The connection is gone; `false` ends the link.
    fn on_detached(&mut self) -> bool {
        // `None` when this side dropped it and has said so already.
        if let Some(conn) = self.conn.take() {
            let reason = conn.close_reason();
            if let Some(why) = reason.as_ref().and_then(not_served) {
                self.give_up(why);
                return false;
            }
            let cause = reason.as_ref().map_or(DropCause::Net, closed_cause);
            let said = reason.map_or_else(|| "carrier closed".to_string(), |r| r.to_string());
            self.tunnel.note_session("closed", &said);
            self.tunnel.session_score.dropped(cause);
        }
        self.went_down();
        let was_up = std::mem::take(&mut self.attached);
        // Our own drop after a sleep is not a dial that failed.
        if std::mem::take(&mut self.slept) || was_up {
            // A lost connection is redialed on a fresh endpoint, as on `/0`.
            self.retire_endpoint();
            self.dial_after = Instant::now();
        } else {
            self.dial_failed("lost before the session was up");
        }
        if self.client.stream_ids().is_empty() {
            // Nothing to resume, and the PC keeps an empty session only seconds.
            self.client = new_engine();
            self.generation += 1;
        }
        true
    }

    fn on_refused(&mut self, reason: RefuseReason) {
        self.conn = None;
        self.attached = false;
        self.went_down();
        if self.resuming {
            // The PC forgot the session and its streams; the next dial starts a new one.
            self.tunnel.session_score.resume_refused();
            self.tunnel.note_session("resume_refused", &format!("reason={reason:?}"));
            self.dial_after = Instant::now();
        } else {
            self.dial_failed(&format!("refused {reason:?}"));
        }
    }

    /// Opens a stream for every call that waited for the session.
    fn answer_pending(&mut self) {
        for (reply, _) in std::mem::take(&mut self.pending) {
            if reply.is_closed() {
                continue;
            }
            let (ours, theirs) = tokio::io::duplex(PIPE_BYTES);
            let sock = BufSock::spawn(self.wake.clone(), std::future::ready(Some(tokio::io::split(theirs))));
            let now = self.now();
            let answer = match self.client.open_stream(StreamKind::Req, sock, now) {
                Ok(sid) => Reply::Stream(SessionStream { io: ours, generation: self.generation, sid, link: self.commands.clone() }),
                Err(e) => Reply::Failed(format!("cannot open a session stream: {e:?}")),
            };
            let _ = reply.send(answer);
            self.wake.notify_one();
        }
    }

    /// Drops the connection from this side; the engine reports it on its next poll.
    fn drop_conn(&mut self, kind: &str, detail: &str, cause: DropCause) {
        let Some(conn) = self.conn.take() else { return };
        self.tunnel.note_session(kind, detail);
        self.tunnel.session_score.dropped(cause);
        conn.close(VarInt::from_u32(0), kind.as_bytes());
        self.quiet = QuietWatch::default();
    }

    /// Drops a connection that sat through a sleep: it can look open while every
    /// byte on it disappears, so no stream is put on it (as `connection_locked`
    /// does on `/0`). Moves `wall` to now; returns whether there was a gap.
    fn drop_if_slept(&mut self, wall: &mut SystemTime) -> bool {
        let now = (self.tunnel.clock)();
        let prev = std::mem::replace(wall, now);
        if !is_resume_gap(prev, now) {
            return false;
        }
        let secs = now.duration_since(prev).map_or(0, |gap| gap.as_secs());
        self.slept |= self.conn.is_some();
        self.drop_conn("resume", &format!("secs={secs}"), DropCause::App);
        true
    }

    /// The `/0` watchdog's rules on this connection's own counters and streams, so
    /// a deaf connection on one side never condemns the other.
    async fn watch(&mut self, wall: &mut SystemTime) {
        if self.drop_if_slept(wall) {
            return;
        }
        let Some(conn) = self.conn.clone().filter(|c| c.close_reason().is_none()) else {
            self.quiet = QuietWatch::default();
            return;
        };
        let traffic = read_traffic(&conn);
        self.tunnel.sample_into(&self.tunnel.session_score, &conn);
        let verdicts = self.quiet.step(conn.stable_id(), traffic, self.client.stream_ids().len());
        if verdicts.downlink == QuietVerdict::Drop {
            self.drop_conn("dead", &format!("secs={}", QUIET_DEAD.as_secs()), DropCause::Quiet);
        } else if verdicts.uplink == QuietVerdict::Drop {
            let detail = self.tunnel.uplink_detail(&conn, UPLINK_DEAD, traffic);
            if selected_path_kind(&conn_paths(&conn)) == "direct" {
                self.tunnel.start_quarantine(&self.tunnel.session_score);
            }
            self.drop_conn("uplink_dead", &detail, DropCause::Uplink);
        } else if verdicts.downlink == QuietVerdict::Nudge || verdicts.uplink == QuietVerdict::Nudge {
            if verdicts.downlink == QuietVerdict::Nudge {
                self.tunnel.note_session("quiet", &format!("secs={}", QUIET_NUDGE.as_secs()));
            } else {
                self.tunnel.note_session("unacked", &self.tunnel.uplink_detail(&conn, UPLINK_NUDGE, traffic));
            }
            if let Some(endpoint) = &self.endpoint {
                let _ = tokio::time::timeout(NETWORK_CHANGE_TIMEOUT, endpoint.network_change()).await;
            }
        }
    }
}
