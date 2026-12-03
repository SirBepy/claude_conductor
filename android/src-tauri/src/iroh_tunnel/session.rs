//! The tunnel's `/1` link: the page's sockets and the native uploads ride the
//! Bridge v2 session (docs/architecture/bridge-v2-design.md, rounds 6 and 7), so
//! a request or a response survives a redial in its middle. For a PC that serves
//! it this is the only connection; it has an endpoint of its own, so nothing the
//! `/0` side does to itself (a drop, a rebind) touches it. It is dialed when a
//! call asks for a stream and closed `SESSION_IDLE` after the last one ended. A
//! PC that does not serve `/1` is remembered for `NO_SESSION_FOR`, and its calls
//! go over `/0`.
//!
//! One task owns the sans-IO engine (`link_session::client::Client`), as
//! `daemon/link_session/registry.rs` does on the PC, so no lock guards session
//! state. Neither the resume token nor anything else of the session's identity is
//! logged or journaled.

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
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
use crate::forward::HALF_CLOSE_GRACE;
use crate::quiet_watch::{QuietVerdict, QuietWatch, QUIET_DEAD, QUIET_NUDGE, UPLINK_NUDGE};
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
    pub(super) fn holds(&self, pc: &EndpointId, now: SystemTime) -> bool {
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
    link: StreamLink,
}

impl SessionStream {
    /// What can be said and asked about this stream while `io` is borrowed.
    pub(crate) fn link(&self) -> StreamLink {
        self.link.clone()
    }
}

impl Drop for SessionStream {
    fn drop(&mut self) {
        self.link.tell(Cmd::Close { generation: self.link.generation, sid: self.link.sid });
    }
}

#[derive(Clone)]
pub(crate) struct StreamLink {
    /// Names the engine that numbered `sid`: a new one counts from 1 again.
    generation: u64,
    sid: u32,
    commands: mpsc::UnboundedSender<Cmd>,
}

impl StreamLink {
    fn tell(&self, command: Cmd) {
        let _ = self.commands.send(command);
    }

    /// The page closed its side: an end-of-stream, which an abort looks like too.
    pub(crate) fn page_closed(&self) {
        self.tell(Cmd::PageClosed { generation: self.generation, sid: self.sid });
    }

    /// The request on this stream is still unanswered: journals the connection's counters.
    pub(crate) fn slow(&self) {
        self.tell(Cmd::Slow);
    }

    /// Why the stream was reset, `None` while it was not. A reset closes the
    /// stream's socket, so `io` ends as it does when the PC closes it, and only
    /// the link can tell the two apart. A link that is gone took its session along.
    pub(crate) async fn reset_reason(&self) -> Option<ResetReason> {
        let (reply, answer) = oneshot::channel();
        self.tell(Cmd::Why { generation: self.generation, sid: self.sid, reply });
        answer.await.unwrap_or(Some(ResetReason::Refused))
    }
}

/// A call waiting for the session to be up.
struct Waiter {
    /// `None` for a call that wants no stream.
    kind: Option<StreamKind>,
    reply: oneshot::Sender<Reply>,
    /// Failed dials it has waited through.
    failures: u32,
}

enum Cmd {
    Open { kind: Option<StreamKind>, reply: oneshot::Sender<Reply> },
    Close { generation: u64, sid: u32 },
    PageClosed { generation: u64, sid: u32 },
    Why { generation: u64, sid: u32, reply: oneshot::Sender<Option<ResetReason>> },
    Slow,
    Shutdown,
}

enum Reply {
    Stream(SessionStream),
    /// The session is up: the answer to a call that wants no stream.
    Up,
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
    /// For a test about the `/0` link: the PC is already known not to serve `/1`,
    /// so no `/1` attempt binds an endpoint or takes time first.
    #[cfg(test)]
    pub(crate) fn assume_plain(&self) {
        self.no_session.remember(self.remote.id, (self.clock)());
    }

    /// A request stream on the `/1` session, starting the link if none runs.
    /// `Ok(None)` means this PC does not serve `/1`: use `open_stream`.
    pub(crate) async fn session_stream(self: &Arc<Self>) -> Result<Option<SessionStream>, BoxError> {
        self.session_stream_of(StreamKind::Req).await
    }

    /// `session_stream` for a stream of `kind`.
    pub(crate) async fn session_stream_of(self: &Arc<Self>, kind: StreamKind) -> Result<Option<SessionStream>, BoxError> {
        match self.ask_link(Some(kind)).await? {
            Reply::Stream(stream) => Ok(Some(stream)),
            Reply::Plain => Ok(None),
            Reply::Failed(why) => Err(why.into()),
            Reply::Up => Err("the session link opened no stream".into()),
        }
    }

    /// Waits for the session without putting a stream on it. `Ok(false)` means
    /// this PC does not serve `/1`.
    pub(crate) async fn session_up(self: &Arc<Self>) -> Result<bool, BoxError> {
        match self.ask_link(None).await? {
            Reply::Plain => Ok(false),
            Reply::Failed(why) => Err(why.into()),
            Reply::Up | Reply::Stream(_) => Ok(true),
        }
    }

    async fn ask_link(self: &Arc<Self>, kind: Option<StreamKind>) -> Result<Reply, BoxError> {
        for _ in 0..OPEN_TRIES {
            if self.plain_only() {
                return Ok(Reply::Plain);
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
                    let _ = link.send(Cmd::Open { kind, reply });
                }
            }
            // An error means the link closed (idle) with this call still queued.
            if let Ok(reply) = answer.await {
                return Ok(reply);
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
    /// The PC took the connection but opened no control stream on it.
    Mute(String),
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
                None => Outcome::Mute(e),
            },
            Err(_) => Outcome::Mute("no control stream in time".into()),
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
    /// Since when a connection is lost or a dial failed and the session is not back up.
    down_since: Option<Instant>,
    /// The session was up on this link at least once.
    served: bool,
    /// Why the engine reset a stream, until its `SessionStream` is dropped.
    resets: HashMap<(u64, u32), ResetReason>,
    /// Streams of the current engine whose page closed its side.
    page_gone: HashSet<u32>,
    /// This side dropped `conn` because it sat through a sleep.
    slept: bool,
    dial_ms: u64,
    welcome_by: Instant,
    /// Calls waiting for the session to be up.
    pending: Vec<Waiter>,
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
            down_since: None,
            served: false,
            resets: HashMap::new(),
            page_gone: HashSet::new(),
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
            self.pending.retain(|w| !w.reply.is_closed());
            if self.down_since.is_some_and(|since| since.elapsed() >= HALF_CLOSE_GRACE) {
                self.drop_vanished();
            }
            let wanted = !self.pending.is_empty() || !self.client.stream_ids().is_empty();
            // A detach kept for parked streams (`send_to_plain`) ends with the last of them.
            if !self.served && self.client.stream_ids().is_empty() {
                self.tunnel.session_over();
            }
            if self.down_since.is_some() {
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
                    Some(Cmd::Open { kind, reply }) => {
                        self.pending.retain(|w| !w.reply.is_closed());
                        // The first call to wait again gets the short first timeout.
                        if self.pending.is_empty() {
                            self.failed_dials = 0;
                        }
                        self.pending.push(Waiter { kind, reply, failures: 0 });
                    }
                    Some(Cmd::Close { generation, sid }) => {
                        self.resets.remove(&(generation, sid));
                        if generation == self.generation {
                            self.page_gone.remove(&sid);
                            self.client.close_stream(sid);
                        }
                    }
                    Some(Cmd::PageClosed { generation, sid }) => {
                        if generation == self.generation {
                            self.page_gone.insert(sid);
                        }
                    }
                    Some(Cmd::Why { generation, sid, reply }) => {
                        let _ = reply.send(self.resets.get(&(generation, sid)).copied());
                    }
                    Some(Cmd::Slow) => self.note_slow(),
                    Some(Cmd::Shutdown) | None => {
                        ending = "shutdown";
                        for waiter in self.pending.drain(..) {
                            let _ = waiter.reply.send(Reply::Failed("the tunnel is shut down".into()));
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
                        Err(e) => self.dial_failed(&format!("dial task {e}"), false),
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
        self.tunnel.session_lost();
        self.tunnel.session_over();
        // Closes every stream's socket now, not after the endpoint below has drained.
        self.renew_engine();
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
        self.down_since.get_or_insert_with(Instant::now);
        self.tunnel.session_lost();
        self.tunnel.session_score.link_down(self.wall_ms());
        if self.served {
            self.tunnel.session_detached();
        }
        // A link that never got through says nothing about a `/0` connection that
        // works: the PC may be one without `/1`, asked again.
        if self.served || !self.tunnel.has_live_plain() {
            self.tunnel.page_down();
        }
    }

    fn renew_engine(&mut self) {
        self.client = new_engine();
        self.generation += 1;
        self.page_gone.clear();
    }

    /// A page socket that closed while the session is away was aborted, not
    /// half-closed (design 3.5, "Vanished client"): its stream goes, so the resume
    /// does not list it and the PC closes its side instead of getting the rest of
    /// a request nobody waits for.
    fn drop_vanished(&mut self) {
        if self.page_gone.is_empty() {
            return;
        }
        for sid in std::mem::take(&mut self.page_gone) {
            self.resets.insert((self.generation, sid), ResetReason::App);
            self.client.close_stream(sid);
        }
        if self.client.stream_ids().is_empty() && self.client.state() == ClientState::Idle {
            self.renew_engine();
        }
    }

    fn note_slow(&self) {
        let detail = self.tunnel.slow_detail(self.client.stream_ids().len(), self.conn.as_ref());
        self.tunnel.note_session("stream_slow", &detail);
    }

    fn retire_endpoint(&mut self) {
        if let Some(endpoint) = self.endpoint.take() {
            tokio::spawn(async move { endpoint.close().await });
        }
    }

    fn start_dial(&mut self) -> Dial {
        // Idle: only a probe waits, and no stream is parked for this dial.
        let idle = self.client.stream_ids().is_empty() && self.pending.iter().all(|waiter| waiter.kind.is_none());
        let relay_only = self.tunnel.session_relay_only(idle);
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
        if matches!(outcome, Outcome::Up { .. } | Outcome::NotServed(_) | Outcome::Mute(_)) {
            self.tunnel.strikes.reached(&self.tunnel.remote.id);
        }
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
            Outcome::Mute(why) => self.dial_failed(&why, true),
            Outcome::Failed(why) => {
                // No endpoint means the bind failed, so nothing asked for the PC.
                let asked_relay = self.endpoint.is_some() && self.endpoint_relay_only;
                self.dial_failed(&why, false);
                self.tunnel.dial_reached_nothing(asked_relay);
            }
        }
        true
    }

    /// The PC does not serve `/1`: remember it and send the waiting calls to `/0`.
    fn give_up(&mut self, why: &str) {
        self.tunnel.no_session.remember(self.tunnel.remote.id, (self.tunnel.clock)());
        info!("this PC does not serve the /1 session ({why}), using /0");
        self.tunnel.note_session("no_session", &format!("why={why} memo_secs={}", NO_SESSION_FOR.as_secs()));
        let waiting = std::mem::take(&mut self.pending);
        self.send_to_plain(waiting);
    }

    /// Sends `calls` to `/0`, which is the page's link again: a `/0` connection
    /// still open is handed out without a dial that would mark the link up.
    fn send_to_plain(&mut self, calls: Vec<Waiter>) {
        self.served = false;
        if self.tunnel.has_live_plain() {
            self.tunnel.mark_link_up();
        }
        for call in calls {
            let _ = call.reply.send(Reply::Plain);
        }
    }

    /// `answered`: the PC was reached and still gave no session, so a call out of
    /// dials goes to `/0` instead of failing. Nothing is remembered.
    fn dial_failed(&mut self, why: &str, answered: bool) {
        self.failed_dials += 1;
        self.tunnel.note_session("dial_fail", &format!("attempt={} {why}", self.failed_dials));
        self.went_down();
        self.dial_after = Instant::now() + REDIAL_PAUSE;
        let mut given_up = Vec::new();
        for mut waiter in std::mem::take(&mut self.pending) {
            waiter.failures += 1;
            if waiter.failures < DIALS_PER_CALL {
                self.pending.push(waiter);
            } else if answered {
                given_up.push(waiter);
            } else {
                let _ = waiter.reply.send(Reply::Failed(format!("session dial failed: {why}")));
            }
        }
        if !given_up.is_empty() {
            self.send_to_plain(given_up);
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
        // The engine that raised these events, even if one of them replaces it.
        let generation = self.generation;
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
                    self.resets.insert((generation, sid), reason);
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
        self.down_since = None;
        self.served = true;
        self.tunnel.session_score.link_up(self.wall_ms());
        self.tunnel.session_attached();
        self.tunnel.retire_plain();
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
            self.dial_failed("lost before the session was up", true);
        }
        if self.client.stream_ids().is_empty() {
            // Nothing to resume, and the PC keeps an empty session only seconds.
            self.renew_engine();
        }
        true
    }

    fn on_refused(&mut self, reason: RefuseReason) {
        self.conn = None;
        self.attached = false;
        if !self.resuming {
            // The PC is up and said no (its session table is full, another
            // version): these calls go to `/0` now, and the next one asks again.
            let waiting = std::mem::take(&mut self.pending);
            self.send_to_plain(waiting);
        }
        self.went_down();
        if self.resuming {
            // The PC forgot the session and its streams; the next dial starts a new one.
            self.tunnel.session_score.resume_refused();
            self.tunnel.note_session("resume_refused", &format!("reason={reason:?}"));
            self.dial_after = Instant::now();
        } else {
            self.dial_failed(&format!("refused {reason:?}"), true);
        }
    }

    /// Answers every call that waited for the session, with a stream if it wants one.
    fn answer_pending(&mut self) {
        for Waiter { kind, reply, .. } in std::mem::take(&mut self.pending) {
            if reply.is_closed() {
                continue;
            }
            let Some(kind) = kind else {
                let _ = reply.send(Reply::Up);
                continue;
            };
            let (ours, theirs) = tokio::io::duplex(PIPE_BYTES);
            let sock = BufSock::spawn(self.wake.clone(), std::future::ready(Some(tokio::io::split(theirs))));
            let now = self.now();
            let answer = match self.client.open_stream(kind, sock, now) {
                Ok(sid) => Reply::Stream(SessionStream { io: ours, link: StreamLink { generation: self.generation, sid, commands: self.commands.clone() } }),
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
        if self.attached {
            // Said again: a `/0` thread that read "not serving" just before the
            // attach may have marked the page down after it.
            self.tunnel.session_attached();
            self.tunnel.retire_plain();
        }
        let traffic = (self.tunnel.session_traffic)(&conn);
        self.tunnel.sample_into(&self.tunnel.session_score, &conn);
        let sending = self.tunnel.sending(&conn);
        let verdicts = self.quiet.step(conn.stable_id(), traffic, self.client.stream_ids().len(), sending);
        if verdicts.proven {
            self.tunnel.probation_passed();
        }
        // The strike comes before the redial, which then binds relay-only and
        // resumes the session there.
        let dropped = if verdicts.downlink == QuietVerdict::Drop {
            self.drop_conn("dead", &format!("secs={}", QUIET_DEAD.as_secs()), DropCause::Quiet);
            Some("dead")
        } else if verdicts.uplink == QuietVerdict::Drop {
            let detail = self.tunnel.uplink_detail(&conn, verdicts.uplink_limit, traffic);
            self.drop_conn("uplink_dead", &detail, DropCause::Uplink);
            Some("uplink_dead")
        } else {
            None
        };
        if let Some(kind) = dropped {
            if verdicts.on_direct {
                self.tunnel.strike_direct(&self.tunnel.session_score, kind);
            }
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
