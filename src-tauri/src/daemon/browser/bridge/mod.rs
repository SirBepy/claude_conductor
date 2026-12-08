//! Joe's own browsers, driven through the Claude Conductor Browser Bridge
//! extension (`browser-extension/` at the repo root). The extension only
//! forwards a fixed set of `chrome.*` calls and their events over one
//! WebSocket per browser profile; this module turns that into a separate
//! CDP endpoint per chat, so stock `@playwright/mcp` attaches to it with
//! `--cdp-endpoint` and every chat gets its own window, sees only its own
//! tabs, and runs alongside the others.
//!
//! The listener is loopback-only and every connection needs the token from
//! `browser-bridge[suffix].json`, which the extension gets through the native
//! messaging host (`native_host.rs`) and the daemon hands to its own
//! Playwright children in their endpoint URL.

mod adopt;
mod chat_side;
mod ext_side;
mod model;
pub mod native_host;
mod park;
mod telemetry;
mod reattach;
mod reconnect;
mod replay;

pub(super) use model::PARK_MAX;

/// The bridge is one per process, so a test that drives it over real sockets and one that prunes or
/// sweeps it (`ClaudeBrowser::prune_targets`) must not overlap: the prune closes a chat the other
/// test still holds.
#[cfg(test)]
pub(super) static SINGLETON_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::extract::{Path, Query};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::Router;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};

use super::profiles;
use super::target::{App, Mine};
use model::{ExtId, Model};
pub use model::NOT_CONNECTED;

/// The extension id `browser-extension/manifest.json`'s pinned `key` gives,
/// in every Chromium browser.
pub const EXTENSION_ID: &str = "eonlkjegojelfkcpghfcbfajkpbmjoia";
/// Above Playwright's own timeouts, so a slow page fails there with a reason.
const CALL_TIMEOUT: Duration = Duration::from_secs(310);
/// Any message on an open WebSocket resets the MV3 worker's 30s idle timer.
const PING_EVERY: Duration = Duration::from_secs(20);
/// The extension retries every 30s (the shortest alarm Chrome allows) after
/// a daemon restart, so a wait shorter than that can miss a running browser.
const CONNECT_WAIT: Duration = Duration::from_secs(35);
/// Full-page screenshots arrive as one base64 CDP message.
const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

pub struct Bridge {
    token: String,
    port: OnceLock<u16>,
    inner: Mutex<Inner>,
    ext_ready: Notify,
}

type CallResult = Result<Value, String>;

#[derive(Default)]
struct Inner {
    model: Model,
    next_ext: ExtId,
    ext_tx: HashMap<ExtId, mpsc::UnboundedSender<Message>>,
    next_call: u64,
    pending: HashMap<u64, (ExtId, oneshot::Sender<CallResult>)>,
    /// The connected socket of each chat, by session id. A chat without one is
    /// parked (`park.rs`).
    chat_tx: HashMap<String, ChatLink>,
    next_link: u64,
    /// Endpoint keys handed to Playwright children, and what each one drives.
    /// A key outlives its socket so a child that reconnects lands on the same chat.
    registrations: HashMap<String, Registration>,
    /// Serializes a chat's tab creation and attaches, so a new tab's
    /// `tabs.onCreated` never races its own `Target.createTarget`.
    chat_ops: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

/// What an endpoint key stands for. The model chat is the session's, not the
/// key's: a later child of the same session finds the same window and tabs.
#[derive(Clone)]
struct Registration {
    session_id: String,
    mine: Mine,
}

/// One chat socket. `generation` tells a socket that was replaced by a newer
/// one of the same session (which can connect before the old end is noticed)
/// not to touch the chat when its own end is noticed.
struct ChatLink {
    generation: u64,
    tx: mpsc::UnboundedSender<String>,
}

pub fn get() -> &'static Bridge {
    static BRIDGE: OnceLock<Bridge> = OnceLock::new();
    BRIDGE.get_or_init(|| Bridge {
        token: random_hex(32),
        port: OnceLock::new(),
        inner: Mutex::new(Inner::default()),
        ext_ready: Notify::new(),
    })
}

fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    crate::util::to_hex(&buf)
}

/// Atomic so the native host (a separate process the browser launches) never
/// reads a half-written file. The token inside gates the `/extension` and
/// `/cdp` sockets, so on unix the temp file is created 0600 first:
/// `write_json_atomic` truncates it in place and the rename keeps its mode.
/// On Windows the file inherits the data dir's ACL, which under the default
/// `%APPDATA%\claude-conductor` is SYSTEM, Administrators and the user only,
/// so no explicit DACL is set. A `CC_DATA_DIR` pointed outside the user's
/// profile is the caller's responsibility to keep private.
fn write_pairing_file(path: &std::path::Path, body: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let tmp = path.with_extension("json.tmp");
        std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    }
    crate::util::write_json_atomic(path, body)
}

pub fn pairing_file(data_dir: &std::path::Path, suffix: &str) -> std::path::PathBuf {
    data_dir.join(format!("browser-bridge{suffix}.json"))
}

/// The unpacked extension Joe loads into his browser: bundled beside an
/// installed app (`tauri.conf.json` resources, where `../` becomes `_up_`),
/// else found by walking up from the exe in a source checkout.
pub fn extension_dir() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    let bundled = [exe_dir.join("_up_"), exe_dir.join("../Resources/_up_"), exe_dir.to_path_buf()];
    bundled
        .into_iter()
        .chain(exe_dir.ancestors().map(std::path::Path::to_path_buf))
        .map(|d| d.join("browser-extension"))
        .find(|d| d.join("manifest.json").is_file())
}

#[derive(Deserialize)]
struct TokenQuery {
    token: Option<String>,
}

impl Bridge {
    /// Binds the loopback listener and writes the pairing file. Best-effort:
    /// a failure only leaves "My browser" unavailable for this run.
    pub async fn start(&'static self) {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => return log::warn!("browser bridge: bind failed: {e}"),
        };
        let Ok(port) = listener.local_addr().map(|a| a.port()) else { return };
        let _ = self.port.set(port);
        match crate::settings::paths::data_dir() {
            Ok(dir) => {
                let path = pairing_file(&dir, &crate::daemon::instance::instance_suffix());
                let body = json!({ "port": port, "token": self.token }).to_string();
                if let Err(e) = write_pairing_file(&path, &body) {
                    log::warn!("browser bridge: write {}: {e}", path.display());
                }
            }
            Err(e) => log::warn!("browser bridge: no data dir: {e}"),
        }
        log::info!("browser bridge listening on 127.0.0.1:{port}");
        let app = Router::new().route("/extension", routing::get(extension_ws)).route("/cdp/:key", routing::get(chat_ws));
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, app).await {
                log::warn!("browser bridge server ended: {e}");
            }
        });
    }

    fn token_ok(&self, token: Option<&str>) -> bool {
        token.is_some_and(|t| t.len() == self.token.len() && t.bytes().zip(self.token.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Registers a new Playwright child of chat `session_id` on `mine` and
    /// returns the key to `unregister` it by, plus the endpoint to pass as
    /// `--cdp-endpoint`. The child lands on the session's window and tabs when
    /// an earlier child left them parked.
    pub fn register(&self, session_id: &str, mine: &Mine) -> Result<(String, String), String> {
        let port = self.port.get().ok_or("the browser bridge is not running in this daemon")?;
        let key = random_hex(16);
        // Read before locking: `named` opens a file.
        let mine = mine.named();
        self.lock().registrations.insert(key.clone(), Registration { session_id: session_id.to_string(), mine });
        Ok((key.clone(), format!("ws://127.0.0.1:{port}/cdp/{key}?token={}", self.token)))
    }

    /// Forgets an endpoint key. The chat it served stays parked with its window and tabs.
    pub fn unregister(&self, key: &str) {
        self.lock().registrations.remove(key);
    }

    /// The browser and, where known, profile folder of every connection that is up.
    pub fn connections(&self) -> Vec<(Option<App>, Option<String>)> {
        self.resolve_profiles();
        self.lock().model.exts.values().filter(|e| e.ready).map(|e| (e.app, e.profile.clone())).collect()
    }

    /// Looks again for the profile of connections whose `hello` came before
    /// the browser had written the extension's store.
    fn resolve_profiles(&self) {
        let unknown: Vec<(ExtId, App, String)> = self
            .lock()
            .model
            .exts
            .iter()
            .filter(|(_, e)| e.ready && e.profile.is_none())
            .filter_map(|(id, e)| Some((*id, e.app?, e.install_id.clone())))
            .collect();
        for (id, app, install) in unknown {
            // The files are read outside the lock every chat's messages go through.
            let found = profiles::folder_of_install(app, &install);
            if let Some(e) = self.lock().model.exts.get_mut(&id) {
                e.profile = found;
            }
        }
    }

    fn connected(&self, mine: &Mine) -> bool {
        if self.lock().model.pick_ext_for(mine).is_some() {
            return true;
        }
        if mine.profile.is_none() {
            return false;
        }
        self.resolve_profiles();
        self.lock().model.pick_ext_for(mine).is_some()
    }

    /// Ok once a connection of exactly the browser `mine` names is up, starting
    /// it in the background first when none is. Another browser or profile is
    /// never taken in its place.
    pub async fn ensure_connected(&self, mine: &Mine) -> Result<(), String> {
        if self.port.get().is_none() {
            return Err("the browser bridge is not running in this daemon".into());
        }
        if self.connected(mine) {
            return Ok(());
        }
        // Starting a profile folder the browser does not have would create it.
        if let Some(why) = mine.profile.as_deref().and_then(|folder| profiles::cannot_connect(mine.app, folder)) {
            return Err(model::cannot_connect_message(mine, why));
        }
        if let Err(e) = mine.launch_in_background() {
            log::info!("browser bridge: could not start {:?}: {e}", mine.app);
        }
        let deadline = tokio::time::Instant::now() + CONNECT_WAIT;
        loop {
            let notified = self.ext_ready.notified();
            if self.connected(mine) {
                return Ok(());
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err(model::not_connected(mine));
            }
        }
    }

    fn start_call(&self, ext: ExtId, call: &str, args: Value) -> oneshot::Receiver<CallResult> {
        Self::start_call_in(&mut self.lock(), ext, call, args)
    }

    /// `start_call` for a caller that already holds the lock, so a batch of
    /// calls is queued to the extension without another call in between.
    fn start_call_in(i: &mut Inner, ext: ExtId, call: &str, args: Value) -> oneshot::Receiver<CallResult> {
        let (tx, rx) = oneshot::channel();
        let Some(sender) = i.ext_tx.get(&ext).cloned() else {
            let _ = tx.send(Err(NOT_CONNECTED.into()));
            return rx;
        };
        i.next_call += 1;
        let id = i.next_call;
        i.pending.insert(id, (ext, tx));
        let _ = sender.send(Message::Text(json!({ "id": id, "call": call, "args": args }).to_string()));
        rx
    }

    async fn finish(rx: oneshot::Receiver<CallResult>) -> CallResult {
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Err(_) => Err("Joe's browser did not answer in time".into()),
            // The sender is dropped when the browser's connection closes.
            Ok(Err(_)) => Err(NOT_CONNECTED.into()),
            Ok(Ok(r)) => r,
        }
    }

    async fn call(&self, ext: ExtId, call: &str, args: Value) -> CallResult {
        Self::finish(self.start_call(ext, call, args)).await
    }

    fn send_chat(&self, key: &str, msg: Value) {
        if let Some(link) = self.lock().chat_tx.get(key) {
            let _ = link.tx.send(msg.to_string());
        }
    }

    fn reply(&self, key: &str, id: &Value, session: Option<&str>, result: CallResult) {
        let mut msg = match result {
            Ok(v) => json!({ "id": id, "result": if v.is_null() { json!({}) } else { v } }),
            Err(e) => json!({ "id": id, "error": { "code": -32000, "message": e } }),
        };
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        self.send_chat(key, msg);
    }

    fn chat_ops(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.lock().chat_ops.entry(key.to_string()).or_default().clone()
    }
}

fn origin_ok(headers: &HeaderMap, allowed: Option<&str>) -> bool {
    match (headers.get("origin").and_then(|o| o.to_str().ok()), allowed) {
        // A web page always sends its Origin; only our own extension's passes.
        (Some(origin), Some(allowed)) => origin.trim_end_matches('/') == allowed,
        (Some(_), None) => false,
        // Node (Playwright) sends none; the token still has to match.
        (None, _) => allowed.is_none(),
    }
}

async fn extension_ws(ws: WebSocketUpgrade, headers: HeaderMap, Query(q): Query<TokenQuery>) -> Response {
    let b = get();
    let origin = format!("chrome-extension://{EXTENSION_ID}");
    if !b.token_ok(q.token.as_deref()) || !origin_ok(&headers, Some(&origin)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(MAX_MESSAGE_BYTES).max_frame_size(MAX_MESSAGE_BYTES).on_upgrade(move |s| b.serve_extension(s))
}

async fn chat_ws(ws: WebSocketUpgrade, headers: HeaderMap, Path(key): Path<String>, Query(q): Query<TokenQuery>) -> Response {
    let b = get();
    if !b.token_ok(q.token.as_deref()) || !origin_ok(&headers, None) || !b.lock().registrations.contains_key(&key) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(MAX_MESSAGE_BYTES).max_frame_size(MAX_MESSAGE_BYTES).on_upgrade(move |s| b.serve_chat(key, s))
}

#[cfg(test)]
mod tests;
