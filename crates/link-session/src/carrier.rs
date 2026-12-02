//! The two I/O seams of the engine (design section 3.1).
//!
//! [`Carrier`] is one live QUIC connection: one control bi-stream plus any number of data
//! bi-streams. [`Socket`] is one local socket (the WebView's loopback socket on the phone,
//! the TCP socket to 127.0.0.1:27183 on the PC). Both are non-blocking and poll-style: the
//! engine owns no timers and no tasks, it is driven by `poll(now)`, so every state machine
//! is deterministic and testable over the in-memory pair in [`mem`].

/// A carrier-local handle for one data bi-stream. QUIC stream ids mean nothing across
/// connections; neither does this.
pub type DataId = u64;

/// What a data-stream read found after draining the bytes that were available.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataStatus {
    Open,
    /// The peer finished its sending side (a QUIC FIN) and every byte it sent was read.
    /// Only a half-close when the byte count equals the `End` offset (design 3.5), which
    /// `flow::HalfClose` decides.
    Finished,
    /// The stream was reset or the connection is gone: this attachment is over and the
    /// logical stream waits for a re-attach.
    Closed,
}

/// Why the engine closes a whole connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    /// A newer valid `Hello` took the session over.
    Superseded,
    /// A `Refused` was sent or received.
    Refused,
    /// No frame for the dead-peer window, or no `Hello` in time.
    Timeout,
    /// The peer sent something the protocol forbids.
    Protocol,
}

/// One live connection. Dropping it ends the connection.
pub trait Carrier {
    /// `false` once the connection is gone (torn, closed by either side).
    fn is_open(&self) -> bool;

    /// Closes the connection. Bytes not yet read by the peer are lost.
    fn close(&mut self, reason: CloseReason);

    /// Appends to the control stream. Control frames are small; a closed carrier drops them.
    fn ctl_write(&mut self, bytes: &[u8]);

    /// Moves every byte currently readable from the control stream into `out`.
    fn ctl_read(&mut self, out: &mut Vec<u8>);

    /// Phone side: opens a data bi-stream. `None` is a refusal (`STREAM_REFUSED`).
    fn open_data(&mut self) -> Option<DataId>;

    /// PC side: the next data bi-stream the phone opened, in open order.
    fn accept_data(&mut self) -> Option<DataId>;

    /// Writes to a data stream and returns how many bytes it took (flow control may take
    /// fewer than offered; the engine offers the rest again on a later poll).
    fn data_write(&mut self, id: DataId, bytes: &[u8]) -> usize;

    /// Appends up to `max` readable bytes to `out`.
    fn data_read(&mut self, id: DataId, max: usize, out: &mut Vec<u8>) -> DataStatus;

    /// Abruptly ends a data stream in both directions.
    fn data_reset(&mut self, id: DataId);

    /// Finishes our sending side of a data stream (a QUIC FIN). Only called once every
    /// byte up to the `End` offset was written.
    fn data_finish(&mut self, id: DataId);
}

/// A local socket. Non-blocking: an empty read and a short write are normal.
pub trait Socket {
    /// Up to `max` bytes the local application has sent; empty when there are none now.
    fn read(&mut self, max: usize) -> Vec<u8>;

    /// Hands bytes to the local application and returns how many it took. Only bytes it
    /// took count as delivered (they are what an `Ack` reports).
    fn write(&mut self, bytes: &[u8]) -> usize;

    /// Closes the socket (the stream is finished or was reset).
    fn close(&mut self);

    /// The local application finished sending (read side at EOF) and every byte it sent
    /// was already read. Sockets that never half-close keep the default.
    fn eof(&mut self) -> bool {
        false
    }

    /// The local socket broke (a refused connect, a reset): the stream cannot continue and
    /// is reset with `app`. Only the PC end reads this; a loopback socket on the phone
    /// signals its end by closing.
    fn failed(&mut self) -> bool {
        false
    }

    /// The peer finished its direction, with every byte delivered: shut the write side so
    /// the local application sees EOF.
    fn shutdown_write(&mut self) {}
}

/// The PC's way to reach 127.0.0.1:27183.
pub trait Upstream {
    type Sock: Socket;

    /// Opens the socket for logical stream `sid`. `None` refuses the stream.
    fn open(&mut self, sid: u32, kind: crate::wire::StreamKind) -> Option<Self::Sock>;
}

/// Where tokens and session ids come from. Injected so the crate needs no RNG and the
/// tests are deterministic; the daemon passes the OS RNG.
pub trait Entropy {
    fn fill(&mut self, out: &mut [u8]);
}

/// In-memory carrier pair with injectable faults, for tests of this crate and of the
/// callers built on it.
pub mod mem {
    use super::{Carrier, CloseReason, DataId, DataStatus, Entropy, Socket, Upstream};
    use crate::wire::StreamKind;
    use std::cell::RefCell;
    use std::collections::{BTreeMap, VecDeque};
    use std::rc::Rc;

    /// Which way bytes travel.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Dir {
        PhoneToPc,
        PcToPhone,
    }

    #[derive(Default)]
    struct Pipe {
        ctl: VecDeque<u8>,
        /// A deaf direction accepts writes and delivers nothing, like the 2026-12-01 path.
        deaf: bool,
    }

    #[derive(Default)]
    struct DataStream {
        up: VecDeque<u8>,
        down: VecDeque<u8>,
        reset: bool,
        accepted: bool,
        /// Remaining bytes a write on this stream may take per call (flow control).
        write_limit: Option<usize>,
        /// The phone finished its sending side / the PC finished its sending side.
        up_fin: bool,
        down_fin: bool,
    }

    struct Inner {
        open: bool,
        close_reason: Option<CloseReason>,
        to_pc: Pipe,
        to_phone: Pipe,
        data: BTreeMap<DataId, DataStream>,
        next_data: DataId,
        refuse_opens: bool,
        /// The peer's stream cap: a stream opened past it is reset at once, the way QUIC
        /// answers `STREAM_REFUSED` after the local open succeeded.
        stream_limit: Option<usize>,
    }

    /// Test control over a connection: tear it, make one direction deaf.
    #[derive(Clone)]
    pub struct Handle(Rc<RefCell<Inner>>);

    impl Handle {
        /// The connection dies; everything not yet read is lost (a lost `Welcome` is a
        /// tear before the phone polls).
        pub fn tear(&self) {
            let mut i = self.0.borrow_mut();
            i.open = false;
            i.to_pc.ctl.clear();
            i.to_phone.ctl.clear();
            i.data.clear();
        }

        /// One direction silently drops what is written (the connection stays open).
        pub fn set_deaf(&self, dir: Dir, deaf: bool) {
            let mut i = self.0.borrow_mut();
            match dir {
                Dir::PhoneToPc => i.to_pc.deaf = deaf,
                Dir::PcToPhone => i.to_phone.deaf = deaf,
            }
        }

        /// New data streams are refused (`STREAM_REFUSED`).
        pub fn refuse_opens(&self, refuse: bool) {
            self.0.borrow_mut().refuse_opens = refuse;
        }

        /// Data streams opened from now on are reset at once once `limit` live streams
        /// exist (`STREAM_REFUSED`). `None` lifts the cap.
        pub fn set_stream_limit(&self, limit: Option<usize>) {
            self.0.borrow_mut().stream_limit = limit;
        }

        /// Every data stream's sending side in `dir` ends now, whatever was promised on
        /// the control stream: a FIN that arrives before the `End` offset.
        pub fn finish_early(&self, dir: Dir) {
            for s in self.0.borrow_mut().data.values_mut() {
                match dir {
                    Dir::PhoneToPc => s.up_fin = true,
                    Dir::PcToPhone => s.down_fin = true,
                }
            }
        }

        /// Caps how many bytes one `data_write` takes on every data stream.
        pub fn limit_writes(&self, limit: Option<usize>) {
            for s in self.0.borrow_mut().data.values_mut() {
                s.write_limit = limit;
            }
        }

        pub fn is_open(&self) -> bool {
            self.0.borrow().open
        }

        /// Data streams that were opened and not reset: what a real carrier counts
        /// against its stream limit.
        pub fn live_data_streams(&self) -> usize {
            self.0.borrow().data.values().filter(|s| !s.reset).count()
        }

        pub fn close_reason(&self) -> Option<CloseReason> {
            self.0.borrow().close_reason
        }

        /// Bytes written by the phone on data streams and not yet read by the PC.
        pub fn unread_to_pc(&self) -> usize {
            self.0.borrow().data.values().map(|s| s.up.len()).sum()
        }
    }

    /// One end of a pair.
    pub struct End {
        inner: Rc<RefCell<Inner>>,
        phone: bool,
    }

    /// A connected pair: the phone end, the PC end and the fault handle.
    pub fn pair() -> (End, End, Handle) {
        let inner = Rc::new(RefCell::new(Inner {
            open: true,
            close_reason: None,
            to_pc: Pipe::default(),
            to_phone: Pipe::default(),
            data: BTreeMap::new(),
            next_data: 1,
            refuse_opens: false,
            stream_limit: None,
        }));
        (
            End {
                inner: inner.clone(),
                phone: true,
            },
            End {
                inner: inner.clone(),
                phone: false,
            },
            Handle(inner),
        )
    }

    impl Carrier for End {
        fn is_open(&self) -> bool {
            self.inner.borrow().open
        }

        fn close(&mut self, reason: CloseReason) {
            let mut i = self.inner.borrow_mut();
            if i.open {
                i.close_reason = Some(reason);
            }
            i.open = false;
            i.data.clear();
        }

        fn ctl_write(&mut self, bytes: &[u8]) {
            let mut i = self.inner.borrow_mut();
            if !i.open {
                return;
            }
            let pipe = if self.phone {
                &mut i.to_pc
            } else {
                &mut i.to_phone
            };
            if !pipe.deaf {
                pipe.ctl.extend(bytes);
            }
        }

        fn ctl_read(&mut self, out: &mut Vec<u8>) {
            // A closed connection still yields what was written before it closed, so a
            // `Refused` followed by a close is readable; a tear clears the queues.
            let mut i = self.inner.borrow_mut();
            let pipe = if self.phone {
                &mut i.to_phone
            } else {
                &mut i.to_pc
            };
            out.extend(pipe.ctl.drain(..));
        }

        fn open_data(&mut self) -> Option<DataId> {
            let mut i = self.inner.borrow_mut();
            if !i.open || i.refuse_opens {
                return None;
            }
            let id = i.next_data;
            i.next_data += 1;
            let live = i.data.values().filter(|s| !s.reset).count();
            let refused = i.stream_limit.is_some_and(|l| live >= l);
            i.data.insert(
                id,
                DataStream {
                    reset: refused,
                    ..DataStream::default()
                },
            );
            Some(id)
        }

        fn accept_data(&mut self) -> Option<DataId> {
            let mut i = self.inner.borrow_mut();
            if !i.open {
                return None;
            }
            let next = i.data.iter().find(|(_, s)| !s.accepted).map(|(id, _)| *id);
            if let Some(id) = next {
                i.data.get_mut(&id).expect("just found").accepted = true;
            }
            next
        }

        fn data_write(&mut self, id: DataId, bytes: &[u8]) -> usize {
            let mut i = self.inner.borrow_mut();
            if !i.open {
                return 0;
            }
            let deaf = if self.phone {
                i.to_pc.deaf
            } else {
                i.to_phone.deaf
            };
            let Some(s) = i.data.get_mut(&id) else {
                return 0;
            };
            let finished = if self.phone { s.up_fin } else { s.down_fin };
            if s.reset || finished {
                return 0;
            }
            let n = s.write_limit.map_or(bytes.len(), |l| l.min(bytes.len()));
            if !deaf {
                let q = if self.phone { &mut s.up } else { &mut s.down };
                q.extend(&bytes[..n]);
            }
            n
        }

        fn data_read(&mut self, id: DataId, max: usize, out: &mut Vec<u8>) -> DataStatus {
            let mut i = self.inner.borrow_mut();
            if !i.open {
                return DataStatus::Closed;
            }
            let Some(s) = i.data.get_mut(&id) else {
                return DataStatus::Closed;
            };
            let (q, fin) = if self.phone {
                (&mut s.down, s.down_fin)
            } else {
                (&mut s.up, s.up_fin)
            };
            let n = q.len().min(max);
            out.extend(q.drain(..n));
            if s.reset {
                DataStatus::Closed
            } else if fin && q.is_empty() {
                DataStatus::Finished
            } else {
                DataStatus::Open
            }
        }

        fn data_reset(&mut self, id: DataId) {
            if let Some(s) = self.inner.borrow_mut().data.get_mut(&id) {
                s.reset = true;
            }
        }

        fn data_finish(&mut self, id: DataId) {
            let mut i = self.inner.borrow_mut();
            if !i.open {
                return;
            }
            let deaf = if self.phone {
                i.to_pc.deaf
            } else {
                i.to_phone.deaf
            };
            if let Some(s) = i.data.get_mut(&id) {
                // A deaf direction loses the FIN with everything else it carries.
                if !deaf {
                    if self.phone {
                        s.up_fin = true;
                    } else {
                        s.down_fin = true;
                    }
                }
            }
        }
    }

    #[derive(Default)]
    struct SockState {
        /// What the local application has sent and the engine has not read yet.
        input: VecDeque<u8>,
        /// What the engine has handed to the local application.
        output: Vec<u8>,
        /// `Some(n)`: `write` takes at most n bytes per call; `Some(0)` stalls.
        write_limit: Option<usize>,
        closed: bool,
        failed: bool,
        /// The application finished sending.
        input_eof: bool,
        /// Length of `output` when the engine shut the write side.
        shutdown_at: Option<usize>,
    }

    /// A shared-state socket: the engine holds one clone, the test the other.
    #[derive(Clone, Default)]
    pub struct MemSocket(Rc<RefCell<SockState>>);

    impl MemSocket {
        pub fn new() -> Self {
            Self::default()
        }

        /// The local application sends bytes.
        pub fn push_input(&self, bytes: &[u8]) {
            self.0.borrow_mut().input.extend(bytes);
        }

        /// Everything the engine has written to the local application.
        pub fn output(&self) -> Vec<u8> {
            self.0.borrow().output.clone()
        }

        pub fn input_left(&self) -> usize {
            self.0.borrow().input.len()
        }

        pub fn set_write_limit(&self, limit: Option<usize>) {
            self.0.borrow_mut().write_limit = limit;
        }

        pub fn is_closed(&self) -> bool {
            self.0.borrow().closed
        }

        /// The local application finishes sending (a TCP half-close).
        pub fn push_eof(&self) {
            self.0.borrow_mut().input_eof = true;
        }

        /// The local socket breaks (a refused connect, a reset).
        pub fn fail(&self) {
            self.0.borrow_mut().failed = true;
        }

        /// `Some(n)` once the engine shut the write side after handing `n` bytes over.
        pub fn shutdown_at(&self) -> Option<usize> {
            self.0.borrow().shutdown_at
        }
    }

    impl Socket for MemSocket {
        fn failed(&mut self) -> bool {
            self.0.borrow().failed
        }

        fn eof(&mut self) -> bool {
            let s = self.0.borrow();
            s.input_eof && s.input.is_empty()
        }

        fn shutdown_write(&mut self) {
            let mut s = self.0.borrow_mut();
            if s.shutdown_at.is_none() {
                s.shutdown_at = Some(s.output.len());
            }
        }

        fn read(&mut self, max: usize) -> Vec<u8> {
            let mut s = self.0.borrow_mut();
            let n = s.input.len().min(max);
            s.input.drain(..n).collect()
        }

        fn write(&mut self, bytes: &[u8]) -> usize {
            let mut s = self.0.borrow_mut();
            if s.closed {
                return 0;
            }
            let n = s.write_limit.map_or(bytes.len(), |l| l.min(bytes.len()));
            s.output.extend_from_slice(&bytes[..n]);
            n
        }

        fn close(&mut self) {
            self.0.borrow_mut().closed = true;
        }
    }

    /// A PC-side socket factory that keeps every socket it made reachable for the test.
    #[derive(Clone, Default)]
    pub struct MemUpstream {
        socks: Rc<RefCell<BTreeMap<u32, MemSocket>>>,
        refuse: Rc<RefCell<bool>>,
        write_limit: Rc<RefCell<Option<usize>>>,
    }

    impl MemUpstream {
        pub fn new() -> Self {
            Self::default()
        }

        pub fn socket(&self, sid: u32) -> Option<MemSocket> {
            self.socks.borrow().get(&sid).cloned()
        }

        pub fn sids(&self) -> Vec<u32> {
            self.socks.borrow().keys().copied().collect()
        }

        pub fn refuse_opens(&self, refuse: bool) {
            *self.refuse.borrow_mut() = refuse;
        }

        /// Write limit given to sockets opened from now on.
        pub fn set_new_write_limit(&self, limit: Option<usize>) {
            *self.write_limit.borrow_mut() = limit;
        }
    }

    impl Upstream for MemUpstream {
        type Sock = MemSocket;

        fn open(&mut self, sid: u32, _kind: StreamKind) -> Option<MemSocket> {
            if *self.refuse.borrow() {
                return None;
            }
            let sock = MemSocket::new();
            sock.set_write_limit(*self.write_limit.borrow());
            self.socks.borrow_mut().insert(sid, sock.clone());
            Some(sock)
        }
    }

    /// Deterministic entropy (xorshift64*): the same seed gives the same tokens.
    pub struct SeededEntropy(pub u64);

    impl Entropy for SeededEntropy {
        fn fill(&mut self, out: &mut [u8]) {
            for b in out.iter_mut() {
                self.0 ^= self.0 >> 12;
                self.0 ^= self.0 << 25;
                self.0 ^= self.0 >> 27;
                *b = (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 56) as u8;
            }
        }
    }
}
