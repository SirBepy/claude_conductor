//! Round 4 of the Bridge v2 build: flow control, limits and half-close
//! (docs/architecture/bridge-v2-design.md, sections 3.1, 3.4 and 3.5).
//!
//! Every test drives a real client and server over the in-memory carrier; faults come from
//! the carrier handle.

mod common;

use common::{bytes, Raw, Rig};
use link_session::carrier::mem::{pair, Dir};
use link_session::carrier::Carrier;
use link_session::client::{ClientConfig, ClientEvent, ClientState, OpenError};
use link_session::server::ServerConfig;
use link_session::wire::{
    encode_frame, AttachOk, Control, FrameReader, RefuseReason, ResetReason, RingSizes, StreamKind,
};

fn small_rings(stream: usize) -> (ClientConfig, ServerConfig) {
    let mut c = ClientConfig::new("pixel");
    c.stream_ring = stream;
    let s = ServerConfig {
        stream_ring: stream,
        ..ServerConfig::default()
    };
    (c, s)
}

fn no_stream_reset(events: &[ClientEvent]) -> bool {
    events
        .iter()
        .all(|e| !matches!(e, ClientEvent::StreamReset { .. }))
}

#[test]
fn req_ring_full_backpressures_never_resets() {
    let (c, s) = small_rings(1024);
    let mut rig = Rig::with(c, s);
    let h = rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"GET");
    rig.settle();
    let pc = rig.pc_sock(sid);
    rig.advance(300);
    let session = rig.session();

    // Both directions stop being delivered: both rings fill and both sources are held back
    // at the socket, which is plain TCP backpressure.
    h.set_deaf(Dir::PhoneToPc, true);
    h.set_deaf(Dir::PcToPhone, true);
    let up = bytes(1, 5000);
    let down = bytes(2, 5000);
    phone.push_input(&up);
    pc.push_input(&down);
    rig.advance(300);
    assert_eq!(phone.input_left(), 5000 - 1024, "phone stopped reading");
    assert_eq!(pc.input_left(), 5000 - 1024, "PC stopped reading");

    assert!(no_stream_reset(&rig.client.drain_events()));
    assert_eq!(rig.client.stream_ids(), vec![sid]);
    assert_eq!(rig.server.stream_ids(&session), vec![sid]);
    assert_eq!(rig.client.stats().streams_reset, 0);
    assert_eq!(rig.server.stats().streams_reset, 0);
    assert_eq!(rig.client.stats().ring_hi_bytes, 1024);

    h.tear();
    rig.client.poll(rig.now);
    rig.connect();
    for _ in 0..80 {
        rig.advance(300);
    }
    let mut want_up = b"GET".to_vec();
    want_up.extend(&up);
    assert_eq!(pc.output(), want_up);
    assert_eq!(phone.output(), down);
    assert_eq!(phone.input_left() + pc.input_left(), 0);
}

#[test]
fn ws_ring_full_while_attached_backpressures() {
    let (c, s) = small_rings(1024);
    let mut rig = Rig::with(c, s);
    let h = rig.connect();
    let (sid, phone) = rig.open_kind(StreamKind::Ws);
    phone.push_input(b"x");
    rig.advance(300);
    h.set_deaf(Dir::PhoneToPc, true);
    phone.push_input(&bytes(3, 5000));
    rig.advance(300);
    assert_eq!(phone.input_left(), 5000 - 1024);
    assert_eq!(
        rig.client.stream_ids(),
        vec![sid],
        "attached: no overflow reset"
    );
    assert!(no_stream_reset(&rig.client.drain_events()));
}

/// A TCP socket to 27183 that breaks (a refused connect, a reset) ends its stream with
/// `app` on both ends, and the phone's socket closes, instead of the stream hanging until
/// the grace ends.
#[test]
fn a_failed_pc_socket_resets_its_stream_with_app() {
    let mut rig = Rig::new();
    rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"GET /");
    rig.settle();
    let session = rig.session();
    rig.pc_sock(sid).fail();
    rig.client.drain_events();
    rig.settle();
    assert_eq!(
        rig.client.drain_events(),
        vec![ClientEvent::StreamReset {
            sid,
            reason: ResetReason::App
        }]
    );
    assert!(phone.is_closed());
    assert!(rig.pc_sock(sid).is_closed());
    assert_eq!(rig.server.tombstone(&session, sid), Some(ResetReason::App));
    assert_eq!(rig.server.stats().streams_reset, 1);
}

#[test]
fn ws_ring_full_detached_resets_overflow() {
    // The phone's up ring fills while the link is down.
    let (c, s) = small_rings(1024);
    let mut rig = Rig::with(c, s);
    let h = rig.connect();
    let (sid, phone) = rig.open_kind(StreamKind::Ws);
    phone.push_input(b"x");
    rig.advance(300);
    let session = rig.session();
    h.tear();
    rig.client.poll(rig.now);
    assert_eq!(rig.client.state(), ClientState::Idle);
    rig.client.drain_events();

    phone.push_input(&bytes(4, 2000));
    rig.settle();
    assert_eq!(
        rig.client.drain_events(),
        vec![ClientEvent::StreamReset {
            sid,
            reason: ResetReason::Overflow
        }]
    );
    assert!(phone.is_closed());
    assert!(rig.client.stream_ids().is_empty());
    assert_eq!(rig.client.stats().streams_reset, 1);

    // The PC learns it on resume, as the same reason.
    rig.connect();
    assert!(rig.server.stream_ids(&session).is_empty());
    assert_eq!(
        rig.server.tombstone(&session, sid),
        Some(ResetReason::Overflow)
    );
    assert!(rig.pc_sock(sid).is_closed());
}

#[test]
fn ws_ring_full_detached_resets_overflow_on_the_pc_side() {
    // The PC's down ring fills while the phone is away.
    let (c, s) = small_rings(1024);
    let mut rig = Rig::with(c, s);
    let h = rig.connect();
    let (sid, phone) = rig.open_kind(StreamKind::Ws);
    let (other, other_phone) = rig.open_kind(StreamKind::Ws);
    phone.push_input(b"x");
    other_phone.push_input(b"y");
    rig.advance(300);
    let session = rig.session();
    let pc = rig.pc_sock(sid);
    h.tear();
    rig.client.poll(rig.now);

    pc.push_input(&bytes(5, 2000));
    rig.server.poll(rig.now);
    assert!(pc.is_closed(), "the PC closed its socket for the overflow");
    assert_eq!(
        rig.server.tombstone(&session, sid),
        Some(ResetReason::Overflow)
    );
    assert_eq!(
        rig.server.stream_ids(&session),
        vec![other],
        "only that stream"
    );
    assert_eq!(rig.server.stats().streams_reset, 1);

    rig.client.drain_events();
    rig.connect();
    let events = rig.client.drain_events();
    assert!(
        events.contains(&ClientEvent::StreamReset {
            sid,
            reason: ResetReason::Overflow
        }),
        "{events:?}"
    );
    assert!(phone.is_closed());
    assert!(!other_phone.is_closed());
    assert_eq!(rig.client.stream_ids(), vec![other]);
}

#[test]
fn session_budget_stops_reads_on_every_stream() {
    let mut c = ClientConfig::new("pixel");
    c.stream_ring = 1024;
    c.session_ring = 3000;
    let mut rig = Rig::with(c, ServerConfig::default());
    let h = rig.connect();
    h.set_deaf(Dir::PhoneToPc, true);
    let mut streams = Vec::new();
    for i in 0..3u64 {
        let (sid, sock) = rig.open();
        let data = bytes(20 + i, 2000);
        sock.push_input(&data);
        streams.push((sid, sock, data));
    }
    rig.settle();
    let left: usize = streams.iter().map(|(_, s, _)| s.input_left()).sum();
    assert_eq!(
        left,
        3 * 2000 - 3000,
        "the 3000-byte session budget is spent"
    );
    assert_eq!(rig.client.stats().ring_hi_bytes, 3000);
    assert!(no_stream_reset(&rig.client.drain_events()));

    // Once the link works again the waiting reads resume and everything arrives once.
    h.tear();
    rig.client.poll(rig.now);
    rig.connect();
    for _ in 0..120 {
        rig.advance(300);
    }
    for (sid, sock, data) in &streams {
        assert_eq!(&rig.pc_sock(*sid).output(), data);
        assert_eq!(sock.input_left(), 0);
    }
}

#[test]
fn the_stream_cap_is_56_on_the_phone_and_enforced_on_the_pc() {
    let mut rig = Rig::new();
    rig.connect();
    for _ in 0..56 {
        rig.open();
    }
    let sock = link_session::carrier::mem::MemSocket::new();
    assert_eq!(
        rig.client.open_stream(StreamKind::Req, sock, rig.now),
        Err(OpenError::TooManyStreams)
    );

    // The PC enforces its own cap even against a client that does not.
    let mut rig = Rig::with(
        ClientConfig::new("pixel"),
        ServerConfig {
            max_streams: 2,
            ..ServerConfig::default()
        },
    );
    let (mut raw, session, _) = Raw::fresh_session(&mut rig);
    for sid in 1..=3 {
        raw.attach(sid, true, 0, b"x");
    }
    rig.server.poll(rig.now);
    assert_eq!(rig.server.stream_ids(&session), vec![1, 2]);
    assert_eq!(
        rig.server.tombstone(&session, 3),
        Some(ResetReason::Refused)
    );
    assert!(raw.frames().iter().any(|f| matches!(
        f,
        Control::Reset {
            sid: 3,
            reason: ResetReason::Refused,
            ..
        }
    )));
}

#[test]
fn fin_before_end_offset_is_a_lost_connection() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid, phone) = rig.open();
    let first = bytes(3, 100);
    phone.push_input(&first);
    rig.settle();
    let pc = rig.pc_sock(sid);
    assert_eq!(pc.output(), first);

    // 100 more bytes and the end of the request: the End frame says 200, but the data
    // stream is stalled, so no FIN can follow yet.
    h.limit_writes(Some(0));
    let rest = bytes(4, 100);
    phone.push_input(&rest);
    phone.push_eof();
    rig.settle();
    assert_eq!(pc.shutdown_at(), None);

    // A FIN shows up at offset 100 anyway (the connection broke it, not the phone).
    h.finish_early(Dir::PhoneToPc);
    rig.settle();
    assert_eq!(pc.shutdown_at(), None, "not a half-close");
    assert!(!pc.is_closed(), "and not a stream failure either");

    // The stream re-attaches and the rest arrives, then the real half-close.
    for _ in 0..10 {
        rig.advance(300);
    }
    let mut want = first;
    want.extend(&rest);
    assert_eq!(pc.output(), want);
    assert_eq!(pc.shutdown_at(), Some(200));
    assert!(no_stream_reset(&rig.client.drain_events()));
}

#[test]
fn fin_at_end_offset_half_closes() {
    let mut rig = Rig::new();
    rig.connect();
    let (sid, phone) = rig.open();
    let request = bytes(5, 300);
    phone.push_input(&request);
    phone.push_eof();
    rig.settle();
    let pc = rig.pc_sock(sid);
    assert_eq!(pc.output(), request);
    assert_eq!(pc.shutdown_at(), Some(300), "half-closed after every byte");
    assert!(!pc.is_closed(), "only the write side");

    // The other direction still flows, then half-closes on its own End.
    let response = bytes(6, 50);
    pc.push_input(&response);
    rig.settle();
    assert_eq!(phone.output(), response);
    assert_eq!(phone.shutdown_at(), None);
    pc.push_eof();
    rig.settle();
    assert_eq!(phone.shutdown_at(), Some(50));

    // A FIN that beats its End frame waits for it.
    let mut rig = Rig::new();
    let (mut raw, _, _) = Raw::fresh_session(&mut rig);
    let data = raw.attach(1, true, 0, b"abc");
    raw.end.data_finish(data);
    rig.server.poll(rig.now);
    let pc = rig.pc_sock(1);
    assert_eq!(pc.output(), b"abc");
    assert_eq!(pc.shutdown_at(), None, "no End yet");
    raw.send(&Control::End {
        c: 1,
        sid: 1,
        up_final: Some(3),
        down_final: None,
    });
    rig.server.poll(rig.now);
    assert_eq!(pc.shutdown_at(), Some(3));
}

#[test]
fn half_close_crosses_a_redial() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(b"a");
    rig.settle();
    let pc = rig.pc_sock(sid);

    // The rest of the request, its End frame and its FIN all die with the connection.
    h.set_deaf(Dir::PhoneToPc, true);
    let rest = bytes(7, 400);
    phone.push_input(&rest);
    phone.push_eof();
    rig.settle();
    assert_eq!(pc.output(), b"a");
    h.tear();
    rig.client.poll(rig.now);
    rig.connect();
    for _ in 0..10 {
        rig.advance(300);
    }
    let mut want = b"a".to_vec();
    want.extend(&rest);
    assert_eq!(pc.output(), want);
    assert_eq!(pc.shutdown_at(), Some(401));
}

#[test]
fn a_frame_sent_while_handshaking_does_not_outrun_the_resend_log() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid_a, a) = rig.open();
    a.push_input(b"a");
    rig.settle();
    let pc_a = rig.pc_sock(sid_a);

    // A's End and FIN die with the connection: they are in the resend log only.
    h.set_deaf(Dir::PhoneToPc, true);
    a.push_input(b"bcdef");
    a.push_eof();
    rig.settle();
    assert_eq!(pc_a.output(), b"a");
    h.tear();
    rig.client.poll(rig.now);

    // The phone redials and, still waiting for `Welcome`, a new stream half-closes. Its End
    // takes the next control number: written ahead of the resend it would make the PC treat
    // A's older End as a duplicate.
    rig.dial();
    let (sid_b, b) = rig.open();
    b.push_input(b"xyz");
    b.push_eof();
    rig.client.poll(rig.now);
    rig.settle();
    for _ in 0..10 {
        rig.advance(300);
    }
    assert_eq!(pc_a.output(), b"abcdef");
    assert_eq!(pc_a.shutdown_at(), Some(6));
    let pc_b = rig.pc_sock(sid_b);
    assert_eq!(pc_b.output(), b"xyz");
    assert_eq!(pc_b.shutdown_at(), Some(3));
}

#[test]
fn end_before_attach_is_applied_when_the_stream_appears() {
    let mut rig = Rig::new();
    let (mut raw, _, _) = Raw::fresh_session(&mut rig);
    // The control frame beats the data stream's Attach: the offset must not be lost.
    raw.send(&Control::End {
        c: 1,
        sid: 1,
        up_final: Some(3),
        down_final: None,
    });
    rig.server.poll(rig.now);
    let data = raw.attach(1, true, 0, b"abc");
    raw.end.data_finish(data);
    rig.server.poll(rig.now);
    assert_eq!(rig.pc_sock(1).shutdown_at(), Some(3));
}

#[test]
fn stream_refused_retries_attach() {
    let mut rig = Rig::new();
    let h = rig.connect();
    // The PC allows two live data streams: the third and fourth are refused at open.
    h.set_stream_limit(Some(2));
    let mut streams = Vec::new();
    for i in 0..4u64 {
        let (sid, sock) = rig.open();
        let data = bytes(10 + i, 500);
        sock.push_input(&data);
        streams.push((sid, data));
    }
    rig.settle();
    assert_eq!(rig.up.sids(), vec![1, 2]);
    for _ in 0..10 {
        rig.advance(200);
    }
    assert_eq!(rig.up.sids(), vec![1, 2], "still refused, still retrying");
    assert_eq!(rig.client.stream_ids().len(), 4, "no stream failed");
    assert!(no_stream_reset(&rig.client.drain_events()));

    // Two slots free up and the waiting streams attach by themselves.
    rig.client.close_stream(1);
    rig.client.close_stream(2);
    for _ in 0..5 {
        rig.advance(200);
    }
    assert_eq!(rig.up.sids(), vec![1, 2, 3, 4]);
    assert_eq!(rig.pc_sock(3).output(), streams[2].1);
    assert_eq!(rig.pc_sock(4).output(), streams[3].1);
    assert!(no_stream_reset(&rig.client.drain_events()));
}

#[test]
fn offset_violation_resets_stream() {
    let mut rig = Rig::new();
    let (mut raw, session, token) = Raw::fresh_session(&mut rig);
    raw.attach(1, true, 0, b"abc");
    raw.attach(2, true, 0, b"x");
    rig.server.poll(rig.now);
    let pc1 = rig.pc_sock(1);
    rig.pc_sock(2).push_input(&bytes(8, 10));
    rig.server.poll(rig.now);

    // An Ack for bytes the PC never sent.
    raw.send(&Control::Ack {
        c: 1,
        sid: 1,
        up: 0,
        down: 999,
    });
    rig.server.poll(rig.now);
    assert!(raw.frames().iter().any(|f| matches!(
        f,
        Control::Reset {
            sid: 1,
            reason: ResetReason::Offset,
            ..
        }
    )));
    assert_eq!(rig.server.tombstone(&session, 1), Some(ResetReason::Offset));
    assert!(pc1.is_closed());
    assert_eq!(rig.server.stats().offset_resets, 1);

    // A re-attach that claims more than the PC sent.
    let mut raw2 = Raw::new(&mut rig);
    raw2.hello(Some(&session), Some(&token), &[2]);
    raw2.attach(2, false, 50, b"");
    rig.server.poll(rig.now);
    assert!(raw2.frames().iter().any(|f| matches!(
        f,
        Control::Reset {
            sid: 2,
            reason: ResetReason::Offset,
            ..
        }
    )));
    assert_eq!(rig.server.tombstone(&session, 2), Some(ResetReason::Offset));
    assert_eq!(rig.server.stats().offset_resets, 2);
}

#[test]
fn offset_violation_in_attach_ok_resets_the_phone_stream() {
    let mut rig = Rig::new();
    let h = rig.connect();
    let (sid, phone) = rig.open();
    phone.push_input(&bytes(1, 10));
    rig.settle();
    let session = rig.session();
    let token = rig.token();
    h.tear();
    rig.client.poll(rig.now);
    rig.client.drain_events();

    // A hand-driven PC accepts the resume, then answers the re-attach with an `up_recv`
    // beyond everything the phone ever sent.
    let (p, mut pc, _h2) = pair();
    rig.client.attach_carrier(p, rig.now);
    let mut raw = Vec::new();
    pc.ctl_read(&mut raw);
    let mut reader = FrameReader::new();
    reader.push(&raw);
    assert!(matches!(
        reader.next_frame().unwrap(),
        Some(Control::Hello { .. })
    ));
    pc.ctl_write(
        &encode_frame(&Control::Welcome {
            session,
            token,
            resumed: true,
            grace_s: 120,
            ring: RingSizes {
                stream: 1 << 20,
                session: 16 << 20,
            },
            ctl_seen: 0,
        })
        .unwrap(),
    );
    rig.client.poll(rig.now);
    let data = pc.accept_data().expect("the re-attach");
    let mut header = Vec::new();
    pc.data_read(data, 26, &mut header);
    pc.data_write(data, &AttachOk { up_recv: 9999 }.encode());
    rig.client.poll(rig.now);

    let events = rig.client.drain_events();
    assert!(
        events.contains(&ClientEvent::StreamReset {
            sid,
            reason: ResetReason::Offset
        }),
        "{events:?}"
    );
    assert!(phone.is_closed());
    assert_eq!(rig.client.stats().offset_resets, 1);
}

#[test]
fn empty_session_expires_in_10s() {
    let mut rig = Rig::new();
    let h = rig.connect();
    // A session whose streams all ended before the link dropped has nothing worth 120 s.
    let (sid, phone) = rig.open();
    phone.push_input(b"x");
    rig.settle();
    rig.client.close_stream(sid);
    rig.settle();
    assert!(rig.server.stream_ids(&rig.session()).is_empty());
    h.tear();
    rig.settle();
    rig.advance(9_999);
    assert_eq!(rig.server.session_count(), 1);
    rig.advance(1);
    assert_eq!(rig.server.session_count(), 0);
}

#[test]
fn eviction_least_recently_attached_first() {
    let mut rig = Rig::with(
        ClientConfig::new("pixel"),
        ServerConfig {
            max_sessions: 3,
            ..ServerConfig::default()
        },
    );

    // s1 holds a stream and detaches first; s2 and s3 are empty and detach later.
    let (mut r1, s1, _) = Raw::fresh_session(&mut rig);
    r1.attach(1, true, 0, b"x");
    rig.server.poll(rig.now);
    let sock1 = rig.pc_sock(1);
    r1.handle.tear();
    rig.server.poll(rig.now);
    rig.now += 100;
    let (r2, s2, _) = Raw::fresh_session(&mut rig);
    r2.handle.tear();
    rig.server.poll(rig.now);
    rig.now += 100;
    let (r3, s3, _) = Raw::fresh_session(&mut rig);
    r3.handle.tear();
    rig.server.poll(rig.now);
    rig.now += 100;
    assert_eq!(rig.server.session_count(), 3);

    // A fourth session evicts an empty one, the one attached least recently: s2, even
    // though s1 detached before it.
    let (r4, s4, _) = Raw::fresh_session(&mut rig);
    let ids = rig.server.session_ids();
    assert_eq!(ids.len(), 3);
    assert!(!ids.contains(&s2), "s2 evicted");
    assert!(ids.contains(&s1) && ids.contains(&s3) && ids.contains(&s4));
    assert!(!sock1.is_closed());

    // Next the other empty session, and only then the one with a stream.
    rig.now += 100;
    let (_r5, s5, _) = Raw::fresh_session(&mut rig);
    assert!(!rig.server.session_ids().contains(&s3), "s3 evicted");
    assert!(rig.server.session_ids().contains(&s1));
    assert!(!sock1.is_closed());
    rig.now += 100;
    let (_r6, s6, _) = Raw::fresh_session(&mut rig);
    assert!(!rig.server.session_ids().contains(&s1), "s1 evicted last");
    assert!(sock1.is_closed(), "its TCP socket closed with it");

    // Every session attached: a new Hello is refused with `limit`.
    assert_eq!(rig.server.session_count(), 3);
    let mut r7 = Raw::new(&mut rig);
    r7.hello(None, None, &[]);
    rig.server.poll(rig.now);
    assert_eq!(
        r7.frames(),
        vec![Control::Refused {
            reason: RefuseReason::Limit
        }]
    );
    assert_eq!(rig.server.session_count(), 3);
    assert!(rig.server.session_ids().contains(&s4));
    assert!(rig.server.session_ids().contains(&s5));
    assert!(rig.server.session_ids().contains(&s6));
    r4.handle.tear();
}
