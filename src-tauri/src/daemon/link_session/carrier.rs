//! `IrohCarrier`: one iroh QUIC connection as the session engine's [`Carrier`].
//!
//! The engine is sync and poll-driven; QUIC is async. Every stream gets a small shared
//! buffer pair and two tasks (reader and writer) that move bytes between the buffer and
//! the QUIC stream. The engine's `data_read` and `data_write` only touch the buffers, so
//! the driver never awaits, and a task wakes the driver through `wake` whenever it
//! deposits bytes or frees space. Buffers are bounded: a full read buffer stops its task
//! reading QUIC (QUIC flow control then pushes back on the peer), a full write buffer
//! makes `data_write` take fewer bytes than offered (the engine offers the rest again).

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ::link_session::carrier::{Carrier, CloseReason, DataId, DataStatus};
use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use tokio::sync::{mpsc, watch, Notify};

/// Application error code of a `/1` connection closed because `Settings.phone_link_session`
/// is off. The phone treats it like an ALPN refusal and uses `/0` (design section 3).
pub const CODE_SESSION_DISABLED: u32 = 2;
const CODE_SUPERSEDED: u32 = 3;
const CODE_REFUSED: u32 = 4;
const CODE_TIMEOUT: u32 = 5;
const CODE_PROTOCOL: u32 = 6;
/// The connection never opened its control stream.
pub const CODE_NO_CONTROL: u32 = 7;
/// The carrier was dropped while its connection was still open.
const CODE_DROPPED: u32 = 8;
/// Error code of a data stream the engine ended (a stream reset, not a connection close).
const CODE_STREAM_ENDED: u32 = 9;

/// Bytes one stream may hold read from QUIC and not yet taken by the engine.
const DATA_RX_CAP: usize = 64 * 1024;
/// Bytes one stream may hold written by the engine and not yet sent on QUIC.
const DATA_TX_CAP: usize = 256 * 1024;
/// Control frames are small; a peer that sends more than this without the engine reading
/// is stalled, not buffered without bound.
const CTL_RX_CAP: usize = 256 * 1024;
/// Control bytes queued for a peer that is not reading them. Past this the connection is
/// closed rather than the queue growing.
const CTL_TX_CAP: usize = 1024 * 1024;
const CHUNK: usize = 16 * 1024;

/// How long a new `/1` connection may take to open its control stream.
const CONTROL_WAIT: Duration = Duration::from_secs(10);

fn code(c: u32) -> VarInt {
    VarInt::from_u32(c)
}

fn close_code(reason: CloseReason) -> u32 {
    match reason {
        CloseReason::Superseded => CODE_SUPERSEDED,
        CloseReason::Refused => CODE_REFUSED,
        CloseReason::Timeout => CODE_TIMEOUT,
        CloseReason::Protocol => CODE_PROTOCOL,
    }
}

#[derive(Default)]
struct ChanState {
    rx: VecDeque<u8>,
    rx_fin: bool,
    /// The stream was reset (by either side) or its connection is gone.
    reset: bool,
    tx: VecDeque<u8>,
    tx_fin: bool,
}

/// One data stream's buffers and the signals its two tasks wait on.
struct Chan {
    st: Mutex<ChanState>,
    /// The driver: poked whenever the buffers moved.
    wake: Arc<Notify>,
    /// The reader waits here for room in `rx`.
    rx_room: Notify,
    /// The writer waits here for bytes in `tx`.
    tx_ready: Notify,
    stop: watch::Sender<bool>,
}

impl Chan {
    fn new(wake: Arc<Notify>) -> Arc<Chan> {
        Arc::new(Chan {
            st: Mutex::new(ChanState::default()),
            wake,
            rx_room: Notify::new(),
            tx_ready: Notify::new(),
            stop: watch::channel(false).0,
        })
    }

    fn mark_reset(&self) {
        self.st.lock().unwrap().reset = true;
        self.stop.send_replace(true);
        self.wake.notify_one();
    }
}

async fn stopped(mut rx: watch::Receiver<bool>) {
    let _ = rx.wait_for(|v| *v).await;
}

fn spawn_pumps(chan: Arc<Chan>, mut send: SendStream, mut recv: RecvStream) {
    let c = chan.clone();
    tokio::spawn(async move {
        let mut buf = vec![0u8; CHUNK];
        loop {
            loop {
                {
                    let st = c.st.lock().unwrap();
                    if st.reset {
                        let _ = recv.stop(code(CODE_STREAM_ENDED));
                        return;
                    }
                    if st.rx.len() < DATA_RX_CAP {
                        break;
                    }
                }
                tokio::select! {
                    _ = c.rx_room.notified() => {}
                    _ = stopped(c.stop.subscribe()) => {}
                }
            }
            tokio::select! {
                r = recv.read(&mut buf) => match r {
                    Ok(Some(n)) => {
                        c.st.lock().unwrap().rx.extend(&buf[..n]);
                        c.wake.notify_one();
                    }
                    Ok(None) => {
                        c.st.lock().unwrap().rx_fin = true;
                        c.wake.notify_one();
                        return;
                    }
                    Err(_) => {
                        c.mark_reset();
                        return;
                    }
                },
                _ = stopped(c.stop.subscribe()) => {
                    let _ = recv.stop(code(CODE_STREAM_ENDED));
                    return;
                }
            }
        }
    });
    tokio::spawn(async move {
        let c = chan;
        loop {
            let (chunk, fin) = {
                let mut st = c.st.lock().unwrap();
                if st.reset {
                    let _ = send.reset(code(CODE_STREAM_ENDED));
                    return;
                }
                let n = st.tx.len().min(CHUNK * 4);
                let chunk: Vec<u8> = st.tx.drain(..n).collect();
                (chunk, st.tx_fin && st.tx.is_empty())
            };
            if chunk.is_empty() {
                if fin {
                    let _ = send.finish();
                    return;
                }
                tokio::select! {
                    _ = c.tx_ready.notified() => {}
                    _ = stopped(c.stop.subscribe()) => {}
                }
                continue;
            }
            // Space was freed: the engine may offer more.
            c.wake.notify_one();
            tokio::select! {
                r = send.write_all(&chunk) => {
                    if r.is_err() {
                        c.mark_reset();
                        return;
                    }
                }
                _ = stopped(c.stop.subscribe()) => {
                    let _ = send.reset(code(CODE_STREAM_ENDED));
                    return;
                }
            }
        }
    });
}

/// The control stream's receive side and the queue of frames to send.
struct Ctl {
    inbuf: Mutex<Vec<u8>>,
    room: Notify,
    out: mpsc::UnboundedSender<CtlMsg>,
    /// Bytes in `out` the writer has not yet handed to QUIC (bounds the queue).
    pending: Arc<AtomicUsize>,
}

enum CtlMsg {
    Bytes(Vec<u8>),
    /// Close the connection after every queued control byte reached the peer: a
    /// `Refused` written just before the close must not be lost with it.
    Close(u32, Vec<u8>),
}

/// How long a closing connection waits for the peer to acknowledge the last control bytes.
const FLUSH_WAIT: Duration = Duration::from_secs(1);

pub struct IrohCarrier {
    conn: Connection,
    wake: Arc<Notify>,
    open: Arc<AtomicBool>,
    ctl: Arc<Ctl>,
    /// Data streams the peer opened (PC side only).
    incoming: Option<mpsc::UnboundedReceiver<(SendStream, RecvStream)>>,
    chans: BTreeMap<DataId, Arc<Chan>>,
    next: DataId,
}

impl IrohCarrier {
    /// PC side: the connection's first bi-stream is the control stream. It only becomes
    /// visible once the phone writes its `Hello` on it.
    pub async fn accept(conn: Connection, wake: Arc<Notify>) -> Result<Self, String> {
        let (send, recv) = tokio::time::timeout(CONTROL_WAIT, conn.accept_bi())
            .await
            .map_err(|_| "no control stream within the wait".to_string())?
            .map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::unbounded_channel();
        let accept_conn = conn.clone();
        let accept_wake = wake.clone();
        tokio::spawn(async move {
            while let Ok(pair) = accept_conn.accept_bi().await {
                if tx.send(pair).is_err() {
                    break;
                }
                accept_wake.notify_one();
            }
        });
        Ok(Self::build(conn, wake, send, recv, Some(rx)))
    }

    /// Phone side (and the tests' phone): opens the control stream.
    #[cfg(test)]
    pub async fn dial(conn: Connection, wake: Arc<Notify>) -> Result<Self, String> {
        let (send, recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        Ok(Self::build(conn, wake, send, recv, None))
    }

    fn build(
        conn: Connection,
        wake: Arc<Notify>,
        mut send: SendStream,
        mut recv: RecvStream,
        incoming: Option<mpsc::UnboundedReceiver<(SendStream, RecvStream)>>,
    ) -> Self {
        let open = Arc::new(AtomicBool::new(true));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<CtlMsg>();
        let ctl = Arc::new(Ctl {
            inbuf: Mutex::new(Vec::new()),
            room: Notify::new(),
            out: out_tx,
            pending: Arc::new(AtomicUsize::new(0)),
        });

        {
            let (conn, open, wake) = (conn.clone(), open.clone(), wake.clone());
            tokio::spawn(async move {
                conn.closed().await;
                open.store(false, Ordering::SeqCst);
                wake.notify_one();
            });
        }
        {
            let (ctl, wake, conn) = (ctl.clone(), wake.clone(), conn.clone());
            tokio::spawn(async move {
                let mut buf = vec![0u8; CHUNK];
                loop {
                    if ctl.inbuf.lock().unwrap().len() >= CTL_RX_CAP {
                        // Parked until the engine reads; a dead connection ends the task
                        // (it holds `ctl`, and with it the writer's queue).
                        tokio::select! {
                            _ = ctl.room.notified() => {}
                            _ = conn.closed() => return,
                        }
                        continue;
                    }
                    match recv.read(&mut buf).await {
                        Ok(Some(n)) => {
                            ctl.inbuf.lock().unwrap().extend_from_slice(&buf[..n]);
                            wake.notify_one();
                        }
                        // A control stream that ends is a dead session connection; the
                        // `closed` watcher or the engine's dead-peer timeout handles it.
                        _ => return,
                    }
                }
            });
        }
        let writer_conn = conn.clone();
        // The counter only: holding `ctl` would keep the queue's sender alive, and the
        // writer would never see its queue close when the carrier is dropped.
        let writer_pending = ctl.pending.clone();
        tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    CtlMsg::Bytes(bytes) => {
                        let n = bytes.len();
                        let sent = send.write_all(&bytes).await;
                        writer_pending.fetch_sub(n, Ordering::SeqCst);
                        if sent.is_err() {
                            // No writer means no flushed `Close` later: end the connection
                            // here, or it would live until QUIC's idle timeout.
                            writer_conn.close(code(CODE_DROPPED), b"control stream failed");
                            return;
                        }
                    }
                    CtlMsg::Close(c, reason) => {
                        // A deaf peer never acknowledges: the wait is bounded.
                        let _ = send.finish();
                        let _ = tokio::time::timeout(FLUSH_WAIT, send.stopped()).await;
                        writer_conn.close(code(c), &reason);
                        return;
                    }
                }
            }
        });
        IrohCarrier { conn, wake, open, ctl, incoming, chans: BTreeMap::new(), next: 1 }
    }

    fn add_chan(&mut self) -> (DataId, Arc<Chan>) {
        let id = self.next;
        self.next += 1;
        let chan = Chan::new(self.wake.clone());
        self.chans.insert(id, chan.clone());
        (id, chan)
    }

    fn reset_all(&mut self) {
        for chan in std::mem::take(&mut self.chans).into_values() {
            chan.mark_reset();
        }
    }
}

impl Carrier for IrohCarrier {
    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    fn close(&mut self, reason: CloseReason) {
        self.open.store(false, Ordering::SeqCst);
        let (c, text) = (close_code(reason), format!("{reason:?}").to_lowercase().into_bytes());
        // The control writer closes once its queue is flushed. A writer blocked on a peer
        // that stopped reading never gets there, so a hard deadline closes regardless
        // (closing twice is a no-op).
        let _ = self.ctl.out.send(CtlMsg::Close(c, text.clone()));
        let conn = self.conn.clone();
        tokio::spawn(async move {
            tokio::time::sleep(FLUSH_WAIT * 3).await;
            conn.close(code(c), &text);
        });
        self.reset_all();
    }

    fn ctl_write(&mut self, bytes: &[u8]) {
        if !self.is_open() {
            return;
        }
        if self.ctl.pending.load(Ordering::SeqCst) + bytes.len() > CTL_TX_CAP {
            // The peer is not reading its control stream: stop queueing for it.
            self.close(CloseReason::Timeout);
            return;
        }
        self.ctl.pending.fetch_add(bytes.len(), Ordering::SeqCst);
        let _ = self.ctl.out.send(CtlMsg::Bytes(bytes.to_vec()));
    }

    fn ctl_read(&mut self, out: &mut Vec<u8>) {
        let mut buf = self.ctl.inbuf.lock().unwrap();
        if !buf.is_empty() {
            out.append(&mut buf);
            drop(buf);
            self.ctl.room.notify_one();
        }
    }

    fn open_data(&mut self) -> Option<DataId> {
        if !self.is_open() {
            return None;
        }
        let (id, chan) = self.add_chan();
        let conn = self.conn.clone();
        // The engine writes into the buffer at once; the tasks start when the QUIC
        // stream is open. A stream the peer refuses surfaces as a read error.
        tokio::spawn(async move {
            match conn.open_bi().await {
                Ok((send, recv)) => spawn_pumps(chan, send, recv),
                Err(_) => chan.mark_reset(),
            }
        });
        Some(id)
    }

    fn accept_data(&mut self) -> Option<DataId> {
        let (send, recv) = self.incoming.as_mut()?.try_recv().ok()?;
        let (id, chan) = self.add_chan();
        spawn_pumps(chan, send, recv);
        Some(id)
    }

    fn data_write(&mut self, id: DataId, bytes: &[u8]) -> usize {
        if !self.is_open() {
            return 0;
        }
        let Some(chan) = self.chans.get(&id) else { return 0 };
        let mut st = chan.st.lock().unwrap();
        if st.reset || st.tx_fin {
            return 0;
        }
        let n = bytes.len().min(DATA_TX_CAP.saturating_sub(st.tx.len()));
        st.tx.extend(&bytes[..n]);
        drop(st);
        if n > 0 {
            chan.tx_ready.notify_one();
        }
        n
    }

    fn data_read(&mut self, id: DataId, max: usize, out: &mut Vec<u8>) -> DataStatus {
        if !self.is_open() {
            return DataStatus::Closed;
        }
        let Some(chan) = self.chans.get(&id) else { return DataStatus::Closed };
        let mut st = chan.st.lock().unwrap();
        let n = st.rx.len().min(max);
        out.extend(st.rx.drain(..n));
        let status = if st.reset {
            DataStatus::Closed
        } else if st.rx_fin && st.rx.is_empty() {
            DataStatus::Finished
        } else {
            DataStatus::Open
        };
        drop(st);
        if n > 0 {
            chan.rx_room.notify_one();
        }
        status
    }

    fn data_reset(&mut self, id: DataId) {
        if let Some(chan) = self.chans.remove(&id) {
            chan.mark_reset();
        }
    }

    fn data_finish(&mut self, id: DataId) {
        if let Some(chan) = self.chans.get(&id) {
            chan.st.lock().unwrap().tx_fin = true;
            chan.tx_ready.notify_one();
        }
    }
}

impl Drop for IrohCarrier {
    fn drop(&mut self) {
        if self.open.swap(false, Ordering::SeqCst) {
            self.conn.close(code(CODE_DROPPED), b"dropped");
        }
        self.reset_all();
    }
}
