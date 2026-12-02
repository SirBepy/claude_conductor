//! Round 4 of the Bridge v2 build: a seeded random-fault soak.
//!
//! A real client and server run over the in-memory carrier while a seeded generator pushes
//! bytes both ways, opens streams, half-closes them, tears and supersedes connections, makes
//! a direction deaf, slows and refuses writes, caps the peer's streams and stalls local
//! sockets. When the faults stop, every stream's bytes must equal its input exactly once and
//! no stream may have been reset. A failure names its seed: the run is replayed from it
//! alone.

mod common;

use common::Rig;
use link_session::carrier::mem::{Handle, MemSocket};
use link_session::chaos::{heal_soft_faults, Fault, Rng};
use link_session::client::{ClientEvent, ClientState};
use link_session::wire::StreamKind;

const MAX_STREAMS: usize = 8;

struct St {
    sid: u32,
    phone: MemSocket,
    /// Every byte the phone application sent, and every byte the PC application sent.
    up: Vec<u8>,
    down: Vec<u8>,
    up_eof: bool,
    down_eof: bool,
}

struct Soak {
    seed: u64,
    rig: Rig,
    rng: Rng,
    handle: Option<Handle>,
    streams: Vec<St>,
    /// Iterations until a deaf connection is torn: on a real carrier a deaf path ends in a
    /// dead connection, the phone's watchdog redials.
    deaf_for: Option<u32>,
    handshaking_for: u32,
    events: Vec<ClientEvent>,
}

impl Soak {
    fn new(seed: u64) -> Soak {
        let mut rig = Rig::new();
        let handle = rig.dial().0;
        let mut s = Soak {
            seed,
            rig,
            rng: Rng::new(seed),
            handle: Some(handle),
            streams: Vec::new(),
            deaf_for: None,
            handshaking_for: 0,
            events: Vec::new(),
        };
        s.settle();
        s
    }

    fn settle(&mut self) {
        for _ in 0..50_000 {
            let a = self.rig.client.poll(self.rig.now);
            let b = self.rig.server.poll(self.rig.now);
            if !a && !b {
                return;
            }
        }
        panic!("seed {:#x}: the engines never went quiet", self.seed);
    }

    fn dial(&mut self) {
        self.handle = Some(self.rig.dial().0);
        self.deaf_for = None;
        self.handshaking_for = 0;
    }

    fn tear(&mut self) {
        if let Some(h) = &self.handle {
            h.tear();
        }
        self.deaf_for = None;
    }

    fn pick(&mut self) -> Option<usize> {
        if self.streams.is_empty() {
            None
        } else {
            Some(self.rng.below(self.streams.len() as u64) as usize)
        }
    }

    fn act(&mut self) {
        let roll = self.rng.below(100);
        match roll {
            0..=29 => {
                if let Some(i) = self.pick() {
                    if !self.streams[i].up_eof {
                        let n = 1 + self.rng.below(3000) as usize;
                        let data = self.rng.bytes(n);
                        self.streams[i].phone.push_input(&data);
                        self.streams[i].up.extend(data);
                    }
                }
            }
            30..=54 => {
                if let Some(i) = self.pick() {
                    let sid = self.streams[i].sid;
                    if let (false, Some(pc)) = (self.streams[i].down_eof, self.rig.up.socket(sid)) {
                        let n = 1 + self.rng.below(3000) as usize;
                        let data = self.rng.bytes(n);
                        pc.push_input(&data);
                        self.streams[i].down.extend(data);
                    }
                }
            }
            55..=62 if self.streams.len() < MAX_STREAMS => {
                let kind = if self.rng.chance(25) {
                    StreamKind::Ws
                } else {
                    StreamKind::Req
                };
                let (sid, phone) = self.rig.open_kind(kind);
                self.streams.push(St {
                    sid,
                    phone,
                    up: Vec::new(),
                    down: Vec::new(),
                    up_eof: false,
                    down_eof: false,
                });
            }
            63..=77 => {
                if let Some(h) = self.handle.clone() {
                    let fault = Fault::random(&mut self.rng);
                    fault.apply(&h);
                    if matches!(fault, Fault::Deaf(_)) {
                        self.deaf_for = Some(4 + self.rng.below(10) as u32);
                    }
                }
            }
            78..=84 => {
                if let Some(h) = &self.handle {
                    heal_soft_faults(h);
                }
            }
            85..=88 => self.dial(),
            89..=91 => {
                // Rare, so most streams keep carrying traffic through the whole run.
                if !self.rng.chance(8) {
                    return;
                }
                if let Some(i) = self.pick() {
                    let sid = self.streams[i].sid;
                    if self.rng.chance(50) {
                        if !self.streams[i].up_eof {
                            self.streams[i].phone.push_eof();
                            self.streams[i].up_eof = true;
                        }
                    } else if let (false, Some(pc)) =
                        (self.streams[i].down_eof, self.rig.up.socket(sid))
                    {
                        pc.push_eof();
                        self.streams[i].down_eof = true;
                    }
                }
            }
            92..=95 => {
                if let Some(i) = self.pick() {
                    let limit = if self.rng.chance(60) { Some(0) } else { None };
                    self.streams[i].phone.set_write_limit(limit);
                    if let Some(pc) = self.rig.up.socket(self.streams[i].sid) {
                        pc.set_write_limit(limit);
                    }
                }
            }
            _ => {}
        }
    }

    fn maintain(&mut self) {
        match self.rig.client.state() {
            ClientState::Idle => {
                self.handshaking_for = 0;
                if self.rng.chance(60) {
                    self.dial();
                }
            }
            ClientState::Handshaking => {
                // A handshake whose frames were swallowed ends like a real one: timeout.
                self.handshaking_for += 1;
                if self.handshaking_for > 12 {
                    self.tear();
                    self.handshaking_for = 0;
                }
            }
            ClientState::Attached => self.handshaking_for = 0,
        }
        if let Some(n) = self.deaf_for {
            if n == 0 {
                self.tear();
            } else {
                self.deaf_for = Some(n - 1);
            }
        }
    }

    fn step(&mut self) {
        self.act();
        self.maintain();
        self.rig.now += 1 + self.rng.below(400);
        self.settle();
        self.events.extend(self.rig.client.drain_events());
    }

    /// Stops the faults, lets everything drain and checks every stream.
    fn finish(&mut self) {
        if let Some(h) = &self.handle {
            heal_soft_faults(h);
        }
        for st in &self.streams {
            st.phone.set_write_limit(None);
            if let Some(pc) = self.rig.up.socket(st.sid) {
                pc.set_write_limit(None);
            }
        }
        if self.deaf_for.is_some() {
            self.tear();
        }
        for _ in 0..600 {
            if self.rig.client.state() == ClientState::Idle {
                self.dial();
            }
            if self.rig.client.state() == ClientState::Handshaking {
                self.handshaking_for += 1;
                if self.handshaking_for > 12 {
                    self.tear();
                    self.handshaking_for = 0;
                }
            }
            self.rig.now += 300;
            self.settle();
            self.events.extend(self.rig.client.drain_events());
        }

        let seed = self.seed;
        for st in &self.streams {
            let pc = self.rig.up.socket(st.sid).unwrap_or_else(|| {
                panic!("seed {seed:#x}: stream {} never reached the PC", st.sid)
            });
            assert!(
                pc.output() == st.up,
                "seed {seed:#x}: stream {} up: got {} bytes, want {}",
                st.sid,
                pc.output().len(),
                st.up.len()
            );
            assert!(
                st.phone.output() == st.down,
                "seed {seed:#x}: stream {} down: got {} bytes, want {}",
                st.sid,
                st.phone.output().len(),
                st.down.len()
            );
            if st.up_eof {
                assert_eq!(
                    pc.shutdown_at(),
                    Some(st.up.len()),
                    "seed {seed:#x}: stream {} up half-close",
                    st.sid
                );
            } else {
                assert_eq!(pc.shutdown_at(), None, "seed {seed:#x}: early half-close");
            }
            if st.down_eof {
                assert_eq!(
                    st.phone.shutdown_at(),
                    Some(st.down.len()),
                    "seed {seed:#x}: stream {} down half-close",
                    st.sid
                );
            } else {
                assert_eq!(
                    st.phone.shutdown_at(),
                    None,
                    "seed {seed:#x}: early half-close"
                );
            }
            assert_eq!(st.phone.input_left(), 0, "seed {seed:#x}: phone input left");
            assert_eq!(pc.input_left(), 0, "seed {seed:#x}: PC input left");
        }
        let failed: Vec<&ClientEvent> = self
            .events
            .iter()
            .filter(|e| matches!(e, ClientEvent::StreamReset { .. } | ClientEvent::Refused(_)))
            .collect();
        assert!(failed.is_empty(), "seed {seed:#x}: {failed:?}");
        assert_eq!(self.rig.client.stats().streams_reset, 0, "seed {seed:#x}");
        assert_eq!(self.rig.client.stats().offset_resets, 0, "seed {seed:#x}");
        assert_eq!(self.rig.server.stats().streams_reset, 0, "seed {seed:#x}");
        assert_eq!(self.rig.server.stats().offset_resets, 0, "seed {seed:#x}");
        assert_eq!(self.rig.server.session_count(), 1, "seed {seed:#x}");
    }
}

/// What a soak run actually exercised, so a green run cannot be a quiet one.
struct Coverage {
    resumes: usize,
    bytes: usize,
    streams: usize,
    half_closes: usize,
}

fn soak(seed: u64, iterations: usize) -> Coverage {
    let mut s = Soak::new(seed);
    for _ in 0..iterations {
        s.step();
    }
    s.finish();
    Coverage {
        resumes: s
            .events
            .iter()
            .filter(|e| matches!(e, ClientEvent::Attached { resumed: true }))
            .count(),
        bytes: s.streams.iter().map(|st| st.up.len() + st.down.len()).sum(),
        streams: s.streams.len(),
        half_closes: s
            .streams
            .iter()
            .map(|st| usize::from(st.up_eof) + usize::from(st.down_eof))
            .sum(),
    }
}

#[test]
fn soak_10k_iterations_deliver_every_byte_exactly_once() {
    let c = soak(0x5eed_c4a0, 10_000);
    eprintln!(
        "soak coverage: {} resumes, {} bytes, {} streams, {} half-closes",
        c.resumes, c.bytes, c.streams, c.half_closes
    );
    assert!(c.resumes >= 200, "only {} resumes", c.resumes);
    assert!(c.bytes >= 1_000_000, "only {} bytes", c.bytes);
    assert!(c.streams == MAX_STREAMS && c.half_closes >= 4);
}

#[test]
fn soak_many_short_seeds() {
    for seed in 1..=60u64 {
        soak(seed, 500);
    }
}
