//! The `/1` link against a PC end built from the daemon's own pieces: both ALPNs,
//! the real session engine behind `IrohCarrier`, and a TCP splice to a fake HTTP
//! server (`daemon/link_session/registry.rs`). Offline, over `presets::Minimal`.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use ::link_session::carrier::mem::SeededEntropy;
use ::link_session::carrier::Upstream;
use ::link_session::server::{Server, ServerConfig};
use ::link_session::wire::StreamKind;
use ::link_session_iroh::{BufSock, IrohCarrier, CODE_SESSION_DISABLED};
use iroh::endpoint::{presets, Connection, VarInt};
use iroh::{Endpoint, EndpointAddr};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Notify};

use super::*;
use crate::journal::Journal;
use crate::quiet_watch::{StreamGauge, Traffic, QUIET_DEAD_TICKS};
use crate::score::MIN_WINDOW_MS;
use crate::test_support::*;
use crate::voice_upload::engine::{Rpc, RpcFailure};

const REPLY: &str = "HTTP/1.1 200 OK\r\nContent-Length: 21\r\nConnection: close\r\n\r\n{\"status\":\"complete\"}";
/// Bytes of a request the fake server takes before it honours `paused`.
const BEFORE_PAUSE: usize = 32 * 1024;
const WAIT: Duration = Duration::from_secs(20);

/// The PC's loopback HTTP server.
struct Http {
    accepted: AtomicUsize,
    read: AtomicUsize,
    /// Complete request bodies, in the order they arrived.
    bodies: Mutex<Vec<Vec<u8>>>,
    paused: watch::Sender<bool>,
}

async fn fake_http() -> (u16, Arc<Http>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let http = Arc::new(Http { accepted: AtomicUsize::new(0), read: AtomicUsize::new(0), bodies: Mutex::new(Vec::new()), paused: watch::channel(false).0 });
    let shared = http.clone();
    tokio::spawn(async move {
        while let Ok((sock, _)) = listener.accept().await {
            shared.accepted.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(answer(sock, shared.clone()));
        }
    });
    (port, http)
}

async fn answer(mut sock: TcpStream, http: Arc<Http>) {
    let mut got = Vec::new();
    let mut chunk = vec![0u8; 16 * 1024];
    let mut wanted = None;
    loop {
        if wanted.is_none() {
            if let Some(at) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&got[..at]).into_owned();
                let length: usize = head.lines().find_map(|l| l.strip_prefix("Content-Length: ")).and_then(|v| v.parse().ok()).expect("length");
                wanted = Some((at + 4, at + 4 + length));
            }
        }
        if wanted.is_some_and(|(_, end)| got.len() >= end) {
            break;
        }
        if got.len() >= BEFORE_PAUSE {
            let _ = http.paused.subscribe().wait_for(|paused| !*paused).await;
        }
        match sock.read(&mut chunk).await {
            Ok(n) if n > 0 => got.extend_from_slice(&chunk[..n]),
            _ => return,
        }
        http.read.store(got.len(), Ordering::SeqCst);
    }
    let (start, end) = wanted.expect("parsed");
    http.bodies.lock().unwrap().push(got[start..end].to_vec());
    let _ = sock.write_all(REPLY.as_bytes()).await;
    let _ = sock.shutdown().await;
}

struct Splice {
    port: u16,
    wake: Arc<Notify>,
}

impl Upstream for Splice {
    type Sock = BufSock;
    fn open(&mut self, _sid: u32, _kind: StreamKind) -> Option<BufSock> {
        let port = self.port;
        Some(BufSock::spawn(self.wake.clone(), async move { TcpStream::connect(("127.0.0.1", port)).await.ok().map(TcpStream::into_split) }))
    }
}

/// The daemon's session host: one engine and the task that drives it.
#[derive(Clone)]
struct Host {
    carriers: mpsc::UnboundedSender<IrohCarrier>,
    wake: Arc<Notify>,
}

fn start_host(port: u16, seed: u64) -> Host {
    let (carriers, mut rx) = mpsc::unbounded_channel::<IrohCarrier>();
    let wake = Arc::new(Notify::new());
    let mut server = Server::new(ServerConfig::default(), Splice { port, wake: wake.clone() }, SeededEntropy(seed));
    let woken = wake.clone();
    tokio::spawn(async move {
        let started = std::time::Instant::now();
        loop {
            tokio::select! {
                carrier = rx.recv() => match carrier {
                    Some(carrier) => { server.add_connection(carrier, started.elapsed().as_millis() as u64); }
                    None => break,
                },
                _ = woken.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
            for _ in 0..64 {
                if !server.poll(started.elapsed().as_millis() as u64) {
                    break;
                }
            }
            tokio::task::yield_now().await;
        }
    });
    Host { carriers, wake }
}

struct Pc {
    addr: EndpointAddr,
    http: Arc<Http>,
    http_port: u16,
    /// `Settings.phone_link_session` off.
    disabled: AtomicBool,
    host: Mutex<Host>,
    /// Every `/1` connection accepted, oldest first.
    sessions: Mutex<Vec<Connection>>,
    /// `/1` connections whose `Hello` reached the PC.
    hellos: AtomicUsize,
    /// While true no `Hello` is handed to the host, so no `Welcome` goes out.
    hold_welcome: watch::Sender<bool>,
    /// Hosts `expire_sessions` replaced: dropping one would close its links.
    retired: Mutex<Vec<Host>>,
}

impl Pc {
    async fn start(alpns: &[&[u8]]) -> Arc<Pc> {
        let endpoint = Endpoint::builder(presets::Minimal).alpns(alpns.iter().map(|a| a.to_vec()).collect()).bind().await.expect("server bind");
        let (http_port, http) = fake_http().await;
        let pc = Arc::new(Pc { addr: endpoint.addr(), http, http_port, disabled: AtomicBool::new(false), host: Mutex::new(start_host(http_port, 1)), sessions: Mutex::new(Vec::new()), hellos: AtomicUsize::new(0), hold_welcome: watch::channel(false).0, retired: Mutex::new(Vec::new()) });
        let shared = pc.clone();
        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let pc = shared.clone();
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    if conn.alpn() == ::link_session::ALPN {
                        pc.serve_session(conn).await;
                    } else {
                        pc.serve_plain(conn).await;
                    }
                });
            }
        });
        pc
    }

    async fn both() -> Arc<Pc> {
        Self::start(&[crate::iroh_tunnel::ALPN, ::link_session::ALPN]).await
    }

    async fn serve_session(&self, conn: Connection) {
        self.sessions.lock().unwrap().push(conn.clone());
        if self.disabled.load(Ordering::SeqCst) {
            conn.close(VarInt::from_u32(CODE_SESSION_DISABLED), b"session_disabled");
            return;
        }
        let host = self.host.lock().unwrap().clone();
        if let Ok(carrier) = IrohCarrier::accept(conn, host.wake.clone()).await {
            self.hellos.fetch_add(1, Ordering::SeqCst);
            let _ = self.hold_welcome.subscribe().wait_for(|held| !*held).await;
            let _ = host.carriers.send(carrier);
            host.wake.notify_one();
        }
    }

    async fn serve_plain(&self, conn: Connection) {
        while let Ok((mut send, mut recv)) = conn.accept_bi().await {
            let port = self.http_port;
            tokio::spawn(async move {
                let Ok(tcp) = TcpStream::connect(("127.0.0.1", port)).await else { return };
                let (mut rd, mut wr) = tcp.into_split();
                let up = tokio::spawn(async move { tokio::io::copy(&mut recv, &mut wr).await.map(|_| wr) });
                let _ = tokio::io::copy(&mut rd, &mut send).await;
                let _ = send.finish();
                tokio::time::sleep(Duration::from_secs(1)).await;
                up.abort();
            });
        }
    }

    fn session_dials(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    fn session_conn(&self, n: usize) -> Connection {
        self.sessions.lock().unwrap()[n].clone()
    }

    fn drop_session_links(&self) {
        for conn in self.sessions.lock().unwrap().iter() {
            conn.close(VarInt::from_u32(0), b"link dropped by the test");
        }
    }

    /// A restarted daemon: no session survives it.
    fn forget_sessions(&self) {
        self.expire_sessions();
        self.drop_session_links();
    }

    /// New dials find no session, while the links already up are not told.
    fn expire_sessions(&self) {
        let old = std::mem::replace(&mut *self.host.lock().unwrap(), start_host(self.http_port, 2));
        self.retired.lock().unwrap().push(old);
    }
}

/// The phone: a tunnel with its own journal and refusal memo, and a wall clock
/// that runs `ahead` milliseconds fast.
struct Phone {
    tunnel: Arc<Tunnel>,
    port: u16,
    journal: Arc<Journal>,
    ahead: Arc<AtomicU64>,
}

async fn phone(remote: EndpointAddr, edit: impl FnOnce(&mut Tunnel)) -> Phone {
    let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
    let ahead = Arc::new(AtomicU64::new(0));
    let clock_ahead = ahead.clone();
    let (tunnel, port, journal) = private_tunnel(client, remote, minimal_rebuild(), move |t| {
        t.no_session = Arc::default();
        t.clock = Arc::new(move || SystemTime::now() + Duration::from_millis(clock_ahead.load(Ordering::SeqCst)));
        edit(t);
    })
    .await;
    Phone { tunnel, port, journal, ahead }
}

impl Phone {
    /// One upload call, as the engine makes it.
    fn call(&self, params: Value) -> tokio::task::JoinHandle<Result<Value, RpcFailure>> {
        let rpc = rpc_over(self.tunnel.clone(), self.port);
        tokio::spawn(async move { rpc.call("voice_upload_chunk", params).await })
    }

    async fn call_ok(&self) {
        let out = tokio::time::timeout(WAIT, self.call(json!({"n": 1}))).await.expect("the call hung").expect("join");
        assert_eq!(out.expect("the call failed")["status"], "complete", "{}", self.journal.snapshot_json(0));
    }

    fn session_line(&self) -> String {
        let later = crate::iroh_tunnel::ms_of(SystemTime::now()) + self.ahead.load(Ordering::SeqCst) + MIN_WINDOW_MS;
        self.tunnel.session_score.take_line(later, MIN_WINDOW_MS).expect("a session window")
    }
}

async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "never happened: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A body far larger than every buffer between the phone and the fake server.
fn big_body() -> String {
    (0..8 * 1024 * 1024).map(|i: usize| char::from(b'a' + (i / 7 % 26) as u8)).collect()
}

/// A call whose body is on its way: the server has taken the first bytes and
/// stopped reading.
async fn call_held_mid_body(pc: &Pc, phone: &Phone, body: &str) -> tokio::task::JoinHandle<Result<Value, RpcFailure>> {
    pc.http.paused.send_replace(true);
    let call = phone.call(json!({ "data": body }));
    eventually("the first bytes reach the PC", || pc.http.read.load(Ordering::SeqCst) >= BEFORE_PAUSE).await;
    assert!(!call.is_finished());
    call
}

#[tokio::test]
async fn dial_falls_back_to_zero_when_daemon_refuses_alpn() {
    // A PC from before the session layer: `/0` is the only ALPN it accepts.
    let pc = Pc::start(&[crate::iroh_tunnel::ALPN]).await;

    // The shape the fallback keys on, read off a real refused handshake.
    let client = Endpoint::builder(presets::Minimal).bind().await.expect("bind");
    let refused = tokio::time::timeout(WAIT, client.connect(pc.addr.clone(), ::link_session::ALPN)).await.expect("hung").expect_err("a PC without /1 accepted it");
    assert_eq!(connection_error(&refused).and_then(not_served), Some("alpn_refused"), "{refused:?}");

    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    assert_eq!(pc.http.bodies.lock().unwrap().len(), 1);
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"no_session\",\"d\":\"conn=s1 alpn=1 why=alpn_refused memo_secs=600\""), "{json}");
    assert!(!json.contains("dial_fail"), "a refusal is an answer, not a failure: {json}");
}

#[tokio::test]
async fn dial_falls_back_on_session_disabled() {
    let pc = Pc::both().await;
    pc.disabled.store(true, Ordering::SeqCst);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    phone.call_ok().await;
    assert_eq!(pc.session_dials(), 1, "the second call remembered the answer");
    assert_eq!(pc.http.bodies.lock().unwrap().len(), 2, "both calls went over /0, once each");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("why=session_disabled"), "{json}");
}

#[tokio::test]
async fn fallback_memo_expires_after_10_minutes() {
    let pc = Pc::both().await;
    pc.disabled.store(true, Ordering::SeqCst);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    // The setting is switched on a moment later.
    pc.disabled.store(false, Ordering::SeqCst);

    phone.ahead.store(Duration::from_secs(9 * 60).as_millis() as u64, Ordering::SeqCst);
    phone.call_ok().await;
    assert_eq!(pc.session_dials(), 1, "9 minutes later the PC is still not asked");

    phone.ahead.store(Duration::from_secs(10 * 60 + 1).as_millis() as u64, Ordering::SeqCst);
    phone.call_ok().await;
    assert_eq!(pc.session_dials(), 2, "after 10 minutes it is asked again");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"dial_ok\",\"d\":\"conn=s1 alpn=1 ms="), "and the call went over the session: {json}");
}

#[tokio::test]
async fn upload_call_survives_redial_mid_body() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let body = big_body();
    let call = call_held_mid_body(&pc, &phone, &body).await;

    pc.drop_session_links();
    eventually("the phone redials", || pc.session_dials() == 2).await;
    pc.http.paused.send_replace(false);

    let out = tokio::time::timeout(WAIT, call).await.expect("the call hung").expect("join");
    assert_eq!(out.expect("the call failed")["status"], "complete", "{}", phone.journal.snapshot_json(0));
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1, "the PC saw one request, not a second try");
    let sent: Value = serde_json::from_slice(&pc.http.bodies.lock().unwrap()[0]).expect("a whole body");
    assert!(sent["params"]["data"] == body.as_str(), "the body arrived once and unchanged");
    let line = phone.session_line();
    assert!(line.contains(" conn=s1 ") && line.ends_with(" alpn=1"), "{line}");
    assert!(line.contains(" resumes_ok=1 resumes_refused=0 ") && line.contains(" drops=net:1,"), "{line}");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("resumed=true"), "{json}");
}

#[tokio::test]
async fn resume_refused_starts_new_session() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let body = big_body();
    let call = call_held_mid_body(&pc, &phone, &body).await;

    pc.forget_sessions();
    let out = tokio::time::timeout(WAIT, call).await.expect("the call hung").expect("join");
    assert!(matches!(out, Err(RpcFailure::Offline(_))), "the engine retries a call whose session is gone: {out:?}");
    pc.http.paused.send_replace(false);

    phone.call_ok().await;
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=0 resumes_refused=1 "), "{line}");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"resume_refused\",\"d\":\"conn=s1 alpn=1 reason="), "{json}");
    assert!(!json.contains("no_session"), "a forgotten session is not a PC without /1: {json}");
}

#[tokio::test]
async fn deaf_zero_connection_does_not_drop_healthy_session_connection() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    // A page stream waiting on `/0`.
    let _held = phone.tunnel.open_stream().await.expect("a /0 stream");
    let _waiting = StreamGauge::new(&phone.tunnel.open_streams);
    let body = big_body();
    let call = call_held_mid_body(&pc, &phone, &body).await;

    for _ in 0..=QUIET_DEAD_TICKS {
        phone.tunnel.watchdog_tick_with(&|_| Traffic { rx: 5, sent: 5, acked: 5 }).await;
    }
    assert!(phone.tunnel.conn.lock().await.conn.is_none(), "the deaf /0 connection was dropped");
    assert!(pc.session_conn(0).close_reason().is_none(), "the session connection was left alone");
    pc.http.paused.send_replace(false);

    let out = tokio::time::timeout(WAIT, call).await.expect("the call hung").expect("join");
    assert_eq!(out.expect("the call failed")["status"], "complete");
    assert_eq!(pc.session_dials(), 1);
    let line = phone.session_line();
    assert!(line.contains(" drops=net:0,quiet:0,uplink:0,idle:0,app:0 "), "{line}");
}

#[tokio::test]
async fn the_session_connection_closes_after_its_last_stream_and_a_later_call_opens_another() {
    assert_eq!(SESSION_IDLE, Duration::from_secs(30));
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |t| t.session_idle = Duration::from_millis(600)).await;
    phone.call_ok().await;
    assert!(pc.session_conn(0).close_reason().is_none(), "it outlives its last stream");
    eventually("the idle link closes", || pc.session_conn(0).close_reason().is_some()).await;
    phone.call_ok().await;
    assert_eq!(pc.session_dials(), 2);
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"idle_close\",\"d\":\"conn=s1 alpn=1 streams=0\""), "{json}");

    tokio::time::timeout(WAIT, phone.tunnel.close_session()).await.expect("shutdown hung");
    eventually("shutdown closes the link", || pc.session_conn(1).close_reason().is_some()).await;
    assert!(phone.tunnel.session_stream().await.is_err(), "a shut tunnel opens nothing");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"shutdown\",\"d\":\"conn=s1 alpn=1 streams="), "{json}");
    assert_eq!(json.matches("\"k\":\"idle_close\"").count(), 1, "a shutdown is not the idle timer: {json}");
}

fn field(line: &str, name: &str) -> u64 {
    line.split(' ').find_map(|part| part.strip_prefix(&format!("{name}="))).and_then(|v| v.parse().ok()).unwrap_or_else(|| panic!("no {name} in {line}"))
}

#[tokio::test]
async fn a_score_window_reports_its_own_ring_peak() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let upload = tokio::time::timeout(WAIT, phone.call(json!({ "data": big_body() }))).await.expect("the call hung").expect("join");
    upload.expect("the upload failed");
    let first = phone.session_line();
    phone.call_ok().await;
    // A window with no dial and no path time writes no line.
    phone.tunnel.session_score.stream_reset();
    let later = crate::iroh_tunnel::ms_of(SystemTime::now()) + 2 * MIN_WINDOW_MS + 1000;
    let second = phone.tunnel.session_score.take_line(later, MIN_WINDOW_MS).expect("a second window");
    assert!(field(&second, "ring_hi_kb") < field(&first, "ring_hi_kb") / 4, "{first}\n{second}");
}

#[tokio::test]
async fn a_lost_link_nobody_waits_on_counts_no_detached_time() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    // The finished stream closes; from here the link only lingers.
    tokio::time::sleep(Duration::from_millis(500)).await;
    pc.drop_session_links();
    eventually("the phone notices", || phone.journal.snapshot_json(0).contains("\"k\":\"closed\",\"d\":\"conn=s1")).await;
    // Read a whole window later, with the link still down and nobody asking for it.
    let line = phone.session_line();
    assert!(field(&line, "detached_ms") < 1000, "{line}");
}

/// A PC nobody answers for: the socket takes the datagrams and says nothing.
fn silent_pc() -> (EndpointAddr, std::net::UdpSocket) {
    let socket = std::net::UdpSocket::bind(("127.0.0.1", 0)).expect("bind");
    let remote = EndpointAddr::new(id(7)).with_ip_addr(socket.local_addr().expect("addr"));
    (remote, socket)
}

/// A phone whose every `/1` dial times out quickly.
async fn phone_dialing_nobody(remote: EndpointAddr) -> Phone {
    phone(remote, |t| t.attempt_timeouts = (Duration::from_millis(300), Duration::from_millis(300))).await
}

fn dial_fails(phone: &Phone) -> usize {
    phone.journal.snapshot_json(0).matches("\"k\":\"dial_fail\",\"d\":\"conn=s1").count()
}

#[tokio::test]
async fn a_call_that_joins_later_is_not_told_with_the_earlier_one() {
    let (remote, _socket) = silent_pc();
    let phone = phone_dialing_nobody(remote).await;
    let first = phone.call(json!({"n": 1}));
    eventually("the first dial fails", || dial_fails(&phone) == 1).await;
    let second = phone.call(json!({"n": 2}));
    let first = tokio::time::timeout(WAIT, first).await.expect("the call hung").expect("join");
    assert!(matches!(first, Err(RpcFailure::Offline(_))), "{first:?}");
    assert_eq!(dial_fails(&phone), 2);
    assert!(!second.is_finished(), "the second call has waited through one failure only");
    let second = tokio::time::timeout(WAIT, second).await.expect("the call hung").expect("join");
    assert!(matches!(second, Err(RpcFailure::Offline(_))), "{second:?}");
    assert_eq!(dial_fails(&phone), 3);
}

#[tokio::test]
async fn a_welcome_read_after_a_sleep_does_not_carry_the_waiting_call() {
    let pc = Pc::both().await;
    pc.hold_welcome.send_replace(true);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let call = phone.call(json!({"n": 1}));
    eventually("the Hello reaches the PC", || pc.hellos.load(Ordering::SeqCst) == 1).await;
    // The phone sleeps with the `Welcome` on its way; no new call tells the link.
    phone.ahead.store(Duration::from_secs(60).as_millis() as u64, Ordering::SeqCst);
    pc.hold_welcome.send_replace(false);
    let out = tokio::time::timeout(WAIT, call).await.expect("the call hung").expect("join");
    assert_eq!(out.expect("the call failed")["status"], "complete", "{}", phone.journal.snapshot_json(0));
    assert_eq!(pc.session_dials(), 2, "the call went over a connection dialed after the sleep");
}

#[tokio::test]
async fn a_shutdown_mid_dial_closes_the_endpoint_the_dial_built() {
    let (remote, _socket) = silent_pc();
    let built: Arc<Mutex<Vec<Endpoint>>> = Arc::default();
    let record = built.clone();
    let phone = phone(remote, move |t| {
        t.rebuild = Box::new(move || {
            let record = record.clone();
            Box::pin(async move {
                let endpoint = Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string())?;
                record.lock().unwrap().push(endpoint.clone());
                Ok(endpoint)
            })
        });
    })
    .await;
    let call = phone.call(json!({"n": 1}));
    eventually("the dial builds its endpoint", || !built.lock().unwrap().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    tokio::time::timeout(WAIT, phone.tunnel.close_session()).await.expect("shutdown hung");
    let endpoint = built.lock().unwrap()[0].clone();
    // The drain of the unanswered connect may still run after the shutdown returns.
    eventually("the endpoint the dial built is closed", || endpoint.is_closed()).await;
    call.abort();
}

#[tokio::test]
async fn a_new_call_gets_its_own_dial_attempts() {
    let (remote, _socket) = silent_pc();
    let phone = phone_dialing_nobody(remote).await;

    let first = phone.call(json!({"n": 1}));
    eventually("the first dial fails", || dial_fails(&phone) == 1).await;
    first.abort();
    let _ = first.await;
    let second = tokio::time::timeout(WAIT, phone.call(json!({"n": 2}))).await.expect("the call hung").expect("join");
    assert!(matches!(second, Err(RpcFailure::Offline(_))), "{second:?}");
    assert_eq!(dial_fails(&phone), 3, "the second call waited through two dials of its own");
}

/// A PC that takes the `/1` connection and never says `Welcome`; counts the
/// connections whose `Hello` reached it.
async fn mute_pc() -> (EndpointAddr, Arc<AtomicUsize>) {
    let endpoint = Endpoint::builder(presets::Minimal).alpns(vec![::link_session::ALPN.to_vec()]).bind().await.expect("server bind");
    let addr = endpoint.addr();
    let hellos = Arc::new(AtomicUsize::new(0));
    let counter = hellos.clone();
    tokio::spawn(async move {
        while let Some(incoming) = endpoint.accept().await {
            let counter = counter.clone();
            tokio::spawn(async move {
                let Ok(conn) = incoming.await else { return };
                let Ok(_control) = conn.accept_bi().await else { return };
                counter.fetch_add(1, Ordering::SeqCst);
                conn.closed().await;
            });
        }
    });
    (addr, hellos)
}

#[tokio::test]
async fn a_slept_handshake_the_phone_drops_is_not_a_failed_dial() {
    let (remote, hellos) = mute_pc().await;
    let phone = phone(remote, |_| {}).await;
    let first = phone.call(json!({"n": 1}));
    eventually("the Hello reaches the PC", || hellos.load(Ordering::SeqCst) == 1).await;
    phone.ahead.store(Duration::from_secs(60).as_millis() as u64, Ordering::SeqCst);
    let second = phone.call(json!({"n": 2}));
    eventually("the phone dials again", || hellos.load(Ordering::SeqCst) == 2).await;
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"resume\",\"d\":\"conn=s1 alpn=1 secs=60"), "{json}");
    assert!(!json.contains("dial_fail"), "dropping our own slept link is not a failed dial: {json}");
    first.abort();
    second.abort();
}

#[tokio::test]
async fn a_call_after_a_sleep_never_rides_the_connection_that_slept() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    // The phone slept: only the wall clock shows it and the link still looks
    // open, but the PC has given the empty session up.
    pc.expire_sessions();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(pc.session_conn(0).close_reason().is_none(), "the link was not told");
    phone.ahead.store(Duration::from_secs(60).as_millis() as u64, Ordering::SeqCst);
    phone.call_ok().await;
    assert_eq!(pc.session_dials(), 2, "the call waited for a connection dialed after the sleep");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"resume\",\"d\":\"conn=s1 alpn=1 secs=60"), "{json}");
    assert!(!json.contains("resume_refused"), "with no stream to resume a new session is started: {json}");
}
