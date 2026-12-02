//! The pieces both ends of a session share (design 3.2 to 3.4): the control-frame
//! sequence and its resend log, the per-stream byte pipe (ring, replay cursor, local
//! socket) and the ack pacing.
//!
//! The engine is poll-driven and sans-IO: nothing here spawns, sleeps or reads a clock.
//! The callers pass `now` (milliseconds on any monotonic scale) and a [`Carrier`].

use crate::carrier::{Carrier, DataId, DataStatus, Entropy, Socket};
use crate::flow::{FinVerdict, HalfClose, SessionBudget};
use crate::ring::{Ring, RingError};
use crate::wire::{encode_frame, Control, StreamKind, Token, TOKEN_LEN};
use std::collections::VecDeque;

/// Monotonic milliseconds, injected by the caller.
pub type Millis = u64;

/// An `Ack` goes out when the delivered position moved this far...
pub const ACK_EVERY_BYTES: u64 = 64 * 1024;
/// ...or this long after any movement (design 3.4).
pub const ACK_DELAY_MS: Millis = 250;
/// Session `Ping` period (design 3.2).
pub const PING_EVERY_MS: Millis = 10_000;
/// The PC drops a connection with no frame for this long (design 3.2).
pub const DEAD_PEER_MS: Millis = 120_000;
/// A data stream that failed while its connection lives is re-attached after this long
/// (the `STREAM_REFUSED` rule of design 3.1, which round 4 extends).
pub const REATTACH_RETRY_MS: Millis = 200;
/// Bytes moved per read or write call.
pub const IO_CHUNK: usize = 16 * 1024;
/// Resendable control frames kept per session. A frame past this is dropped oldest first;
/// that is safe because a lost `Reset` is covered by tombstones and `Hello.live`.
const CTL_LOG_CAP: usize = 1024;

/// Draws a fresh resume token.
pub(crate) fn new_token(e: &mut dyn Entropy) -> Token {
    let mut t = [0u8; TOKEN_LEN];
    e.fill(&mut t);
    Token(t)
}

/// Draws a fresh session id: 16 random bytes in hex.
pub(crate) fn new_session_id(e: &mut dyn Entropy) -> String {
    let mut b = [0u8; 16];
    e.fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Compares two tokens without stopping at the first differing byte.
pub(crate) fn token_eq(a: &Token, b: &Token) -> bool {
    a.0.iter()
        .zip(b.0.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn frame_c(f: &Control) -> Option<u64> {
    match f {
        Control::Ack { c, .. }
        | Control::End { c, .. }
        | Control::Reset { c, .. }
        | Control::Ping { c, .. }
        | Control::Pong { c, .. } => Some(*c),
        Control::Hello { .. } | Control::Welcome { .. } | Control::Refused { .. } => None,
    }
}

fn set_c(f: &mut Control, value: u64) {
    match f {
        Control::Ack { c, .. }
        | Control::End { c, .. }
        | Control::Reset { c, .. }
        | Control::Ping { c, .. }
        | Control::Pong { c, .. } => *c = value,
        Control::Hello { .. } | Control::Welcome { .. } | Control::Refused { .. } => {}
    }
}

/// The per-direction control sequence of one session, and the frames the peer may not
/// have seen.
#[derive(Debug, Default)]
pub(crate) struct ControlChannel {
    /// The last `c` this side assigned.
    sent: u64,
    /// The highest `c` seen from the peer: what goes into `Hello.ctl_seen` and
    /// `Welcome.ctl_seen`.
    seen: u64,
    log: VecDeque<Control>,
}

impl ControlChannel {
    pub fn seen(&self) -> u64 {
        self.seen
    }

    /// Stamps `frame` with the next `c` and writes it to `carrier` if there is one.
    /// A `reliable` frame is also kept for a re-send after a resume.
    pub fn send<C: Carrier>(
        &mut self,
        carrier: Option<&mut C>,
        mut frame: Control,
        reliable: bool,
    ) {
        self.sent += 1;
        set_c(&mut frame, self.sent);
        if let (Some(carrier), Ok(bytes)) = (carrier, encode_frame(&frame)) {
            carrier.ctl_write(&bytes);
        }
        if reliable {
            if self.log.len() >= CTL_LOG_CAP {
                self.log.pop_front();
            }
            self.log.push_back(frame);
        }
    }

    /// `true` when `frame` is new. A frame at or below the highest `c` seen is a re-send of
    /// something already applied (control frames are idempotent by `c`).
    pub fn accept(&mut self, frame: &Control) -> bool {
        match frame_c(frame) {
            Some(c) if c <= self.seen => false,
            Some(c) => {
                self.seen = c;
                true
            }
            None => true,
        }
    }

    /// Drops what the peer has seen and re-sends the rest, in order, after a resume.
    pub fn resend<C: Carrier>(&mut self, peer_seen: u64, carrier: &mut C) {
        while self
            .log
            .front()
            .and_then(frame_c)
            .is_some_and(|c| c <= peer_seen)
        {
            self.log.pop_front();
        }
        for frame in &self.log {
            if let Ok(bytes) = encode_frame(frame) {
                carrier.ctl_write(&bytes);
            }
        }
    }
}

/// Paces `Ack` frames for one stream (design 3.4).
#[derive(Debug, Default)]
pub(crate) struct AckPacer {
    last: u64,
    since: Option<Millis>,
}

impl AckPacer {
    /// `true` when an `Ack` for delivered position `pos` should go out now.
    pub fn due(&mut self, pos: u64, now: Millis) -> bool {
        if pos <= self.last {
            self.since = None;
            return false;
        }
        let since = *self.since.get_or_insert(now);
        if pos - self.last >= ACK_EVERY_BYTES || now.saturating_sub(since) >= ACK_DELAY_MS {
            self.last = pos;
            self.since = None;
            true
        } else {
            false
        }
    }

    /// An `Ack` for `pos` went out for another reason (an attach).
    pub fn sent(&mut self, pos: u64) {
        self.last = self.last.max(pos);
        self.since = None;
    }
}

/// One logical stream as both ends keep it: the ring of bytes it sends and the peer has
/// not acknowledged, the cursor of what went onto the current data stream, the count of
/// bytes it has handed to its own local socket, and that socket.
pub(crate) struct StreamPipe<S: Socket> {
    pub sid: u32,
    pub kind: StreamKind,
    pub sock: S,
    /// Local socket to peer: phone up ring, PC down ring.
    pub tx: Ring,
    /// Offset of the next byte of `tx` to put on the data stream.
    pub tx_sent: u64,
    /// `false` between a re-attach header and the peer's `AttachOk`: the replay must not
    /// start before the peer says where it stands.
    pub tx_on: bool,
    /// Bytes handed to `sock`: what the peer's ack of our direction reports.
    pub rx_delivered: u64,
    /// Read from the data stream, not yet taken by `sock`. Discarded when the attachment
    /// ends: the peer replays from `rx_delivered`.
    pub pending_in: Vec<u8>,
    /// Bytes queued ahead of the ring on the data stream (the attach header, `AttachOk`).
    pub head: Vec<u8>,
    /// The data stream of the current connection, if attached.
    pub data: Option<DataId>,
    pub pacer: AckPacer,
    /// Half-close state of both directions (design 3.5).
    pub half: HalfClose,
}

impl<S: Socket> StreamPipe<S> {
    pub fn new(sid: u32, kind: StreamKind, sock: S, ring_cap: usize) -> Self {
        StreamPipe {
            sid,
            kind,
            sock,
            tx: Ring::new(ring_cap),
            tx_sent: 0,
            tx_on: false,
            rx_delivered: 0,
            pending_in: Vec::new(),
            head: Vec::new(),
            data: None,
            pacer: AckPacer::default(),
            half: HalfClose::default(),
        }
    }

    /// Ends the current attachment. The stream keeps its rings and offsets.
    pub fn unbind(&mut self) {
        self.data = None;
        self.pending_in.clear();
        self.head.clear();
        self.tx_on = false;
        self.half.unbind();
    }

    /// Moves bytes from the local socket into the ring. A full ring or a spent session
    /// budget stops the reads, so the application sees plain TCP backpressure (design 3.4).
    pub fn pump_socket(&mut self, budget: &mut SessionBudget) -> bool {
        let mut progress = false;
        loop {
            let room = self.tx.free().min(budget.left());
            if room == 0 {
                break;
            }
            let bytes = self.sock.read(room.min(IO_CHUNK));
            if bytes.is_empty() {
                break;
            }
            let taken = self.tx.write(&bytes);
            debug_assert_eq!(taken, bytes.len());
            budget.spend(taken);
            progress = true;
        }
        if self.half.tx_end().is_none() && self.sock.eof() {
            self.half.local_eof(self.tx.written());
            progress = true;
        }
        progress
    }

    /// An `End` frame owed to the peer: our direction's final offset, once.
    pub fn take_end(&mut self) -> Option<u64> {
        self.half.take_announce()
    }

    /// Frees ring bytes the peer has acknowledged.
    pub fn ack_tx(&mut self, to: u64) -> Result<(), RingError> {
        self.tx.ack(to)?;
        self.tx_sent = self.tx_sent.max(self.tx.acked());
        Ok(())
    }

    /// Writes queued head bytes, then the ring from `tx_sent`, onto the data stream.
    pub fn pump_out<C: Carrier>(&mut self, carrier: &mut C) -> bool {
        let Some(id) = self.data else { return false };
        let mut progress = false;
        if !self.head.is_empty() {
            let n = carrier.data_write(id, &self.head);
            self.head.drain(..n);
            progress |= n > 0;
            if !self.head.is_empty() {
                return progress;
            }
        }
        if !self.tx_on {
            return progress;
        }
        let mut buf = vec![0u8; IO_CHUNK];
        while self.tx_sent < self.tx.written() {
            let n = match self.tx.read_from(self.tx_sent, &mut buf) {
                Ok(n) => n,
                Err(_) => break,
            };
            if n == 0 {
                break;
            }
            let w = carrier.data_write(id, &buf[..n]);
            self.tx_sent += w as u64;
            progress |= w > 0;
            if w < n {
                break;
            }
        }
        if self.half.fin_due(self.tx_sent) && self.tx_sent >= self.tx.written() {
            carrier.data_finish(id);
            self.half.fin_sent();
            progress = true;
        }
        progress
    }

    /// Reads the data stream into the local socket, at most one chunk ahead of it.
    /// Returns whether anything moved and whether the data stream is still open.
    pub fn pump_in<C: Carrier>(&mut self, carrier: &mut C) -> (bool, DataStatus) {
        let Some(id) = self.data else {
            return (false, DataStatus::Closed);
        };
        let mut progress = false;
        let mut status = DataStatus::Open;
        loop {
            if !self.pending_in.is_empty() {
                let n = self.sock.write(&self.pending_in);
                self.pending_in.drain(..n);
                self.rx_delivered += n as u64;
                progress |= n > 0;
                if !self.pending_in.is_empty() {
                    break;
                }
            }
            let mut got = Vec::new();
            status = carrier.data_read(id, IO_CHUNK, &mut got);
            if got.is_empty() {
                break;
            }
            self.pending_in = got;
        }
        if status == DataStatus::Finished {
            let pos = self.rx_delivered + self.pending_in.len() as u64;
            self.half.on_fin(pos);
            status = match self.half.verdict(self.rx_delivered) {
                FinVerdict::Wait => DataStatus::Open,
                FinVerdict::HalfClose => {
                    self.sock.shutdown_write();
                    progress = true;
                    DataStatus::Open
                }
                FinVerdict::Lost => {
                    // A FIN at the wrong offset is a lost connection: drop this
                    // attachment on both ends and wait for the re-attach.
                    carrier.data_reset(id);
                    DataStatus::Closed
                }
            };
        }
        (progress, status)
    }
}
