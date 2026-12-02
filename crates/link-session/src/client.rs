//! The phone end of a session (design 3.2 to 3.5): `Hello`, resume, per-stream attach and
//! replay.
//!
//! The owner dials, hands each connection to [`Client::attach_carrier`], opens one logical
//! stream per loopback socket with [`Client::open_stream`] and drives everything with
//! [`Client::poll`]. A lost connection is `Detached`; the owner dials again and the same
//! `attach_carrier` resumes the session.

use crate::carrier::{Carrier, CloseReason, DataStatus, Socket};
use crate::engine::{ControlChannel, Millis, StreamPipe, PING_EVERY_MS, REATTACH_RETRY_MS};
use crate::flow::{overflows, SessionBudget, Stats};
use crate::wire::{
    encode_frame, AttachHeader, AttachOk, Control, FrameReader, RefuseReason, ResetReason,
    StreamKind, Token, ATTACH_OK_LEN, PROTOCOL_VERSION,
};
use crate::{MAX_LOGICAL_STREAMS, SESSION_RING_BUDGET, STREAM_RING_CAP};
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub device: String,
    pub stream_ring: usize,
    /// Sum of the up rings the phone may hold (design 3.4).
    pub session_ring: usize,
    pub max_streams: usize,
}

impl ClientConfig {
    pub fn new(device: impl Into<String>) -> Self {
        ClientConfig {
            device: device.into(),
            stream_ring: STREAM_RING_CAP,
            session_ring: SESSION_RING_BUDGET,
            max_streams: MAX_LOGICAL_STREAMS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientState {
    /// No connection: the owner should dial.
    Idle,
    /// `Hello` sent, no `Welcome` yet.
    Handshaking,
    Attached,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientEvent {
    Attached {
        resumed: bool,
    },
    /// The connection is gone; the session may still be resumable.
    Detached,
    /// The PC refused the `Hello`. Every stream was reset and the next dial starts a new
    /// session.
    Refused(RefuseReason),
    /// A logical stream ended; its socket was closed.
    StreamReset {
        sid: u32,
        reason: ResetReason,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    TooManyStreams,
}

struct CStream<S: Socket> {
    pipe: StreamPipe<S>,
    /// The stream's first `Attach` was written. Until then it is `new`.
    attached_once: bool,
    /// Collected bytes of the `AttachOk` still owed by the PC on the current data stream.
    awaiting_ok: Option<Vec<u8>>,
    /// When to try to attach again after the data stream failed on a live connection.
    retry_at: Option<Millis>,
}

pub struct Client<C: Carrier, S: Socket> {
    cfg: ClientConfig,
    carrier: Option<C>,
    state: ClientState,
    reader: FrameReader,
    session: Option<String>,
    token: Option<Token>,
    ctl: ControlChannel,
    streams: BTreeMap<u32, CStream<S>>,
    next_sid: u32,
    events: Vec<ClientEvent>,
    last_ping: Millis,
    /// The current `Hello` carries a session: data streams may attach before `Welcome`.
    /// A fresh session waits for its `Welcome`, so a stream is never created on a session
    /// the phone may never learn about (a request would run twice).
    resuming: bool,
    stats: Stats,
}

impl<C: Carrier, S: Socket> Client<C, S> {
    pub fn new(cfg: ClientConfig) -> Self {
        Client {
            cfg,
            carrier: None,
            state: ClientState::Idle,
            reader: FrameReader::new(),
            session: None,
            token: None,
            ctl: ControlChannel::default(),
            streams: BTreeMap::new(),
            next_sid: 1,
            events: Vec::new(),
            last_ping: 0,
            resuming: false,
            stats: Stats::default(),
        }
    }

    pub fn state(&self) -> ClientState {
        self.state
    }

    /// Scoreboard counters (design section 6).
    pub fn stats(&self) -> Stats {
        self.stats
    }

    /// The ring high-water mark since the last call, for a scoreboard window.
    pub fn take_ring_hi(&mut self) -> u64 {
        std::mem::take(&mut self.stats.ring_hi_bytes)
    }

    pub fn session_id(&self) -> Option<&str> {
        self.session.as_deref()
    }

    pub fn token(&self) -> Option<&Token> {
        self.token.as_ref()
    }

    pub fn stream_ids(&self) -> Vec<u32> {
        self.streams.keys().copied().collect()
    }

    pub fn drain_events(&mut self) -> Vec<ClientEvent> {
        std::mem::take(&mut self.events)
    }

    /// Takes a freshly dialed connection: sends `Hello` (resuming the session if there is
    /// one) and, when resuming, attaches every live stream at once. A previous connection
    /// is dropped, alive or not.
    pub fn attach_carrier(&mut self, carrier: C, now: Millis) {
        for st in self.streams.values_mut() {
            st.pipe.unbind();
            st.awaiting_ok = None;
            st.retry_at = None;
        }
        self.carrier = Some(carrier);
        self.reader = FrameReader::new();
        self.state = ClientState::Handshaking;
        self.last_ping = now;
        self.resuming = self.session.is_some();
        let hello = Control::Hello {
            v: PROTOCOL_VERSION,
            device: self.cfg.device.clone(),
            session: self.session.clone(),
            token: self.token.clone(),
            ctl_seen: self.ctl.seen(),
            live: self.streams.keys().copied().collect(),
        };
        if let (Some(car), Ok(bytes)) = (self.carrier.as_mut(), encode_frame(&hello)) {
            car.ctl_write(&bytes);
        }
        if self.resuming {
            self.bind_all(now);
        }
    }

    /// Opens a logical stream over `sock`, a freshly accepted loopback socket.
    pub fn open_stream(
        &mut self,
        kind: StreamKind,
        sock: S,
        now: Millis,
    ) -> Result<u32, OpenError> {
        if self.streams.len() >= self.cfg.max_streams {
            return Err(OpenError::TooManyStreams);
        }
        let sid = self.next_sid;
        self.next_sid += 1;
        self.streams.insert(
            sid,
            CStream {
                pipe: StreamPipe::new(sid, kind, sock, self.cfg.stream_ring),
                attached_once: false,
                awaiting_ok: None,
                retry_at: None,
            },
        );
        if self.can_attach() {
            self.bind_one(sid, now);
        }
        Ok(sid)
    }

    /// The loopback socket closed. With a live connection the PC is told; during a detach
    /// nothing can be delivered, and `Hello.live` closes the stream on the PC at resume.
    pub fn close_stream(&mut self, sid: u32) {
        let Some(mut st) = self.streams.remove(&sid) else {
            return;
        };
        st.pipe.sock.close();
        reset_data(&mut self.carrier, &st);
        if self.state != ClientState::Idle {
            let attached = self.state == ClientState::Attached;
            self.ctl.send(
                attached_only(&mut self.carrier, attached),
                Control::Reset {
                    c: 0,
                    sid,
                    reason: ResetReason::App,
                },
                true,
            );
        }
    }

    fn can_attach(&self) -> bool {
        match self.state {
            ClientState::Idle => false,
            ClientState::Handshaking => self.resuming,
            ClientState::Attached => true,
        }
    }

    fn bind_all(&mut self, now: Millis) {
        let sids: Vec<u32> = self.streams.keys().copied().collect();
        for sid in sids {
            self.bind_one(sid, now);
        }
    }

    fn bind_one(&mut self, sid: u32, now: Millis) {
        let (Some(car), Some(st)) = (self.carrier.as_mut(), self.streams.get_mut(&sid)) else {
            return;
        };
        bind(car, st, now);
    }

    /// Runs the state machine once; returns whether anything moved.
    pub fn poll(&mut self, now: Millis) -> bool {
        let mut progress = false;

        if let Some(car) = self.carrier.as_mut() {
            let mut raw = Vec::new();
            car.ctl_read(&mut raw);
            if !raw.is_empty() {
                self.reader.push(&raw);
                progress = true;
            }
        }
        loop {
            match self.reader.next_frame() {
                Ok(Some(frame)) => {
                    self.on_frame(frame, now);
                    progress = true;
                }
                Ok(None) => break,
                Err(_) => {
                    self.close_carrier(CloseReason::Protocol);
                    break;
                }
            }
        }

        if self.carrier.as_ref().is_some_and(|c| !c.is_open()) {
            self.detach();
            progress = true;
        }

        let attached = self.state == ClientState::Attached;
        if attached && now.saturating_sub(self.last_ping) >= PING_EVERY_MS {
            self.last_ping = now;
            self.ctl
                .send(self.carrier.as_mut(), Control::Ping { c: 0, t: now }, false);
        }

        progress |= self.poll_streams(now);
        progress
    }

    fn poll_streams(&mut self, now: Millis) -> bool {
        let can_attach = self.can_attach();
        let attached = self.state == ClientState::Attached;
        let Client {
            cfg,
            carrier,
            streams,
            ctl,
            events,
            stats,
            ..
        } = self;
        let mut progress = false;
        let mut ended: Vec<(u32, ResetReason)> = Vec::new();
        let used: usize = streams.values().map(|st| st.pipe.tx.len()).sum();
        let mut budget = SessionBudget::new(cfg.session_ring, used);

        for (sid, st) in streams.iter_mut() {
            progress |= st.pipe.pump_socket(&mut budget);
            if overflows(st.pipe.kind, attached, st.pipe.tx.is_full()) {
                ended.push((*sid, ResetReason::Overflow));
                continue;
            }
            if let Some(end) = st.pipe.take_end() {
                ctl.send(
                    attached_only(carrier, attached),
                    Control::End {
                        c: 0,
                        sid: *sid,
                        up_final: Some(end),
                        down_final: None,
                    },
                    true,
                );
                progress = true;
            }
            let Some(car) = carrier.as_mut() else {
                continue;
            };
            if !can_attach {
                continue;
            }
            if st.pipe.data.is_none() {
                if st.retry_at.is_some_and(|t| now >= t) {
                    st.retry_at = None;
                    bind(car, st, now);
                    progress = true;
                }
                continue;
            }

            // Flushes the attach header; the ring itself waits for `AttachOk`.
            progress |= st.pipe.pump_out(car);
            if let Some(buf) = st.awaiting_ok.as_mut() {
                let id = st.pipe.data.expect("bound");
                let mut got = Vec::new();
                let status = car.data_read(id, ATTACH_OK_LEN - buf.len(), &mut got);
                progress |= !got.is_empty();
                buf.extend(got);
                if buf.len() == ATTACH_OK_LEN {
                    let ok = AttachOk::decode(buf);
                    st.awaiting_ok = None;
                    match ok {
                        Ok(AttachOk { up_recv })
                            if up_recv >= st.pipe.tx.acked() && up_recv <= st.pipe.tx.written() =>
                        {
                            st.pipe.ack_tx(up_recv).expect("range checked");
                            st.pipe.tx_sent = up_recv;
                            st.pipe.tx_on = true;
                            if attached {
                                send_ack(ctl, car, &mut st.pipe);
                            }
                        }
                        _ => {
                            // The PC claims bytes that were never sent, or fewer than it
                            // already acknowledged: the stream cannot be trusted.
                            ended.push((*sid, ResetReason::Offset));
                            continue;
                        }
                    }
                    progress = true;
                } else if status != DataStatus::Open {
                    lose_attachment(st, now);
                    progress = true;
                    continue;
                } else {
                    continue;
                }
            }

            progress |= st.pipe.pump_out(car);
            let (moved, status) = st.pipe.pump_in(car);
            progress |= moved;
            if status == DataStatus::Closed {
                lose_attachment(st, now);
                progress = true;
                continue;
            }
            if attached && st.pipe.pacer.due(st.pipe.rx_delivered, now) {
                send_ack(ctl, car, &mut st.pipe);
                progress = true;
            }
        }

        for (sid, reason) in ended {
            if let Some(mut st) = streams.remove(&sid) {
                st.pipe.sock.close();
                reset_data(carrier, &st);
            }
            ctl.send(
                attached_only(carrier, attached),
                Control::Reset { c: 0, sid, reason },
                true,
            );
            events.push(ClientEvent::StreamReset { sid, reason });
            stats.count_reset(reason);
            progress = true;
        }
        let used_now: usize = streams.values().map(|st| st.pipe.tx.len()).sum();
        stats.observe_ring(used_now);
        progress
    }

    fn on_frame(&mut self, frame: Control, now: Millis) {
        match frame {
            Control::Welcome {
                session,
                token,
                resumed,
                ctl_seen,
                ..
            } => {
                if self.state != ClientState::Handshaking || (self.resuming && !resumed) {
                    self.close_carrier(CloseReason::Protocol);
                    return;
                }
                self.session = Some(session);
                self.token = Some(token);
                self.state = ClientState::Attached;
                self.last_ping = now;
                if let Some(car) = self.carrier.as_mut() {
                    self.ctl.resend(ctl_seen, car);
                }
                if !self.resuming {
                    self.bind_all(now);
                }
                self.events.push(ClientEvent::Attached { resumed });
            }
            Control::Refused { reason } => {
                self.close_carrier(CloseReason::Refused);
                self.reset_session(reason);
            }
            other => {
                if self.state != ClientState::Attached && self.state != ClientState::Handshaking {
                    return;
                }
                if !self.ctl.accept(&other) {
                    return;
                }
                match other {
                    Control::Ack { sid, up, .. } => {
                        let bad = self
                            .streams
                            .get_mut(&sid)
                            .is_some_and(|st| st.pipe.ack_tx(up).is_err());
                        if bad {
                            self.end_stream(sid, ResetReason::Offset, true);
                        }
                    }
                    Control::Reset { sid, reason, .. } => self.end_stream(sid, reason, false),
                    Control::Ping { t, .. } => {
                        self.ctl
                            .send(self.carrier.as_mut(), Control::Pong { c: 0, t }, false)
                    }
                    Control::End {
                        sid, down_final, ..
                    } => {
                        if let (Some(st), Some(end)) = (self.streams.get_mut(&sid), down_final) {
                            st.pipe.half.on_end(end);
                        }
                    }
                    Control::Pong { .. } => {}
                    Control::Hello { .. } | Control::Welcome { .. } | Control::Refused { .. } => {}
                }
            }
        }
    }

    fn end_stream(&mut self, sid: u32, reason: ResetReason, tell_peer: bool) {
        let Some(mut st) = self.streams.remove(&sid) else {
            return;
        };
        st.pipe.sock.close();
        reset_data(&mut self.carrier, &st);
        if tell_peer {
            let attached = self.state == ClientState::Attached;
            self.ctl.send(
                attached_only(&mut self.carrier, attached),
                Control::Reset { c: 0, sid, reason },
                true,
            );
        }
        self.events.push(ClientEvent::StreamReset { sid, reason });
        self.stats.count_reset(reason);
    }

    fn close_carrier(&mut self, reason: CloseReason) {
        if let Some(car) = self.carrier.as_mut() {
            car.close(reason);
        }
    }

    /// The connection is gone; streams keep their rings and offsets for the resume.
    fn detach(&mut self) {
        self.carrier = None;
        let was = self.state;
        self.state = ClientState::Idle;
        for st in self.streams.values_mut() {
            st.pipe.unbind();
            st.awaiting_ok = None;
            st.retry_at = None;
        }
        if was != ClientState::Idle {
            self.events.push(ClientEvent::Detached);
        }
    }

    /// The PC does not know this session: every stream dies with it and the next dial
    /// starts a new session.
    fn reset_session(&mut self, reason: RefuseReason) {
        self.carrier = None;
        self.state = ClientState::Idle;
        self.session = None;
        self.token = None;
        self.ctl = ControlChannel::default();
        for (sid, mut st) in std::mem::take(&mut self.streams) {
            st.pipe.sock.close();
            self.events.push(ClientEvent::StreamReset {
                sid,
                reason: ResetReason::Refused,
            });
        }
        self.events.push(ClientEvent::Refused(reason));
    }
}

/// Opens a data stream for `st` and queues its attach header. A stream attaches as new
/// exactly once; every later attach is a re-attach that waits for `AttachOk` before it
/// replays (design 3.3).
fn bind<C: Carrier, S: Socket>(car: &mut C, st: &mut CStream<S>, now: Millis) {
    let Some(id) = car.open_data() else {
        st.retry_at = Some(now + REATTACH_RETRY_MS);
        return;
    };
    let new = !st.attached_once;
    st.attached_once = true;
    let header = AttachHeader {
        sid: st.pipe.sid,
        new,
        kind: st.pipe.kind,
        rx_down: st.pipe.rx_delivered,
    };
    st.pipe.unbind();
    st.pipe.data = Some(id);
    st.pipe.head.extend_from_slice(&header.encode());
    if new {
        st.pipe.tx_sent = 0;
        st.pipe.tx_on = true;
        st.awaiting_ok = None;
    } else {
        st.pipe.tx_on = false;
        st.awaiting_ok = Some(Vec::new());
    }
}

/// The carrier a control frame may be written to right now. Before `Welcome` a frame only
/// takes its sequence number and joins the resend log: the server judges a frame a
/// duplicate when its `c` is at or below the highest seen, so a new frame written ahead
/// of the resend would make the server drop older frames the log re-sends at `Welcome`.
fn attached_only<C: Carrier>(carrier: &mut Option<C>, attached: bool) -> Option<&mut C> {
    if attached {
        carrier.as_mut()
    } else {
        None
    }
}

/// Resets the data stream of a stream that is going away: left alone it would hold one of
/// the connection's stream slots until the connection dies.
fn reset_data<C: Carrier, S: Socket>(carrier: &mut Option<C>, st: &CStream<S>) {
    if let (Some(car), Some(id)) = (carrier.as_mut(), st.pipe.data) {
        car.data_reset(id);
    }
}

/// A data stream failed while the connection lives: try again shortly.
fn lose_attachment<S: Socket>(st: &mut CStream<S>, now: Millis) {
    st.pipe.unbind();
    st.awaiting_ok = None;
    st.retry_at = Some(now + REATTACH_RETRY_MS);
}

fn send_ack<C: Carrier, S: Socket>(
    ctl: &mut ControlChannel,
    car: &mut C,
    pipe: &mut StreamPipe<S>,
) {
    ctl.send(
        Some(car),
        Control::Ack {
            c: 0,
            sid: pipe.sid,
            up: pipe.tx.acked(),
            down: pipe.rx_delivered,
        },
        false,
    );
    pipe.pacer.sent(pipe.rx_delivered);
}
