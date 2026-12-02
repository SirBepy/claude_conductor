//! Round 3 of the Bridge v2 build: the client and server state machines over the
//! in-memory carrier (docs/architecture/bridge-v2-design.md, sections 3.2 to 3.5).
//!
//! Every test drives a real [`Client`] and [`Server`] through `poll`, with faults injected
//! by the carrier handle: a torn connection loses what was in flight, a deaf direction
//! swallows writes while the connection stays up.

use link_session::carrier::mem::{pair, Dir, End, Handle, MemSocket, MemUpstream, SeededEntropy};
use link_session::carrier::{Carrier, CloseReason, DataStatus};
use link_session::client::{Client, ClientConfig, ClientEvent, ClientState};
use link_session::server::{ConnId, Server, ServerConfig};
use link_session::wire::{
    encode_frame, AttachHeader, Control, FrameReader, RefuseReason, ResetReason, StreamKind, Token,
    PROTOCOL_VERSION,
};

type TClient = Client<End, MemSocket>;
type TServer = Server<End, MemUpstream, SeededEntropy>;

/// A deterministic byte pattern: a replay or ordering bug shows as a mismatch, not as a
/// run of equal bytes that happens to line up.
fn bytes(seed: u64, n: usize) -> Vec<u8> {
    let mut x = seed | 1;
    (0..n)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

struct Rig {
    client: TClient,
    server: TServer,
    up: MemUpstream,
    now: u64,
}

impl Rig {
    fn new() -> Self {
        Self::with(ClientConfig::new("pixel"), ServerConfig::default())
    }

    fn with(client: ClientConfig, server: ServerConfig) -> Self {
        let up = MemUpstream::new();
        Rig {
            client: Client::new(client),
            server: Server::new(server, up.clone(), SeededEntropy(0x5eed)),
            up,
            now: 1_000,
        }
    }

    /// The phone dials: a new carrier pair, `Hello` queued, the PC end accepted.
    fn dial(&mut self) -> (Handle, ConnId) {
        let (phone, pc, handle) = pair();
        self.client.attach_carrier(phone, self.now);
        let id = self.server.add_connection(pc, self.now);
        (handle, id)
    }

    fn connect(&mut self) -> Handle {
        let h = self.dial().0;
        self.settle();
        h
    }

    fn settle(&mut self) {
        for _ in 0..500 {
            let a = self.client.poll(self.now);
            let b = self.server.poll(self.now);
            if !a && !b {
                return;
            }
        }
        panic!("the engines never went quiet");
    }

    fn advance(&mut self, ms: u64) {
        self.now += ms;
        self.settle();
    }

    fn open(&mut self) -> (u32, MemSocket) {
        let sock = MemSocket::new();
        let sid = self
            .client
            .open_stream(StreamKind::Req, sock.clone(), self.now)
            .unwrap();
        (sid, sock)
    }

    fn pc_sock(&self, sid: u32) -> MemSocket {
        self.up
            .socket(sid)
            .expect("the PC opened a socket for this stream")
    }

    fn session(&self) -> String {
        self.client.session_id().expect("a session").to_string()
    }

    fn token(&self) -> Token {
        self.client.token().expect("a token").clone()
    }
}

/// A hand-driven phone end, for frames the real client never sends.
struct Raw {
    end: End,
    handle: Handle,
    reader: FrameReader,
    conn: ConnId,
}

impl Raw {
    fn new(rig: &mut Rig) -> Raw {
        let (phone, pc, handle) = pair();
        let conn = rig.server.add_connection(pc, rig.now);
        Raw {
            end: phone,
            handle,
            reader: FrameReader::new(),
            conn,
        }
    }

    fn send(&mut self, frame: &Control) {
        self.end.ctl_write(&encode_frame(frame).unwrap());
    }

    fn hello(&mut self, session: Option<&str>, token: Option<&Token>, live: &[u32]) {
        self.send(&Control::Hello {
            v: PROTOCOL_VERSION,
            device: "raw".into(),
            session: session.map(String::from),
            token: token.cloned(),
            ctl_seen: 0,
            live: live.to_vec(),
        });
    }

    fn frames(&mut self) -> Vec<Control> {
        let mut raw = Vec::new();
        self.end.ctl_read(&mut raw);
        self.reader.push(&raw);
        let mut out = Vec::new();
        while let Some(f) = self.reader.next_frame().unwrap() {
            out.push(f);
        }
        out
    }

    fn welcome_token(&mut self) -> Token {
        self.frames()
            .into_iter()
            .find_map(|f| match f {
                Control::Welcome { token, .. } => Some(token),
                _ => None,
            })
            .expect("a Welcome")
    }

    fn attach(&mut self, sid: u32, new: bool, rx_down: u64, tail: &[u8]) -> u64 {
        let id = self.end.open_data().expect("data stream");
        let header = AttachHeader {
            sid,
            new,
            kind: StreamKind::Req,
            rx_down,
        };
        let mut bytes = header.encode().to_vec();
        bytes.extend_from_slice(tail);
        self.end.data_write(id, &bytes);
        id
    }
}

fn assert_attached(rig: &mut Rig, resumed: bool) {
    assert_eq!(rig.client.state(), ClientState::Attached);
    let events = rig.client.drain_events();
    assert!(
        events.contains(&ClientEvent::Attached { resumed }),
        "events: {events:?}"
    );
}

#[test]
fn resume_replays_unacked_up() {
    let mut rig = Rig::new();
    let h = rig.connect();
    assert_attached(&mut rig, false);

    // The uplink is deaf before the stream opens: the PC never learns the stream exists,
    // and every byte the phone sends is in its up ring only.
    h.set_deaf(Dir::PhoneToPc, true);
    let (sid, sock) = rig.open();
    let request = bytes(1, 5000);
    sock.push_input(&request);
    rig.settle();
    assert!(rig.up.sids().is_empty(), "nothing reached the PC");

    h.tear();
    rig.client.poll(rig.now);
    assert_eq!(rig.client.state(), ClientState::Idle);
    rig.connect();
    assert_attached(&mut rig, true);

    assert_eq!(
        rig.pc_sock(sid).output(),
        request,
        "the request arrives once, whole"
    );
}

#[test]
fn resume_replays_unacked_up_for_a_stream_the_pc_already_has() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid, sock) = rig.open();
    sock.push_input(&bytes(2, 1000));
    rig.settle();
    assert_eq!(rig.pc_sock(sid).output().len(), 1000);

    h.set_deaf(Dir::PhoneToPc, true);
    sock.push_input(&bytes(3, 4000));
    rig.settle();
    assert_eq!(rig.pc_sock(sid).output().len(), 1000);

    h.tear();
    rig.connect();
    let mut want = bytes(2, 1000);
    want.extend(bytes(3, 4000));
    assert_eq!(rig.pc_sock(sid).output(), want);
}

#[test]
fn resume_replays_unacked_down() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid, phone_sock) = rig.open();
    phone_sock.push_input(b"GET /x");
    rig.settle();
    let pc = rig.pc_sock(sid);

    let first = bytes(4, 100);
    pc.push_input(&first);
    rig.settle();
    assert_eq!(phone_sock.output(), first);

    // The downlink goes deaf: the PC reads its socket into the down ring and sends into
    // the void.
    h.set_deaf(Dir::PcToPhone, true);
    let rest = bytes(5, 4900);
    pc.push_input(&rest);
    rig.settle();
    assert_eq!(phone_sock.output().len(), 100);

    h.tear();
    rig.connect();
    let mut want = first;
    want.extend(rest);
    assert_eq!(phone_sock.output(), want, "every byte once, in order");
}

#[test]
fn exactly_once_across_five_tears() {
    let mut rig = Rig::new();
    let mut h = rig.connect();
    let (sid_a, phone_a) = rig.open();
    phone_a.push_input(b"A");
    rig.settle();
    let pc_a = rig.pc_sock(sid_a);

    let mut up_a = b"A".to_vec();
    let mut down_a: Vec<u8> = Vec::new();
    let mut up_b: Vec<u8> = Vec::new();
    let mut down_b: Vec<u8> = Vec::new();
    let mut stream_b: Option<(u32, MemSocket)> = None;

    let mut seed = 100u64;
    let mut next = |n: usize| {
        seed += 1;
        bytes(seed, n)
    };

    for tear in 0..5 {
        // Traffic while healthy.
        let c = next(1 + (tear * 7919) % 30_000);
        phone_a.push_input(&c);
        up_a.extend(&c);
        let c = next(1 + (tear * 104_729) % 30_000);
        pc_a.push_input(&c);
        down_a.extend(&c);
        rig.settle();

        // A fault window: one direction deaf, and from tear 2 on a second stream that the
        // PC may not even know about yet.
        match tear % 3 {
            0 => h.set_deaf(Dir::PhoneToPc, true),
            1 => h.set_deaf(Dir::PcToPhone, true),
            _ => {
                h.set_deaf(Dir::PhoneToPc, true);
                h.set_deaf(Dir::PcToPhone, true);
            }
        }
        if tear == 2 {
            stream_b = Some(rig.open());
        }
        let c = next(20_000);
        phone_a.push_input(&c);
        up_a.extend(&c);
        let c = next(20_000);
        pc_a.push_input(&c);
        down_a.extend(&c);
        if let Some((sid_b, phone_b)) = &stream_b {
            let c = next(3_000 + tear * 11);
            phone_b.push_input(&c);
            up_b.extend(&c);
            if let Some(pc_b) = rig.up.socket(*sid_b) {
                let c = next(2_500);
                pc_b.push_input(&c);
                down_b.extend(&c);
            }
        }
        rig.settle();
        rig.now += 100;

        h.tear();
        rig.client.poll(rig.now);
        h = rig.connect();
        if tear == 3 {
            // Flow-controlled carrier: every write takes at most 777 bytes.
            h.limit_writes(Some(777));
        }
        // Stream B's PC socket exists after its first resume.
        if let Some((sid_b, _)) = &stream_b {
            if down_b.is_empty() {
                let c = next(1_999);
                rig.pc_sock(*sid_b).push_input(&c);
                down_b.extend(&c);
            }
        }
        rig.settle();
    }

    for _ in 0..40 {
        rig.advance(300);
    }
    assert_eq!(rig.pc_sock(sid_a).output(), up_a);
    assert_eq!(phone_a.output(), down_a);
    let (sid_b, phone_b) = stream_b.unwrap();
    assert_eq!(rig.pc_sock(sid_b).output(), up_b);
    assert_eq!(phone_b.output(), down_b);
}

#[test]
fn lost_welcome_keeps_old_token() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let t0 = rig.token();
    let session = rig.session();
    h.tear();
    rig.client.poll(rig.now);

    // The PC accepts the resume and rotates; the Welcome carrying the new token is lost.
    let mut raw = Raw::new(&mut rig);
    raw.hello(Some(&session), Some(&t0), &[]);
    rig.server.poll(rig.now);
    let w1 = raw.welcome_token();
    assert_ne!(w1, t0);
    raw.handle.tear();

    // The phone still holds t0 and presents it again: accepted, and answered with the
    // token the lost Welcome carried, not a third one.
    rig.connect();
    assert_attached(&mut rig, true);
    assert_eq!(rig.token(), w1);
    assert_eq!(rig.server.session_count(), 1);
}

#[test]
fn previous_token_dies_when_the_new_one_is_presented_or_after_10s() {
    let mut rig = Rig::new();
    rig.connect();
    let t0 = rig.token();
    let session = rig.session();

    // t0 -> w1 (a lost Welcome), then w1 presented: t0 is dead at once.
    let mut a = Raw::new(&mut rig);
    a.hello(Some(&session), Some(&t0), &[]);
    rig.server.poll(rig.now);
    let w1 = a.welcome_token();
    let mut b = Raw::new(&mut rig);
    b.hello(Some(&session), Some(&w1), &[]);
    rig.server.poll(rig.now);
    let w2 = b.welcome_token();
    assert_ne!(w2, w1);
    let mut c = Raw::new(&mut rig);
    c.hello(Some(&session), Some(&t0), &[]);
    rig.server.poll(rig.now);
    assert_eq!(
        c.frames(),
        vec![Control::Refused {
            reason: RefuseReason::Token
        }]
    );

    // w1 is the previous token now and lapses after 10 s.
    rig.now += 10_000;
    let mut d = Raw::new(&mut rig);
    d.hello(Some(&session), Some(&w1), &[]);
    rig.server.poll(rig.now);
    assert_eq!(
        d.frames(),
        vec![Control::Refused {
            reason: RefuseReason::Token
        }]
    );
}

#[test]
fn bad_hellos_are_refused_and_the_connection_closed() {
    let mut rig = Rig::new();
    rig.connect();
    let session = rig.session();
    let token = rig.token();

    let cases: Vec<(Control, RefuseReason)> = vec![
        (
            Control::Hello {
                v: 2,
                device: "x".into(),
                session: None,
                token: None,
                ctl_seen: 0,
                live: vec![],
            },
            RefuseReason::V,
        ),
        (
            Control::Hello {
                v: 1,
                device: "x".into(),
                session: Some("nope".into()),
                token: Some(token.clone()),
                ctl_seen: 0,
                live: vec![],
            },
            RefuseReason::Unknown,
        ),
        (
            Control::Hello {
                v: 1,
                device: "x".into(),
                session: Some(session.clone()),
                token: Some(Token([9; 32])),
                ctl_seen: 0,
                live: vec![],
            },
            RefuseReason::Token,
        ),
        (
            Control::Hello {
                v: 1,
                device: "x".into(),
                session: Some(session),
                token: None,
                ctl_seen: 0,
                live: vec![],
            },
            RefuseReason::Token,
        ),
    ];
    for (hello, reason) in cases {
        let mut raw = Raw::new(&mut rig);
        raw.send(&hello);
        rig.server.poll(rig.now);
        assert_eq!(raw.frames(), vec![Control::Refused { reason }]);
        assert!(!raw.handle.is_open());
        assert_eq!(raw.handle.close_reason(), Some(CloseReason::Refused));
    }
    // None of that touched the healthy session.
    assert_eq!(rig.server.session_count(), 1);
    assert_eq!(rig.client.state(), ClientState::Attached);
}

#[test]
fn two_hellos_same_token_newest_wins() {
    let mut rig = Rig::new();
    rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"one");
    rig.settle();
    let t0 = rig.token();
    let session = rig.session();

    // Plan B dials twice with the same token. The first is hand-driven, the second is the
    // real client; both are in flight before the PC processes either.
    let mut first = Raw::new(&mut rig);
    first.hello(Some(&session), Some(&t0), &[sid]);
    let (second_handle, second_id) = rig.dial();
    rig.settle();

    let w1 = first.welcome_token();
    assert_eq!(rig.token(), w1, "both got the then-current token");
    assert!(!first.handle.is_open());
    assert_eq!(first.handle.close_reason(), Some(CloseReason::Superseded));
    assert!(second_handle.is_open());
    assert_eq!(rig.server.attached_conn(&session), Some(second_id));
    assert_ne!(rig.server.attached_conn(&session), Some(first.conn));

    // The session works on the winner.
    phone.push_input(b"two");
    rig.settle();
    assert_eq!(rig.pc_sock(sid).output(), b"onetwo");
}

#[test]
fn old_connection_tasks_stop_before_offsets_read() {
    let mut rig = Rig::new();
    let old = rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"hello ");
    rig.settle();
    let pc = rig.pc_sock(sid);
    assert_eq!(pc.output(), b"hello ");

    // The PC's TCP socket stalls. Ten more bytes arrive on the old connection and sit in
    // the old attachment's buffer, read but not written.
    pc.set_write_limit(Some(0));
    phone.push_input(b"0123456789");
    rig.settle();
    assert_eq!(pc.output(), b"hello ");

    // The phone redials while the old connection is still alive. One PC poll processes the
    // Hello, which must cancel the old attachment (dropping its buffered bytes) and report
    // an `up_recv` that matches what TCP really got, before anything else is written.
    rig.dial();
    rig.server.poll(rig.now);
    assert!(!old.is_open(), "the old connection is closed");
    assert_eq!(old.close_reason(), Some(CloseReason::Superseded));

    pc.set_write_limit(None);
    rig.settle();
    assert_eq!(
        pc.output(),
        b"hello 0123456789",
        "the stalled bytes are written once, from the phone's replay, not twice"
    );
}

#[test]
fn attach_before_hello_is_processed_once_hello_lands() {
    let mut rig = Rig::new();
    let mut raw = Raw::new(&mut rig);
    raw.attach(1, true, 0, b"GET");
    rig.server.poll(rig.now);
    assert!(rig.up.sids().is_empty(), "held: no socket before the Hello");

    raw.hello(None, None, &[]);
    rig.server.poll(rig.now);
    assert_eq!(rig.up.sids(), vec![1]);
    assert_eq!(rig.pc_sock(1).output(), b"GET");
}

#[test]
fn attach_before_hello_is_held_then_reset() {
    let mut rig = Rig::new();
    let mut raw = Raw::new(&mut rig);
    let data = raw.attach(1, true, 0, b"GET");
    rig.server.poll(rig.now);

    rig.now += 2_999;
    rig.server.poll(rig.now);
    let mut sink = Vec::new();
    assert_eq!(
        raw.end.data_read(data, 10, &mut sink),
        DataStatus::Open,
        "still held"
    );

    rig.now += 1;
    rig.server.poll(rig.now);
    assert_eq!(
        raw.end.data_read(data, 10, &mut sink),
        DataStatus::Closed,
        "reset at 3 s"
    );
    assert!(rig.up.sids().is_empty());

    // A Hello that arrives late finds nothing to attach.
    raw.hello(None, None, &[]);
    rig.server.poll(rig.now);
    assert!(rig.up.sids().is_empty());
}

#[test]
fn live_list_closes_stale_streams() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let mut socks = Vec::new();
    for i in 0..3u8 {
        let (sid, sock) = rig.open();
        sock.push_input(&[i; 10]);
        socks.push((sid, sock));
    }
    rig.settle();
    let session = rig.session();
    assert_eq!(rig.server.stream_ids(&session), vec![1, 2, 3]);

    // The WebView closes socket 2 while the link is down: no Reset can be delivered.
    h.tear();
    rig.client.poll(rig.now);
    rig.client.close_stream(2);
    rig.connect();

    assert_eq!(rig.server.stream_ids(&session), vec![1, 3]);
    assert!(
        rig.pc_sock(2).is_closed(),
        "the PC closed its socket for it"
    );
    assert_eq!(
        rig.server.tombstone(&session, 2),
        Some(ResetReason::PeerClosed)
    );

    // The survivors still carry bytes.
    socks[0].1.push_input(b"more");
    rig.settle();
    assert_eq!(rig.pc_sock(1).output().len(), 14);
}

#[test]
fn tombstone_answers_late_attach() {
    let mut rig = Rig::new();
    rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"x");
    rig.settle();
    let session = rig.session();
    let token = rig.token();

    rig.client.close_stream(sid);
    rig.settle();
    assert_eq!(rig.server.tombstone(&session, sid), Some(ResetReason::App));
    assert!(rig.pc_sock(sid).is_closed());

    // An Attach that was in flight when the Reset landed: the answer is the same Reset.
    let mut raw = Raw::new(&mut rig);
    raw.hello(Some(&session), Some(&token), &[sid]);
    let data = raw.attach(sid, false, 0, b"");
    rig.server.poll(rig.now);
    let frames = raw.frames();
    assert!(
        frames.iter().any(
            |f| matches!(f, Control::Reset { sid: s, reason: ResetReason::App, .. } if *s == sid)
        ),
        "frames: {frames:?}"
    );
    let mut sink = Vec::new();
    assert_eq!(raw.end.data_read(data, 1, &mut sink), DataStatus::Closed);
    assert_eq!(rig.up.sids(), vec![sid], "no second socket was opened");
}

#[test]
fn an_ended_stream_releases_its_data_stream() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let session = rig.session();
    let mut sids = Vec::new();
    for _ in 0..3 {
        let (sid, sock) = rig.open();
        sock.push_input(b"x");
        sids.push(sid);
    }
    rig.settle();
    assert_eq!(h.live_data_streams(), 3);

    // The phone closes one, the PC another: neither may leave a QUIC stream behind.
    rig.client.close_stream(sids[0]);
    rig.settle();
    assert_eq!(h.live_data_streams(), 2);
    rig.server
        .close_stream(&session, sids[1], ResetReason::PeerClosed);
    rig.settle();
    assert_eq!(h.live_data_streams(), 1);
}

#[test]
fn pc_side_close_reaches_the_phone() {
    let mut rig = Rig::new();
    rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"x");
    rig.settle();
    rig.client.drain_events();
    let session = rig.session();

    rig.server
        .close_stream(&session, sid, ResetReason::PeerClosed);
    rig.settle();
    assert!(phone.is_closed());
    assert!(rig.client.stream_ids().is_empty());
    assert_eq!(
        rig.client.drain_events(),
        vec![ClientEvent::StreamReset {
            sid,
            reason: ResetReason::PeerClosed
        }]
    );
}

#[test]
fn refused_after_grace() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"x");
    rig.settle();
    let pc = rig.pc_sock(sid);
    let session = rig.session();
    h.tear();
    rig.settle();

    rig.advance(119_000);
    assert_eq!(rig.server.session_count(), 1, "kept through the grace");
    assert!(!pc.is_closed());
    rig.advance(1_000);
    assert_eq!(rig.server.session_count(), 0, "gone at 120 s");
    assert!(pc.is_closed(), "its TCP socket closed with it");

    rig.client.drain_events();
    rig.dial();
    rig.settle();
    let events = rig.client.drain_events();
    assert!(
        events.contains(&ClientEvent::Refused(RefuseReason::Unknown)),
        "{events:?}"
    );
    assert!(events.contains(&ClientEvent::StreamReset {
        sid,
        reason: ResetReason::Refused
    }));
    assert!(phone.is_closed());
    assert_eq!(rig.client.state(), ClientState::Idle);
    assert_eq!(rig.client.session_id(), None);
    assert_ne!(rig.client.session_id(), Some(session.as_str()));

    // The next dial is a brand new session.
    rig.connect();
    assert_attached(&mut rig, false);
    assert_eq!(rig.server.session_count(), 1);
}

#[test]
fn an_empty_detached_session_expires_in_10s() {
    let mut rig = Rig::new();
    let h = rig.connect();
    h.tear();
    rig.settle();
    rig.advance(9_999);
    assert_eq!(rig.server.session_count(), 1);
    rig.advance(1);
    assert_eq!(rig.server.session_count(), 0);
}

#[test]
fn pings_keep_a_quiet_session_up_and_a_silent_phone_is_dropped() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (_, phone) = rig.open();
    phone.push_input(b"x");
    rig.settle();
    for _ in 0..60 {
        rig.advance(5_000);
    }
    assert!(h.is_open(), "five quiet minutes with pings");
    assert_eq!(rig.client.state(), ClientState::Attached);

    // The phone goes silent: its frames are swallowed. After 2 minutes the PC drops it.
    h.set_deaf(Dir::PhoneToPc, true);
    for _ in 0..30 {
        rig.advance(5_000);
    }
    assert!(!h.is_open());
    assert_eq!(h.close_reason(), Some(CloseReason::Timeout));
    assert_eq!(rig.client.state(), ClientState::Idle);
}

#[test]
fn streams_attach_before_welcome_only_when_resuming() {
    let mut rig = Rig::new();
    // A fresh session: the stream waits for its Welcome, so a lost Welcome can never leave
    // a half-run request on a session the phone does not know about.
    let (_, phone) = rig.open();
    phone.push_input(b"GET");
    rig.client.poll(rig.now);
    let (p, s, _h) = pair();
    rig.client.attach_carrier(p, rig.now);
    rig.server.add_connection(s, rig.now);
    rig.client.poll(rig.now);
    rig.server.poll(rig.now);
    assert!(
        rig.up.sids().is_empty(),
        "no attach before the first Welcome"
    );
    rig.settle();
    assert_eq!(rig.pc_sock(1).output(), b"GET");

    // A resume: the header goes out right behind the Hello and the PC attaches it in the
    // same poll that accepts the Hello.
    let (h2, _) = rig.dial();
    rig.client.poll(rig.now);
    rig.server.poll(rig.now);
    assert!(h2.is_open());
    assert!(
        rig.server.stream_ids(&rig.session()).contains(&1),
        "re-attached before the client even read Welcome"
    );
    assert_eq!(rig.client.state(), ClientState::Handshaking);
}

#[test]
fn a_full_up_ring_stops_reading_the_loopback_socket() {
    let mut cfg = ClientConfig::new("pixel");
    cfg.stream_ring = 1024;
    let mut rig = Rig::with(cfg, ServerConfig::default());
    let h = rig.connect();
    h.set_deaf(Dir::PhoneToPc, true);
    let (sid, phone) = rig.open();
    let request = bytes(9, 5000);
    phone.push_input(&request);
    rig.settle();
    assert_eq!(
        phone.input_left(),
        5000 - 1024,
        "TCP backpressure, no reset"
    );

    h.tear();
    rig.client.poll(rig.now);
    rig.connect();
    for _ in 0..60 {
        rig.advance(300);
    }
    assert_eq!(rig.pc_sock(sid).output(), request);
    assert_eq!(phone.input_left(), 0);
}
