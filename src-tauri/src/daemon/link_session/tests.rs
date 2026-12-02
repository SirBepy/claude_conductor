//! The daemon's `/1` end over real iroh loopback endpoints (no relay, no address
//! lookup: `Minimal` plus an explicit `EndpointAddr`, as `iroh_tunnel`'s tests do), with
//! the shared crate's real `Client` as the phone.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ::link_session::carrier::mem::MemSocket;
use ::link_session::client::{Client, ClientConfig, ClientEvent, ClientState};
use ::link_session::server::ServerConfig;
use ::link_session::wire::{RefuseReason, StreamKind};
use ::link_session_iroh::IrohCarrier;
use iroh::endpoint::{presets, Connection, ConnectionError};
use iroh::{Endpoint, EndpointAddr};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

use super::{Host, CODE_SESSION_DISABLED};
use crate::daemon::device_registry::DeviceRegistry;
use crate::daemon::iroh_tunnel::{accept_loop_gated, Limits, SessionGate, ALPN, ALPN_SESSION};
use crate::daemon::session::new_session_map;
use crate::daemon::settings_cache::SettingsCache;
use crate::daemon::state::DaemonState;
use crate::sessions::kinds::InstanceKind;
use crate::sessions::registry::RegisterInput;
use crate::types::Settings;

const WAIT: Duration = Duration::from_secs(10);

/// What the loopback "remote server" saw, and when its sockets closed.
#[derive(Default)]
struct Upstream {
    received: Mutex<Vec<u8>>,
    /// One entry per accepted socket that reached EOF, with the time it did.
    eofs: Mutex<Vec<Instant>>,
}

/// A TCP server standing in for 127.0.0.1:27183: it records what each socket sends,
/// answers `HELLO WORLD` once it has read exactly `hello world`, and notes every EOF.
async fn upstream() -> (u16, Arc<Upstream>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Upstream::default());
    let s = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let s = s.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 256];
                loop {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => {
                            s.eofs.lock().unwrap().push(Instant::now());
                            return;
                        }
                        Ok(n) => {
                            let done = {
                                let mut got = s.received.lock().unwrap();
                                got.extend_from_slice(&buf[..n]);
                                got.as_slice() == b"hello world"
                            };
                            if done {
                                let _ = sock.write_all(b"HELLO WORLD").await;
                            }
                        }
                    }
                }
            });
        }
    });
    (port, seen)
}

struct Daemon {
    addr: EndpointAddr,
    enabled: Arc<AtomicBool>,
    upstream: Arc<Upstream>,
    _server: Endpoint,
}

async fn daemon_with(cfg: ServerConfig, enabled: bool) -> Daemon {
    let (port, upstream) = upstream().await;
    daemon_on(port, upstream, cfg, enabled).await
}

/// The daemon's iroh end in front of whatever listens on `port`.
async fn daemon_on(port: u16, upstream: Arc<Upstream>, cfg: ServerConfig, enabled: bool) -> Daemon {
    let server = Endpoint::builder(presets::Minimal)
        .alpns(vec![ALPN.to_vec(), ALPN_SESSION.to_vec()])
        .bind()
        .await
        .expect("server bind");
    let addr = server.addr();
    let flag = Arc::new(AtomicBool::new(enabled));
    let gate_flag = flag.clone();
    let gate = SessionGate::new(move || gate_flag.load(Ordering::SeqCst), Host::start_with(port, cfg));
    tokio::spawn(accept_loop_gated(server.clone(), port, Limits::default(), gate));
    Daemon { addr, enabled: flag, upstream, _server: server }
}

async fn daemon(enabled: bool) -> Daemon {
    daemon_with(ServerConfig::default(), enabled).await
}

/// The phone: the crate's `Client` over `IrohCarrier`, driven inline by the test.
struct Phone {
    client: Client<IrohCarrier, MemSocket>,
    ep: Endpoint,
    wake: Arc<Notify>,
    conn: Option<Connection>,
    t0: Instant,
    events: Vec<ClientEvent>,
}

impl Phone {
    async fn new(ep: &Endpoint) -> Phone {
        Phone {
            client: Client::new(ClientConfig::new("test-phone")),
            ep: ep.clone(),
            wake: Arc::new(Notify::new()),
            conn: None,
            t0: Instant::now(),
            events: Vec::new(),
        }
    }

    fn now(&self) -> u64 {
        self.t0.elapsed().as_millis() as u64
    }

    async fn dial(&mut self, addr: &EndpointAddr) {
        let conn = self.ep.connect(addr.clone(), ALPN_SESSION).await.expect("connect /1");
        let carrier = IrohCarrier::dial(conn.clone(), self.wake.clone()).await.expect("control stream");
        self.conn = Some(conn);
        let now = self.now();
        self.client.attach_carrier(carrier, now);
    }

    /// Polls until `done` holds, or fails with `what`.
    async fn until(&mut self, what: &str, done: impl FnMut(&mut Phone) -> bool) {
        self.until_within(WAIT, what, done).await;
    }

    async fn until_within(&mut self, within: Duration, what: &str, mut done: impl FnMut(&mut Phone) -> bool) {
        let deadline = Instant::now() + within;
        loop {
            let now = self.now();
            self.client.poll(now);
            let ev = self.client.drain_events();
            self.events.extend(ev);
            if done(self) {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for: {what}; events {:?}", self.events);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn attach(&mut self, addr: &EndpointAddr, resumed: bool) {
        self.events.clear();
        self.dial(addr).await;
        self.until("Attached", |p| p.events.contains(&ClientEvent::Attached { resumed })).await;
    }

    fn drop_link(&mut self) {
        self.conn.take().expect("a connection").close(iroh::endpoint::VarInt::from_u32(99), b"test tear");
    }
}

async fn client_endpoint() -> Endpoint {
    Endpoint::builder(presets::Minimal).bind().await.expect("client bind")
}

/// A `/0` request still works next to `/1`, and a `/1` connection gets a `Welcome`
/// from the session host: one endpoint serves both ALPNs.
#[tokio::test]
async fn both_alpns_accepted() {
    let d = daemon(true).await;
    let ep = client_endpoint().await;

    let conn = ep.connect(d.addr.clone(), ALPN).await.expect("connect /0");
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"hello world").await.unwrap();
    let mut got = [0u8; 11];
    tokio::time::timeout(WAIT, recv.read_exact(&mut got)).await.expect("a /0 reply in time").unwrap();
    assert_eq!(&got, b"HELLO WORLD", "/0 is spliced onto the loopback server as before");

    let mut phone = Phone::new(&ep).await;
    phone.attach(&d.addr, false).await;
    assert!(phone.client.session_id().is_some(), "/1 reached the session host");
}

/// With the Setting off a `/1` dial is accepted and closed with `session_disabled` (the
/// phone's cue to use `/0`), `/0` keeps working, and turning the Setting on is noticed at
/// the next dial with no restart.
#[tokio::test]
async fn alpn_one_closes_session_disabled_when_setting_off() {
    let d = daemon(false).await;
    let ep = client_endpoint().await;

    let conn = ep.connect(d.addr.clone(), ALPN_SESSION).await.expect("the handshake itself succeeds");
    let reason = tokio::time::timeout(WAIT, conn.closed()).await.expect("closed at once");
    match reason {
        ConnectionError::ApplicationClosed(ac) => {
            assert_eq!(u64::from(ac.error_code), CODE_SESSION_DISABLED as u64);
            assert_eq!(&ac.reason[..], b"session_disabled");
        }
        other => panic!("expected an application close, got {other:?}"),
    }

    let zero = ep.connect(d.addr.clone(), ALPN).await.expect("connect /0");
    let (mut send, mut recv) = zero.open_bi().await.unwrap();
    send.write_all(b"hello world").await.unwrap();
    let mut got = [0u8; 11];
    tokio::time::timeout(WAIT, recv.read_exact(&mut got)).await.expect("a /0 reply").unwrap();
    assert_eq!(&got, b"HELLO WORLD");

    d.enabled.store(true, Ordering::SeqCst);
    let mut phone = Phone::new(&ep).await;
    phone.attach(&d.addr, false).await;
}

/// The point of the session: a request half sent when the connection dies finishes over
/// a new connection, byte for byte, and the reply comes back.
#[tokio::test]
async fn session_survives_connection_drop_and_resume() {
    let d = daemon(true).await;
    let ep = client_endpoint().await;
    let mut phone = Phone::new(&ep).await;
    phone.attach(&d.addr, false).await;
    let session = phone.client.session_id().unwrap().to_string();

    let sock = MemSocket::new();
    let now = phone.now();
    phone.client.open_stream(StreamKind::Req, sock.clone(), now).unwrap();
    sock.push_input(b"hello ");
    let up = d.upstream.clone();
    phone.until("the first half at the PC", |_| up.received.lock().unwrap().len() == 6).await;

    phone.drop_link();
    phone.until("Detached", |p| p.client.state() == ClientState::Idle).await;
    sock.push_input(b"world");

    phone.attach(&d.addr, true).await;
    assert_eq!(phone.client.session_id(), Some(session.as_str()), "the same session");
    let out = sock.clone();
    phone.until("the reply", |_| out.output() == b"HELLO WORLD").await;
    assert_eq!(
        d.upstream.received.lock().unwrap().as_slice(),
        b"hello world",
        "every byte reached the loopback server exactly once, in order"
    );
    assert!(
        d.upstream.eofs.lock().unwrap().is_empty(),
        "the PC kept its TCP socket open across the redial"
    );
}

/// Sixteen sessions at once; a seventeenth evicts the detached one attached least
/// recently, and only that one is refused when it comes back.
#[tokio::test]
async fn limits_16_sessions_evict_oldest_detached() {
    let d = daemon(true).await;
    let ep = client_endpoint().await;
    let mut phones = Vec::new();
    for _ in 0..16 {
        let mut p = Phone::new(&ep).await;
        p.attach(&d.addr, false).await;
        phones.push(p);
    }
    // Two phones lose their link, the first one earlier.
    phones[0].drop_link();
    phones[0].until("Detached", |p| p.client.state() == ClientState::Idle).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    phones[1].drop_link();
    phones[1].until("Detached", |p| p.client.state() == ClientState::Idle).await;
    tokio::time::sleep(Duration::from_millis(150)).await;

    let mut newest = Phone::new(&ep).await;
    newest.attach(&d.addr, false).await;

    phones[0].events.clear();
    phones[0].dial(&d.addr).await;
    phones[0]
        .until("the evicted session is refused", |p| p.events.contains(&ClientEvent::Refused(RefuseReason::Unknown)))
        .await;

    phones[1].attach(&d.addr, true).await;
}

/// What a WebSocket client has read after the head of its `101` answer.
fn after_head(sock: &MemSocket) -> Option<Vec<u8>> {
    let out = sock.output();
    let at = out.windows(4).position(|w| w == b"\r\n\r\n")?;
    assert!(out.starts_with(b"HTTP/1.1 101 "), "{}", String::from_utf8_lossy(&out));
    Some(out[at + 4..].to_vec())
}

/// Over a session, as over `/0`, a chat stream carries heartbeats only when its own
/// URL asked with `hb=1`, and a redial changes neither: the session adds none to the
/// stream that did not ask, and the one that did still gets its beat. The remote
/// server and its pump are the real ones, so this waits out the real 15s period.
#[tokio::test]
async fn heartbeat_frame_only_with_hb_param_over_session() {
    const BEAT: &str = r#"{"jsonrpc":"2.0","method":"heartbeat","params":{}}"#;
    let dir = tempfile::tempdir().unwrap();
    let transcript = dir.path().join("t.jsonl");
    std::fs::write(&transcript, "").unwrap();
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let settings = Mutex::new(Settings::default());
    state.registry.register(
        RegisterInput {
            session_id: "hb-ext".into(),
            cwd: dir.path().to_path_buf(),
            pid: 1,
            kind: InstanceKind::External,
            is_remote: false,
            transcript_path: Some(transcript),
            started_at: "2026-01-01T00:00:00Z".into(),
        },
        &settings,
        "2026-01-01T00:00:00Z",
    );
    let (_stt, port, handle) = crate::daemon::remote_server::spawn_on(state, dir.path().to_path_buf(), crate::daemon::rpc::Router::new(), 0);
    let token = DeviceRegistry::add_device("Phone", dir.path()).unwrap();
    let d = daemon_on(port, Arc::default(), ServerConfig::default(), true).await;
    let ep = client_endpoint().await;
    let mut phone = Phone::new(&ep).await;
    phone.attach(&d.addr, false).await;

    let (opted, silent) = (MemSocket::new(), MemSocket::new());
    for (sock, query) in [(&opted, "&hb=1"), (&silent, "")] {
        let now = phone.now();
        phone.client.open_stream(StreamKind::Ws, sock.clone(), now).unwrap();
        sock.push_input(
            format!(
                "GET /api/sessions/hb-ext/stream?token={token}{query} HTTP/1.1\r\nHost: 127.0.0.1\r\n\
                 Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
                 Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
            )
            .as_bytes(),
        );
    }
    let (a, b) = (opted.clone(), silent.clone());
    phone.until("both upgrades answered", move |_| after_head(&a).is_some() && after_head(&b).is_some()).await;

    phone.drop_link();
    phone.until("Detached", |p| p.client.state() == ClientState::Idle).await;
    phone.attach(&d.addr, true).await;

    // One unmasked text frame, as the server writes it.
    let frame = [&[0x81, BEAT.len() as u8][..], BEAT.as_bytes()].concat();
    let a = opted.clone();
    let want = frame.len();
    phone.until_within(Duration::from_secs(30), "a heartbeat on the hb=1 stream", move |_| after_head(&a).is_some_and(|got| got.len() >= want)).await;
    // The other stream opened in the same instant, so a beat of its own would be due now.
    let settled = Instant::now() + Duration::from_secs(1);
    phone.until("a moment more", move |_| Instant::now() >= settled).await;
    assert_eq!(after_head(&opted), Some(frame));
    assert_eq!(after_head(&silent), Some(Vec::new()), "a stream that did not ask gets no frame");
    assert!(!opted.is_closed() && !silent.is_closed());
    handle.kill();
}

/// A detached session with a stream is kept for its grace, then its TCP socket to the
/// loopback server is closed (the PC does not hold sockets for a phone that is gone).
#[tokio::test]
async fn grace_expiry_closes_tcp() {
    let cfg = ServerConfig { grace_s: 1, ..ServerConfig::default() };
    let d = daemon_with(cfg, true).await;
    let ep = client_endpoint().await;
    let mut phone = Phone::new(&ep).await;
    phone.attach(&d.addr, false).await;
    let sock = MemSocket::new();
    let now = phone.now();
    phone.client.open_stream(StreamKind::Req, sock.clone(), now).unwrap();
    sock.push_input(b"hello ");
    let up = d.upstream.clone();
    phone.until("the stream reached the loopback server", |_| up.received.lock().unwrap().len() == 6).await;

    phone.drop_link();
    let dropped = Instant::now();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(d.upstream.eofs.lock().unwrap().is_empty(), "within the grace the socket stays open");

    let deadline = Instant::now() + Duration::from_secs(6);
    while d.upstream.eofs.lock().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "the TCP socket was never closed after the grace");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let closed_at = d.upstream.eofs.lock().unwrap()[0];
    assert!(closed_at.duration_since(dropped) >= Duration::from_millis(800), "closed no earlier than the 1 s grace");
}
