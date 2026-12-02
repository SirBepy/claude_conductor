//! [`BufSock`]: an async socket as the session engine's [`Socket`].
//!
//! The engine is sync, so a `BufSock` is a pair of bounded buffers with two tasks (reader
//! and writer) moving bytes between them and the socket. A full read buffer stops reading
//! the socket (backpressure on whoever writes into it); the engine's ring and the session
//! budget sit on top of that.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Arc, Mutex};

use ::link_session::carrier::Socket;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{watch, Notify};

const RX_CAP: usize = 256 * 1024;
const TX_CAP: usize = 256 * 1024;
const CHUNK: usize = 16 * 1024;

#[derive(Default)]
struct St {
    rx: VecDeque<u8>,
    rx_eof: bool,
    tx: VecDeque<u8>,
    tx_shutdown: bool,
    failed: bool,
    closed: bool,
}

struct Shared {
    st: Mutex<St>,
    /// The session driver.
    wake: Arc<Notify>,
    rx_room: Notify,
    tx_ready: Notify,
    stop: watch::Sender<bool>,
}

pub struct BufSock {
    shared: Arc<Shared>,
}

impl BufSock {
    /// Starts the two tasks over the halves `open` yields; `None` (a refused connect)
    /// marks the socket failed. `wake` is notified whenever the buffers move. Needs a
    /// tokio runtime.
    pub fn spawn<F, R, W>(wake: Arc<Notify>, open: F) -> BufSock
    where
        F: Future<Output = Option<(R, W)>> + Send + 'static,
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let shared = Arc::new(Shared {
            st: Mutex::new(St::default()),
            wake,
            rx_room: Notify::new(),
            tx_ready: Notify::new(),
            stop: watch::channel(false).0,
        });
        let sh = shared.clone();
        tokio::spawn(async move {
            let halves = tokio::select! {
                h = open => h,
                _ = stopped(sh.stop.subscribe()) => return,
            };
            let Some((rd, wr)) = halves else { return fail(&sh) };
            tokio::join!(reader(sh.clone(), rd), writer(sh.clone(), wr));
        });
        BufSock { shared }
    }
}

impl Socket for BufSock {
    fn read(&mut self, max: usize) -> Vec<u8> {
        let mut st = self.shared.st.lock().unwrap();
        let n = st.rx.len().min(max);
        let out: Vec<u8> = st.rx.drain(..n).collect();
        drop(st);
        if !out.is_empty() {
            self.shared.rx_room.notify_one();
        }
        out
    }

    fn write(&mut self, bytes: &[u8]) -> usize {
        let mut st = self.shared.st.lock().unwrap();
        if st.closed || st.failed {
            return 0;
        }
        let n = bytes.len().min(TX_CAP.saturating_sub(st.tx.len()));
        st.tx.extend(&bytes[..n]);
        drop(st);
        if n > 0 {
            self.shared.tx_ready.notify_one();
        }
        n
    }

    fn close(&mut self) {
        self.shared.st.lock().unwrap().closed = true;
        self.shared.stop.send_replace(true);
    }

    fn eof(&mut self) -> bool {
        let st = self.shared.st.lock().unwrap();
        st.rx_eof && st.rx.is_empty()
    }

    fn failed(&mut self) -> bool {
        self.shared.st.lock().unwrap().failed
    }

    fn shutdown_write(&mut self) {
        self.shared.st.lock().unwrap().tx_shutdown = true;
        self.shared.tx_ready.notify_one();
    }
}

impl Drop for BufSock {
    fn drop(&mut self) {
        self.close();
    }
}

async fn stopped(mut rx: watch::Receiver<bool>) {
    let _ = rx.wait_for(|v| *v).await;
}

fn fail(sh: &Shared) {
    sh.st.lock().unwrap().failed = true;
    sh.wake.notify_one();
}

async fn reader(sh: Arc<Shared>, mut rd: impl AsyncRead + Unpin) {
    let mut buf = vec![0u8; CHUNK];
    loop {
        loop {
            {
                let st = sh.st.lock().unwrap();
                if st.closed {
                    return;
                }
                if st.rx.len() < RX_CAP {
                    break;
                }
            }
            tokio::select! {
                _ = sh.rx_room.notified() => {}
                _ = stopped(sh.stop.subscribe()) => return,
            }
        }
        tokio::select! {
            r = rd.read(&mut buf) => match r {
                Ok(0) => {
                    sh.st.lock().unwrap().rx_eof = true;
                    sh.wake.notify_one();
                    return;
                }
                Ok(n) => {
                    sh.st.lock().unwrap().rx.extend(&buf[..n]);
                    sh.wake.notify_one();
                }
                Err(_) => return fail(&sh),
            },
            _ = stopped(sh.stop.subscribe()) => return,
        }
    }
}

async fn writer(sh: Arc<Shared>, mut wr: impl AsyncWrite + Unpin) {
    loop {
        let (chunk, shutdown) = {
            let mut st = sh.st.lock().unwrap();
            if st.closed {
                return;
            }
            let n = st.tx.len().min(CHUNK * 4);
            let chunk: Vec<u8> = st.tx.drain(..n).collect();
            (chunk, st.tx_shutdown && st.tx.is_empty())
        };
        if chunk.is_empty() {
            if shutdown {
                let _ = wr.shutdown().await;
                return;
            }
            tokio::select! {
                _ = sh.tx_ready.notified() => {}
                _ = stopped(sh.stop.subscribe()) => return,
            }
            continue;
        }
        // Space was freed: the engine may hand over more.
        sh.wake.notify_one();
        tokio::select! {
            r = wr.write_all(&chunk) => {
                if r.is_err() {
                    return fail(&sh);
                }
            }
            _ = stopped(sh.stop.subscribe()) => return,
        }
    }
}
