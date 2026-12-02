//! Resumable chunked upload of a chat attachment from the phone.
//!
//! `PUT /api/sessions/:id/attachments/:upload_id?offset=&size=&mime=` carries
//! raw bytes (no base64, which would add a third on a link measured at about
//! 20 KB/s). The PC holds a partial file `<upload_id>.<ext>.part` in the
//! session's `chat-attachments/` folder and appends a chunk only when `offset`
//! is exactly the length it holds, so a chunk sent twice (a retry after a lost
//! reply, a replay by the tunnel after a redial) can never land twice: the
//! second copy gets `offset_mismatch` with the true length and the phone goes on
//! from there. The last chunk renames the part to `<upload_id>.<ext>`; every
//! later call for that id answers `complete` with the same path, so a retried
//! last chunk never makes a second attachment.
//!
//! Replies are always HTTP 200 with a `status`: `partial {offset}`, `complete
//! {path}`, `offset_mismatch {offset}`. A refusal is 4xx with `{error}`.
//! Phone only: a paired machine uses the `paste_attachment` RPC, which forwards to
//! the chat's owner; a chat mirrored from a peer answers 409 `mirrored` so the
//! phone falls back to that RPC, because the bytes must land on the machine whose
//! `claude` reads them.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{Path as AxPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use super::remote_server::RemoteCtx;
use super::rpc::Transport;
use crate::ipc::chat::attachments::{attachment_ext, validate_session_id, MAX_ATTACHMENT_BYTES};

/// Largest chunk body. A phone on the plain `/0` link can only send again a
/// request of up to 256 KB (`REPLAY_BUFFER_CAP` in
/// `android/src-tauri/src/forward.rs`) and that count includes the request head,
/// so a chunk stays well under it. On the `/1` session the 1 MB up ring
/// (`link_session::STREAM_RING_CAP`) holds it whole.
pub(crate) const MAX_CHUNK_BYTES: usize = 192 * 1024;

/// One lock for every chunk: a chunk is milliseconds of disk, and it makes two
/// calls at the same offset impossible, so the "append only at the held length"
/// check cannot be raced.
static CHUNK_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// `offset` bytes are held; send the next chunk there.
    Partial { offset: u64 },
    /// The file is whole at `path`.
    Complete { path: PathBuf },
    /// The PC holds `offset` bytes, not the number the chunk was sent at.
    Mismatch { offset: u64 },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refused {
    Invalid(String),
    TooLarge,
    Io(String),
}

fn valid_upload_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// An unfinished upload untouched this long is abandoned (the phone retries within seconds
/// or minutes; the 30-day attachment sweep is the backstop).
const STALE_PART_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

fn sweep_stale_parts(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep || path.extension().and_then(|e| e.to_str()) != Some("part") {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > STALE_PART_AGE);
        if stale {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Applies one chunk. `bytes` empty is a probe: it answers where the PC stands
/// without writing, which is how a phone that lost every reply finds its place.
pub(crate) fn apply_chunk(
    root: &Path,
    session_id: &str,
    upload_id: &str,
    mime: &str,
    size: u64,
    offset: u64,
    bytes: &[u8],
) -> Result<Outcome, Refused> {
    validate_session_id(session_id).map_err(Refused::Invalid)?;
    if !valid_upload_id(upload_id) {
        return Err(Refused::Invalid("invalid upload id".into()));
    }
    if size == 0 {
        return Err(Refused::Invalid("empty attachment".into()));
    }
    if size > MAX_ATTACHMENT_BYTES as u64 {
        return Err(Refused::TooLarge);
    }
    if bytes.len() > MAX_CHUNK_BYTES {
        return Err(Refused::TooLarge);
    }
    if offset.saturating_add(bytes.len() as u64) > size {
        return Err(Refused::Invalid("chunk runs past the declared size".into()));
    }
    let _guard = CHUNK_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = root.join("chat-attachments").join(session_id);
    std::fs::create_dir_all(&dir).map_err(|e| Refused::Io(e.to_string()))?;
    let name = format!("{upload_id}.{}", attachment_ext(mime));
    let done = dir.join(&name);
    let part = dir.join(format!("{name}.part"));
    // Whole already: any later copy of any chunk is the same answer, never a write.
    if let Ok(meta) = std::fs::metadata(&done) {
        return if meta.len() == size {
            Ok(Outcome::Complete { path: done })
        } else {
            Err(Refused::Invalid("upload id reused with a different size".into()))
        };
    }
    let held = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    // A new upload clears the leftovers of abandoned ones, so unfinished parts do not pile up.
    if held == 0 {
        sweep_stale_parts(&dir, &part);
    }
    if held > size {
        // A different file under the same id: start over rather than splice.
        let _ = std::fs::remove_file(&part);
        return Ok(Outcome::Mismatch { offset: 0 });
    }
    if offset != held {
        return Ok(Outcome::Mismatch { offset: held });
    }
    if !bytes.is_empty() {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part)
            .map_err(|e| Refused::Io(e.to_string()))?;
        f.write_all(bytes).map_err(|e| Refused::Io(e.to_string()))?;
        f.flush().map_err(|e| Refused::Io(e.to_string()))?;
    }
    let now = held + bytes.len() as u64;
    // Also reached by a probe at the full length: a crash between the last append
    // and the rename left a whole part that only needs its name.
    if now == size {
        // The rename makes the file look whole to every later call, so its bytes have to
        // be on disk first or a power cut leaves a full-length file with a hole. Done here
        // rather than after the append so a probe that retries a failed sync syncs too.
        std::fs::OpenOptions::new()
            .append(true)
            .open(&part)
            .and_then(|f| f.sync_all())
            .map_err(|e| Refused::Io(e.to_string()))?;
        std::fs::rename(&part, &done).map_err(|e| Refused::Io(e.to_string()))?;
        return Ok(Outcome::Complete { path: done });
    }
    Ok(Outcome::Partial { offset: now })
}

#[derive(Deserialize)]
pub(super) struct ChunkQuery {
    offset: u64,
    size: u64,
    #[serde(default)]
    mime: String,
}

fn reply(status: StatusCode, body: serde_json::Value) -> Response {
    (status, Json(body)).into_response()
}

/// The route handler. `Transport::Phone` only (see the module comment).
pub(super) async fn put_chunk(
    State(ctx): State<Arc<RemoteCtx>>,
    AxPath((session_id, upload_id)): AxPath<(String, String)>,
    Query(q): Query<ChunkQuery>,
    body: Bytes,
) -> Response {
    let transport = crate::daemon::rpc::TRANSPORT.try_with(|t| t.clone()).unwrap_or(Transport::Local);
    if !matches!(transport, Transport::Phone) {
        return reply(StatusCode::FORBIDDEN, json!({"error": "chunked attachment upload is for the phone"}));
    }
    if crate::daemon::machines::mirrored_owner(&ctx.state, &session_id).is_some() {
        return reply(StatusCode::CONFLICT, json!({"error": "mirrored", "status": "mirrored"}));
    }
    let root = ctx.app_data.clone();
    let result = tokio::task::spawn_blocking(move || {
        apply_chunk(&root, &session_id, &upload_id, &q.mime, q.size, q.offset, &body)
    })
    .await;
    match result {
        Ok(Ok(Outcome::Partial { offset })) => reply(StatusCode::OK, json!({"status": "partial", "offset": offset})),
        Ok(Ok(Outcome::Mismatch { offset })) => {
            reply(StatusCode::OK, json!({"status": "offset_mismatch", "offset": offset}))
        }
        Ok(Ok(Outcome::Complete { path })) => {
            reply(StatusCode::OK, json!({"status": "complete", "path": path.to_string_lossy()}))
        }
        Ok(Err(Refused::Invalid(m))) => reply(StatusCode::BAD_REQUEST, json!({"error": m})),
        Ok(Err(Refused::TooLarge)) => reply(StatusCode::PAYLOAD_TOO_LARGE, json!({"error": "attachment or chunk too large"})),
        Ok(Err(Refused::Io(m))) => reply(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": m})),
        Err(e) => reply(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": e.to_string()})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const S: &str = "sess-1";
    const U: &str = "up-1";

    fn data(n: usize) -> Vec<u8> {
        (0..n).map(|i| (i % 251) as u8).collect()
    }

    fn put(root: &Path, size: u64, offset: u64, b: &[u8]) -> Outcome {
        apply_chunk(root, S, U, "image/jpeg", size, offset, b).expect("accepted")
    }

    #[test]
    fn chunks_in_order_make_the_whole_file_under_its_own_name() {
        let dir = tempdir().unwrap();
        let all = data(1000);
        assert_eq!(put(dir.path(), 1000, 0, &all[..400]), Outcome::Partial { offset: 400 });
        assert_eq!(put(dir.path(), 1000, 400, &all[400..800]), Outcome::Partial { offset: 800 });
        let Outcome::Complete { path } = put(dir.path(), 1000, 800, &all[800..]) else { panic!("complete") };
        assert_eq!(std::fs::read(&path).unwrap(), all);
        assert_eq!(path.file_name().unwrap(), "up-1.jpg");
        assert!(!path.with_extension("jpg.part").exists(), "no part left behind");
    }

    #[test]
    fn a_retried_chunk_never_lands_twice() {
        let dir = tempdir().unwrap();
        let all = data(600);
        put(dir.path(), 600, 0, &all[..300]);
        // The reply was lost, so the phone (or the tunnel's replay) sends it again.
        assert_eq!(put(dir.path(), 600, 0, &all[..300]), Outcome::Mismatch { offset: 300 });
        let Outcome::Complete { path } = put(dir.path(), 600, 300, &all[300..]) else { panic!("complete") };
        assert_eq!(std::fs::read(path).unwrap(), all, "bytes appear once, in order");
    }

    #[test]
    fn a_retried_last_chunk_answers_complete_with_the_same_path_and_writes_nothing() {
        let dir = tempdir().unwrap();
        let all = data(500);
        put(dir.path(), 500, 0, &all[..250]);
        let first = put(dir.path(), 500, 250, &all[250..]);
        let again = put(dir.path(), 500, 250, &all[250..]);
        assert_eq!(first, again);
        let files: Vec<_> = std::fs::read_dir(dir.path().join("chat-attachments").join(S)).unwrap().collect();
        assert_eq!(files.len(), 1, "one attachment, not two");
    }

    #[test]
    fn a_chunk_ahead_of_the_held_length_is_not_written() {
        let dir = tempdir().unwrap();
        let all = data(600);
        put(dir.path(), 600, 0, &all[..200]);
        assert_eq!(put(dir.path(), 600, 400, &all[400..]), Outcome::Mismatch { offset: 200 });
    }

    #[test]
    fn an_empty_chunk_is_a_probe_that_reports_where_the_pc_stands() {
        let dir = tempdir().unwrap();
        assert_eq!(put(dir.path(), 600, 0, &[]), Outcome::Partial { offset: 0 });
        put(dir.path(), 600, 0, &data(600)[..250]);
        assert_eq!(put(dir.path(), 600, 0, &[]), Outcome::Mismatch { offset: 250 });
        assert_eq!(put(dir.path(), 600, 250, &[]), Outcome::Partial { offset: 250 });
    }

    #[test]
    fn a_whole_part_left_by_a_crash_before_the_rename_is_finished_by_a_probe() {
        let dir = tempdir().unwrap();
        let all = data(300);
        let folder = dir.path().join("chat-attachments").join(S);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("up-1.jpg.part"), &all).unwrap();
        let Outcome::Complete { path } = put(dir.path(), 300, 300, &[]) else { panic!("complete") };
        assert_eq!(std::fs::read(path).unwrap(), all);
    }

    #[test]
    fn a_separate_upload_id_is_a_separate_file() {
        let dir = tempdir().unwrap();
        put(dir.path(), 400, 0, &data(200));
        let other = apply_chunk(dir.path(), S, "up-2", "image/jpeg", 400, 0, &data(200)).unwrap();
        assert_eq!(other, Outcome::Partial { offset: 200 });
    }

    #[test]
    fn refuses_ids_that_could_name_another_path_and_sizes_that_do_not_add_up() {
        let dir = tempdir().unwrap();
        let b = data(10);
        for bad in ["", "../x", "a/b", "a.b", &"x".repeat(65)] {
            assert!(matches!(apply_chunk(dir.path(), S, bad, "image/jpeg", 10, 0, &b), Err(Refused::Invalid(_))), "{bad:?}");
        }
        assert!(matches!(apply_chunk(dir.path(), "../s", U, "image/jpeg", 10, 0, &b), Err(Refused::Invalid(_))));
        assert!(matches!(apply_chunk(dir.path(), S, U, "image/jpeg", 0, 0, &[]), Err(Refused::Invalid(_))));
        assert!(matches!(apply_chunk(dir.path(), S, U, "image/jpeg", 5, 0, &b), Err(Refused::Invalid(_))), "past the size");
        assert_eq!(
            apply_chunk(dir.path(), S, U, "image/jpeg", MAX_ATTACHMENT_BYTES as u64 + 1, 0, &b),
            Err(Refused::TooLarge)
        );
        let big = data(MAX_CHUNK_BYTES + 1);
        assert_eq!(apply_chunk(dir.path(), S, U, "image/jpeg", 1 << 20, 0, &big), Err(Refused::TooLarge));
    }

    #[test]
    fn a_finished_id_reused_with_another_size_is_refused_not_overwritten() {
        let dir = tempdir().unwrap();
        put(dir.path(), 100, 0, &data(100));
        assert!(matches!(
            apply_chunk(dir.path(), S, U, "image/jpeg", 200, 0, &data(100)),
            Err(Refused::Invalid(_))
        ));
    }

    fn ctx_in(dir: &Path, mirrored: Option<&str>) -> Arc<RemoteCtx> {
        use crate::daemon::rpc::Router;
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::state::DaemonState;
        use crate::sessions::kinds::InstanceKind;
        use crate::sessions::registry::RegisterInput;
        use crate::types::Settings;

        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        if let Some(session) = mirrored {
            let settings = std::sync::Mutex::new(Settings::default());
            state.registry.register(
                RegisterInput {
                    session_id: "scratch".into(),
                    cwd: PathBuf::from("C:/x"),
                    pid: 0,
                    kind: InstanceKind::Interactive,
                    is_remote: false,
                    transcript_path: None,
                    started_at: "2026-09-05T00:00:00Z".into(),
                },
                &settings,
                "2026-09-05T00:00:00Z",
            );
            let mut inst = state.registry.get("scratch").unwrap();
            inst.session_id = session.into();
            state.mirror.set_instances("mach-b", "B", vec![inst]);
            state.mirror.set_online("mach-b", true);
        }
        Arc::new(RemoteCtx {
            state,
            app_data: dir.to_path_buf(),
            router: Router::new(),
            stt: crate::daemon::stt::SttSupervisor::new(dir.to_path_buf()),
            send_dedupe: Default::default(),
        })
    }

    async fn call(ctx: Arc<RemoteCtx>, transport: Transport, session: &str, offset: u64, bytes: Vec<u8>) -> (StatusCode, serde_json::Value) {
        let q = ChunkQuery { offset, size: 10, mime: "image/jpeg".into() };
        let resp = crate::daemon::rpc::TRANSPORT
            .scope(
                transport,
                put_chunk(State(ctx), AxPath((session.to_string(), U.to_string())), Query(q), Bytes::from(bytes)),
            )
            .await;
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    #[tokio::test]
    async fn the_route_answers_the_phone_with_where_the_pc_stands() {
        let dir = tempdir().unwrap();
        let ctx = ctx_in(dir.path(), None);
        let (status, body) = call(ctx.clone(), Transport::Phone, S, 0, data(4)).await;
        assert_eq!((status, body["status"].as_str(), body["offset"].as_u64()), (StatusCode::OK, Some("partial"), Some(4)));
        let (_, again) = call(ctx.clone(), Transport::Phone, S, 0, data(4)).await;
        assert_eq!((again["status"].as_str(), again["offset"].as_u64()), (Some("offset_mismatch"), Some(4)), "a repeat is told, not written");
        let (_, done) = call(ctx, Transport::Phone, S, 4, data(6)).await;
        assert_eq!(done["status"], "complete");
        assert!(done["path"].as_str().unwrap().ends_with("up-1.jpg"));
    }

    #[tokio::test]
    async fn only_the_phone_may_use_the_route() {
        let dir = tempdir().unwrap();
        for t in [Transport::Local, Transport::PeerMachine("mach-b".into())] {
            let (status, _) = call(ctx_in(dir.path(), None), t, S, 0, data(4)).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
        }
        assert!(!dir.path().join("chat-attachments").exists(), "nothing was written");
    }

    #[tokio::test]
    async fn a_chat_mirrored_from_a_paired_machine_is_refused_so_the_phone_falls_back() {
        let dir = tempdir().unwrap();
        let (status, body) = call(ctx_in(dir.path(), Some("s1")), Transport::Phone, "s1", 0, data(4)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["status"], "mirrored");
        assert!(!dir.path().join("chat-attachments").exists(), "the bytes must land on the owner's disk, not here");
    }

    #[tokio::test]
    async fn a_bad_chunk_is_a_4xx_with_a_reason() {
        let dir = tempdir().unwrap();
        let (status, body) = call(ctx_in(dir.path(), None), Transport::Phone, S, 8, data(4)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "runs past the declared size");
        assert!(body["error"].as_str().is_some());
        let (status, _) = call(ctx_in(dir.path(), None), Transport::Phone, "../x", 0, data(4)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn a_new_upload_removes_parts_abandoned_for_a_day_and_keeps_fresh_ones() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("chat-attachments").join(S);
        std::fs::create_dir_all(&folder).unwrap();
        let old = folder.join("old.jpg.part");
        let fresh = folder.join("fresh.jpg.part");
        std::fs::write(&old, b"x").unwrap();
        std::fs::write(&fresh, b"x").unwrap();
        let two_days_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(48 * 3600);
        std::fs::File::options().write(true).open(&old).unwrap().set_modified(two_days_ago).unwrap();
        put(dir.path(), 400, 0, &data(100));
        assert!(!old.exists(), "abandoned part swept");
        assert!(fresh.exists(), "a recent part may still be resumed");
        assert!(folder.join("up-1.jpg.part").exists(), "the new upload's own part is untouched");
    }

    #[test]
    fn a_part_longer_than_the_declared_size_restarts_from_zero() {
        let dir = tempdir().unwrap();
        put(dir.path(), 900, 0, &data(300));
        assert_eq!(put(dir.path(), 200, 0, &data(100)), Outcome::Mismatch { offset: 0 });
        assert_eq!(put(dir.path(), 200, 0, &data(100)), Outcome::Partial { offset: 100 });
    }
}
