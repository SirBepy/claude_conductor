//! The loopback side of the tunnel: accepting the page's sockets, answering the
//! journal requests locally and splicing everything else onto a stream to the
//! PC: one of the `/1` session, or a bi-stream of the `/0` connection for a PC
//! that does not serve `/1`.

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ::link_session::wire::{ResetReason, StreamKind};
use iroh::endpoint::{Connection, RecvStream, SendStream};
use log::{error, warn};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};

use crate::iroh_tunnel::{ms_of, BoxError, SessionStream, StreamLink, Tunnel};
use crate::quiet_watch::StreamGauge;
use crate::score::Score;

/// Most bytes `forward` buffers from a socket while it waits for a stream.
const EARLY_BUFFER_CAP: usize = 256 * 1024;

/// The journal request line the main loopback port answers itself when it is the
/// first request on a fresh connection. The page does not rely on that: the
/// WebView reuses idle keep-alive connections that are already spliced to a
/// stream to the PC, so a fetch on one of those reaches the PC, not this check.
/// The page reads the dedicated journal port (`bind_journal_listener`) instead.
const JOURNAL_REQUEST_PREFIX: &[u8] = b"GET /__tunnel/journal HTTP/1.";

/// Most bytes `forward` reads before it decides whether a request is the journal's.
const REQUEST_HEAD_CAP: usize = 256;

/// A client silent this long before its request line is complete is dropped.
const REQUEST_HEAD_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a socket whose client already sent its end-of-stream is still
/// served while the stream opens. A request-then-half-close client (`nc`, an
/// HTTP/1.0 tool) still waits for the answer, but a full close, such as a
/// request the page aborted, looks the same on the read side, so the wait is
/// short: past it the socket is dropped rather than parked behind a long dial.
pub(crate) const HALF_CLOSE_GRACE: Duration = Duration::from_secs(1);

pub(crate) async fn accept_loop(listener: TcpListener, tunnel: Arc<Tunnel>) {
    loop {
        match listener.accept().await {
            Ok((tcp, _)) => {
                let tunnel = tunnel.clone();
                tokio::spawn(async move {
                    if let Err(e) = forward(tcp, &tunnel).await {
                        error!("tunnel forward error: {}", e);
                    }
                });
            }
            Err(e) => {
                error!("tunnel listener accept failed: {}", e);
                // Don't continue in a tight loop if accept keeps failing
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// A journal-port request for the link state (`Tunnel::link_state_json`) instead
/// of the journal; every other request gets the journal, as before.
const STATE_REQUEST_PREFIX: &[u8] = b"GET /__tunnel/state";

/// A journal-port request that closes the scoreboard window now (the page went
/// hidden) and answers with the link state. The `score` line then waits in the
/// journal for the next upload.
const SCORE_REQUEST_PREFIX: &[u8] = b"GET /__tunnel/score";

/// Most request bytes the journal port reads before it answers anyway.
const JOURNAL_PORT_HEAD_CAP: usize = 8 * 1024;

/// A journal-port client that has not finished its request head by now is dropped.
pub(crate) const JOURNAL_PORT_HEAD_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn journal_accept_loop(listener: TcpListener, tunnel: Arc<Tunnel>, main_port: u16) {
    loop {
        match listener.accept().await {
            Ok((tcp, _)) => {
                let tunnel = tunnel.clone();
                tokio::spawn(async move {
                    if let Err(e) = serve_journal(tcp, &tunnel, main_port).await {
                        warn!("journal port reply failed: {e}");
                    }
                });
            }
            Err(e) => {
                error!("journal listener accept failed: {}", e);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Answers every connection with the journal and closes. The origin header names
/// the tunnel's own page (`main_port`) only, so no other site can read it.
/// Never dials the PC.
async fn serve_journal(tcp: TcpStream, tunnel: &Tunnel, main_port: u16) -> Result<(), BoxError> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut read, mut write) = tokio::io::split(tcp);
    let deadline = tokio::time::Instant::now() + JOURNAL_PORT_HEAD_TIMEOUT;
    let mut head: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 1024];
    while head.len() < JOURNAL_PORT_HEAD_CAP && !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match tokio::time::timeout_at(deadline, read.read(&mut chunk)).await {
            Ok(Ok(n)) if n > 0 => head.extend_from_slice(&chunk[..n]),
            _ => return Ok(()),
        }
    }
    // The strip's question, "is any path to the PC working right now", is a few
    // bytes; the journal is up to 200 events. Neither dials.
    let body = if head.starts_with(SCORE_REQUEST_PREFIX) {
        tunnel.flush_score(false);
        tunnel.link_state_json()
    } else if head.starts_with(STATE_REQUEST_PREFIX) {
        tunnel.link_state_json()
    } else {
        tunnel.journal.snapshot_json(ms_of((tunnel.clock)()))
    };
    let reply = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: http://127.0.0.1:{main_port}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    write.write_all(reply.as_bytes()).await?;
    write.shutdown().await?;
    Ok(())
}

enum RequestHead {
    Journal,
    Forward,
    /// The peer closed, errored or stayed silent past `REQUEST_HEAD_TIMEOUT`.
    Closed,
}

/// Reads into `early` until it is known whether the request is the journal's:
/// the first line is complete, `REQUEST_HEAD_CAP` bytes arrived, or the bytes
/// can no longer be the start of the journal request line. The last rule keeps a
/// client that speaks a non-HTTP protocol, or waits for a reply after a short
/// write, from being held until the timeout. Every byte read stays in `early`.
async fn read_request_head(tcp_read: &mut (impl tokio::io::AsyncRead + Unpin), early: &mut Vec<u8>) -> RequestHead {
    use tokio::io::AsyncReadExt;
    let deadline = tokio::time::Instant::now() + REQUEST_HEAD_TIMEOUT;
    let mut chunk = [0u8; 512];
    loop {
        let line_end = early.iter().position(|b| *b == b'\n');
        let n = JOURNAL_REQUEST_PREFIX.len();
        let could_be_journal = if early.len() <= n { JOURNAL_REQUEST_PREFIX.starts_with(&early[..]) } else { early.starts_with(JOURNAL_REQUEST_PREFIX) };
        if !could_be_journal {
            return RequestHead::Forward;
        }
        if line_end.is_some() || early.len() >= REQUEST_HEAD_CAP {
            let line = &early[..line_end.unwrap_or(early.len())];
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            // `HTTP/1.` plus exactly one version digit.
            let is_journal = line.len() == n + 1 && line.starts_with(JOURNAL_REQUEST_PREFIX) && line[n].is_ascii_digit();
            return if is_journal { RequestHead::Journal } else { RequestHead::Forward };
        }
        match tokio::time::timeout_at(deadline, tcp_read.read(&mut chunk)).await {
            Ok(Ok(read)) if read > 0 => early.extend_from_slice(&chunk[..read]),
            // The end-of-stream after some bytes is a request that was half-closed:
            // it is forwarded, and `forward` reads the same end again.
            Ok(Ok(_)) if !early.is_empty() => return RequestHead::Forward,
            _ => return RequestHead::Closed,
        }
    }
}

/// Most request bytes kept so a request nobody answered can be sent again.
/// Past it the request is simply not replayed (a big upload).
const REPLAY_BUFFER_CAP: usize = 256 * 1024;

/// Past this many bytes with no blank line the request is not an HTTP head the
/// scoreboard can time (a non-HTTP client), and `HeadMark` stops looking.
const HEAD_MARK_CAP: usize = 16 * 1024;

/// When a request's head (everything up to the blank line) was complete: the
/// start of the wait the scoreboard's `req_p50_ms` / `req_p95_ms` measure, which
/// ends at the first answer byte. Watched at every place `sent` grows, so a head
/// that finished while the stream was still opening is dated by its own arrival.
#[derive(Default)]
struct HeadMark {
    done: Option<Instant>,
    gave_up: bool,
}

impl HeadMark {
    fn observe(&mut self, sent: &[u8]) {
        if self.done.is_some() || self.gave_up {
            return;
        }
        if sent.windows(4).any(|w| w == b"\r\n\r\n") {
            self.done = Some(Instant::now());
        } else if sent.len() > HEAD_MARK_CAP {
            self.gave_up = true;
        }
    }
}

/// Streams opened again for one request after one that lost its connection
/// before any answer byte came back.
const MAX_REPLAYS: u32 = 4;

/// A request is not carried through a redial for longer than this in total; it
/// fails as it always did, and the page's own retry takes over.
pub(crate) const REPLAY_BUDGET: Duration = Duration::from_secs(45);

/// Wait before the next try when opening the replacement stream itself fails
/// (the redial found no path): doubles from the base up to the cap. Seconds, not
/// minutes, so a request is on the wire within a couple of seconds of the link
/// coming back.
const REPLAY_BACKOFF_BASE: Duration = Duration::from_millis(250);
pub(crate) const REPLAY_BACKOFF_CAP: Duration = Duration::from_secs(2);

/// The request header the page sets on a request that may run twice: a read
/// RPC, or a send that carries its own `client_msg_id` (the daemon runs that
/// once). Anything else the tunnel cannot tell apart from a write that already
/// landed, so it is never replayed.
const REPLAY_HEADER: &[u8] = b"x-link-replay";

/// Whether the request in `sent` (everything the client has written so far) may
/// be sent again on a new stream: a GET or HEAD, or a request the page marked
/// with `X-Link-Replay: 1`. The head must be complete.
pub(crate) fn replay_safe(sent: &[u8]) -> bool {
    let Some(end) = sent.windows(4).position(|w| w == b"\r\n\r\n") else { return false };
    let head = &sent[..end];
    let mut lines = head.split(|b| *b == b'\n');
    let request_line = lines.next().unwrap_or_default();
    let method = request_line.split(|b| *b == b' ').next().unwrap_or_default();
    if method == b"GET" || method == b"HEAD" {
        return true;
    }
    lines.any(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|b| *b == b':') else { return false };
        let (name, value) = (&line[..colon], &line[colon + 1..]);
        name.eq_ignore_ascii_case(REPLAY_HEADER) && value.trim_ascii() == b"1"
    })
}

/// The next wait after `current` when opening a replacement stream failed.
pub(crate) fn next_replay_delay(current: Duration) -> Duration {
    if current.is_zero() {
        REPLAY_BACKOFF_BASE
    } else {
        (current * 2).min(REPLAY_BACKOFF_CAP)
    }
}

/// Whether the request head (without its blank line) asks for a WebSocket.
fn upgrades_to_websocket(head: &[u8]) -> bool {
    head.split(|b| *b == b'\n').skip(1).any(|line| {
        let Some(colon) = line.iter().position(|b| *b == b':') else { return false };
        line[..colon].eq_ignore_ascii_case(b"upgrade") && line[colon + 1..].trim_ascii().eq_ignore_ascii_case(b"websocket")
    })
}

/// The kind of session stream a socket needs: `ws` for a WebSocket upgrade, which
/// the PC resets when its ring fills while the phone is away, `req` for
/// everything else. Reads on only while the bytes can still be a GET whose head
/// has not ended; every byte read stays in `sent`. An end or an error is left for
/// the next read to meet.
async fn stream_kind(tcp_read: &mut (impl AsyncRead + Unpin), sent: &mut Vec<u8>) -> StreamKind {
    use tokio::io::AsyncReadExt;
    const GET: &[u8] = b"GET ";
    let deadline = tokio::time::Instant::now() + REQUEST_HEAD_TIMEOUT;
    let mut chunk = [0u8; 2048];
    loop {
        let n = sent.len().min(GET.len());
        if sent[..n] != GET[..n] || sent.len() > HEAD_MARK_CAP {
            return StreamKind::Req;
        }
        if let Some(end) = sent.windows(4).position(|w| w == b"\r\n\r\n") {
            return if upgrades_to_websocket(&sent[..end]) { StreamKind::Ws } else { StreamKind::Req };
        }
        match tokio::time::timeout_at(deadline, tcp_read.read(&mut chunk)).await {
            Ok(Ok(read)) if read > 0 => sent.extend_from_slice(&chunk[..read]),
            _ => return StreamKind::Req,
        }
    }
}

/// What carries one loopback socket's request to the PC.
enum Carrier<'a> {
    /// A bi-stream of the `/0` connection. `_claim` is held from before the
    /// connection was asked for, so `retire_plain` never closes it under this socket.
    Plain { conn: Connection, send: SendStream, recv: RecvStream, _claim: StreamGauge<'a> },
    /// A logical stream of the `/1` session, which outlives the connection under it.
    Session(SessionStream),
}

/// After `delay`, a `/1` stream when the PC serves it and a `/0` one when it does not.
async fn open_carrier<'a>(tunnel: &'a Arc<Tunnel>, kind: StreamKind, delay: Duration) -> Result<Carrier<'a>, BoxError> {
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    match tunnel.session_stream_of(kind).await {
        Ok(Some(stream)) => return Ok(Carrier::Session(stream)),
        Ok(None) => {}
        // A PC that refused `/1` earlier and is asked again: a failed ask does not
        // take away a `/0` connection that works.
        Err(e) if !tunnel.has_live_plain() => return Err(e),
        Err(_) => {}
    }
    let claim = StreamGauge::new(&tunnel.plain_claims);
    let (conn, send, recv) = tunnel.open_stream_on().await?;
    Ok(Carrier::Plain { conn, send, recv, _claim: claim })
}

/// Waits for a stream to open, watching the client's socket meanwhile: a peer
/// that already closed it, such as a request the page aborted, must not stay
/// parked until a dial ends, but one that only half-closed (sent its request,
/// then its end-of-stream) is served if the stream opens within
/// `HALF_CLOSE_GRACE`. Bytes the client sends meanwhile are appended to `sent`.
/// `None` means the client left.
async fn open_watching<T>(
    open: impl Future<Output = Result<T, BoxError>>,
    tcp_read: &mut (impl AsyncRead + Unpin),
    sent: &mut Vec<u8>,
    client_open: &mut bool,
    head: &mut HeadMark,
) -> Result<Option<T>, BoxError> {
    use tokio::io::AsyncReadExt;
    tokio::pin!(open);
    let mut chunk = [0u8; 8192];
    let mut eof_deadline: Option<tokio::time::Instant> = None;
    loop {
        // Past the cap reading stops (TCP backpressure holds the rest)
        // and only the stream result is awaited.
        let can_read = sent.len() < EARLY_BUFFER_CAP && *client_open && eof_deadline.is_none();
        tokio::select! {
            opened = &mut open => return opened.map(Some),
            read = tcp_read.read(&mut chunk), if can_read => match read {
                Err(_) => return Ok(None),
                Ok(0) => {
                    *client_open = false;
                    eof_deadline = Some(tokio::time::Instant::now() + HALF_CLOSE_GRACE);
                }
                Ok(n) => {
                    sent.extend_from_slice(&chunk[..n]);
                    head.observe(sent);
                }
            },
            () = tokio::time::sleep_until(eof_deadline.unwrap_or_else(tokio::time::Instant::now)), if eof_deadline.is_some() => return Ok(None),
        }
    }
}

/// How the wait for a request's first answer byte ended.
enum Pre {
    /// This many answer bytes are in the buffer.
    Answered(usize),
    /// The stream broke before any answer byte.
    Failed(BoxError),
    /// Reading the client's socket failed.
    Client(std::io::Error),
}

/// Who is told how a request's wait for its answer goes.
struct Watch<'a> {
    tunnel: &'a Tunnel,
    /// The session stream the request is on, `None` on `/0`.
    session: Option<&'a StreamLink>,
}

impl Watch<'_> {
    async fn slow(&self) {
        match self.session {
            Some(link) => link.slow(),
            None => self.tunnel.note_slow_stream().await,
        }
    }

    fn page_closed(&self) {
        if let Some(link) = self.session {
            link.page_closed();
        }
    }
}

/// Sends `sent` on a fresh stream and relays what the client writes next until
/// the first answer byte arrives. Every byte the client writes is kept in `sent`
/// (until `overflow`) so a stream that dies unanswered can be replaced.
#[allow(clippy::too_many_arguments)]
async fn until_answer(
    watch: Watch<'_>,
    send: &mut (impl AsyncWrite + Unpin),
    recv: &mut (impl AsyncRead + Unpin),
    tcp_read: &mut (impl AsyncRead + Unpin),
    sent: &mut Vec<u8>,
    overflow: &mut bool,
    client_open: &mut bool,
    head: &mut HeadMark,
    first: &mut [u8],
) -> Pre {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    if !sent.is_empty() {
        if let Err(e) = send.write_all(sent).await {
            return Pre::Failed(e.into());
        }
    }
    if !*client_open {
        if let Err(e) = send.shutdown().await {
            return Pre::Failed(e.into());
        }
        watch.page_closed();
    }
    // The first answer byte is timed: a request nobody answers within
    // `slow_stream_after` is journaled with the connection's counters, which
    // say whether the PC's datagrams still arrive and whether it
    // acknowledges what this side sends (`Tunnel::slow_detail`).
    let slow = tokio::time::sleep(watch.tunnel.slow_stream_after);
    tokio::pin!(slow);
    let mut slow_noted = false;
    let mut chunk = [0u8; 8192];
    loop {
        tokio::select! {
            read = recv.read(first) => return match read {
                Ok(n) => Pre::Answered(n),
                Err(e) => Pre::Failed(e.into()),
            },
            got = tcp_read.read(&mut chunk), if *client_open => match got {
                Err(e) => return Pre::Client(e),
                Ok(0) => {
                    *client_open = false;
                    if let Err(e) = send.shutdown().await {
                        return Pre::Failed(e.into());
                    }
                    watch.page_closed();
                }
                Ok(n) => {
                    if !*overflow {
                        sent.extend_from_slice(&chunk[..n]);
                        head.observe(sent);
                        if sent.len() > REPLAY_BUFFER_CAP {
                            *overflow = true;
                            sent.clear();
                        }
                    }
                    if let Err(e) = send.write_all(&chunk[..n]).await {
                        return Pre::Failed(e.into());
                    }
                }
            },
            () = &mut slow, if !slow_noted => {
                slow_noted = true;
                watch.slow().await;
            }
        }
    }
}

/// Splice one accepted TCP connection onto a stream to the PC. While the stream
/// is being opened (possibly behind a long dial) the socket is watched
/// (`open_watching`).
///
/// A session stream carries the request and its answer across a redial by
/// itself. It is lost only with its session, as a `/0` stream is with its
/// connection: then a request that may run twice (`replay_safe`) and has no
/// answer byte yet is sent again on a new stream, so the page's request outlives
/// the loss instead of failing and waiting for its own retry. The same holds for
/// opening the stream: while no path works the open is retried with a short
/// capped backoff until `REPLAY_BUDGET`. Once an answer byte reached the client
/// nothing is replayed.
async fn forward(tcp: TcpStream, tunnel: &Arc<Tunnel>) -> Result<(), BoxError> {
    use tokio::io::AsyncReadExt;
    let (mut tcp_read, mut tcp_write) = tokio::io::split(tcp);
    let mut early: Vec<u8> = Vec::new();
    // A journal request that opens a fresh connection is answered here, before any
    // dial: it must be readable exactly when the PC is unreachable, and reading it
    // must not start a connect. A request on a reused keep-alive connection never
    // gets here, which is why the page reads the dedicated journal port instead.
    match read_request_head(&mut tcp_read, &mut early).await {
        RequestHead::Closed => return Ok(()),
        RequestHead::Journal => {
            let body = tunnel.journal.snapshot_json(ms_of((tunnel.clock)()));
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            tokio::io::AsyncWriteExt::write_all(&mut tcp_write, head.as_bytes()).await?;
            tokio::io::AsyncWriteExt::write_all(&mut tcp_write, body.as_bytes()).await?;
            tokio::io::AsyncWriteExt::shutdown(&mut tcp_write).await?;
            // Unread request bytes at close would reset the socket and could
            // cut the response off, so the rest of the request is read out.
            let mut sink = [0u8; 1024];
            while let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(1), tcp_read.read(&mut sink)).await {
                if n == 0 {
                    break;
                }
            }
            return Ok(());
        }
        RequestHead::Forward => {}
    }
    let mut sent = early;
    // A `/0` stream has no kind, so nothing more is read for one.
    let kind = if tunnel.plain_only() { StreamKind::Req } else { stream_kind(&mut tcp_read, &mut sent).await };
    let started = Instant::now();
    let mut head = HeadMark::default();
    head.observe(&sent);
    let mut overflow = false;
    let mut client_open = true;
    let mut replays = 0u32;
    let mut delay = Duration::ZERO;
    let mut first = [0u8; 8192];
    let (carrier, n, _open) = loop {
        let open = open_carrier(tunnel, kind, delay);
        let mut carrier = match open_watching(open, &mut tcp_read, &mut sent, &mut client_open, &mut head).await {
            Ok(Some(carrier)) => carrier,
            Ok(None) => return Ok(()),
            Err(e) => {
                // No path works yet: a request that may run twice keeps trying
                // within the budget instead of failing into the page's retry.
                delay = next_replay_delay(delay);
                let session = !tunnel.plain_only();
                if overflow || !replay_safe(&sent) || started.elapsed() + delay > REPLAY_BUDGET {
                    page_score(tunnel, session).stream_reset();
                    return Err(e);
                }
                page_note(tunnel, session, "replay", &format!("open_failed after_ms={} wait_ms={} why={e}", started.elapsed().as_millis(), delay.as_millis()));
                continue;
            }
        };
        delay = Duration::ZERO;
        let session = matches!(carrier, Carrier::Session(_));
        // Counted only while a `/0` stream is really open, so its watchdog never
        // judges a connection for a request that is still waiting for a redial.
        // The session counts its own streams.
        let gauge = (!session).then(|| StreamGauge::new(&tunnel.open_streams));
        // `lost`: the stream died with what carried it, so the PC said nothing
        // about this request and asking again does not repeat an answer.
        let (pre, lost) = match &mut carrier {
            Carrier::Plain { conn, send, recv, .. } => {
                let watch = Watch { tunnel, session: None };
                let pre = until_answer(watch, send, recv, &mut tcp_read, &mut sent, &mut overflow, &mut client_open, &mut head, &mut first).await;
                (pre, conn.close_reason().is_some())
            }
            Carrier::Session(stream) => {
                let link = stream.link();
                let (mut recv, mut send) = tokio::io::split(&mut stream.io);
                let watch = Watch { tunnel, session: Some(&link) };
                match until_answer(watch, &mut send, &mut recv, &mut tcp_read, &mut sent, &mut overflow, &mut client_open, &mut head, &mut first).await {
                    ended @ (Pre::Answered(0) | Pre::Failed(_)) => match link.reset_reason().await {
                        // `Refused` is the session gone (a refused resume) or a
                        // stream the PC never took.
                        Some(reason) => (Pre::Failed(format!("session stream reset: {reason:?}").into()), reason == ResetReason::Refused),
                        None => (ended, false),
                    },
                    pre => (pre, false),
                }
            }
        };
        match pre {
            Pre::Answered(n) => {
                if let Some(done) = head.done {
                    page_score(tunnel, session).request(done.elapsed().as_millis() as u64);
                }
                if replays > 0 {
                    page_note(tunnel, session, "replay_ok", &format!("n={replays} after_ms={}", started.elapsed().as_millis()));
                }
                break (carrier, n, gauge);
            }
            Pre::Client(e) => return Err(e.into()),
            Pre::Failed(e) => {
                drop(gauge);
                if !lost || overflow || !replay_safe(&sent) || replays >= MAX_REPLAYS || started.elapsed() >= REPLAY_BUDGET {
                    // The session counts its resets as the engine reports them.
                    if !session {
                        tunnel.score.stream_reset();
                    }
                    return Err(e);
                }
                replays += 1;
                page_score(tunnel, session).replay();
                page_note(tunnel, session, "replay", &format!("n={replays} after_ms={} why={e}", started.elapsed().as_millis()));
            }
        }
    };
    let first = &first[..n];
    match carrier {
        Carrier::Plain { conn, mut send, mut recv, .. } => {
            let up = async {
                if client_open {
                    tokio::io::copy(&mut tcp_read, &mut send).await?;
                    tokio::io::AsyncWriteExt::shutdown(&mut send).await?;
                }
                Ok::<(), std::io::Error>(())
            };
            let down = async {
                if !first.is_empty() {
                    tokio::io::AsyncWriteExt::write_all(&mut tcp_write, first).await?;
                    tokio::io::copy(&mut recv, &mut tcp_write).await?;
                }
                tokio::io::AsyncWriteExt::shutdown(&mut tcp_write).await
            };
            // A stream cut after its first answer byte counts too, but only when the
            // connection died under it: a page that closed its own socket is not a reset.
            if let Err(e) = tokio::try_join!(up, down) {
                if conn.close_reason().is_some() {
                    tunnel.score.stream_reset();
                }
                return Err(e.into());
            }
        }
        Carrier::Session(mut stream) => {
            let link = stream.link();
            let (mut recv, mut send) = tokio::io::split(&mut stream.io);
            let up = async {
                if client_open {
                    tokio::io::copy(&mut tcp_read, &mut send).await?;
                    tokio::io::AsyncWriteExt::shutdown(&mut send).await?;
                    link.page_closed();
                }
                Ok::<(), std::io::Error>(())
            };
            let down = async {
                if !first.is_empty() {
                    tokio::io::AsyncWriteExt::write_all(&mut tcp_write, first).await?;
                    tokio::io::copy(&mut recv, &mut tcp_write).await?;
                }
                // A cut answer is this socket's error, not a clean end. The page tells
                // it is short from the answer's own length or chunk framing.
                if let Some(reason) = link.reset_reason().await {
                    return Err(std::io::Error::other(format!("session stream reset: {reason:?}")));
                }
                tokio::io::AsyncWriteExt::shutdown(&mut tcp_write).await
            };
            tokio::try_join!(up, down)?;
        }
    }
    Ok(())
}

/// The scoreboard window a page socket counts in.
fn page_score(tunnel: &Tunnel, session: bool) -> &Score {
    if session {
        &tunnel.session_score
    } else {
        &tunnel.score
    }
}

/// A journal line about a page socket, under the connection that carries it.
fn page_note(tunnel: &Tunnel, session: bool, kind: &str, detail: &str) {
    if session {
        tunnel.note_session(kind, detail);
    } else {
        tunnel.note(kind, detail);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::iroh_tunnel::{Rebuild, ALPN};
    use crate::test_support::*;
    use iroh::endpoint::{presets, VarInt};
    use iroh::Endpoint;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// The head is complete at the blank line, whichever read it arrives in, and
    /// a client that never sends one stops being watched past the cap.
    #[test]
    fn the_head_mark_dates_the_blank_line_once_and_gives_up_on_a_non_http_client() {
        let mut mark = HeadMark::default();
        mark.observe(b"GET / HTTP/1.1\r\nHost: x\r\n");
        assert!(mark.done.is_none());
        mark.observe(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n");
        let at = mark.done.expect("head complete");
        std::thread::sleep(Duration::from_millis(5));
        mark.observe(b"GET / HTTP/1.1\r\nHost: x\r\n\r\nbody\r\n\r\n");
        assert_eq!(mark.done, Some(at), "the first completion stands");
        let mut binary = HeadMark::default();
        binary.observe(&vec![7u8; HEAD_MARK_CAP + 1]);
        assert!(binary.gave_up && binary.done.is_none());
    }

    /// A request answered after a delay is timed from its complete head to its
    /// first answer byte, and the scoreboard's window carries that wait.
    #[tokio::test]
    async fn a_request_is_timed_from_its_complete_head_to_the_first_answer_byte() {
        let server = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.expect("server bind");
        let addr = server.addr();
        tokio::spawn(async move {
            while let Some(incoming) = server.accept().await {
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                        tokio::spawn(async move {
                            let mut got = vec![0u8; 4];
                            recv.read_exact(&mut got).await.expect("read");
                            tokio::time::sleep(Duration::from_millis(1500)).await;
                            send.write_all(b"PONG").await.expect("write");
                            send.finish().expect("finish");
                            tokio::time::sleep(Duration::from_secs(1)).await;
                        });
                    }
                });
            }
        });
        let (tunnel, port) = tunnel_to(addr).await;
        // The first call's `/1` attempt would sit between the two writes.
        tunnel.assume_plain();
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        // The head arrives in two writes; the wait counts from the second.
        sock.write_all(b"PING\r\n").await.expect("send");
        tokio::time::sleep(Duration::from_millis(800)).await;
        sock.write_all(b"\r\n").await.expect("send");
        let mut reply = vec![0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut reply)).await.expect("timed out").expect("read");
        assert_eq!(&reply, b"PONG");
        let line = tunnel.score.take_line(ms_of((tunnel.clock)()), 0).expect("window closes");
        let p50: u64 = line.split(' ').find_map(|f| f.strip_prefix("req_p50_ms=")).expect("req_p50_ms").parse().expect("number");
        // About 700 ms from the second write; dated from the first it would be about 1500.
        assert!((400..=1100).contains(&p50), "the wait runs from the second write to PONG, not from the first: {line}");
    }

    #[tokio::test]
    async fn only_a_websocket_upgrade_opens_a_ws_stream() {
        async fn kind_of(first: &str, later: &str) -> (StreamKind, String) {
            let (mut page, mut tunnel_side) = tokio::io::duplex(1024);
            page.write_all(later.as_bytes()).await.expect("write");
            let mut sent = first.as_bytes().to_vec();
            let kind = stream_kind(&mut tunnel_side, &mut sent).await;
            (kind, String::from_utf8(sent).expect("text"))
        }
        let upgrade = "GET /api/stream HTTP/1.1\r\nConnection: Upgrade\r\nUPGRADE: WebSocket\r\n\r\n";
        // The head arrives in two pieces; every byte read is kept for the PC.
        assert_eq!(kind_of(&upgrade[..2], &upgrade[2..]).await, (StreamKind::Ws, upgrade.to_string()));
        let read = "GET /api/x HTTP/1.1\r\nHost: x\r\n\r\n";
        assert_eq!(kind_of(read, "").await.0, StreamKind::Req);
        // Nothing else is read for a request that cannot be a GET.
        assert_eq!(kind_of("POST /x", "never read").await, (StreamKind::Req, "POST /x".to_string()));
        assert_eq!(kind_of("PING", "never read").await.0, StreamKind::Req);
    }

    /// A socket the WebView already closed must not stay parked behind the
    /// connection lock while a dial runs.
    #[tokio::test]
    async fn a_socket_closed_while_waiting_for_the_stream_ends_its_forward_task() {
        let (server, _) = pong_server().await;
        let (tunnel, _) = tunnel_to(server).await;
        let held = tunnel.conn.lock().await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        let (served, _) = listener.accept().await.expect("accept");
        let t = tunnel.clone();
        let task = tokio::spawn(async move { forward(served, &t).await });
        client.write_all(b"PI").await.expect("send");
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(client);
        let ended = tokio::time::timeout(Duration::from_secs(2), task).await;
        assert!(ended.is_ok(), "forward still parked on the held lock after the peer closed");
        drop(held);
    }

    /// A client that sends its request and then its end-of-stream before the
    /// stream opens (`nc`, an HTTP/1.0 tool) is still answered.
    #[tokio::test]
    async fn a_request_half_closed_before_the_stream_opens_is_still_answered() {
        let (server, _) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        let held = tunnel.conn.lock().await;
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        sock.write_all(b"PING").await.expect("send");
        sock.shutdown().await.expect("half-close");
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(held);
        let mut reply = vec![0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut reply)).await.expect("timed out").expect("read");
        assert_eq!(&reply, b"PONG");
    }

    /// Bytes sent before the stream opens are written first once it does.
    #[tokio::test]
    async fn bytes_written_before_the_stream_opens_still_arrive() {
        let (server, _) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        let held = tunnel.conn.lock().await;
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        sock.write_all(b"PING").await.expect("send");
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(held);
        let mut reply = vec![0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut reply)).await.expect("timed out").expect("read");
        assert_eq!(&reply, b"PONG");
    }

    /// A request the PC never answers leaves a `stream_slow` line carrying the
    /// connection's counters, and a late answer still reaches the page whole.
    #[tokio::test]
    async fn a_request_unanswered_past_the_slow_mark_is_journaled_with_counters_and_still_answered_later() {
        let server = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.expect("server bind");
        let addr = server.addr();
        tokio::spawn(async move {
            while let Some(incoming) = server.accept().await {
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                        tokio::spawn(async move {
                            let mut got = vec![0u8; 4];
                            recv.read_exact(&mut got).await.expect("read");
                            tokio::time::sleep(Duration::from_millis(900)).await;
                            send.write_all(b"PONG").await.expect("write");
                            send.finish().expect("finish");
                            // Keeps the stream's connection alive past the write.
                            tokio::time::sleep(Duration::from_secs(2)).await;
                        });
                    }
                });
            }
        });
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (_tunnel, port, journal) = private_tunnel(client, addr, minimal_rebuild(), |t| t.slow_stream_after = Duration::from_millis(300)).await;
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        sock.write_all(b"PING").await.expect("send");
        let mut reply = vec![0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut reply)).await.expect("timed out").expect("read");
        assert_eq!(&reply, b"PONG", "the slow answer must still arrive intact");
        let json = journal.snapshot_json(0);
        assert_eq!(json.matches("\"k\":\"stream_slow\"").count(), 1, "{json}");
        assert!(json.contains("open=1 rx=") && json.contains(" sent=") && json.contains(" acked=") && json.contains(" id="), "{json}");
    }

    /// An answer inside the slow mark leaves no line.
    #[tokio::test]
    async fn a_prompt_answer_leaves_no_slow_line() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (_tunnel, port, journal) = private_tunnel(client, server, minimal_rebuild(), |_| {}).await;
        ping(port).await;
        assert!(!journal.snapshot_json(0).contains("stream_slow"));
    }

    #[tokio::test]
    async fn forwards_a_request_and_response_over_iroh() {
        let (server, _) = pong_server().await;
        let (_tunnel, port) = tunnel_to(server).await;
        ping(port).await;
    }

    /// Reading the journal works while the PC is unreachable and never dials.
    #[tokio::test]
    async fn the_journal_is_served_from_the_loopback_port_without_any_dial() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (_tunnel, port, _) = private_tunnel(client, server, minimal_rebuild(), |_| {}).await;
        assert_journal_response(&raw_exchange(port, &[b"GET /__tunnel/journal HTTP/1.1\r\nHost: x\r\n\r\n"]).await);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 0, "reading the journal must not reach the PC");
    }

    #[tokio::test]
    async fn the_journal_is_served_when_every_dial_fails_and_triggers_none() {
        let (server, _) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let counter = rebinds.clone();
        let rebuild: Rebuild = Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("no sockets".to_string()) })
        });
        let (_tunnel, port, _) = private_tunnel(dead, server, rebuild, |_| {}).await;
        assert_journal_response(&raw_exchange(port, &[b"GET /__tunnel/journal HTTP/1.0\r\n\r\n"]).await);
        assert_eq!(rebinds.load(Ordering::SeqCst), 0, "a dial would have rebound");
    }

    #[tokio::test]
    async fn a_journal_request_line_split_across_two_writes_is_still_recognised() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (_tunnel, port, _) = private_tunnel(client, server, minimal_rebuild(), |_| {}).await;
        assert_journal_response(&raw_exchange(port, &[b"GET /__tun", b"nel/journal HTTP/1.1\r\n\r\n"]).await);
        assert_eq!(accepted.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_request_that_only_resembles_the_journal_is_forwarded() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (_tunnel, port, _) = private_tunnel(client, server, minimal_rebuild(), |_| {}).await;
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        // Not the journal path, and only four bytes: the PC's stub replies after exactly "PING".
        sock.write_all(b"PING").await.expect("send");
        let mut reply = vec![0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut reply)).await.expect("timed out").expect("read");
        assert_eq!(&reply, b"PONG");
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
    }

    /// Why the journal has a port of its own: the WebView reuses a keep-alive
    /// connection that is already spliced to a stream to the PC, and the tunnel
    /// only looks at the first request of a connection. A journal request that
    /// rides such a connection is not answered locally.
    #[tokio::test]
    async fn a_journal_request_on_a_reused_main_port_connection_is_not_answered_locally() {
        let (server, accepted) = pong_server().await;
        let (_tunnel, port) = tunnel_to(server).await;
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        sock.write_all(b"PING").await.expect("send");
        let mut reply = vec![0u8; 4];
        sock.read_exact(&mut reply).await.expect("read reply");
        assert_eq!(&reply, b"PONG");
        // The second request on the same connection; a write error is fine, the splice may be closed.
        let _ = sock.write_all(b"GET /__tunnel/journal HTTP/1.1\r\nHost: x\r\n\r\n").await;
        let mut rest = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(2), sock.read_to_end(&mut rest)).await;
        let rest = String::from_utf8_lossy(&rest);
        assert!(!rest.contains("\"v\":1") && !rest.contains("HTTP/1.1 200"), "answered locally: {rest}");
        assert_eq!(accepted.load(Ordering::SeqCst), 1, "only the first request dialed the PC; the second rode its stream");
    }

    #[tokio::test]
    async fn the_stream_gauge_is_one_while_a_request_is_in_flight_and_zero_after_the_socket_closes() {
        let (server, _) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        assert_eq!(tunnel.open_streams.load(Ordering::SeqCst), 0);
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        sock.write_all(b"PING").await.expect("send");
        let mut reply = vec![0u8; 4];
        sock.read_exact(&mut reply).await.expect("read");
        assert_eq!(tunnel.open_streams.load(Ordering::SeqCst), 1, "the socket is still open");
        assert_eq!(tunnel.plain_claims.load(Ordering::SeqCst), 1, "its `/0` connection is not retired under it");
        drop(sock);
        for _ in 0..100 {
            if tunnel.open_streams.load(Ordering::SeqCst) == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the gauge stayed above zero after the socket closed");
    }

    /// A forward that ends in an error releases its stream too.
    #[tokio::test]
    async fn the_stream_gauge_returns_to_zero_when_the_forward_ends_by_error() {
        let server = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.expect("server bind");
        let addr = server.addr();
        tokio::spawn(async move {
            while let Some(incoming) = server.accept().await {
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    while let Ok((mut send, _recv)) = conn.accept_bi().await {
                        send.reset(VarInt::from_u32(7)).ok();
                    }
                });
            }
        });
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let tunnel = Arc::new(Tunnel::new(client, addr, minimal_rebuild()));
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        let (served, _) = listener.accept().await.expect("accept");
        sock.write_all(b"PING").await.expect("send");
        let result = tokio::time::timeout(Duration::from_secs(10), forward(served, &tunnel)).await.expect("forward finished");
        assert!(result.is_err(), "the PC reset the stream, so the forward errors");
        assert_eq!(tunnel.open_streams.load(Ordering::SeqCst), 0);
        drop(sock);
    }

    // --- requests that survive a redial ---

    /// What the stub PC does with the first stream of each connection it accepts;
    /// the last entry of a plan serves every later connection.
    #[derive(Clone, Copy)]
    enum Serve {
        /// Answers `200 OK` with the body `OK` (or `NO` when the body is not `BODY`).
        Answer,
        /// Reads the whole request, then closes the connection: a drop mid-request.
        KillAfterRequest,
        /// Sends the start of an answer, then closes the connection.
        PartialThenKill,
        /// Resets only the stream; the connection stays up.
        ResetStream,
        /// `GET /feed` is an event feed that keeps sending for a while; every other
        /// request is answered `200 OK`.
        FeedAnswerPut,
        /// The same feed, but a `PUT` is read and then never answered.
        FeedStallPut,
    }

    /// The event feed of the stub PC: a response that stays open and keeps sending.
    async fn serve_feed(send: &mut iroh::endpoint::SendStream) {
        send.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n").await.expect("feed head");
        for _ in 0..200 {
            if send.write_all(b"tick\n").await.is_err() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn read_http_request(recv: &mut iroh::endpoint::RecvStream) -> Vec<u8> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..end]).to_lowercase();
                let len = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(0);
                if buf.len() >= end + 4 + len {
                    return buf;
                }
            }
            match AsyncReadExt::read(recv, &mut chunk).await {
                Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                _ => return buf,
            }
        }
    }

    type RequestLog = Arc<std::sync::Mutex<Vec<Vec<u8>>>>;

    async fn http_server(plan: Vec<Serve>) -> (iroh::EndpointAddr, Arc<AtomicUsize>, RequestLog) {
        let server = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.expect("server bind");
        let addr = server.addr();
        let connections = Arc::new(AtomicUsize::new(0));
        let log: RequestLog = Arc::default();
        let (counter, requests) = (connections.clone(), log.clone());
        tokio::spawn(async move {
            while let Some(incoming) = server.accept().await {
                let (counter, requests, plan) = (counter.clone(), requests.clone(), plan.clone());
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    let index = counter.fetch_add(1, Ordering::SeqCst);
                    let serve = plan[index.min(plan.len() - 1)];
                    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                        let (conn, requests) = (conn.clone(), requests.clone());
                        tokio::spawn(async move {
                            let request = read_http_request(&mut recv).await;
                            let body_ok = request.ends_with(b"BODY") || !request.starts_with(b"POST");
                            requests.lock().unwrap().push(request.clone());
                            let feed = matches!(serve, Serve::FeedAnswerPut | Serve::FeedStallPut) && request.starts_with(b"GET /feed");
                            if feed {
                                serve_feed(&mut send).await;
                                return;
                            }
                            match serve {
                                Serve::FeedStallPut if request.starts_with(b"PUT") => {
                                    tokio::time::sleep(Duration::from_secs(30)).await;
                                }
                                Serve::FeedAnswerPut | Serve::FeedStallPut => {
                                    send.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK").await.expect("write");
                                    send.finish().expect("finish");
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                }
                                Serve::Answer => {
                                    let body = if body_ok { "OK" } else { "NO" };
                                    send.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{body}").as_bytes()).await.expect("write");
                                    send.finish().expect("finish");
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                }
                                Serve::KillAfterRequest => conn.close(VarInt::from_u32(0), b"drop"),
                                Serve::PartialThenKill => {
                                    send.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc").await.expect("write");
                                    tokio::time::sleep(Duration::from_millis(300)).await;
                                    conn.close(VarInt::from_u32(0), b"drop");
                                }
                                Serve::ResetStream => {
                                    send.reset(VarInt::from_u32(7)).ok();
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                }
                            }
                        });
                    }
                });
            }
        });
        (addr, connections, log)
    }

    /// Writes `request`, then reads whatever the tunnel returns until it closes.
    async fn exchange(port: u16, request: &[u8]) -> String {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        sock.write_all(request).await.expect("send");
        let mut out = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(20), sock.read_to_end(&mut out)).await;
        String::from_utf8_lossy(&out).into_owned()
    }

    async fn tunnel_for(plan: Vec<Serve>) -> (Arc<Tunnel>, u16, Arc<crate::journal::Journal>, Arc<AtomicUsize>, RequestLog) {
        let (server, connections, log) = http_server(plan).await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, port, journal) = private_tunnel(client, server, minimal_rebuild(), |_| {}).await;
        (tunnel, port, journal, connections, log)
    }

    const GET: &[u8] = b"GET /api/x HTTP/1.1\r\nHost: x\r\n\r\n";

    #[test]
    fn only_a_read_or_a_request_the_page_marked_may_run_twice() {
        assert!(replay_safe(GET));
        assert!(replay_safe(b"HEAD /x HTTP/1.1\r\n\r\n"));
        assert!(replay_safe(b"POST /api/rpc HTTP/1.1\r\nHost: x\r\nX-Link-Replay: 1\r\nContent-Length: 2\r\n\r\n{}"));
        assert!(replay_safe(b"POST /api/rpc HTTP/1.1\r\nx-link-replay:1\r\n\r\n"), "name is case-insensitive, space optional");
        assert!(!replay_safe(b"POST /api/rpc HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}"), "an unmarked write");
        assert!(!replay_safe(b"POST /api/rpc HTTP/1.1\r\nX-Link-Replay: 0\r\n\r\n"));
        assert!(!replay_safe(b"POST /api/rpc HTTP/1.1\r\nX-Link-Replay: 10\r\n\r\n"));
        assert!(!replay_safe(b"GET /x HTTP/1.1\r\nHost: x"), "an incomplete head is never trusted");
        assert!(!replay_safe(b"PING"));
        assert!(!replay_safe(b""));
    }

    #[test]
    fn the_wait_between_failed_stream_opens_doubles_to_a_cap_of_two_seconds() {
        let mut d = Duration::ZERO;
        let mut seen = Vec::new();
        for _ in 0..7 {
            d = next_replay_delay(d);
            seen.push(d.as_millis());
        }
        assert_eq!(seen, [250, 500, 1000, 2000, 2000, 2000, 2000]);
        assert!(REPLAY_BACKOFF_CAP <= Duration::from_secs(2));
    }

    /// The audit's failure: a request riding a connection that is dropped came
    /// back as an error and waited for the page's own retry. It is now sent again
    /// on the redialed connection and answered.
    #[tokio::test]
    async fn a_get_whose_connection_drops_before_any_answer_is_answered_on_the_redialed_one() {
        let (_tunnel, port, journal, connections, log) = tunnel_for(vec![Serve::KillAfterRequest, Serve::Answer]).await;
        let reply = exchange(port, GET).await;
        assert!(reply.starts_with("HTTP/1.1 200 OK") && reply.ends_with("OK"), "{reply}");
        assert_eq!(connections.load(Ordering::SeqCst), 2, "one redial");
        assert_eq!(log.lock().unwrap().len(), 2, "the request reached the PC twice");
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"replay\"") && json.contains("\"k\":\"replay_ok\""), "{json}");
    }

    /// A read RPC is a POST: only the page's header says it may run twice, and the
    /// body is sent again whole.
    #[tokio::test]
    async fn a_marked_post_is_replayed_with_its_whole_body() {
        let (_tunnel, port, _journal, connections, _log) = tunnel_for(vec![Serve::KillAfterRequest, Serve::Answer]).await;
        let request = b"POST /api/rpc HTTP/1.1\r\nHost: x\r\nX-Link-Replay: 1\r\nContent-Length: 4\r\n\r\nBODY";
        let reply = exchange(port, request).await;
        assert!(reply.ends_with("OK"), "the replayed body must arrive intact: {reply}");
        assert_eq!(connections.load(Ordering::SeqCst), 2);
    }

    /// A write the page did not mark may already have landed, so the tunnel does
    /// not send it a second time: it fails as it always did.
    #[tokio::test]
    async fn an_unmarked_post_is_never_replayed() {
        let (_tunnel, port, journal, connections, log) = tunnel_for(vec![Serve::KillAfterRequest, Serve::Answer]).await;
        let request = b"POST /api/rpc HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\nBODY";
        let reply = exchange(port, request).await;
        assert!(reply.is_empty(), "{reply}");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(log.lock().unwrap().len(), 1, "sent once");
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        assert!(!journal.snapshot_json(0).contains("\"k\":\"replay\""));
    }

    /// Once the client holds answer bytes the request cannot be run again.
    #[tokio::test]
    async fn a_request_with_a_partial_answer_is_not_replayed() {
        let (_tunnel, port, _journal, connections, log) = tunnel_for(vec![Serve::PartialThenKill, Serve::Answer]).await;
        let reply = exchange(port, GET).await;
        assert!(reply.starts_with("HTTP/1.1 200 OK") && !reply.ends_with("OK"), "the partial answer only: {reply}");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(log.lock().unwrap().len(), 1);
        assert_eq!(connections.load(Ordering::SeqCst), 1);
    }

    /// A stream the PC reset itself while the connection lives is an answer, not
    /// a lost connection: asking again would repeat it.
    #[tokio::test]
    async fn a_stream_the_pc_reset_on_a_live_connection_is_not_replayed() {
        let (_tunnel, port, _journal, connections, log) = tunnel_for(vec![Serve::ResetStream, Serve::Answer]).await;
        let reply = exchange(port, GET).await;
        assert!(reply.is_empty(), "{reply}");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(log.lock().unwrap().len(), 1);
        assert_eq!(connections.load(Ordering::SeqCst), 1);
    }

    /// A PC that drops every connection is asked a bounded number of times.
    #[tokio::test]
    async fn a_request_is_replayed_a_bounded_number_of_times() {
        let (_tunnel, port, _journal, _connections, log) = tunnel_for(vec![Serve::KillAfterRequest]).await;
        let reply = exchange(port, GET).await;
        assert!(reply.is_empty(), "{reply}");
        assert_eq!(log.lock().unwrap().len(), 1 + MAX_REPLAYS as usize);
    }

    /// A request waiting for the redial is not an open stream: the watchdog must
    /// not judge a connection for it.
    #[tokio::test]
    async fn the_stream_gauge_is_back_to_zero_after_a_replayed_request() {
        let (tunnel, port, _journal, _connections, _log) = tunnel_for(vec![Serve::KillAfterRequest, Serve::Answer]).await;
        let reply = exchange(port, GET).await;
        assert!(reply.ends_with("OK"), "{reply}");
        for _ in 0..100 {
            if tunnel.open_streams.load(Ordering::SeqCst) == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the gauge stayed above zero");
    }

    /// One chunk of the phone's resumable photo upload, as the page writes it: a PUT of
    /// raw bytes marked replayable.
    fn chunk_put(len: usize) -> Vec<u8> {
        let mut request = format!(
            "PUT /api/sessions/s/attachments/u?offset=0&size={len}&mime=image/jpeg HTTP/1.1\r\nHost: x\r\nX-Link-Replay: 1\r\nContent-Length: {len}\r\n\r\n"
        )
        .into_bytes();
        request.extend(std::iter::repeat(7u8).take(len));
        request
    }

    /// The largest chunk the page sends must still fit the tunnel's replay buffer with
    /// its head, or a drop mid-chunk would lose the chunk instead of sending it again.
    #[test]
    fn the_largest_upload_chunk_fits_the_replay_buffer() {
        // MAX_CHUNK_BYTES in src/shared/chunked-upload.ts; the daemon refuses more than 192 KiB.
        const PAGE_MAX_CHUNK: usize = 128 * 1024;
        assert!(chunk_put(PAGE_MAX_CHUNK).len() < REPLAY_BUFFER_CAP);
        assert!(chunk_put(192 * 1024).len() < REPLAY_BUFFER_CAP, "even the daemon's own cap fits");
        assert!(replay_safe(&chunk_put(1)));
    }

    /// A drop in the middle of a chunk sends the same chunk, whole, on the redialed
    /// connection: the page sees one answer and does not resend it itself.
    #[tokio::test]
    async fn a_chunk_whose_connection_drops_is_sent_again_whole_on_the_redialed_one() {
        let (_tunnel, port, _journal, connections, log) = tunnel_for(vec![Serve::KillAfterRequest, Serve::Answer]).await;
        let request = chunk_put(128 * 1024);
        let reply = exchange(port, &request).await;
        assert!(reply.ends_with("OK"), "{}", reply.get(..80).unwrap_or(&reply));
        assert_eq!(connections.load(Ordering::SeqCst), 2);
        let seen = log.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1], request, "the replayed chunk is byte for byte the first one");
    }

    /// Every request is its own stream, so an upload chunk goes through while the
    /// event feed is open and the feed keeps flowing meanwhile: neither starves the other.
    #[tokio::test]
    async fn an_upload_chunk_is_answered_while_the_feed_is_open_and_the_feed_keeps_flowing() {
        let (_tunnel, port, _journal, _connections, _log) = tunnel_for(vec![Serve::FeedAnswerPut]).await;
        let mut feed = TcpStream::connect(("127.0.0.1", port)).await.expect("connect feed");
        feed.write_all(b"GET /feed HTTP/1.1\r\nHost: x\r\n\r\n").await.expect("feed request");
        let mut first = [0u8; 16];
        feed.read_exact(&mut first).await.expect("feed started");
        let started = tokio::time::Instant::now();
        let reply = exchange(port, &chunk_put(128 * 1024)).await;
        assert!(reply.ends_with("OK"), "{}", reply.get(..80).unwrap_or(&reply));
        assert!(started.elapsed() < Duration::from_secs(5), "the chunk waited for the feed: {:?}", started.elapsed());
        let mut more = [0u8; 5];
        tokio::time::timeout(Duration::from_secs(3), feed.read_exact(&mut more)).await.expect("feed still flowing").expect("read");
    }

    /// The other direction: a chunk the PC never answers does not hold up the feed
    /// or any other request.
    #[tokio::test]
    async fn a_chunk_the_pc_never_answers_does_not_hold_up_the_feed_or_another_request() {
        let (_tunnel, port, _journal, _connections, _log) = tunnel_for(vec![Serve::FeedStallPut]).await;
        let mut feed = TcpStream::connect(("127.0.0.1", port)).await.expect("connect feed");
        feed.write_all(b"GET /feed HTTP/1.1\r\nHost: x\r\n\r\n").await.expect("feed request");
        let mut first = [0u8; 16];
        feed.read_exact(&mut first).await.expect("feed started");
        let stalled = tokio::spawn(async move { exchange(port, &chunk_put(128 * 1024)).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let started = tokio::time::Instant::now();
        let reply = exchange(port, GET).await;
        assert!(reply.ends_with("OK"), "{reply}");
        assert!(started.elapsed() < Duration::from_secs(5), "a read waited behind the stalled chunk: {:?}", started.elapsed());
        let mut more = [0u8; 5];
        tokio::time::timeout(Duration::from_secs(3), feed.read_exact(&mut more)).await.expect("feed still flowing").expect("read");
        assert!(!stalled.is_finished(), "the chunk is still waiting for its answer");
        stalled.abort();
    }

    /// While no connection can be dialed a replay-safe request keeps trying and
    /// is answered once the PC is reachable, instead of failing at the first
    /// failed dial.
    #[tokio::test]
    async fn a_get_made_while_the_pc_is_unreachable_is_answered_when_it_returns() {
        let (server, _connections, _log) = http_server(vec![Serve::Answer]).await;
        let gate_open = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let target = std::net::SocketAddr::from(([127, 0, 0, 1], local_v4_port(&server)));
        let front = udp_gate(target, gate_open.clone()).await;
        let dial = iroh::EndpointAddr::new(server.id).with_ip_addr(front);
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (_tunnel, port, journal) = private_tunnel(client, dial, minimal_rebuild(), |t| t.attempt_timeouts = (Duration::from_millis(400), Duration::from_millis(400))).await;
        let open = gate_open.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            open.store(true, Ordering::SeqCst);
        });
        let reply = exchange(port, GET).await;
        assert!(reply.ends_with("OK"), "{reply}");
        assert!(journal.snapshot_json(0).contains("open_failed"), "the open was retried");
    }
}
