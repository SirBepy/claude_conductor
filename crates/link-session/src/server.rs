//! The PC end of a session (design 3.2 to 3.5): connections, `Hello` handling with token
//! rotation, supersede, per-stream attach and replay, tombstones and grace.
//!
//! One [`Server`] holds every session of the daemon and every live connection. It is
//! driven by [`Server::poll`]; the caller adds each accepted connection with
//! [`Server::add_connection`].

use crate::carrier::{Carrier, CloseReason, DataId, DataStatus, Entropy, Socket, Upstream};
use crate::engine::{
    new_session_id, new_token, token_eq, AckPacer, ControlChannel, Millis, StreamPipe, DEAD_PEER_MS,
};
use crate::flow::{overflows, SessionBudget, Stats};
use crate::wire::{
    encode_frame, AttachHeader, AttachOk, Control, FrameReader, RefuseReason, ResetReason,
    RingSizes, Token, ATTACH_HEADER_LEN, PROTOCOL_VERSION,
};
use crate::{MAX_LOGICAL_STREAMS, MAX_SESSIONS, SESSION_RING_BUDGET, STREAM_RING_CAP};
use std::collections::BTreeMap;

/// Handle of one connection inside a [`Server`].
pub type ConnId = u64;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// `Welcome.grace_s`: how long a detached session with streams is kept.
    pub grace_s: u32,
    /// How long a detached session with no streams is kept (design 3.4: 10 s, not 120 s).
    pub empty_grace_ms: Millis,
    /// How long the previous token stays valid after a rotation (design 3.4).
    pub prev_token_ms: Millis,
    /// How long a data stream may wait for its `Hello`, or for its header, before it is
    /// reset (design 3.1).
    pub attach_hold_ms: Millis,
    /// How long a connection may stay without a `Hello`.
    pub hello_timeout_ms: Millis,
    /// A connection with no frame for this long is closed.
    pub dead_peer_ms: Millis,
    pub stream_ring: usize,
    pub session_ring: u64,
    pub max_streams: usize,
    /// Sessions the daemon holds; past it the least recently attached detached session
    /// is evicted, and a `Hello` is refused with `limit` only when all are attached
    /// (design 3.4).
    pub max_sessions: usize,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            grace_s: 120,
            empty_grace_ms: 10_000,
            prev_token_ms: 10_000,
            attach_hold_ms: 3_000,
            hello_timeout_ms: 10_000,
            dead_peer_ms: DEAD_PEER_MS,
            stream_ring: STREAM_RING_CAP,
            session_ring: SESSION_RING_BUDGET as u64,
            max_streams: MAX_LOGICAL_STREAMS,
            max_sessions: MAX_SESSIONS,
        }
    }
}

/// A data stream whose header is not complete yet, or whose connection has no `Hello`
/// yet.
struct Held {
    data: DataId,
    buf: Vec<u8>,
    since: Millis,
}

struct Conn<C> {
    carrier: C,
    reader: FrameReader,
    opened: Millis,
    last_rx: Millis,
    /// Set once a `Hello` was accepted: the session this connection serves.
    session: Option<String>,
    held: Vec<Held>,
}

struct Session<S: Socket> {
    id: String,
    token: Token,
    /// The token before the last rotation, valid until its expiry or until `token` is
    /// first presented, so a `Welcome` lost in flight cannot strand the phone.
    prev: Option<(Token, Millis)>,
    conn: Option<ConnId>,
    streams: BTreeMap<u32, StreamPipe<S>>,
    /// Streams that were reset or closed, kept until the session dies: an `Attach` for
    /// one is answered with the same `Reset`.
    tombstones: BTreeMap<u32, ResetReason>,
    ctl: ControlChannel,
    /// When the session last lost its connection (or was created): the "last attached"
    /// time eviction orders by.
    detached_since: Option<Millis>,
    /// `End` offsets that arrived on the control stream before their stream's `Attach`
    /// was processed; applied when the stream is created.
    pending_ends: BTreeMap<u32, u64>,
}

impl<S: Socket> Session<S> {
    /// Ends a stream for good: closes its socket and remembers why. Returns the data
    /// stream it was attached to, which the caller resets on the carrier: a QUIC stream
    /// nobody reads or resets would hold one of the connection's stream slots until the
    /// connection dies.
    #[must_use]
    fn end_stream(&mut self, sid: u32, reason: ResetReason) -> Option<DataId> {
        let data = self.streams.remove(&sid).and_then(|mut pipe| {
            pipe.sock.close();
            pipe.data
        });
        self.tombstones.insert(sid, reason);
        self.pending_ends.remove(&sid);
        data
    }

    fn detach(&mut self, now: Millis) {
        self.conn = None;
        self.detached_since = Some(now);
        for pipe in self.streams.values_mut() {
            pipe.unbind();
        }
    }
}

pub struct Server<C: Carrier, U: Upstream, E: Entropy> {
    cfg: ServerConfig,
    upstream: U,
    entropy: E,
    conns: BTreeMap<ConnId, Conn<C>>,
    next_conn: ConnId,
    sessions: BTreeMap<String, Session<U::Sock>>,
    stats: Stats,
}

impl<C: Carrier, U: Upstream, E: Entropy> Server<C, U, E> {
    pub fn new(cfg: ServerConfig, upstream: U, entropy: E) -> Self {
        Server {
            cfg,
            upstream,
            entropy,
            conns: BTreeMap::new(),
            next_conn: 1,
            sessions: BTreeMap::new(),
            stats: Stats::default(),
        }
    }

    /// Scoreboard counters, summed over every session.
    pub fn stats(&self) -> Stats {
        self.stats
    }

    /// Adds an accepted connection. It serves nothing until its `Hello` is accepted.
    pub fn add_connection(&mut self, carrier: C, now: Millis) -> ConnId {
        let id = self.next_conn;
        self.next_conn += 1;
        self.conns.insert(
            id,
            Conn {
                carrier,
                reader: FrameReader::new(),
                opened: now,
                last_rx: now,
                session: None,
                held: Vec::new(),
            },
        );
        id
    }

    pub fn connection_count(&self) -> usize {
        self.conns.len()
    }

    pub fn session_ids(&self) -> Vec<String> {
        self.sessions.keys().cloned().collect()
    }

    pub fn session_count(&self) -> usize {
        self.sessions.len()
    }

    /// The connection a session is attached to, if any.
    pub fn attached_conn(&self, session: &str) -> Option<ConnId> {
        self.sessions.get(session).and_then(|s| s.conn)
    }

    pub fn stream_ids(&self, session: &str) -> Vec<u32> {
        self.sessions
            .get(session)
            .map(|s| s.streams.keys().copied().collect())
            .unwrap_or_default()
    }

    pub fn tombstone(&self, session: &str, sid: u32) -> Option<ResetReason> {
        self.sessions
            .get(session)
            .and_then(|s| s.tombstones.get(&sid).copied())
    }

    /// The PC side ended a stream (its TCP socket closed): the phone is told with a
    /// `Reset` and a later `Attach` for it gets the same answer.
    pub fn close_stream(&mut self, session: &str, sid: u32, reason: ResetReason) {
        let Some(s) = self.sessions.get_mut(session) else {
            return;
        };
        if !s.streams.contains_key(&sid) {
            return;
        }
        let data = s.end_stream(sid, reason);
        let mut carrier = s
            .conn
            .and_then(|c| self.conns.get_mut(&c))
            .map(|c| &mut c.carrier);
        if let (Some(car), Some(data)) = (carrier.as_deref_mut(), data) {
            car.data_reset(data);
        }
        s.ctl
            .send(carrier, Control::Reset { c: 0, sid, reason }, true);
        self.stats.count_reset(reason);
    }

    /// Runs every state machine once. Returns whether anything moved, so a test loop can
    /// run until quiet.
    pub fn poll(&mut self, now: Millis) -> bool {
        let mut progress = false;

        // Control first: a `Hello` supersedes an old connection before any data of that
        // old connection is read in this pass.
        let ids: Vec<ConnId> = self.conns.keys().copied().collect();
        for id in &ids {
            progress |= self.poll_control(*id, now);
        }
        for id in &ids {
            progress |= self.poll_attach(*id, now);
        }
        progress |= self.drop_closed(now);

        let sids: Vec<String> = self.sessions.keys().cloned().collect();
        for sid in &sids {
            progress |= self.poll_session(sid, now);
        }
        progress |= self.expire(now);
        progress
    }

    /// Forgets connections that are gone and detaches their sessions.
    fn drop_closed(&mut self, now: Millis) -> bool {
        let gone: Vec<ConnId> = self
            .conns
            .iter()
            .filter(|(_, c)| !c.carrier.is_open())
            .map(|(id, _)| *id)
            .collect();
        for id in &gone {
            self.drop_conn(*id, now);
        }
        !gone.is_empty()
    }

    fn drop_conn(&mut self, id: ConnId, now: Millis) {
        let Some(conn) = self.conns.remove(&id) else {
            return;
        };
        if let Some(sid) = conn.session {
            if let Some(s) = self.sessions.get_mut(&sid) {
                if s.conn == Some(id) {
                    s.detach(now);
                }
            }
        }
    }

    fn close_conn(&mut self, id: ConnId, reason: CloseReason, now: Millis) {
        if let Some(conn) = self.conns.get_mut(&id) {
            conn.carrier.close(reason);
        }
        self.drop_conn(id, now);
    }

    fn poll_control(&mut self, id: ConnId, now: Millis) -> bool {
        let Some(conn) = self.conns.get_mut(&id) else {
            return false;
        };
        let mut raw = Vec::new();
        conn.carrier.ctl_read(&mut raw);
        let mut progress = false;
        let mut frames = Vec::new();
        if !raw.is_empty() {
            conn.last_rx = now;
            conn.reader.push(&raw);
            progress = true;
            loop {
                match conn.reader.next_frame() {
                    Ok(Some(f)) => frames.push(f),
                    Ok(None) => break,
                    Err(_) => {
                        self.close_conn(id, CloseReason::Protocol, now);
                        return true;
                    }
                }
            }
        }
        for frame in frames {
            if !self.conns.contains_key(&id) {
                break;
            }
            self.on_frame(id, frame, now);
        }
        // Timeouts: no Hello in time, or no frame for the dead-peer window.
        if let Some(conn) = self.conns.get(&id) {
            let idle = now.saturating_sub(conn.last_rx);
            let timed_out = if conn.session.is_some() {
                idle >= self.cfg.dead_peer_ms
            } else {
                now.saturating_sub(conn.opened) >= self.cfg.hello_timeout_ms
            };
            if timed_out {
                self.close_conn(id, CloseReason::Timeout, now);
                return true;
            }
        }
        progress
    }

    fn on_frame(&mut self, id: ConnId, frame: Control, now: Millis) {
        if let Control::Hello {
            v,
            session,
            token,
            ctl_seen,
            live,
            ..
        } = frame
        {
            self.on_hello(id, v, session, token, ctl_seen, live, now);
            return;
        }
        let Some(sess_id) = self.conns.get(&id).and_then(|c| c.session.clone()) else {
            // Any other frame before a `Hello` is a protocol error.
            self.close_conn(id, CloseReason::Protocol, now);
            return;
        };
        let Some(s) = self.sessions.get_mut(&sess_id) else {
            return;
        };
        if s.conn != Some(id) || !s.ctl.accept(&frame) {
            return;
        }
        let mut carrier = self.conns.get_mut(&id).map(|c| &mut c.carrier);
        match frame {
            Control::Ack { sid, down, .. } => {
                let bad = s
                    .streams
                    .get_mut(&sid)
                    .is_some_and(|p| p.ack_tx(down).is_err());
                if bad {
                    self.stats.count_reset(ResetReason::Offset);
                    let data = s.end_stream(sid, ResetReason::Offset);
                    if let (Some(car), Some(data)) = (carrier.as_deref_mut(), data) {
                        car.data_reset(data);
                    }
                    s.ctl.send(
                        carrier,
                        Control::Reset {
                            c: 0,
                            sid,
                            reason: ResetReason::Offset,
                        },
                        true,
                    );
                }
            }
            Control::Reset { sid, reason, .. } => {
                let data = s.end_stream(sid, reason);
                if let (Some(car), Some(data)) = (carrier, data) {
                    car.data_reset(data);
                }
            }
            Control::Ping { t, .. } => s.ctl.send(carrier, Control::Pong { c: 0, t }, false),
            Control::End { sid, up_final, .. } => {
                if let Some(end) = up_final {
                    if let Some(p) = s.streams.get_mut(&sid) {
                        p.half.on_end(end);
                    } else if !s.tombstones.contains_key(&sid)
                        && s.pending_ends.len() < 4 * self.cfg.max_streams
                    {
                        s.pending_ends.insert(sid, end);
                    }
                }
            }
            Control::Pong { .. } => {}
            Control::Hello { .. } | Control::Welcome { .. } | Control::Refused { .. } => {
                self.close_conn(id, CloseReason::Protocol, now);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn on_hello(
        &mut self,
        id: ConnId,
        v: u32,
        session: Option<String>,
        token: Option<Token>,
        ctl_seen: u64,
        live: Vec<u32>,
        now: Millis,
    ) {
        if self.conns.get(&id).is_some_and(|c| c.session.is_some()) {
            self.close_conn(id, CloseReason::Protocol, now);
            return;
        }
        if v != PROTOCOL_VERSION {
            return self.refuse(id, RefuseReason::V, now);
        }
        let (sess_id, resumed) = match session {
            None => {
                if self.sessions.len() >= self.cfg.max_sessions {
                    // A session whose connection already died but was not yet noticed
                    // is detached, not attached: count it as such before refusing.
                    self.drop_closed(now);
                    if !self.conns.contains_key(&id) {
                        return;
                    }
                    if self.sessions.len() >= self.cfg.max_sessions && !self.evict_one() {
                        return self.refuse(id, RefuseReason::Limit, now);
                    }
                }
                let sess_id = new_session_id(&mut self.entropy);
                let s = Session {
                    id: sess_id.clone(),
                    token: new_token(&mut self.entropy),
                    prev: None,
                    conn: None,
                    streams: BTreeMap::new(),
                    tombstones: BTreeMap::new(),
                    ctl: ControlChannel::default(),
                    detached_since: Some(now),
                    pending_ends: BTreeMap::new(),
                };
                self.sessions.insert(sess_id.clone(), s);
                (sess_id, false)
            }
            Some(sess_id) => {
                let Some(s) = self.sessions.get_mut(&sess_id) else {
                    return self.refuse(id, RefuseReason::Unknown, now);
                };
                let Some(presented) = token else {
                    return self.refuse(id, RefuseReason::Token, now);
                };
                if s.prev.as_ref().is_some_and(|(_, exp)| *exp <= now) {
                    s.prev = None;
                }
                if token_eq(&presented, &s.token) {
                    // The current token was presented: the one before it is dead, and
                    // this resume rotates to a fresh one.
                    let fresh = new_token(&mut self.entropy);
                    let old = std::mem::replace(&mut s.token, fresh);
                    s.prev = Some((old, now + self.cfg.prev_token_ms));
                } else if s
                    .prev
                    .as_ref()
                    .is_some_and(|(p, _)| token_eq(&presented, p))
                {
                    // The previous token: a `Welcome` was lost, or two `Hello`s raced.
                    // The newest wins and both get the current token; no second rotation.
                } else {
                    return self.refuse(id, RefuseReason::Token, now);
                }
                (sess_id, true)
            }
        };

        // Supersede an old connection that may still be alive, deaf in one direction.
        // Everything bound to it stops before the new connection is served and before
        // any offset is read for an `AttachOk`.
        let old = self
            .sessions
            .get(&sess_id)
            .and_then(|s| s.conn)
            .filter(|c| *c != id);
        if let Some(old) = old {
            if let Some(mut conn) = self.conns.remove(&old) {
                conn.carrier.close(CloseReason::Superseded);
            }
        }

        let s = self.sessions.get_mut(&sess_id).expect("session exists");
        s.conn = Some(id);
        s.detached_since = None;
        for pipe in s.streams.values_mut() {
            pipe.unbind();
        }
        if resumed {
            let stale: Vec<u32> = s
                .streams
                .keys()
                .copied()
                .filter(|k| !live.contains(k))
                .collect();
            for sid in stale {
                // Every pipe was unbound above, so no data stream is left to reset.
                let _ = s.end_stream(sid, ResetReason::PeerClosed);
            }
        }
        let conn = self.conns.get_mut(&id).expect("connection exists");
        conn.session = Some(sess_id.clone());
        let welcome = Control::Welcome {
            session: sess_id,
            token: s.token.clone(),
            resumed,
            grace_s: self.cfg.grace_s,
            ring: RingSizes {
                stream: self.cfg.stream_ring as u64,
                session: self.cfg.session_ring,
            },
            ctl_seen: s.ctl.seen(),
        };
        if let Ok(bytes) = encode_frame(&welcome) {
            conn.carrier.ctl_write(&bytes);
        }
        s.ctl.resend(ctl_seen, &mut conn.carrier);
    }

    /// Frees one session slot: the detached session attached least recently, empty ones
    /// first (design 3.4). `false` when every session is attached right now.
    fn evict_one(&mut self) -> bool {
        let victim = self
            .sessions
            .values()
            .filter(|s| s.conn.is_none())
            .min_by_key(|s| (!s.streams.is_empty(), s.detached_since.unwrap_or(0)))
            .map(|s| s.id.clone());
        let Some(victim) = victim else {
            return false;
        };
        if let Some(mut s) = self.sessions.remove(&victim) {
            for pipe in s.streams.values_mut() {
                pipe.sock.close();
            }
        }
        true
    }

    fn refuse(&mut self, id: ConnId, reason: RefuseReason, now: Millis) {
        if let Some(conn) = self.conns.get_mut(&id) {
            if let Ok(bytes) = encode_frame(&Control::Refused { reason }) {
                conn.carrier.ctl_write(&bytes);
            }
        }
        self.close_conn(id, CloseReason::Refused, now);
    }

    /// Accepts new data streams, reads their headers and attaches them once the
    /// connection's `Hello` is accepted.
    fn poll_attach(&mut self, id: ConnId, now: Millis) -> bool {
        let Server {
            conns,
            sessions,
            upstream,
            cfg,
            stats,
            ..
        } = self;
        let Some(conn) = conns.get_mut(&id) else {
            return false;
        };
        let mut progress = false;
        while let Some(data) = conn.carrier.accept_data() {
            conn.held.push(Held {
                data,
                buf: Vec::new(),
                since: now,
            });
            progress = true;
        }
        let held = std::mem::take(&mut conn.held);
        for mut h in held {
            if h.buf.len() < ATTACH_HEADER_LEN {
                let mut got = Vec::new();
                let st = conn
                    .carrier
                    .data_read(h.data, ATTACH_HEADER_LEN - h.buf.len(), &mut got);
                progress |= !got.is_empty();
                h.buf.extend(got);
                if st != DataStatus::Open && h.buf.len() < ATTACH_HEADER_LEN {
                    continue;
                }
            }
            let expired = now.saturating_sub(h.since) >= cfg.attach_hold_ms;
            let sess = conn.session.as_ref().and_then(|sid| sessions.get_mut(sid));
            if h.buf.len() < ATTACH_HEADER_LEN || sess.is_none() {
                if expired {
                    conn.carrier.data_reset(h.data);
                    progress = true;
                } else {
                    conn.held.push(h);
                }
                continue;
            }
            let sess = sess.expect("checked above");
            progress = true;
            match AttachHeader::decode(&h.buf) {
                Ok(header) if sess.conn == Some(id) => {
                    attach(
                        &mut conn.carrier,
                        sess,
                        upstream,
                        cfg,
                        stats,
                        h.data,
                        header,
                    );
                }
                _ => conn.carrier.data_reset(h.data),
            }
        }
        progress
    }

    fn poll_session(&mut self, sess_id: &str, now: Millis) -> bool {
        let Server {
            conns,
            sessions,
            cfg,
            stats,
            ..
        } = self;
        let Some(s) = sessions.get_mut(sess_id) else {
            return false;
        };
        let mut carrier = s
            .conn
            .and_then(|c| conns.get_mut(&c))
            .map(|c| &mut c.carrier);
        let mut progress = false;
        let attached = carrier.is_some();
        let used: usize = s.streams.values().map(|p| p.tx.len()).sum();
        let mut budget = SessionBudget::new(cfg.session_ring as usize, used);
        let mut ended: Vec<(u32, ResetReason)> = Vec::new();
        for pipe in s.streams.values_mut() {
            // The local socket is read whether or not a connection exists: a detach
            // keeps filling the down ring until it is full, then a `ws` stream resets.
            progress |= pipe.pump_socket(&mut budget);
            if pipe.sock.failed() {
                ended.push((pipe.sid, ResetReason::App));
                continue;
            }
            if overflows(pipe.kind, attached, pipe.tx.is_full()) {
                ended.push((pipe.sid, ResetReason::Overflow));
                continue;
            }
            if let Some(end) = pipe.take_end() {
                s.ctl.send(
                    carrier.as_deref_mut(),
                    Control::End {
                        c: 0,
                        sid: pipe.sid,
                        up_final: None,
                        down_final: Some(end),
                    },
                    true,
                );
                progress = true;
            }
            let Some(car) = carrier.as_deref_mut() else {
                continue;
            };
            if pipe.data.is_none() {
                continue;
            }
            progress |= pipe.pump_out(car);
            let (moved, status) = pipe.pump_in(car);
            progress |= moved;
            if status == DataStatus::Closed {
                // This attachment is gone; the stream waits for a re-attach.
                pipe.unbind();
                progress = true;
                continue;
            }
            if pipe.pacer.due(pipe.rx_delivered, now) {
                s.ctl.send(
                    Some(&mut *car),
                    Control::Ack {
                        c: 0,
                        sid: pipe.sid,
                        up: pipe.rx_delivered,
                        down: pipe.tx.acked(),
                    },
                    false,
                );
                progress = true;
            }
        }
        for (sid, reason) in ended {
            let data = s.end_stream(sid, reason);
            if let (Some(car), Some(data)) = (carrier.as_deref_mut(), data) {
                car.data_reset(data);
            }
            s.ctl.send(
                carrier.as_deref_mut(),
                Control::Reset { c: 0, sid, reason },
                true,
            );
            stats.count_reset(reason);
            progress = true;
        }
        let used_now: usize = s.streams.values().map(|p| p.tx.len()).sum();
        stats.observe_ring(used_now);
        progress
    }

    /// Ends sessions that stayed detached past their grace.
    fn expire(&mut self, now: Millis) -> bool {
        let cfg = &self.cfg;
        let dead: Vec<String> = self
            .sessions
            .values()
            .filter(|s| {
                s.conn.is_none()
                    && s.detached_since.is_some_and(|since| {
                        let limit = if s.streams.is_empty() {
                            cfg.empty_grace_ms
                        } else {
                            cfg.grace_s as Millis * 1000
                        };
                        now.saturating_sub(since) >= limit
                    })
            })
            .map(|s| s.id.clone())
            .collect();
        for id in &dead {
            if let Some(mut s) = self.sessions.remove(id) {
                for pipe in s.streams.values_mut() {
                    pipe.sock.close();
                }
            }
        }
        !dead.is_empty()
    }
}

/// Binds one data stream to its logical stream (design 3.3).
fn attach<C: Carrier, U: Upstream>(
    carrier: &mut C,
    s: &mut Session<U::Sock>,
    upstream: &mut U,
    cfg: &ServerConfig,
    stats: &mut Stats,
    data: DataId,
    header: AttachHeader,
) {
    let sid = header.sid;
    let reset =
        |s: &mut Session<U::Sock>, carrier: &mut C, stats: &mut Stats, reason: ResetReason| {
            stats.count_reset(reason);
            s.tombstones.insert(sid, reason);
            s.pending_ends.remove(&sid);
            s.ctl.send(
                Some(&mut *carrier),
                Control::Reset { c: 0, sid, reason },
                true,
            );
            carrier.data_reset(data);
        };

    if let Some(reason) = s.tombstones.get(&sid).copied() {
        // An `Attach` and a `Reset` are unordered: the answer is the same `Reset`.
        s.ctl.send(
            Some(&mut *carrier),
            Control::Reset { c: 0, sid, reason },
            true,
        );
        carrier.data_reset(data);
        return;
    }

    if let Some(pipe) = s.streams.get_mut(&sid) {
        if header.new {
            // The phone attaches a stream as new exactly once.
            carrier.data_reset(data);
            return;
        }
        if header.rx_down < pipe.tx.acked() || header.rx_down > pipe.tx.written() {
            stats.count_reset(ResetReason::Offset);
            if let Some(old) = s.end_stream(sid, ResetReason::Offset) {
                carrier.data_reset(old);
            }
            s.ctl.send(
                Some(&mut *carrier),
                Control::Reset {
                    c: 0,
                    sid,
                    reason: ResetReason::Offset,
                },
                true,
            );
            carrier.data_reset(data);
            return;
        }
        if let Some(old) = pipe.data.take() {
            carrier.data_reset(old);
        }
        pipe.unbind();
        pipe.ack_tx(header.rx_down).expect("range checked above");
        pipe.tx_sent = header.rx_down;
        pipe.data = Some(data);
        pipe.head.extend_from_slice(
            &AttachOk {
                up_recv: pipe.rx_delivered,
            }
            .encode(),
        );
        pipe.tx_on = true;
        send_attach_ack(&mut s.ctl, carrier, pipe);
        return;
    }

    // Unknown and not tombstoned. A stream the phone opened whose first connection died
    // before the PC saw it re-attaches as a re-attach; the header carries everything
    // needed to create it. It has received nothing, so `rx_down` must be 0.
    if header.rx_down != 0 {
        return reset(s, carrier, stats, ResetReason::Offset);
    }
    if s.streams.len() >= cfg.max_streams {
        return reset(s, carrier, stats, ResetReason::Refused);
    }
    let Some(sock) = upstream.open(sid, header.kind) else {
        return reset(s, carrier, stats, ResetReason::Refused);
    };
    let mut pipe = StreamPipe::new(sid, header.kind, sock, cfg.stream_ring);
    if let Some(end) = s.pending_ends.remove(&sid) {
        pipe.half.on_end(end);
    }
    pipe.data = Some(data);
    pipe.tx_on = true;
    if !header.new {
        pipe.head
            .extend_from_slice(&AttachOk { up_recv: 0 }.encode());
    }
    send_attach_ack(&mut s.ctl, carrier, &mut pipe);
    s.streams.insert(sid, pipe);
}

/// An `Ack` on every attach (design 3.4).
fn send_attach_ack<C: Carrier, S: Socket>(
    ctl: &mut ControlChannel,
    carrier: &mut C,
    pipe: &mut StreamPipe<S>,
) {
    ctl.send(
        Some(carrier),
        Control::Ack {
            c: 0,
            sid: pipe.sid,
            up: pipe.rx_delivered,
            down: pipe.tx.acked(),
        },
        false,
    );
    pipe.pacer = AckPacer::default();
    pipe.pacer.sent(pipe.rx_delivered);
}
