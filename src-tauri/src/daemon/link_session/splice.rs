//! The PC's way to reach 127.0.0.1:27183 for a session stream.
//!
//! One logical stream is one TCP connection, exactly as a `/0` bi-stream is, behind the
//! shared [`BufSock`]: its full read buffer stops reading the socket (TCP backpressure on
//! the daemon's own server).
//!
//! Why this cannot stall `remote_ws_pump.rs` (design section 2 (c), read 2026-12-02):
//! its pumps write to the axum WebSocket with `socket.send(..).await`, which blocks
//! only while the TCP socket's send buffer is full. This splice keeps reading that
//! socket while a phone is detached, until the stream's ring is full, and a full ring
//! on a `ws` stream resets it and closes the socket (`flow::overflows`). The pump's
//! next send then fails and the pump ends. A `ws` stream that is attached and slow
//! backpressures the pump exactly as a slow phone does on `/0` today (the notifier's
//! `Lagged` resync already covers it). A stream opened with the wrong kind is bounded
//! by the session grace. So no change to the pump is needed.

use std::sync::Arc;
use std::time::Duration;

use ::link_session::carrier::Upstream;
use ::link_session::wire::StreamKind;
use ::link_session_iroh::BufSock;
use tokio::net::TcpStream;
use tokio::sync::Notify;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

pub struct TcpUpstream {
    port: u16,
    wake: Arc<Notify>,
}

impl TcpUpstream {
    pub fn new(port: u16, wake: Arc<Notify>) -> Self {
        TcpUpstream { port, wake }
    }
}

impl Upstream for TcpUpstream {
    type Sock = BufSock;

    fn open(&mut self, _sid: u32, _kind: StreamKind) -> Option<BufSock> {
        let port = self.port;
        Some(BufSock::spawn(self.wake.clone(), async move {
            let connect = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(("127.0.0.1", port)));
            let tcp = connect.await.ok()?.ok()?;
            // Requests are small and latency matters more than packing.
            let _ = tcp.set_nodelay(true);
            Some(tcp.into_split())
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::link_session::carrier::mem::{pair, MemSocket, SeededEntropy};
    use ::link_session::client::{Client, ClientConfig, ClientEvent, ClientState};
    use ::link_session::server::{Server, ServerConfig};
    use ::link_session::wire::ResetReason;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    /// Design section 2 (c): a `ws` stream with a detached phone and a full ring closes
    /// its TCP socket, so the writer behind it (`remote_ws_pump.rs`'s axum send) fails
    /// instead of blocking for the whole grace. The peer here writes without ever
    /// stopping, which is the worst case for a pump.
    #[tokio::test]
    async fn a_detached_ws_stream_with_a_full_ring_closes_its_tcp_socket() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let writer_failed = Arc::new(tokio::sync::Notify::new());
        let failed = writer_failed.clone();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let block = vec![7u8; 64 * 1024];
            // 256 MiB is far past every buffer between here and the ring.
            for _ in 0..4096 {
                if sock.write_all(&block).await.is_err() {
                    failed.notify_one();
                    return;
                }
            }
        });

        let wake = Arc::new(Notify::new());
        let cfg = ServerConfig { stream_ring: 64 * 1024, ..ServerConfig::default() };
        let mut server = Server::new(cfg, TcpUpstream::new(port, wake.clone()), SeededEntropy(9));
        let mut client: Client<_, MemSocket> = Client::new(ClientConfig::new("phone"));
        let (phone, pc, handle) = pair();
        client.attach_carrier(phone, 0);
        server.add_connection(pc, 0);
        let phone_sock = MemSocket::new();
        let started = std::time::Instant::now();
        let now = || started.elapsed().as_millis() as u64;

        let mut opened = false;
        let mut torn = false;
        let mut notified = std::pin::pin!(writer_failed.notified());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            assert!(tokio::time::Instant::now() < deadline, "the TCP writer was never cut off");
            client.poll(now());
            server.poll(now());
            if !opened && client.state() == ClientState::Attached {
                client.open_stream(StreamKind::Ws, phone_sock.clone(), now()).unwrap();
                opened = true;
            }
            // The phone link drops once the stream is up; the PC keeps reading 27183.
            if opened && !torn && server.stream_ids(&client.session_id().unwrap().to_string()).len() == 1 {
                handle.tear();
                torn = true;
            }
            tokio::select! {
                _ = &mut notified => break,
                _ = tokio::time::sleep(Duration::from_millis(5)) => {}
            }
        }
        let session = client.session_id().unwrap().to_string();
        assert_eq!(server.tombstone(&session, 1), Some(ResetReason::Overflow));
        assert!(server.stats().streams_reset >= 1);
    }

    /// A refused connect (nothing listens on the port) ends the stream with `app`
    /// instead of leaving it open for the whole grace.
    #[tokio::test]
    async fn a_refused_connect_resets_the_stream() {
        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);

        let wake = Arc::new(Notify::new());
        let mut server = Server::new(ServerConfig::default(), TcpUpstream::new(port, wake), SeededEntropy(3));
        let mut client: Client<_, MemSocket> = Client::new(ClientConfig::new("phone"));
        let (phone, pc, _handle) = pair();
        client.attach_carrier(phone, 0);
        server.add_connection(pc, 0);
        let phone_sock = MemSocket::new();
        let started = std::time::Instant::now();
        let now = || started.elapsed().as_millis() as u64;
        let mut opened = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            assert!(tokio::time::Instant::now() < deadline, "the stream was never reset");
            client.poll(now());
            server.poll(now());
            if !opened && client.state() == ClientState::Attached {
                client.open_stream(StreamKind::Req, phone_sock.clone(), now()).unwrap();
                opened = true;
            }
            if client
                .drain_events()
                .iter()
                .any(|e| matches!(e, ClientEvent::StreamReset { reason: ResetReason::App, .. }))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(phone_sock.is_closed());
    }
}
