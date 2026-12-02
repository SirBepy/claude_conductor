//! The daemon's one session [`Server`] and the task that drives it.
//!
//! Every accepted `/1` connection is handed to [`Host::serve`]; the driver owns the
//! engine, so no lock guards session state and every state machine runs on one task.
//! It sleeps while there is nothing to hold (no connection and no session) and polls
//! on a short tick otherwise, plus whenever a stream task deposits or frees bytes.

use std::sync::Arc;
use std::time::{Duration, Instant};

use ::link_session::carrier::Entropy;
use ::link_session::server::{Server, ServerConfig};
use ::link_session_iroh::{IrohCarrier, CODE_NO_CONTROL};
use iroh::endpoint::Connection;
use rand::RngCore;
use tokio::sync::{mpsc, Notify};

use super::splice::TcpUpstream;

/// How often the engine runs with no wake: timers (grace, acks, dead peer) need it.
const TICK: Duration = Duration::from_millis(25);
/// Polls per wake before the driver yields to other tasks.
const POLLS_PER_TURN: usize = 64;

/// OS randomness for tokens and session ids (design 3.4: the token is a capability).
struct OsEntropy;

impl Entropy for OsEntropy {
    fn fill(&mut self, out: &mut [u8]) {
        rand::rngs::OsRng.fill_bytes(out);
    }
}

type Engine = Server<IrohCarrier, TcpUpstream, OsEntropy>;

pub struct Host {
    tx: mpsc::UnboundedSender<IrohCarrier>,
    wake: Arc<Notify>,
}

impl Host {
    /// Starts the driver. Needs a tokio runtime. `target_port` is the remote server's
    /// loopback port (always 27183 in production; tests pass an ephemeral one).
    pub fn start(target_port: u16) -> Arc<Host> {
        Self::start_with(target_port, ServerConfig::default())
    }

    pub fn start_with(target_port: u16, cfg: ServerConfig) -> Arc<Host> {
        let (tx, rx) = mpsc::unbounded_channel();
        let wake = Arc::new(Notify::new());
        let server = Server::new(cfg, TcpUpstream::new(target_port, wake.clone()), OsEntropy);
        tokio::spawn(drive(server, rx, wake.clone()));
        Arc::new(Host { tx, wake })
    }

    /// Takes an accepted `/1` connection: waits for its control stream (the phone's
    /// `Hello` opens it) and hands it to the engine, which serves nothing until the
    /// `Hello` is accepted. A connection with no control stream is closed.
    pub async fn serve(&self, conn: Connection) {
        match IrohCarrier::accept(conn.clone(), self.wake.clone()).await {
            Ok(carrier) => {
                let _ = self.tx.send(carrier);
                self.wake.notify_one();
            }
            Err(e) => {
                log::debug!("iroh tunnel: /1 connection without a control stream: {e}");
                conn.close(iroh::endpoint::VarInt::from_u32(CODE_NO_CONTROL), b"no control stream");
            }
        }
    }
}

async fn drive(mut server: Engine, mut rx: mpsc::UnboundedReceiver<IrohCarrier>, wake: Arc<Notify>) {
    let t0 = Instant::now();
    let now = || t0.elapsed().as_millis() as u64;
    loop {
        let busy = server.connection_count() > 0 || server.session_count() > 0;
        tokio::select! {
            c = rx.recv() => match c {
                Some(c) => {
                    server.add_connection(c, now());
                }
                // The host was dropped: the daemon is shutting down.
                None => break,
            },
            _ = wake.notified() => {}
            _ = tokio::time::sleep(TICK), if busy => {}
        }
        while let Ok(c) = rx.try_recv() {
            server.add_connection(c, now());
        }
        for _ in 0..POLLS_PER_TURN {
            if !server.poll(now()) {
                break;
            }
        }
        tokio::task::yield_now().await;
    }
}
