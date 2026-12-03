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
use crate::path_strikes::PathStrikes;
use crate::quiet_watch::{read_traffic, StreamGauge, Traffic, QUIET_DEAD, QUIET_DEAD_TICKS};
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
    /// While false the answer of `/held` and the second half of `/big` wait.
    gate: watch::Sender<bool>,
    /// Bytes of the `/huge` and WebSocket answers the socket has taken.
    written: AtomicUsize,
    /// How far the WebSocket routes may go: segment `k` of `/ws` waits for `k`.
    steps: watch::Sender<usize>,
    /// Every byte the page sent up a WebSocket after its upgrade request.
    ws_up: Mutex<Vec<u8>>,
    /// The PC end closed the `/ws-flood` socket under the writer.
    ws_cut: AtomicBool,
}

/// One burst of `/ws`; three of them are the whole of it.
const WS_SEG: usize = 256 * 1024;
/// What `/ws-small` sends: under the small ring of the overflow test.
const WS_SMALL: usize = 32 * 1024;
/// What the page sends up during one gap.
const WS_UP: usize = 64 * 1024;
const SWITCHING: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n";

/// The upgraded half of the fake server. The session never parses frames, so the
/// bytes after the `101` stand for them.
async fn upgraded(sock: TcpStream, path: &str, early: &[u8], http: Arc<Http>) {
    let (mut rd, mut wr) = sock.into_split();
    http.ws_up.lock().unwrap().extend_from_slice(early);
    let reading = http.clone();
    tokio::spawn(async move {
        let mut chunk = vec![0u8; 16 * 1024];
        while let Ok(n) = rd.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            reading.ws_up.lock().unwrap().extend_from_slice(&chunk[..n]);
        }
    });
    if wr.write_all(SWITCHING).await.is_err() {
        return;
    }
    let mut steps = http.steps.subscribe();
    match path {
        "/ws" => {
            for (k, part) in pattern(3 * WS_SEG).chunks(WS_SEG).enumerate() {
                let _ = steps.wait_for(|step| *step >= k).await;
                if wr.write_all(part).await.is_err() {
                    return;
                }
                http.written.fetch_add(part.len(), Ordering::SeqCst);
            }
        }
        "/ws-flood" => {
            let _ = steps.wait_for(|step| *step >= 1).await;
            for part in pattern(HUGE).chunks(64 * 1024) {
                if wr.write_all(part).await.is_err() {
                    http.ws_cut.store(true, Ordering::SeqCst);
                    return;
                }
            }
        }
        _ => {
            let _ = steps.wait_for(|step| *step >= 1).await;
            let _ = wr.write_all(&pattern(WS_SMALL)).await;
        }
    }
    // A WebSocket stays open until a side closes it.
    std::future::pending::<()>().await;
    drop(wr);
}

/// The size of the `/big` answer.
const BIG: usize = 2 * 1024 * 1024;
/// The size of the `/huge` answer: far more than every buffer on the way to the page.
const HUGE: usize = 32 * 1024 * 1024;

/// Bytes whose position shows: a lost, doubled or moved stretch changes them.
fn pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

async fn fake_http() -> (u16, Arc<Http>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let http = Arc::new(Http { accepted: AtomicUsize::new(0), read: AtomicUsize::new(0), bodies: Mutex::new(Vec::new()), paused: watch::channel(false).0, gate: watch::channel(true).0, written: AtomicUsize::new(0), steps: watch::channel(0).0, ws_up: Mutex::new(Vec::new()), ws_cut: AtomicBool::new(false) });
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
                if head.contains("Upgrade: websocket") {
                    let path = head.split(' ').nth(1).unwrap_or_default().to_string();
                    return upgraded(sock, &path, &got[at + 4..], http).await;
                }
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
    let path = String::from_utf8_lossy(&got[..start]).split(' ').nth(1).unwrap_or_default().to_string();
    let gate = async { drop(http.gate.subscribe().wait_for(|open| *open).await) };
    match path.as_str() {
        "/big" => {
            let body = pattern(BIG);
            let _ = sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {BIG}\r\n\r\n").as_bytes()).await;
            let _ = sock.write_all(&body[..BIG / 2]).await;
            gate.await;
            let _ = sock.write_all(&body[BIG / 2..]).await;
        }
        "/huge" => {
            let _ = sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {HUGE}\r\n\r\n").as_bytes()).await;
            for part in pattern(HUGE).chunks(64 * 1024) {
                if sock.write_all(part).await.is_err() {
                    return;
                }
                http.written.fetch_add(part.len(), Ordering::SeqCst);
            }
        }
        "/held" => {
            gate.await;
            let _ = sock.write_all(REPLY.as_bytes()).await;
        }
        _ => {
            let _ = sock.write_all(REPLY.as_bytes()).await;
        }
    }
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
    start_host_with(port, seed, ServerConfig::default())
}

fn start_host_with(port: u16, seed: u64, config: ServerConfig) -> Host {
    let (carriers, mut rx) = mpsc::unbounded_channel::<IrohCarrier>();
    let wake = Arc::new(Notify::new());
    let mut server = Server::new(config, Splice { port, wake: wake.clone() }, SeededEntropy(seed));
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
    /// `/0` connections accepted.
    plain: AtomicUsize,
}

impl Pc {
    async fn start(alpns: &[&[u8]]) -> Arc<Pc> {
        let endpoint = Endpoint::builder(presets::Minimal).alpns(alpns.iter().map(|a| a.to_vec()).collect()).bind().await.expect("server bind");
        let (http_port, http) = fake_http().await;
        let pc = Arc::new(Pc { addr: endpoint.addr(), http, http_port, disabled: AtomicBool::new(false), host: Mutex::new(start_host(http_port, 1)), sessions: Mutex::new(Vec::new()), hellos: AtomicUsize::new(0), hold_welcome: watch::channel(false).0, retired: Mutex::new(Vec::new()), plain: AtomicUsize::new(0) });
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
        self.plain.fetch_add(1, Ordering::SeqCst);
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
        t.strikes = Arc::default();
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

/// The head of a page request with a body of `length` bytes.
fn request_head(method: &str, path: &str, length: usize) -> Vec<u8> {
    format!("{method} {path} HTTP/1.1\r\nHost: x\r\nContent-Length: {length}\r\n\r\n").into_bytes()
}

/// A WebView socket on the tunnel's page port with `bytes` written to it.
async fn page(phone: &Phone, bytes: &[u8]) -> TcpStream {
    let mut sock = TcpStream::connect(("127.0.0.1", phone.port)).await.expect("connect");
    sock.write_all(bytes).await.expect("send");
    sock
}

/// Everything the page socket reads until the tunnel closes it.
async fn rest(sock: &mut TcpStream) -> Vec<u8> {
    let mut out = Vec::new();
    // A socket the tunnel gave up on may end with a reset instead of a close.
    let _ = tokio::time::timeout(Duration::from_secs(60), sock.read_to_end(&mut out)).await.expect("the socket stayed open");
    out
}

fn body_of(reply: &[u8]) -> &[u8] {
    let at = reply.windows(4).position(|w| w == b"\r\n\r\n").unwrap_or_else(|| panic!("no head in {} bytes", reply.len()));
    &reply[at + 4..]
}

#[tokio::test]
async fn post_body_half_sent_survives_redial_exactly_once() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let body = pattern(512 * 1024);
    // Not marked `X-Link-Replay`: nothing but the session may send any of it again.
    let mut sock = page(&phone, &request_head("POST", "/api/rpc", body.len())).await;
    sock.write_all(&body[..body.len() / 2]).await.expect("first half");
    eventually("the first half reaches the PC", || pc.http.read.load(Ordering::SeqCst) >= body.len() / 2).await;

    pc.drop_session_links();
    eventually("the phone redials", || pc.session_dials() == 2).await;
    sock.write_all(&body[body.len() / 2..]).await.expect("second half");

    let reply = rest(&mut sock).await;
    assert!(reply.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1, "the PC saw one request");
    assert!(pc.http.bodies.lock().unwrap()[0] == body, "the body arrived once and unchanged");
    assert_eq!(pc.plain.load(Ordering::SeqCst), 0, "a PC that serves /1 gets that one connection");
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=1 resumes_refused=0 ") && line.contains(" streams_reset=0 "), "{line}");
}

#[tokio::test]
async fn response_body_resumes_midway() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    pc.http.gate.send_replace(false);
    let mut sock = page(&phone, &request_head("GET", "/big", 0)).await;
    let mut reply = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    while reply.len() < BIG / 2 {
        let n = tokio::time::timeout(WAIT, sock.read(&mut chunk)).await.expect("no first half").expect("read");
        assert!(n > 0, "closed early at {}", reply.len());
        reply.extend_from_slice(&chunk[..n]);
    }

    pc.drop_session_links();
    eventually("the phone redials", || pc.session_dials() == 2).await;
    pc.http.gate.send_replace(true);

    reply.extend(rest(&mut sock).await);
    assert!(body_of(&reply) == pattern(BIG), "{} bytes: {}", body_of(&reply).len(), phone.journal.snapshot_json(0));
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1, "the answer went on, it was not asked for again");
}

#[tokio::test]
async fn slow_webview_read_backpressures_daemon_req_stream() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let mut sock = page(&phone, &request_head("GET", "/huge", 0)).await;
    eventually("the answer starts over the session", || pc.session_dials() == 1 && pc.http.written.load(Ordering::SeqCst) > 0).await;
    // The page reads nothing: the PC's writer has to come to a stop.
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let before = pc.http.written.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(700)).await;
        if pc.http.written.load(Ordering::SeqCst) == before {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "the writer never stopped");
    }
    let stalled = pc.http.written.load(Ordering::SeqCst);
    assert!(stalled < HUGE * 3 / 4, "{stalled} of {HUGE} left the PC with nobody reading");
    // A full ring while detached waits too: it never resets a request.
    pc.drop_session_links();
    eventually("the phone redials", || pc.session_dials() == 2).await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let reply = rest(&mut sock).await;
    assert!(body_of(&reply) == pattern(HUGE), "{} bytes: {}", body_of(&reply).len(), phone.journal.snapshot_json(0));
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=1 ") && line.contains(" streams_reset=0 "), "{line}");
}

#[tokio::test]
async fn refused_resume_falls_back_to_get_replay() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    pc.http.gate.send_replace(false);
    let mut get = page(&phone, &request_head("GET", "/held", 0)).await;
    let mut write = page(&phone, &request_head("POST", "/held", 0)).await;
    eventually("both reach the PC", || pc.http.accepted.load(Ordering::SeqCst) == 2).await;

    pc.forget_sessions();
    eventually("the read is asked again on a new session", || pc.http.accepted.load(Ordering::SeqCst) == 3).await;
    assert!(rest(&mut write).await.is_empty(), "an unmarked write fails instead of running twice");
    pc.http.gate.send_replace(true);

    let reply = rest(&mut get).await;
    assert!(reply.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 3);
    assert_eq!(pc.plain.load(Ordering::SeqCst), 0, "the replay rides the new session");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("\"k\":\"replay\",\"d\":\"conn=s1 alpn=1 n=1 "), "{json}");
    let line = phone.session_line();
    assert!(line.contains(" resumes_refused=1 ") && line.contains(" replay_n=1 "), "{line}");
}

#[tokio::test]
async fn largest_upload_chunk_fits_up_ring() {
    // The daemon's cap on one chunk (`attachment_upload.rs`), above the page's own.
    const CHUNK: usize = 192 * 1024;
    let head = request_head("PUT", "/api/sessions/s/attachments/u?offset=0", CHUNK);
    assert!(head.len() + CHUNK < ::link_session::STREAM_RING_CAP);
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let mut sock = page(&phone, &head).await;
    eventually("the head reaches the PC over the session", || pc.session_dials() == 1 && pc.http.accepted.load(Ordering::SeqCst) == 1).await;
    // The link goes and the PC does not answer the redial yet: only the ring can take the chunk.
    pc.hold_welcome.send_replace(true);
    pc.drop_session_links();
    eventually("the redial reaches the PC", || pc.hellos.load(Ordering::SeqCst) == 2).await;
    let body = pattern(CHUNK);
    sock.write_all(&body).await.expect("the chunk");
    tokio::time::sleep(Duration::from_millis(700)).await;
    pc.hold_welcome.send_replace(false);

    let reply = rest(&mut sock).await;
    assert!(reply.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    assert!(pc.http.bodies.lock().unwrap()[0] == body, "the chunk arrived whole");
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1);
    let line = phone.session_line();
    assert!(field(&line, "ring_hi_kb") >= (CHUNK / 1024) as u64, "{line}");
}

#[tokio::test]
async fn a_probe_and_a_page_request_share_the_one_session_connection() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let state = crate::iroh_tunnel::IrohTunnelState::default();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let running = crate::iroh_tunnel::RunningTunnel::spawn(listener, port, phone.tunnel.clone());
    let remote = phone.tunnel.remote.id;
    state.0.lock().await.insert(remote, running);
    assert!(phone.tunnel.link_state_json().contains("\"up\":false"), "no dial yet");

    crate::iroh_tunnel::probe_in(&state, &remote.to_string()).await.expect("reachable");
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 0, "a probe opens no socket on the PC");
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    assert_eq!((pc.session_dials(), pc.plain.load(Ordering::SeqCst)), (1, 0));
    assert!(phone.tunnel.link_state_json().contains("\"up\":true"), "{}", phone.tunnel.link_state_json());

    // The strip's question while the session is detached, and after it is back.
    pc.hold_welcome.send_replace(true);
    let mut held = page(&phone, &request_head("GET", "/api/x", 0)).await;
    pc.drop_session_links();
    eventually("the page reads the link as down", || phone.tunnel.link_state_json().contains("\"up\":false")).await;
    pc.hold_welcome.send_replace(false);
    assert!(rest(&mut held).await.ends_with(b"{\"status\":\"complete\"}"));
    assert!(phone.tunnel.link_state_json().contains("\"up\":true"), "{}", phone.tunnel.link_state_json());
}

/// What the strip reads to tell a session that is briefly away from a PC with no
/// session at all: `session` and how long it has been detached.
#[tokio::test]
async fn link_state_json_has_session_fields() {
    fn state(phone: &Phone) -> (String, u64) {
        let json: serde_json::Value = serde_json::from_str(&phone.tunnel.link_state_json()).expect("json");
        (json["session"].as_str().expect("session").to_string(), json["detached_ms"].as_u64().expect("detached_ms"))
    }

    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    assert_eq!(state(&phone), ("none".to_string(), 0), "no dial yet");
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    assert_eq!(state(&phone), ("attached".to_string(), 0));

    pc.hold_welcome.send_replace(true);
    let mut held = page(&phone, &request_head("GET", "/api/x", 0)).await;
    pc.drop_session_links();
    eventually("the session reads as detached", || state(&phone).0 == "detached").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, first) = state(&phone);
    assert!(first >= 300, "{first}");
    // Redials that fail or wait do not restart the count.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(state(&phone).1 >= first + 300, "{}", phone.tunnel.link_state_json());

    pc.hold_welcome.send_replace(false);
    assert!(rest(&mut held).await.ends_with(b"{\"status\":\"complete\"}"));
    assert_eq!(state(&phone), ("attached".to_string(), 0));
    phone.tunnel.close_session().await;
    assert_eq!(state(&phone), ("none".to_string(), 0), "a closed link has no session");
}

/// One waiting call giving up on the session says nothing about the streams
/// still parked on it, and the redials it sat through do not restart the count.
#[tokio::test]
async fn a_call_that_falls_back_to_zero_leaves_a_parked_session_detached() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |t| t.attempt_timeouts = (Duration::from_secs(1), Duration::from_secs(1))).await;
    pc.http.gate.send_replace(false);
    let parked = page(&phone, &request_head("GET", "/held", 0)).await;
    eventually("the request reaches the PC", || pc.http.accepted.load(Ordering::SeqCst) == 1).await;
    pc.hold_welcome.send_replace(true);
    pc.drop_session_links();
    // Asked once the drop is noticed, or the call gets a stream on the dead link.
    eventually("the session reads as detached", || phone.tunnel.link_state_json().contains("\"session\":\"detached\"")).await;
    let _call = phone.call(json!({"n": 1}));
    let deadline = tokio::time::Instant::now() + WAIT;
    while pc.plain.load(Ordering::SeqCst) != 1 {
        assert!(tokio::time::Instant::now() < deadline, "the new call never fell back to /0: {}", phone.journal.snapshot_json(0));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let json: serde_json::Value = serde_json::from_str(&phone.tunnel.link_state_json()).expect("json");
    assert_eq!(json["session"], "detached", "{json}");
    // Two welcome waits went by before the call gave up.
    assert!(json["detached_ms"].as_u64().expect("detached_ms") >= 1_500, "{json}");
    // The kept detach ends with the last parked stream, not at the idle close.
    drop(parked);
    eventually("nothing reads as detached", || phone.tunnel.link_state_json().contains("\"session\":\"none\"")).await;
}

/// A PC without `/1` has no session to be detached from.
#[tokio::test]
async fn a_pc_served_over_zero_reads_as_no_session() {
    let pc = Pc::both().await;
    pc.disabled.store(true, Ordering::SeqCst);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    let state = phone.tunnel.link_state_json();
    assert!(state.contains("\"up\":true") && state.contains("\"session\":\"none\",\"detached_ms\":0"), "{state}");
}

#[tokio::test]
async fn a_page_that_closes_while_the_session_is_away_does_not_get_its_write_finished() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let body = pattern(64 * 1024);
    let mut sock = page(&phone, &request_head("POST", "/api/rpc", body.len() * 2)).await;
    sock.write_all(&body).await.expect("first half");
    eventually("the first half reaches the PC", || pc.http.read.load(Ordering::SeqCst) >= body.len()).await;
    pc.hold_welcome.send_replace(true);
    pc.drop_session_links();
    eventually("the redial reaches the PC", || pc.hellos.load(Ordering::SeqCst) == 2).await;
    // The rest of the body is written, then the page gives up on the request.
    sock.write_all(&body).await.expect("second half");
    drop(sock);
    tokio::time::sleep(crate::forward::HALF_CLOSE_GRACE + Duration::from_millis(800)).await;
    pc.hold_welcome.send_replace(false);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(pc.http.bodies.lock().unwrap().is_empty(), "a request nobody waits for was completed");
}

#[tokio::test]
async fn a_response_cut_by_a_refused_resume_ends_the_page_socket_and_is_not_asked_again() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    pc.http.gate.send_replace(false);
    let mut sock = page(&phone, &request_head("GET", "/big", 0)).await;
    let mut start = vec![0u8; 64 * 1024];
    tokio::time::timeout(WAIT, sock.read_exact(&mut start)).await.expect("no start").expect("read");

    pc.forget_sessions();
    let reply = rest(&mut sock).await;
    assert!(start.len() + reply.len() < BIG, "a cut answer stays short");
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_read_whose_session_is_switched_off_mid_request_is_replayed_over_zero() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    pc.http.gate.send_replace(false);
    let mut sock = page(&phone, &request_head("GET", "/held", 0)).await;
    eventually("the request reaches the PC", || pc.http.accepted.load(Ordering::SeqCst) == 1).await;

    pc.disabled.store(true, Ordering::SeqCst);
    pc.drop_session_links();
    eventually("it is asked again over /0", || pc.plain.load(Ordering::SeqCst) == 1 && pc.http.accepted.load(Ordering::SeqCst) == 2).await;
    pc.http.gate.send_replace(true);
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
}

#[tokio::test]
async fn a_pc_that_starts_serving_the_session_is_left_with_that_one_connection() {
    let pc = Pc::both().await;
    pc.disabled.store(true, Ordering::SeqCst);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    assert!(phone.tunnel.has_live_plain());

    pc.disabled.store(false, Ordering::SeqCst);
    phone.ahead.store(Duration::from_secs(10 * 60 + 1).as_millis() as u64, Ordering::SeqCst);
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    assert!(!phone.tunnel.has_live_plain(), "{}", phone.journal.snapshot_json(0));
}

#[tokio::test]
async fn a_closed_leftover_zero_connection_never_marks_a_served_page_down() {
    let pc = Pc::both().await;
    pc.disabled.store(true, Ordering::SeqCst);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    pc.disabled.store(false, Ordering::SeqCst);
    phone.ahead.store(Duration::from_secs(10 * 60 + 1).as_millis() as u64, Ordering::SeqCst);
    // A socket still on `/0` while the session attaches, so that connection stays.
    let riding = StreamGauge::new(&phone.tunnel.open_streams);
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    assert!(phone.tunnel.has_live_plain());

    phone.tunnel.conn.lock().await.conn.as_ref().expect("cached").close(VarInt::from_u32(0), b"gone");
    let state = phone.tunnel.link_state_json();
    assert!(state.contains("\"up\":true"), "{state}");
    drop(riding);
    eventually("the closed one is retired", || phone.tunnel.conn.try_lock().is_ok_and(|slot| slot.conn.is_none())).await;
}

#[tokio::test]
async fn a_lost_zero_connection_stops_counting_detached_time_once_the_session_serves() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.tunnel.mark_link_down();
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    let later = crate::iroh_tunnel::ms_of(SystemTime::now()) + 10 * MIN_WINDOW_MS;
    if let Some(line) = phone.tunnel.score.take_line(later, MIN_WINDOW_MS) {
        assert!(field(&line, "detached_ms") < MIN_WINDOW_MS, "{line}");
    }
}

#[tokio::test]
async fn a_fallback_to_a_zero_connection_still_open_reads_as_up() {
    let pc = Pc::both().await;
    pc.disabled.store(true, Ordering::SeqCst);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    pc.disabled.store(false, Ordering::SeqCst);
    phone.ahead.store(Duration::from_secs(10 * 60 + 1).as_millis() as u64, Ordering::SeqCst);
    // The jump expires the refusal memo; it is not a sleep that would drop `/0`.
    phone.tunnel.last_alive.store(phone.tunnel.wall_secs(), Ordering::SeqCst);
    // A socket still on `/0` keeps that connection beside the session.
    let _riding = StreamGauge::new(&phone.tunnel.open_streams);
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));

    let full = start_host_with(pc.http_port, 3, ServerConfig { max_sessions: 0, ..ServerConfig::default() });
    *pc.host.lock().unwrap() = full;
    pc.drop_session_links();
    eventually("the page reads the lost session", || phone.tunnel.link_state_json().contains("\"up\":false")).await;
    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    assert_eq!(pc.plain.load(Ordering::SeqCst), 1, "the connection still open carried it");
    let state = phone.tunnel.link_state_json();
    assert!(state.contains("\"up\":true"), "{state}");
}

#[tokio::test]
async fn a_zero_connection_a_socket_is_asking_for_is_not_retired() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    drop(phone.tunnel.open_stream().await.expect("a /0 stream"));
    // As `open_carrier` holds it while the stream is being opened.
    let asking = StreamGauge::new(&phone.tunnel.plain_claims);
    phone.tunnel.retire_plain();
    assert!(phone.tunnel.has_live_plain());
    drop(asking);
    phone.tunnel.retire_plain();
    assert!(!phone.tunnel.has_live_plain());
}

#[tokio::test]
async fn a_pc_that_refuses_a_new_session_is_served_over_zero() {
    let pc = Pc::both().await;
    let full = start_host_with(pc.http_port, 3, ServerConfig { max_sessions: 0, ..ServerConfig::default() });
    *pc.host.lock().unwrap() = full;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    phone.call_ok().await;
    assert_eq!(pc.plain.load(Ordering::SeqCst), 1);
    let json = phone.journal.snapshot_json(0);
    assert!(!json.contains("no_session"), "a full PC still serves /1: {json}");
}

#[tokio::test]
async fn a_pc_that_never_welcomes_is_served_over_zero() {
    let pc = Pc::both().await;
    pc.hold_welcome.send_replace(true);
    let phone = phone(pc.addr.clone(), |t| t.attempt_timeouts = (Duration::from_secs(1), Duration::from_secs(1))).await;
    phone.call_ok().await;
    assert_eq!(pc.plain.load(Ordering::SeqCst), 1);
}

/// Counts the endpoints the tunnel binds, `(plain, relay_only)`. Both bind the
/// same offline endpoint: the test is about which one was asked for.
fn counted_binds(t: &mut Tunnel) -> (Arc<AtomicUsize>, Arc<AtomicUsize>) {
    fn counting(counter: Arc<AtomicUsize>) -> crate::iroh_tunnel::Rebuild {
        Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string()) })
        })
    }
    let (plain, relay_only) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    t.rebuild = counting(plain.clone());
    t.relay_only_rebuild = Some(counting(relay_only.clone()));
    (plain, relay_only)
}

fn counts(binds: &(Arc<AtomicUsize>, Arc<AtomicUsize>)) -> (usize, usize) {
    (binds.0.load(Ordering::SeqCst), binds.1.load(Ordering::SeqCst))
}

/// A direct path that acknowledges nothing costs a relay-only rebind and a
/// resume: the request on it is answered, on the session it started on.
#[tokio::test]
async fn deaf_direct_resumes_session_on_relay() {
    let pc = Pc::both().await;
    let deaf = Arc::new(AtomicBool::new(false));
    let (heard, ticks) = (deaf.clone(), Arc::new(AtomicU64::new(0)));
    let mut binds = None;
    let phone = phone(pc.addr.clone(), |t| {
        binds = Some(counted_binds(t));
        t.session_traffic = Arc::new(move |conn| {
            if !heard.load(Ordering::SeqCst) {
                return read_traffic(conn);
            }
            let n = ticks.fetch_add(1, Ordering::SeqCst);
            Traffic { rx: 1000 + n, sent: 1000 + n, acked: 1 }
        });
    })
    .await;
    let binds = binds.expect("edited");
    pc.http.gate.send_replace(false);
    let mut sock = page(&phone, &request_head("GET", "/held", 0)).await;
    eventually("the request reaches the PC", || pc.http.accepted.load(Ordering::SeqCst) == 1).await;
    assert_eq!(counts(&binds), (1, 0));

    deaf.store(true, Ordering::SeqCst);
    eventually("the watch gives up on the path", || pc.session_dials() == 2).await;
    deaf.store(false, Ordering::SeqCst);
    eventually("the session is back", || phone.tunnel.link_state_json().contains("\"session\":\"attached\"")).await;
    pc.http.gate.send_replace(true);

    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    assert_eq!(counts(&binds), (1, 1), "the redial bound relay-only");
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1, "nothing was asked twice");
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("after=uplink_dead strike=1"), "{json}");
    assert!(json.contains("resumed=true") && json.contains("relay_only=true"), "{json}");
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=1 resumes_refused=0 ") && line.contains(" streams_reset=0 ") && line.contains(" direct_strikes=1 "), "{line}");
    assert_eq!(phone.tunnel.strikes.unreached(&phone.tunnel.remote.id, (phone.tunnel.clock)()), None, "the relay redial got through, so the strike stands");
}

/// A network drop under a direct path is not a deaf path: the relay redial
/// reaches nothing either, so the strike goes and the session resumes direct.
#[tokio::test]
async fn a_session_redial_that_reaches_nothing_takes_the_strike_back() {
    let pc = Pc::both().await;
    let deaf = Arc::new(AtomicBool::new(false));
    let (heard, ticks) = (deaf.clone(), Arc::new(AtomicU64::new(0)));
    let phone = phone(pc.addr.clone(), |t| {
        t.attempt_timeouts = (Duration::from_secs(1), Duration::from_secs(5));
        t.relay_only_rebuild = Some(offline_relay_only_rebuild());
        t.session_traffic = Arc::new(move |conn| {
            if !heard.load(Ordering::SeqCst) {
                return read_traffic(conn);
            }
            let n = ticks.fetch_add(1, Ordering::SeqCst);
            Traffic { rx: 1000 + n, sent: 1000 + n, acked: 1 }
        });
    })
    .await;
    pc.http.gate.send_replace(false);
    let mut sock = page(&phone, &request_head("GET", "/held", 0)).await;
    eventually("the request reaches the PC", || pc.http.accepted.load(Ordering::SeqCst) == 1).await;

    deaf.store(true, Ordering::SeqCst);
    eventually("the watch strikes the path", || phone.journal.snapshot_json(0).contains("after=uplink_dead strike=1")).await;
    deaf.store(false, Ordering::SeqCst);
    eventually("the session is back", || pc.session_dials() == 2 && phone.tunnel.link_state_json().contains("\"session\":\"attached\"")).await;
    pc.http.gate.send_replace(true);

    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    assert_eq!(phone.tunnel.strikes.count(&phone.tunnel.remote.id), 0);
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("withdrawn strikes=0 why=redial reached nothing"), "{json}");
    assert!(json.contains("resumed=true") && json.contains("relay_only=false"), "{json}");
}

/// A relay-only endpoint that cannot even be bound never asked for the PC, so
/// it says nothing about the network: the strike stands.
#[tokio::test]
async fn a_failed_bind_takes_no_strike_back() {
    let pc = Pc::both().await;
    let deaf = Arc::new(AtomicBool::new(false));
    let (heard, ticks) = (deaf.clone(), Arc::new(AtomicU64::new(0)));
    let phone = phone(pc.addr.clone(), |t| {
        t.relay_only_rebuild = Some(Box::new(|| Box::pin(async { Err("no socket".to_string()) })));
        t.session_traffic = Arc::new(move |conn| {
            if !heard.load(Ordering::SeqCst) {
                return read_traffic(conn);
            }
            let n = ticks.fetch_add(1, Ordering::SeqCst);
            Traffic { rx: 1000 + n, sent: 1000 + n, acked: 1 }
        });
    })
    .await;
    pc.http.gate.send_replace(false);
    let _sock = page(&phone, &request_head("GET", "/held", 0)).await;
    eventually("the request reaches the PC", || pc.http.accepted.load(Ordering::SeqCst) == 1).await;

    deaf.store(true, Ordering::SeqCst);
    eventually("the redial fails to bind twice", || phone.journal.snapshot_json(0).contains("attempt=2 bind no socket")).await;
    let json = phone.journal.snapshot_json(0);
    assert!(!json.contains("withdrawn"), "{json}");
    assert_eq!(phone.tunnel.strikes.count(&phone.tunnel.remote.id), 1);
}

/// On probation the session's own watch gives a direct path 6s, and losing it
/// climbs the ladder.
#[tokio::test]
async fn a_failed_probation_on_the_session_climbs_a_rung() {
    let pc = Pc::both().await;
    let deaf = Arc::new(AtomicBool::new(false));
    let (heard, ticks) = (deaf.clone(), Arc::new(AtomicU64::new(0)));
    let phone = phone(pc.addr.clone(), |t| {
        let long = Duration::from_secs(600);
        t.strikes = Arc::new(PathStrikes::with_ladder([Duration::from_millis(1), long, long, long]));
        t.session_traffic = Arc::new(move |conn| {
            if !heard.load(Ordering::SeqCst) {
                return read_traffic(conn);
            }
            let n = ticks.fetch_add(1, Ordering::SeqCst);
            Traffic { rx: 1000 + n, sent: 1000 + n, acked: 1 }
        });
    })
    .await;
    phone.tunnel.strikes.strike(&phone.tunnel.remote.id, (phone.tunnel.clock)()).expect("a rung");
    tokio::time::sleep(Duration::from_millis(5)).await;
    pc.http.gate.send_replace(false);
    let mut sock = page(&phone, &request_head("GET", "/held", 0)).await;
    eventually("the request reaches the PC", || pc.http.accepted.load(Ordering::SeqCst) == 1).await;

    deaf.store(true, Ordering::SeqCst);
    eventually("the watch gives up on the path", || pc.session_dials() == 2).await;
    deaf.store(false, Ordering::SeqCst);
    pc.http.gate.send_replace(true);

    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains("conn=s1 alpn=1 secs=6 "), "{json}");
    assert!(json.contains("after=uplink_dead strike=2 probation=failed"), "{json}");
}

/// The probe puts no stream on the session, so it never takes the direct path
/// while the PC's ladder holds a strike; the first dial with a stream does, once
/// the quarantine is over.
#[tokio::test]
async fn idle_session_does_not_retry_direct_in_quarantine() {
    let pc = Pc::both().await;
    let mut binds = None;
    let phone = phone(pc.addr.clone(), |t| {
        binds = Some(counted_binds(t));
        t.session_idle = Duration::from_millis(400);
    })
    .await;
    let binds = binds.expect("edited");
    let remote = phone.tunnel.remote.id;
    phone.tunnel.strikes.strike(&remote, (phone.tunnel.clock)()).expect("a rung");
    let closed = |n: usize| {
        let pc = pc.clone();
        move || pc.session_conn(n).close_reason().is_some()
    };

    assert!(phone.tunnel.session_up().await.expect("probe"));
    assert_eq!(counts(&binds), (0, 1), "relay-only while the quarantine runs");
    eventually("the idle link closes", closed(0)).await;

    // The 10 minutes are over and a probation is owed; the probe leaves it owed.
    phone.ahead.store(Duration::from_secs(10 * 60 + 1).as_millis() as u64, Ordering::SeqCst);
    assert!(phone.tunnel.session_up().await.expect("probe"));
    assert_eq!(counts(&binds), (0, 2), "still relay-only with nobody to serve");
    eventually("the idle link closes", closed(1)).await;

    let mut sock = page(&phone, &request_head("GET", "/api/x", 0)).await;
    assert!(rest(&mut sock).await.ends_with(b"{\"status\":\"complete\"}"));
    assert_eq!(counts(&binds), (1, 2), "a dial with a stream may go direct");
    assert_eq!(phone.tunnel.strikes.count(&remote), 1, "nothing passed yet");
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

fn ws_upgrade(path: &str) -> Vec<u8> {
    format!("GET {path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n").into_bytes()
}

async fn read_n(sock: &mut TcpStream, n: usize) -> Vec<u8> {
    let mut out = vec![0u8; n];
    tokio::time::timeout(WAIT, sock.read_exact(&mut out)).await.expect("the socket went quiet").expect("the socket closed early");
    out
}

async fn switched(sock: &mut TcpStream) {
    assert_eq!(read_n(sock, SWITCHING.len()).await, SWITCHING);
}

#[tokio::test]
async fn websocket_frames_cross_redial_without_loss() {
    let pc = Pc::both().await;
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let up = pattern(2 * WS_UP);
    let mut sock = page(&phone, &ws_upgrade("/ws")).await;
    switched(&mut sock).await;
    let mut got = read_n(&mut sock, WS_SEG).await;

    for flip in 1..=2 {
        pc.hold_welcome.send_replace(true);
        pc.drop_session_links();
        eventually("the phone redials", || pc.hellos.load(Ordering::SeqCst) == flip + 1).await;
        // Both ends write while the link is gone.
        pc.http.steps.send_replace(flip);
        sock.write_all(&up[(flip - 1) * WS_UP..flip * WS_UP]).await.expect("the page writes into the gap");
        eventually("the PC writes into the gap", || pc.http.written.load(Ordering::SeqCst) >= (flip + 1) * WS_SEG).await;
        pc.hold_welcome.send_replace(false);
        got.extend(read_n(&mut sock, WS_SEG).await);
    }

    assert!(got == pattern(3 * WS_SEG), "a byte was lost, doubled or moved on the way down");
    eventually("every byte of the page reaches the PC", || pc.http.ws_up.lock().unwrap().len() >= up.len()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(*pc.http.ws_up.lock().unwrap() == up, "a byte was lost, doubled or moved on the way up");
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1, "one WebSocket on the PC from start to end");
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=2 resumes_refused=0 "), "{line}");
    assert_eq!(field(&line, "offset_resets"), 0, "{line}");
}

/// The session link's watch judges the counters of the session connection, with a
/// WebSocket as its only stream, and the WebSocket outlives the drop it causes.
#[tokio::test]
async fn quiet_watch_counts_session_traffic() {
    let pc = Pc::both().await;
    let deaf = Arc::new(AtomicBool::new(false));
    // The first connection read while deaf keeps these counters; its successor is read for real.
    let stuck: Arc<std::sync::OnceLock<usize>> = Arc::default();
    let (is_deaf, which) = (deaf.clone(), stuck.clone());
    let phone = phone(pc.addr.clone(), move |t| {
        t.session_traffic = Arc::new(move |conn| {
            if is_deaf.load(Ordering::SeqCst) && *which.get_or_init(|| conn.stable_id()) == conn.stable_id() {
                Traffic { rx: 5, sent: 5, acked: 5 }
            } else {
                read_traffic(conn)
            }
        });
    })
    .await;
    let mut sock = page(&phone, &ws_upgrade("/ws")).await;
    switched(&mut sock).await;
    assert!(read_n(&mut sock, WS_SEG).await == pattern(WS_SEG));

    deaf.store(true, Ordering::SeqCst);
    let dead = format!("\"k\":\"dead\",\"d\":\"conn=s1 alpn=1 secs={}\"", QUIET_DEAD.as_secs());
    tokio::time::timeout(QUIET_DEAD + WAIT, async {
        while pc.session_dials() < 2 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("the deaf session connection was kept: {}", phone.journal.snapshot_json(0)));
    let json = phone.journal.snapshot_json(0);
    assert!(json.contains(&dead), "{json}");

    pc.http.steps.send_replace(1);
    assert!(read_n(&mut sock, WS_SEG).await == pattern(2 * WS_SEG)[WS_SEG..], "the same WebSocket carries on");
    assert_eq!(pc.http.accepted.load(Ordering::SeqCst), 1);
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=1 resumes_refused=0 ") && line.contains(",quiet:1,"), "{line}");
}

#[tokio::test]
async fn ws_ring_full_detached_resets_only_that_stream() {
    let pc = Pc::both().await;
    let small_rings = start_host_with(pc.http_port, 3, ServerConfig { stream_ring: 64 * 1024, ..ServerConfig::default() });
    *pc.host.lock().unwrap() = small_rings;
    pc.http.gate.send_replace(false);
    let phone = phone(pc.addr.clone(), |_| {}).await;
    let mut flood = page(&phone, &ws_upgrade("/ws-flood")).await;
    let mut small = page(&phone, &ws_upgrade("/ws-small")).await;
    let mut held = page(&phone, &request_head("GET", "/held", 0)).await;
    switched(&mut flood).await;
    switched(&mut small).await;
    eventually("all three reach the PC", || pc.http.accepted.load(Ordering::SeqCst) == 3).await;
    // The acks of the two `101` answers free their rings.
    tokio::time::sleep(Duration::from_millis(500)).await;

    pc.hold_welcome.send_replace(true);
    pc.drop_session_links();
    eventually("the phone redials", || pc.hellos.load(Ordering::SeqCst) == 2).await;
    pc.http.steps.send_replace(1);
    eventually("the PC cuts the flooding socket while detached", || pc.http.ws_cut.load(Ordering::SeqCst)).await;
    pc.http.gate.send_replace(true);
    pc.hold_welcome.send_replace(false);

    assert!(read_n(&mut small, WS_SMALL).await == pattern(WS_SMALL), "the other WebSocket kept its bytes");
    assert!(rest(&mut held).await.ends_with(b"{\"status\":\"complete\"}"), "{}", phone.journal.snapshot_json(0));
    assert!(rest(&mut flood).await.len() < HUGE, "the flooded WebSocket ends instead of completing");
    small.write_all(b"still here").await.expect("the other WebSocket is still open");
    eventually("its bytes still reach the PC", || pc.http.ws_up.lock().unwrap().ends_with(b"still here")).await;
    assert_eq!(pc.session_dials(), 2, "one session link was redialed once");
    let line = phone.session_line();
    assert!(line.contains(" resumes_ok=1 resumes_refused=0 "), "{line}");
}
