//! iroh tunnel to the remote-access server: how a phone or a paired machine
//! reaches this daemon from anywhere, peer-to-peer, with no port forwarding.
//!
//! On `conductor/remote/0`, each accepted QUIC bi-stream is spliced onto a fresh TCP
//! connection to `127.0.0.1:27183`, so auth and the never-public bind are both
//! unchanged. `conductor/remote/1` (Bridge v2's resumable session, `daemon::link_session`)
//! reaches the same port, behind `Settings.phone_link_session`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointId, SecretKey};

use crate::daemon::device_registry::DeviceRegistry;
use crate::daemon::remote_server::{resolve_port, REMOTE_PORT};
use crate::util::{secret_store, to_hex};

/// ALPN for the forwarded remote-access stream. Bump the suffix on any wire
/// change so an old phone build fails the handshake instead of misparsing.
pub const ALPN: &[u8] = b"conductor/remote/0";

/// ALPN of Bridge v2's resumable session (docs/architecture/bridge-v2-design.md). Always
/// bound next to `ALPN` (the list is fixed at bind), served only while
/// `Settings.phone_link_session` is on: with it off a `/1` connection is accepted and
/// closed at once with `CODE_SESSION_DISABLED`.
pub const ALPN_SESSION: &[u8] = ::link_session::ALPN;

/// Decides what happens to a `/1` connection: `enabled` is read at accept time (the
/// Settings kill switch), `host` runs the sessions. `host: None` serves none.
#[derive(Clone)]
pub(crate) struct SessionGate {
    enabled: Arc<dyn Fn() -> bool + Send + Sync>,
    host: Option<Arc<crate::daemon::link_session::Host>>,
}

impl SessionGate {
    pub(crate) fn new(enabled: impl Fn() -> bool + Send + Sync + 'static, host: Arc<crate::daemon::link_session::Host>) -> Self {
        Self { enabled: Arc::new(enabled), host: Some(host) }
    }

    /// Serves no `/1` connection: every one is closed with `session_disabled`.
    #[cfg(test)]
    pub(crate) fn off() -> Self {
        Self { enabled: Arc::new(|| false), host: None }
    }

    fn host_if_enabled(&self) -> Option<&Arc<crate::daemon::link_session::Host>> {
        if (self.enabled)() {
            self.host.as_ref()
        } else {
            None
        }
    }
}

/// Instance-scoped like `interactive_sessions_file`: a non-default instance
/// (test daemon, or a dev daemon serving a phone directly) must mint its own
/// endpoint identity, never share the production daemon's key file.
pub(crate) fn key_file(app_data: &Path) -> PathBuf {
    let suffix = crate::daemon::instance::instance_suffix();
    if suffix.is_empty() {
        app_data.join("iroh-endpoint-key.txt")
    } else {
        app_data.join(format!("iroh-endpoint-key{suffix}.txt"))
    }
}

/// Read and parse the persisted secret without ever creating or writing one.
/// Shared by `load_or_create_secret` and `endpoint_id_from_disk`, whose caller
/// (the app process) must never race the daemon's key creation.
fn read_secret(path: &Path) -> Option<SecretKey> {
    parse_secret(&std::fs::read_to_string(path).ok()?)
}

fn parse_secret(text: &str) -> Option<SecretKey> {
    secret_store::unprotect(text.trim()).ok()?.parse::<SecretKey>().ok()
}

/// Whoever reads this file can impersonate the daemon's endpoint id, so it
/// goes through `secret_store` like every other stored secret.
fn write_secret(path: &Path, key: &SecretKey) -> anyhow::Result<()> {
    // `SecretKey` has no `Display`, and `FromStr` requires 64 lowercase hex chars.
    let stored = secret_store::protect(&to_hex(&key.to_bytes()))?;
    crate::util::write_json_atomic(path, &stored)?;
    Ok(())
}

/// The public id of the daemon's persisted endpoint key, or `None` if the key
/// file doesn't exist yet or is unparseable. Read-only: this runs in the app
/// process, which must never create the key (that stays `load_or_create_secret`'s
/// job in the daemon process).
pub fn endpoint_id_from_disk(app_data: &Path) -> Option<EndpointId> {
    read_secret(&key_file(app_data)).map(|s| s.public())
}

/// Load the persisted endpoint secret, minting one on first run. The key is
/// what keeps the EndpointId stable across restarts; without it every daemon
/// launch would strand already-paired phones on a dead id.
///
/// `None` means the key file EXISTS but could not be opened, even after a few
/// tries (a sharing violation from antivirus or a sync tool at boot, a locked
/// profile). Minting over it would strand every paired phone and machine on a
/// dead id, and the machine identity is derived from this key, so the caller
/// runs without a tunnel (and without persisting an identity) for this boot and
/// the file is left exactly as it was.
pub(crate) fn load_or_create_secret(app_data: &Path) -> Option<SecretKey> {
    load_or_create_secret_with(app_data, KEY_READ_TRIES, || std::thread::sleep(KEY_READ_RETRY_DELAY))
}

/// How often a locked key file is re-read before giving up, and the pause between.
const KEY_READ_TRIES: u32 = 4;
const KEY_READ_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

/// What one read of the key file found.
enum KeyRead {
    /// No file: nothing to protect, a key is minted.
    Absent,
    /// The bytes are not UTF-8: a corrupt file, set aside like any unparseable key.
    Corrupt,
    Text(String),
    /// The file exists but could not be opened (a sharing violation, a lock).
    Locked(std::io::Error),
}

fn read_key_file(path: &Path) -> KeyRead {
    match std::fs::read_to_string(path) {
        Ok(t) => KeyRead::Text(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => KeyRead::Absent,
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => KeyRead::Corrupt,
        Err(e) => KeyRead::Locked(e),
    }
}

/// `pause` runs between two reads of a locked file.
fn load_or_create_secret_with(app_data: &Path, tries: u32, mut pause: impl FnMut()) -> Option<SecretKey> {
    let path = key_file(app_data);
    let mut attempt = 1;
    // One read decides everything: a second read for the parse could hit a lock
    // that reappeared in between and fall through to minting over a live key.
    let read = loop {
        match read_key_file(&path) {
            KeyRead::Locked(e) => {
                if attempt >= tries {
                    log::error!(
                        "iroh tunnel: key file {} exists but cannot be read ({e}); running without a tunnel this boot, the file is left untouched",
                        path.display()
                    );
                    return None;
                }
                attempt += 1;
                pause();
            }
            other => break other,
        }
    };
    if let KeyRead::Text(text) = &read {
        if let Some(key) = parse_secret(text) {
            if secret_store::needs_migration(text.trim()) {
                if let Err(e) = write_secret(&path, &key) {
                    log::warn!("iroh tunnel: could not wrap legacy plaintext key at {}: {e}", path.display());
                }
            }
            return Some(key);
        }
    }
    if !matches!(read, KeyRead::Absent) {
        // A wrapped key that will not unwrap (another Windows user, a copied
        // profile) may still be recoverable, so it is set aside, never
        // overwritten: restoring the .unreadable file restores the old id.
        let aside = secret_store::set_aside_unreadable(&path);
        log::warn!(
            "iroh tunnel: unreadable key at {}; minting a new one (old file {})",
            path.display(),
            match aside {
                Some(a) => format!("kept as {}", a.display()),
                None => "could not be set aside".to_string(),
            },
        );
    }
    let key = SecretKey::generate();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = write_secret(&path, &key) {
        log::warn!("iroh tunnel: could not persist key to {}: {e}; the endpoint id will change on restart", path.display());
    }
    Some(key)
}

/// Handle to the running tunnel. `endpoint_id` is `None` until the bind
/// completes (or forever, if the tunnel is disabled or the bind failed).
#[derive(Default)]
pub struct IrohTunnel {
    endpoint: RwLock<Option<Endpoint>>,
    /// Set by `close`; `spawn`'s loop stops binding and exits once it is true.
    shutting_down: AtomicBool,
}

impl IrohTunnel {
    pub fn endpoint_id(&self) -> Option<EndpointId> {
        self.endpoint.read().ok()?.as_ref().map(|ep| ep.id())
    }

    /// The string a phone needs to dial this daemon. n0 address lookup resolves
    /// a bare endpoint id to its current addresses, so no host or port travels
    /// with it.
    pub fn ticket(&self) -> Option<String> {
        self.endpoint_id().map(|id| id.to_string())
    }

    /// Closes the endpoint so every connected phone and peer gets a QUIC
    /// CONNECTION_CLOSE at once, instead of sitting on a dead link until its own
    /// idle timeout when the daemon process just ends. Sets the shutting-down
    /// flag first so `spawn`'s loop does not bind a fresh endpoint into the
    /// emptied slot.
    pub async fn close(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let endpoint = self.endpoint.write().ok().and_then(|mut slot| slot.take());
        if let Some(endpoint) = endpoint {
            if tokio::time::timeout(CLOSE_TIMEOUT, endpoint.close()).await.is_err() {
                log::warn!("iroh tunnel: close did not finish within {}s; exiting anyway", CLOSE_TIMEOUT.as_secs());
            }
        }
    }
}

/// Bounds `IrohTunnel::close`: the daemon's exit must not hang on a dead network
/// while the endpoint waits to flush its close frames.
const CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// How often the tunnel re-reads the remote-access switch. The switch lives in
/// `remote-devices.json`, written by the app process, so polling a small file
/// is what lets the toggle take effect without a daemon restart.
const SWITCH_POLL: std::time::Duration = std::time::Duration::from_secs(2);

/// After a failed bind, wait this long before retrying so an offline machine
/// doesn't log a bind warning every poll.
const BIND_RETRY: std::time::Duration = std::time::Duration::from_secs(60);

/// Lets a dev daemon serve a real phone beside the live app (docs/architecture/dev-rigs.md).
const DEV_TUNNEL_ENV: &str = "CC_DEV_IROH_TUNNEL";

/// A non-default instance (whose `key_file` name is its own) serves a tunnel only
/// when asked to, with its own data dir, so a phone paired with it never lands in
/// the live daemon's device registry or settings, and with a pinned server port
/// that is not the live daemon's.
fn serves_tunnel(instance_suffix: &str, opted_in: bool, own_data_dir: bool, target_port: u16) -> bool {
    instance_suffix.is_empty() || (opted_in && own_data_dir && target_port != 0 && target_port != REMOTE_PORT)
}

/// Start the tunnel. Best-effort like `remote_server::spawn`. Bound only while
/// the remote-access switch is on, so a user who never enabled it publishes
/// nothing to n0's address-lookup service; flipping it binds or closes the
/// endpoint within `SWITCH_POLL`.
pub fn spawn(app_data: PathBuf, settings: crate::daemon::settings_cache::SettingsCache) -> Arc<IrohTunnel> {
    let tunnel = Arc::new(IrohTunnel::default());
    if !serves_tunnel(
        &crate::daemon::instance::instance_suffix(),
        std::env::var(DEV_TUNNEL_ENV).is_ok_and(|v| v == "1"),
        crate::daemon::names_own_data_dir(std::env::var("CC_DATA_DIR").ok().as_deref()),
        resolve_port(),
    ) {
        log::info!("iroh tunnel: non-default daemon instance; not advertising a tunnel");
        return tunnel;
    }
    // Minted up front, even while switched off, so the app process can show a
    // pairing link (`endpoint_id_from_disk`) the moment the user flips the
    // switch on instead of waiting for the bind. A local file, nothing published.
    let Some(secret) = load_or_create_secret(&app_data) else { return tunnel };
    let handle = tunnel.clone();
    tokio::spawn(async move {
        let target_port = resolve_port();
        let gate = SessionGate::new(
            move || settings.phone_link_session(),
            crate::daemon::link_session::Host::start(target_port),
        );
        let mut announced_off = false;
        loop {
            if handle.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            let enabled = DeviceRegistry::is_enabled(&app_data);
            let bound = handle.endpoint.read().ok().and_then(|slot| slot.clone());
            match (enabled, bound) {
                (true, None) => {
                    announced_off = false;
                    match bind(secret.clone()).await {
                        Ok(endpoint) => {
                            // `close` ran while this bind was in flight.
                            if handle.shutting_down.load(Ordering::SeqCst) {
                                endpoint.close().await;
                                return;
                            }
                            if let Ok(mut slot) = handle.endpoint.write() {
                                *slot = Some(endpoint.clone());
                            }
                            log::info!("iroh tunnel: listening as {} -> 127.0.0.1:{target_port}", endpoint.id());
                            tokio::spawn(accept_loop_gated(endpoint, target_port, Limits::default(), gate.clone()));
                        }
                        Err(e) => {
                            log::warn!("iroh tunnel: bind failed: {e}; retrying in {}s", BIND_RETRY.as_secs());
                            tokio::time::sleep(BIND_RETRY).await;
                        }
                    }
                }
                (false, Some(endpoint)) => {
                    if let Ok(mut slot) = handle.endpoint.write() {
                        *slot = None;
                    }
                    // Ends `accept_loop` (accept() yields None) and drops every
                    // live phone/peer connection with it.
                    endpoint.close().await;
                    log::info!("iroh tunnel: remote access switched off; endpoint closed");
                }
                (false, None) if !announced_off => {
                    announced_off = true;
                    log::info!("iroh tunnel: remote access is off; not binding an endpoint");
                }
                _ => {}
            }
            tokio::time::sleep(SWITCH_POLL).await;
        }
    });
    tunnel
}

/// How often an otherwise silent QUIC connection sends a PING. This is iroh's
/// own default (`socket::HEARTBEAT_INTERVAL`); it is pinned here because a
/// paired machine keeps ONE cached connection open across hours of idleness
/// (`machines::iroh_dial`), so a future iroh default change must not silently
/// stop the connection surviving NAT-binding and relay expiry.
const KEEP_ALIVE: std::time::Duration = std::time::Duration::from_secs(5);

/// A connection with no packet from the peer for this long is dead. Six
/// keep-alive periods: one lost PING never kills a healthy link, while a peer
/// that went to sleep is noticed (and the dialer redials) within half a minute.
/// The dialer's reqwest pool drops idle loopback sockets sooner than this
/// (`peer_client::POOL_IDLE_TIMEOUT`) so a pooled socket never outlives its tunnel.
pub(crate) const QUIC_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Shared by this accept side and `machines::iroh_dial`'s dial side: keep-alive
/// only works when both ends run an idle timeout above the PING period.
pub(crate) fn quic_transport_config() -> iroh::endpoint::QuicTransportConfig {
    let idle = iroh::endpoint::IdleTimeout::try_from(QUIC_IDLE_TIMEOUT).expect("30s fits a QUIC idle timeout");
    iroh::endpoint::QuicTransportConfig::builder().keep_alive_interval(KEEP_ALIVE).max_idle_timeout(Some(idle)).build()
}

async fn bind(secret: SecretKey) -> Result<Endpoint, String> {
    Endpoint::builder(presets::N0)
        .transport_config(quic_transport_config())
        .secret_key(secret)
        .alpns(vec![ALPN.to_vec(), ALPN_SESSION.to_vec()])
        .bind()
        .await
        .map_err(|e| e.to_string())
}

/// Caps on what one iroh endpoint will carry. Anyone holding the endpoint id
/// can dial in, and every stream becomes a TCP connection plus a task on the
/// same four-worker runtime as the chat pumps, so an unbounded flood would
/// starve running chats. The caps count connections and open streams, never
/// request rate: a phone legitimately holds a few long-lived WebSocket streams
/// (global feed, a chat) for hours.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    pub max_connections: usize,
    pub max_streams_per_connection: usize,
    /// A connection with no open stream for this long is closed. QUIC's own
    /// idle timeout never fires on a peer that keeps answering keep-alives.
    pub idle_without_streams: std::time::Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_connections: 32,
            max_streams_per_connection: 64,
            idle_without_streams: std::time::Duration::from_secs(30 * 60),
        }
    }
}

/// Bounds a handshake that never completes, which would otherwise hold a
/// connection permit forever.
const HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// QUIC application error code sent when a stream is refused for being over the cap.
const STREAM_REFUSED: u32 = 1;

/// `target_port` is always `REMOTE_PORT` in production; tests pass an ephemeral
/// port because 27183 belongs to the live daemon on a dev machine.
#[cfg(test)]
async fn accept_loop(endpoint: Endpoint, target_port: u16, limits: Limits) {
    accept_loop_gated(endpoint, target_port, limits, SessionGate::off()).await
}

/// `accept_loop` plus the `/1` session route. A connection's ALPN, read from its
/// handshake, picks the path; the connection cap and the handshake timeout count both.
pub(crate) async fn accept_loop_gated(endpoint: Endpoint, target_port: u16, limits: Limits, gate: SessionGate) {
    let connections = Arc::new(tokio::sync::Semaphore::new(limits.max_connections));
    while let Some(incoming) = endpoint.accept().await {
        // Taken before the handshake so half-open attempts count too.
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            log::warn!("iroh tunnel: connection cap ({}) reached; refusing a dial", limits.max_connections);
            incoming.refuse();
            continue;
        };
        let gate = gate.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, incoming).await {
                Ok(Ok(c)) => c,
                Ok(Err(e)) => {
                    log::debug!("iroh tunnel: handshake failed: {e}");
                    return;
                }
                Err(_) => {
                    log::debug!("iroh tunnel: handshake timed out");
                    return;
                }
            };
            let remote = conn.remote_id();
            if conn.alpn() == ALPN_SESSION {
                serve_session_connection(conn, &gate).await;
                log::debug!("iroh tunnel: /1 connection from {remote} done");
                return;
            }
            log::info!("iroh tunnel: connection from {remote}");
            serve_connection(conn, target_port, limits).await;
            log::debug!("iroh tunnel: connection from {remote} done");
        });
    }
    log::info!("iroh tunnel: accept loop ended");
}

/// A `/1` connection: the session host serves it while the Setting is on, otherwise it
/// is closed at once with `session_disabled` and the phone falls back to `/0`. Holds the
/// caller's connection permit until the connection ends, as `serve_connection` does.
async fn serve_session_connection(conn: iroh::endpoint::Connection, gate: &SessionGate) {
    let remote = conn.remote_id();
    let Some(host) = gate.host_if_enabled() else {
        log::info!("iroh tunnel: /1 connection from {remote} refused: phone_link_session is off");
        conn.close(
            iroh::endpoint::VarInt::from_u32(crate::daemon::link_session::CODE_SESSION_DISABLED),
            b"session_disabled",
        );
        return;
    };
    log::info!("iroh tunnel: /1 connection from {remote}");
    host.serve(conn.clone()).await;
    let reason = conn.closed().await;
    log::info!("iroh tunnel: /1 connection from {remote} closed: {reason}");
}

/// The log line for a connection QUIC closed. `age` is how long it lived: a phone
/// "Reconnecting" report is matched to a line by time, and a 30s-old close (the
/// idle timeout of a phone that slept) reads differently from an hour-old one.
/// The client's kind is not logged: a paired machine dials with a throwaway
/// endpoint key (`machines::iroh_dial`), so `remote` names neither a machine nor a
/// registered phone.
fn close_line(remote: &str, error: &str, age: std::time::Duration, paths: &str) -> String {
    format!("iroh tunnel: connection from {remote} closed after {}s: {error} paths=[{paths}]", age.as_secs())
}

async fn serve_connection(conn: iroh::endpoint::Connection, target_port: u16, limits: Limits) {
    let opened = std::time::Instant::now();
    let streams = Arc::new(tokio::sync::Semaphore::new(limits.max_streams_per_connection));
    // Woken when a forwarded stream ends, so the idle clock re-arms even though
    // the loop is parked in `accept_bi`.
    let stream_ended = Arc::new(tokio::sync::Notify::new());
    let mut idle_since = Some(tokio::time::Instant::now());
    loop {
        // The idle clock only runs while no stream is open: a live WebSocket
        // stream keeps the connection, a bare connection does not.
        if streams.available_permits() == limits.max_streams_per_connection {
            idle_since.get_or_insert_with(tokio::time::Instant::now);
        } else {
            idle_since = None;
        }
        let deadline = async {
            match idle_since {
                Some(t) => tokio::time::sleep_until(t + limits.idle_without_streams).await,
                None => std::future::pending::<()>().await,
            }
        };
        let accepted = tokio::select! {
            r = conn.accept_bi() => r,
            _ = stream_ended.notified() => continue,
            _ = deadline => {
                log::info!("iroh tunnel: closing a connection with no streams");
                conn.close(iroh::endpoint::VarInt::from_u32(0), b"idle");
                return;
            }
        };
        let (mut send, mut recv) = match accepted {
            Ok(pair) => pair,
            Err(e) => {
                // Info, with the path QUIC was on (`*` = selected): a phone that
                // keeps dropping needs the log to say whether it rode the relay
                // or a direct address when the connection died.
                let paths = conn
                    .paths()
                    .iter()
                    .map(|p| format!("{}{}", if p.is_selected() { "*" } else { "" }, p.remote_addr()))
                    .collect::<Vec<_>>()
                    .join(",");
                log::info!("{}", close_line(&conn.remote_id().to_string(), &e.to_string(), opened.elapsed(), &paths));
                return;
            }
        };
        let Ok(permit) = streams.clone().try_acquire_owned() else {
            log::warn!("iroh tunnel: stream cap ({}) reached; refusing a stream", limits.max_streams_per_connection);
            let code = iroh::endpoint::VarInt::from_u32(STREAM_REFUSED);
            let _ = send.reset(code);
            let _ = recv.stop(code);
            continue;
        };
        // Accepting a stream is activity: without this, a stream that ends
        // before the loop runs again finds the pre-accept timestamp still set
        // and the connection idle-closes early.
        idle_since = None;
        let stream_ended = stream_ended.clone();
        tokio::spawn(async move {
            if let Err(e) = forward(send, recv, target_port).await {
                log::debug!("iroh tunnel: stream ended: {e}");
            }
            // Released before the wake so the loop sees the freed slot.
            drop(permit);
            stream_ended.notify_one();
        });
    }
}

/// Splice one QUIC bi-stream onto a fresh loopback TCP connection.
async fn forward(
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
    target_port: u16,
) -> std::io::Result<()> {
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", target_port)).await?;
    let (mut tcp_read, mut tcp_write) = tokio::io::split(tcp);
    let up = async {
        tokio::io::copy(&mut recv, &mut tcp_write).await?;
        tokio::io::AsyncWriteExt::shutdown(&mut tcp_write).await
    };
    let down = async {
        tokio::io::copy(&mut tcp_read, &mut send).await?;
        tokio::io::AsyncWriteExt::shutdown(&mut send).await
    };
    tokio::try_join!(up, down)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pins the wire byte value, since android/src-tauri has its own copy of this
    /// constant in a separate cargo workspace with no shared crate.
    #[test]
    fn alpn_matches_android_copy() {
        assert_eq!(ALPN, b"conductor/remote/0");
    }

    #[test]
    fn the_close_line_carries_the_connections_age_next_to_the_reason_and_paths() {
        let line = close_line("abc123", "timed out", std::time::Duration::from_millis(41_900), "*relay,10.0.0.2:1");
        assert_eq!(line, "iroh tunnel: connection from abc123 closed after 41s: timed out paths=[*relay,10.0.0.2:1]");
    }

    #[test]
    fn secret_key_round_trips_through_disk() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = load_or_create_secret(dir.path()).expect("key");
        let second = load_or_create_secret(dir.path()).expect("key");
        assert_eq!(
            first.public(),
            second.public(),
            "endpoint id must survive a restart, else paired phones are stranded"
        );
    }

    #[test]
    fn key_is_wrapped_on_disk_and_legacy_plaintext_migrates_in_place() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = key_file(dir.path());
        let fresh = load_or_create_secret(dir.path()).expect("key");
        let on_disk = std::fs::read_to_string(&path).expect("read");
        assert_eq!(secret_store::is_protected(&on_disk), secret_store::WRAPS_AT_REST);
        if secret_store::WRAPS_AT_REST {
            assert!(!on_disk.contains(&to_hex(&fresh.to_bytes())), "the raw key must not sit on disk");
        }

        std::fs::write(&path, to_hex(&fresh.to_bytes())).expect("write legacy");
        let migrated = load_or_create_secret(dir.path()).expect("key");
        assert_eq!(migrated.public(), fresh.public(), "migration must keep the endpoint id");
        let on_disk = std::fs::read_to_string(&path).expect("read");
        assert_eq!(secret_store::is_protected(&on_disk), secret_store::WRAPS_AT_REST);
        assert_eq!(endpoint_id_from_disk(dir.path()), Some(fresh.public()));
    }

    #[test]
    fn corrupt_key_file_mints_a_fresh_one() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(key_file(dir.path()), "not-a-key").expect("write");
        let key = load_or_create_secret(dir.path()).expect("key");
        let reloaded = load_or_create_secret(dir.path()).expect("key");
        assert_eq!(key.public(), reloaded.public(), "the replacement key must persist");
    }

    #[test]
    fn a_wrapped_key_that_will_not_unwrap_is_set_aside_not_overwritten() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = key_file(dir.path());
        let foreign = format!("{}not-decryptable-here", secret_store::PREFIX);
        std::fs::write(&path, &foreign).expect("write");
        load_or_create_secret(dir.path());
        let aside = std::fs::read_to_string(path.with_extension("unreadable")).expect("old file kept");
        assert_eq!(aside, foreign, "the unreadable key must survive for recovery");
    }

    #[test]
    fn a_second_unreadable_key_does_not_overwrite_the_first_aside() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = key_file(dir.path());
        let first = format!("{}first-blob", secret_store::PREFIX);
        let second = format!("{}second-blob", secret_store::PREFIX);
        std::fs::write(&path, &first).expect("write");
        load_or_create_secret(dir.path());
        std::fs::write(&path, &second).expect("write");
        load_or_create_secret(dir.path());
        let blobs: Vec<String> = std::fs::read_dir(dir.path())
            .expect("read_dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("unreadable"))
            .map(|e| std::fs::read_to_string(e.path()).expect("read"))
            .collect();
        assert!(blobs.contains(&first) && blobs.contains(&second), "both set-aside blobs must survive: {blobs:?}");
    }

    /// A key file that exists but cannot be opened (antivirus or a sync tool holding
    /// it at boot) must not be replaced: a new key strands every paired phone and
    /// machine. A directory at the key path fails the open on every platform with an
    /// error that is neither "not found" nor "not UTF-8", like a sharing violation.
    #[test]
    fn a_key_file_that_exists_but_cannot_be_opened_is_never_replaced() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = key_file(dir.path());
        std::fs::create_dir(&path).expect("stand-in for a locked file");
        let key = load_or_create_secret_with(dir.path(), 2, || {});
        assert!(key.is_none(), "no key may be minted over an unreadable file");
        assert!(path.is_dir(), "the file must stay exactly where it was");
        assert!(!path.with_extension("unreadable").exists(), "and must not be set aside either");
    }

    /// A lock that clears within the retries must yield the original key. The
    /// stand-in unlocks inside a pause between two reads: from a second thread a
    /// read could land between removing it and restoring the file, find no file
    /// and mint a new key.
    #[test]
    fn a_key_file_that_unlocks_during_the_retries_gives_back_the_same_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let original = load_or_create_secret(dir.path()).expect("key");
        let path = key_file(dir.path());
        let kept = std::fs::read(&path).expect("read");
        std::fs::remove_file(&path).expect("remove");
        std::fs::create_dir(&path).expect("lock");
        let mut pauses = 0;
        let key = load_or_create_secret_with(dir.path(), 4, || {
            pauses += 1;
            if pauses == 2 {
                std::fs::remove_dir(&path).expect("unlock");
                std::fs::write(&path, &kept).expect("restore");
            }
        })
        .expect("the lock cleared");
        assert_eq!(pauses, 2, "the key is read on the first try after the lock clears");
        assert_eq!(key.public(), original.public());
    }

    #[test]
    fn only_an_opted_in_instance_with_its_own_data_and_port_serves_a_tunnel() {
        assert!(serves_tunnel("", false, false, REMOTE_PORT), "the production daemon always does");
        assert!(serves_tunnel("-dev", true, true, 40123), "an opted-in, isolated dev daemon");
        assert!(!serves_tunnel("-dev", false, true, 40123), "off unless asked for");
        assert!(!serves_tunnel("-dev", true, false, 40123), "the shared data dir holds the live daemon's devices and settings");
        assert!(!serves_tunnel("-dev", true, true, REMOTE_PORT), "27183 is the live daemon's server");
        assert!(!serves_tunnel("-dev", true, true, 0), "an ephemeral port is not known to the splice");
    }

    #[test]
    fn endpoint_id_from_disk_none_when_key_file_missing() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(endpoint_id_from_disk(dir.path()).is_none());
        assert!(!key_file(dir.path()).exists(), "reading must never create the key");
    }

    #[test]
    fn endpoint_id_from_disk_none_for_corrupt_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(key_file(dir.path()), "not-a-key").expect("write");
        assert!(endpoint_id_from_disk(dir.path()).is_none());
    }

    #[test]
    fn endpoint_id_from_disk_matches_the_secret_it_reads() {
        let dir = tempfile::tempdir().expect("tempdir");
        let secret = load_or_create_secret(dir.path()).expect("key");
        let id = endpoint_id_from_disk(dir.path()).expect("key file now exists");
        assert_eq!(id, secret.public(), "must derive the same id the daemon would bind with");
    }

    /// Bytes written over iroh must reach the loopback TCP server and its reply
    /// must come back. `Minimal` + an explicit `EndpointAddr` means no relay and
    /// no address lookup, so this runs offline.
    #[tokio::test]
    async fn forwards_a_request_and_response_over_iroh() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut got = vec![0u8; 4];
            sock.read_exact(&mut got).await.expect("read");
            assert_eq!(&got, b"PING");
            sock.write_all(b"PONG").await.expect("write");
            sock.shutdown().await.expect("shutdown");
        });

        let server = Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .expect("server bind");
        let server_addr = server.addr();
        tokio::spawn(accept_loop(server, port, Limits::default()));

        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let conn = client.connect(server_addr, ALPN).await.expect("connect");
        let (mut send, mut recv) = conn.open_bi().await.expect("open_bi");
        send.write_all(b"PING").await.expect("send");
        send.finish().expect("finish");

        let reply = recv.read_to_end(1024).await.expect("read reply");
        assert_eq!(&reply, b"PONG", "the loopback server's response must reach the iroh peer");
    }

    /// Loopback TCP server that echoes 4-byte chunks and holds each socket open,
    /// so a forwarded stream stays live (and keeps its permit) until the test
    /// drops the client side.
    async fn holding_echo_server() -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4];
                    while sock.read_exact(&mut buf).await.is_ok() {
                        if sock.write_all(&buf).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        port
    }

    async fn tunnel_pair(limits: Limits) -> (Endpoint, iroh::EndpointAddr) {
        let port = holding_echo_server().await;
        let server = Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .expect("server bind");
        let addr = server.addr();
        tokio::spawn(accept_loop(server, port, limits));
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        (client, addr)
    }

    /// Opens a stream and proves it is forwarded by echoing 4 bytes. Returns
    /// the halves so the caller keeps the stream (and its server-side permit) alive.
    async fn open_live_stream(
        conn: &iroh::endpoint::Connection,
    ) -> Result<(iroh::endpoint::SendStream, iroh::endpoint::RecvStream), String> {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        send.write_all(b"PING").await.map_err(|e| e.to_string())?;
        let mut got = [0u8; 4];
        recv.read_exact(&mut got).await.map_err(|e| e.to_string())?;
        assert_eq!(&got, b"PING");
        Ok((send, recv))
    }

    /// The N+1th concurrent stream on one connection is reset, a freed slot is
    /// reusable, and the earlier streams are unaffected.
    #[tokio::test]
    async fn refuses_the_stream_past_the_per_connection_cap() {
        let limits = Limits { max_streams_per_connection: 2, ..Limits::default() };
        let (client, addr) = tunnel_pair(limits).await;
        let conn = client.connect(addr, ALPN).await.expect("connect");

        let first = open_live_stream(&conn).await.expect("stream 1");
        let second = open_live_stream(&conn).await.expect("stream 2");
        assert!(open_live_stream(&conn).await.is_err(), "the 3rd concurrent stream must be refused");

        drop(first);
        // The server frees the permit once the dropped stream's forward ends;
        // poll instead of sleeping a fixed time.
        let mut reopened = None;
        for _ in 0..50 {
            if let Ok(s) = open_live_stream(&conn).await {
                reopened = Some(s);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert!(reopened.is_some(), "a freed slot must be reusable");
        drop(second);
    }

    #[tokio::test]
    async fn refuses_the_connection_past_the_connection_cap() {
        let limits = Limits { max_connections: 1, ..Limits::default() };
        let (client, addr) = tunnel_pair(limits).await;
        let first = client.connect(addr.clone(), ALPN).await.expect("connect 1");
        let _live = open_live_stream(&first).await.expect("first connection is served");

        let second = tokio::time::timeout(std::time::Duration::from_secs(10), client.connect(addr, ALPN)).await;
        assert!(
            matches!(second, Ok(Err(_))),
            "the 2nd concurrent connection must be refused, got ok={}",
            matches!(second, Ok(Ok(_)))
        );
    }

    /// A daemon that exits calls `close()`; a connected phone then learns at once
    /// (a QUIC CONNECTION_CLOSE) instead of sitting on a dead link until its own
    /// 30s idle timeout.
    #[tokio::test]
    async fn close_tells_a_connected_client_the_daemon_is_gone() {
        let port = holding_echo_server().await;
        let server = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.expect("server bind");
        let addr = server.addr();
        let tunnel = IrohTunnel::default();
        *tunnel.endpoint.write().unwrap() = Some(server.clone());
        tokio::spawn(accept_loop(server, port, Limits::default()));
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let conn = client.connect(addr, ALPN).await.expect("connect");
        let _live = open_live_stream(&conn).await.expect("stream");
        assert!(tunnel.endpoint_id().is_some());

        tunnel.close().await;

        let reason = tokio::time::timeout(std::time::Duration::from_secs(3), conn.closed())
            .await
            .expect("the client must see the close at once, not after its idle timeout");
        assert!(
            matches!(reason, iroh::endpoint::ConnectionError::ApplicationClosed(_) | iroh::endpoint::ConnectionError::ConnectionClosed(_)),
            "expected a peer-sent close, got {reason:?}"
        );
        assert!(tunnel.endpoint_id().is_none(), "the slot must be empty after close");
    }

    #[tokio::test]
    async fn closes_a_connection_that_never_opens_a_stream() {
        let limits = Limits { idle_without_streams: std::time::Duration::from_millis(300), ..Limits::default() };
        let (client, addr) = tunnel_pair(limits).await;
        let conn = client.connect(addr, ALPN).await.expect("connect");
        let closed = tokio::time::timeout(std::time::Duration::from_secs(10), conn.closed()).await;
        assert!(closed.is_ok(), "an idle, stream-less connection must be closed by the server");
    }

    /// The idle clock re-arms when the last stream ends, not only at connect.
    #[tokio::test]
    async fn closes_a_connection_idle_after_its_last_stream_ends() {
        let limits = Limits { idle_without_streams: std::time::Duration::from_millis(500), ..Limits::default() };
        let (client, addr) = tunnel_pair(limits).await;
        let conn = client.connect(addr, ALPN).await.expect("connect");
        let (send, recv) = open_live_stream(&conn).await.expect("stream");
        drop((send, recv));
        let closed = tokio::time::timeout(std::time::Duration::from_secs(10), conn.closed()).await;
        assert!(closed.is_ok(), "a connection whose last stream ended must still hit the idle timeout");
    }
}
