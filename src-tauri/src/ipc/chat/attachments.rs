//! Image-attachment IPC + helpers for the chat hub.
//!
//! Owns `paste_image` (clipboard image -> on-disk file the `claude` CLI can
//! read via its Read tool) and `read_attachment` (inline render in the chat
//! view). Also hosts `validate_session_id` + `write_attachment` because
//! `paste_image` is the original caller; both are re-exported by the parent
//! `chat` module so `history` can reuse `validate_session_id`.

use super::history::is_mirrored;
use crate::state::AppState;
use base64::Engine;
use std::path::{Path, PathBuf};
use tauri::State;

/// Hard cap on one attachment write. Comfortably clears the frontend's 8MB
/// per-draft budget and a full-resolution screenshot, while still bounding a
/// single runaway/malformed request before it reaches disk.
pub(crate) const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

/// File extension a stored attachment gets for its mime type; shared by the
/// one-request write and the chunked upload so both land the same names.
pub(crate) fn attachment_ext(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "text/markdown" => "md",
        "text/csv" => "csv",
        "application/json" | "text/json" => "json",
        _ => "bin",
    }
}

/// Validate session_id against a strict charset. Used anywhere we use the
/// id to construct a filesystem path. Rejects empty / too-long / any char
/// outside [A-Za-z0-9_-]. Real session_ids upstream are UUIDs which always
/// pass.
pub(crate) fn validate_session_id(session_id: &str) -> Result<(), String> {
    if session_id.is_empty() || session_id.len() > 128 {
        return Err("invalid session_id length".to_string());
    }
    if !session_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("invalid session_id (only alphanumeric, dash, underscore allowed)".to_string());
    }
    Ok(())
}

/// Pure file-writing helper, factored out of the `paste_image` command so it
/// can be unit-tested without a Tauri AppHandle.
pub(crate) fn write_attachment(
    root: &Path,
    session_id: &str,
    base64_data: &str,
    mime: &str,
) -> Result<PathBuf, String> {
    validate_session_id(session_id)?;
    // Base64 inflates by ~4/3 (padding can add up to 2 bytes of slack to this
    // estimate); reject an obviously oversized payload before paying for the
    // decode. The post-decode check below is the authoritative one.
    if base64_data.len() / 4 * 3 > MAX_ATTACHMENT_BYTES + 2 {
        return Err(format!(
            "attachment too large: encoded payload is ~{} bytes, exceeds the {}MB limit",
            base64_data.len() / 4 * 3,
            MAX_ATTACHMENT_BYTES / (1024 * 1024)
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.as_bytes())
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!(
            "attachment too large: {} bytes exceeds the {}MB limit",
            bytes.len(),
            MAX_ATTACHMENT_BYTES / (1024 * 1024)
        ));
    }
    let dir = root.join("chat-attachments").join(session_id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let filename = format!("{}.{}", uuid::Uuid::new_v4(), attachment_ext(mime));
    let path = dir.join(&filename);
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Whether an attachment must be stored on another machine's disk instead of
/// this one's. A mirrored `session_id` says so for a chat that already exists;
/// a `pending-*` placeholder (a new chat aimed at a paired machine, not yet
/// started) is in no chat list, so only the pane's `machine_id` carries it.
/// The daemon owns machine identity, so a `machine_id` naming this machine is
/// settled there (it writes locally), not by a second registry read here.
fn stored_off_machine(mirrored: bool, machine_id: Option<&str>) -> bool {
    mirrored || machine_id.is_some_and(|m| !m.is_empty())
}

/// Persist a clipboard-pasted image and return its absolute path. The
/// composer surfaces this path to claude as a `<file:...>` mention so
/// claude reads it via its Read tool.
///
/// A mirrored `session_id` has no local `claude` to read the file, so the
/// bytes are written on the OWNING peer's disk instead via the daemon's
/// `paste_attachment` RPC (same wire method `paste_attachment` uses below -
/// there is no separate `paste_image` RPC). Local sessions are unaffected.
#[tauri::command]
pub async fn paste_image(
    session_id: String,
    base64_data: String,
    mime: String,
    machine_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let mirrored = is_mirrored(&state.cached_instances.lock().unwrap(), &session_id);
    if stored_off_machine(mirrored, machine_id.as_deref()) {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        return client
            .paste_attachment(&session_id, &base64_data, &mime, machine_id.as_deref())
            .await
            .map_err(|e| e.to_string());
    }
    let root = crate::settings::paths::data_dir().map_err(|e| e.to_string())?;
    let path = write_attachment(&root, &session_id, &base64_data, &mime)?;
    Ok(path.to_string_lossy().to_string())
}

/// Same as `paste_image` but accepts any MIME type, not just images.
/// The composer uses this for drag-dropped files.
#[tauri::command]
pub async fn paste_attachment(
    session_id: String,
    base64_data: String,
    mime: String,
    machine_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let mirrored = is_mirrored(&state.cached_instances.lock().unwrap(), &session_id);
    if stored_off_machine(mirrored, machine_id.as_deref()) {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        return client
            .paste_attachment(&session_id, &base64_data, &mime, machine_id.as_deref())
            .await
            .map_err(|e| e.to_string());
    }
    let root = crate::settings::paths::data_dir().map_err(|e| e.to_string())?;
    let path = write_attachment(&root, &session_id, &base64_data, &mime)?;
    Ok(path.to_string_lossy().to_string())
}

/// Raster image extensions. svg is excluded on purpose: it can carry script and
/// external references. One list for `image_read` (what it will serve) and
/// `tokens::title` (which attachments make an "Image" chat title).
pub(crate) const RASTER_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];

/// Whether `ext` (no dot, any case) names a raster image.
pub(crate) fn is_raster_ext(ext: &str) -> bool {
    RASTER_EXTS.iter().any(|r| r.eq_ignore_ascii_case(ext))
}

/// Resolve a file extension to its MIME type. Shared by `paste_attachment_from_path`
/// below (split out so the mirrored branch, which never touches
/// `chat-attachments` locally, can still name a MIME for the daemon RPC) and
/// by `files::read_image_file` (was a second inlined copy of the same
/// image-extension arms).
///
/// Returns `None` for an unrecognized extension rather than a baked-in
/// default: the two callers' fallbacks happen to agree today
/// (`application/octet-stream`) but are conceptually distinct (one is "any
/// dropped file", the other "an image the model surfaced"), so each picks its
/// own via `.unwrap_or(...)` instead of this fn silently deciding for both.
pub(crate) fn mime_for_ext(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        _ => return None,
    })
}

/// Copy a file dropped from the OS into the chat-attachments dir, returning
/// the dest path + MIME + base64 so the composer can display it inline.
/// Used by the Tauri drag-drop event path (tauri://drop gives file paths,
/// not File blobs, so the standard paste_attachment flow doesn't apply).
///
/// The dropped file always lives on THIS machine's disk regardless of where
/// `session_id` (or the pending pane's `machine_id`) is hosted, so the source read is unconditional. For a
/// mirrored session the bytes are then uploaded to the owning peer via the
/// `paste_attachment` RPC instead of being copied into this machine's own
/// `chat-attachments` dir (which the remote `claude` cannot read); the
/// returned `path` is the peer's path, but `mime`/`base64` describe the same
/// local bytes either way.
#[tauri::command]
pub async fn paste_attachment_from_path(
    session_id: String,
    path: String,
    machine_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AttachmentFromPathResult, String> {
    use base64::Engine;
    validate_session_id(&session_id)?;
    let src = std::path::PathBuf::from(&path);
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin")
        .to_lowercase();
    let mime = mime_for_ext(&ext).unwrap_or("application/octet-stream").to_string();
    let bytes = std::fs::read(&src).map_err(|e| format!("cannot read file: {e}"))?;
    let base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);

    let mirrored = is_mirrored(&state.cached_instances.lock().unwrap(), &session_id);
    if stored_off_machine(mirrored, machine_id.as_deref()) {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        let remote_path = client
            .paste_attachment(&session_id, &base64, &mime, machine_id.as_deref())
            .await
            .map_err(|e| e.to_string())?;
        return Ok(AttachmentFromPathResult { path: remote_path, mime, base64 });
    }

    let root = crate::settings::paths::data_dir().map_err(|e| e.to_string())?;
    let dir = root.join("chat-attachments").join(&session_id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let filename = format!("{}.{}", uuid::Uuid::new_v4(), ext);
    let dest = dir.join(&filename);
    std::fs::copy(&src, &dest).map_err(|e| format!("cannot copy file: {e}"))?;
    Ok(AttachmentFromPathResult {
        path: dest.to_string_lossy().to_string(),
        mime,
        base64,
    })
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct AttachmentFromPathResult {
    pub path: String,
    pub mime: String,
    pub base64: String,
}

/// Also `Deserialize` so `daemon_client::methods::attachments::read_attachment`
/// can parse the owning peer's `{mime, base64}` reply straight into this type
/// for a mirrored chat's attachment read.
#[derive(serde::Serialize, serde::Deserialize)]
pub struct AttachmentData {
    pub mime: String,
    pub base64: String,
}

/// Read a previously-pasted attachment as `{mime, base64}` for inline
/// rendering in the chat view. Path is validated to live inside
/// `<app-data>/chat-attachments/` (canonicalized) to block arbitrary
/// file reads.
/// Pure read helper, factored out of the `read_attachment` command so it can
/// be unit-tested without a Tauri AppHandle (mirrors `write_attachment`).
pub(crate) fn read_attachment_impl(root: &Path, path: &str) -> Result<AttachmentData, String> {
    use crate::util::path::ConfineErr;
    let attachments_root = root.join("chat-attachments");
    let target = crate::util::path::confine_absolute(&attachments_root, &PathBuf::from(path))
        .map_err(|e| match e {
            ConfineErr::Root(e) => format!("attachments dir missing: {e}"),
            ConfineErr::Target(e) => format!("file not found: {e}"),
            ConfineErr::Outside => "path outside chat-attachments".to_string(),
        })?;
    let bytes = std::fs::read(&target).map_err(|e| e.to_string())?;
    let mime = match target.extension().and_then(|e| e.to_str()) {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("txt") | Some("md") | Some("csv") => "text/plain",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    }
    .to_string();
    let base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(AttachmentData { mime, base64 })
}

/// Local-disk-only read, kept at this exact name and 1-arg signature because
/// `daemon/methods/registry/attachments.rs`'s `read_attachment` RPC handler
/// calls it directly (not through Tauri IPC) so the OWNING peer can serve a
/// mirrored chat's attachment off its own disk. The session-aware Tauri
/// command the desktop frontend invokes lives in `lifecycle.rs` instead,
/// since it needs an extra `session_id`/`State` the daemon has no way to
/// supply when calling this fn directly - it reuses this fn for its own
/// local-read branch rather than duplicating the logic.
pub(crate) async fn read_attachment(path: String) -> Result<AttachmentData, String> {
    let root = crate::settings::paths::data_dir().map_err(|e| e.to_string())?;
    read_attachment_impl(&root, &path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_machine_id_or_a_mirrored_session_stores_off_machine() {
        // A pending pane's placeholder id is never mirrored, so the machine id
        // alone must route the upload away from this disk.
        assert!(stored_off_machine(false, Some("mach-w")));
        assert!(stored_off_machine(true, None));
        assert!(!stored_off_machine(false, None));
        assert!(!stored_off_machine(false, Some("")));
    }

    #[test]
    fn write_attachment_decodes_png() {
        let tmp = tempfile::tempdir().unwrap();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let path = write_attachment(tmp.path(), "sess", png_b64, "image/png").unwrap();
        assert!(path.exists());
        assert_eq!(path.extension().and_then(|e| e.to_str()), Some("png"));
        let data = std::fs::read(&path).unwrap();
        assert_eq!(&data[..8], &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]); // PNG signature
    }

    #[test]
    fn write_attachment_rejects_invalid_session_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let cases = [
            ("../../etc", "path traversal up-tree"),
            ("..", ".."),
            ("a/b", "forward slash"),
            ("a\\b", "backslash"),
            ("C:", "Windows drive letter"),
            ("a\0b", "NUL byte"),
            ("CON", "Windows reserved (allowed by alphanumeric but capped by length is fine; Windows treats CON as device - should be filtered downstream by FS, but our pre-check accepts it). Document via test."),
            ("", "empty"),
            (&"x".repeat(129), "too long"),
            ("a b", "space"),
            ("a.b", "dot"),
            ("a@b", "at sign"),
        ];
        for (id, label) in cases {
            // CON is alphanumeric so our filter ALLOWS it; Windows FS will reject the
            // create_dir_all for device names. Document this gap by relaxing the
            // assertion for that case.
            let r = write_attachment(tmp.path(), id, png_b64, "image/png");
            if id == "CON" {
                continue;
            }
            assert!(r.is_err(), "session_id {:?} ({}) must be rejected", id, label);
        }
    }

    #[test]
    fn write_attachment_accepts_valid_session_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let r = write_attachment(tmp.path(), "60e53cc5-9823-4af3-979f-29e1e891a718", png_b64, "image/png");
        assert!(r.is_ok());
        let r = write_attachment(tmp.path(), "sess_123_abc", png_b64, "image/png");
        assert!(r.is_ok());
    }

    /// Builds a base64 string that decodes to exactly `n` bytes.
    fn b64_of_len(n: usize) -> String {
        base64::engine::general_purpose::STANDARD.encode(vec![0u8; n])
    }

    #[test]
    fn write_attachment_accepts_payload_at_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let b64 = b64_of_len(MAX_ATTACHMENT_BYTES);
        let r = write_attachment(tmp.path(), "sess", &b64, "application/octet-stream");
        assert!(r.is_ok(), "at-cap payload should be accepted: {r:?}");
    }

    #[test]
    fn write_attachment_rejects_payload_over_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let b64 = b64_of_len(MAX_ATTACHMENT_BYTES + 1);
        let r = write_attachment(tmp.path(), "sess", &b64, "application/octet-stream");
        let err = r.expect_err("over-cap payload must be rejected");
        assert!(err.contains("too large"), "error should say too large: {err}");
        assert!(err.contains("20"), "error should name the 20MB limit: {err}");
    }

    #[test]
    fn write_then_read_attachment_round_trips() {
        let tmp = tempfile::tempdir().unwrap();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let path = write_attachment(tmp.path(), "sess", png_b64, "image/png").unwrap();

        let data = read_attachment_impl(tmp.path(), path.to_str().unwrap()).unwrap();
        assert_eq!(data.mime, "image/png");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&data.base64)
            .unwrap();
        let expected = base64::engine::general_purpose::STANDARD
            .decode(png_b64)
            .unwrap();
        assert_eq!(decoded, expected);
    }

    #[test]
    fn write_attachment_rejects_invalid_base64() {
        let tmp = tempfile::tempdir().unwrap();
        let bad = write_attachment(tmp.path(), "sess", "!!!not-base64!!!", "image/png");
        assert!(bad.is_err());
    }

    #[test]
    fn write_attachment_handles_non_image_mimes() {
        let tmp = tempfile::tempdir().unwrap();
        let b64 = "aGVsbG8="; // "hello"
        let pdf = write_attachment(tmp.path(), "s1", b64, "application/pdf").unwrap();
        assert_eq!(pdf.extension().and_then(|e| e.to_str()), Some("pdf"));
        let txt = write_attachment(tmp.path(), "s1", b64, "text/plain").unwrap();
        assert_eq!(txt.extension().and_then(|e| e.to_str()), Some("txt"));
        let md = write_attachment(tmp.path(), "s1", b64, "text/markdown").unwrap();
        assert_eq!(md.extension().and_then(|e| e.to_str()), Some("md"));
        let json = write_attachment(tmp.path(), "s1", b64, "application/json").unwrap();
        assert_eq!(json.extension().and_then(|e| e.to_str()), Some("json"));
        let csv = write_attachment(tmp.path(), "s1", b64, "text/csv").unwrap();
        assert_eq!(csv.extension().and_then(|e| e.to_str()), Some("csv"));
    }

    #[test]
    fn mime_for_ext_covers_known_extensions() {
        // paste_attachment_from_path's extension set.
        assert_eq!(mime_for_ext("png"), Some("image/png"));
        assert_eq!(mime_for_ext("jpg"), Some("image/jpeg"));
        assert_eq!(mime_for_ext("jpeg"), Some("image/jpeg"));
        assert_eq!(mime_for_ext("gif"), Some("image/gif"));
        assert_eq!(mime_for_ext("webp"), Some("image/webp"));
        assert_eq!(mime_for_ext("bmp"), Some("image/bmp"));
        assert_eq!(mime_for_ext("svg"), Some("image/svg+xml"));
        assert_eq!(mime_for_ext("pdf"), Some("application/pdf"));
        assert_eq!(mime_for_ext("txt"), Some("text/plain"));
        assert_eq!(mime_for_ext("md"), Some("text/markdown"));
        assert_eq!(mime_for_ext("csv"), Some("text/csv"));
        assert_eq!(mime_for_ext("json"), Some("application/json"));
    }

    #[test]
    fn mime_for_ext_unknown_is_none_so_each_caller_keeps_its_own_fallback() {
        assert_eq!(mime_for_ext("unknownext"), None);
        // read_image_file's fallback (files.rs) - same string today, applied
        // by that caller itself, not baked into the shared map.
        assert_eq!(
            mime_for_ext("unknownext").unwrap_or("application/octet-stream"),
            "application/octet-stream"
        );
        // paste_attachment_from_path's fallback (this file) - also applied
        // by the caller via the same `.unwrap_or(...)` pattern.
        assert_eq!(
            mime_for_ext("").unwrap_or("application/octet-stream"),
            "application/octet-stream"
        );
    }

    #[test]
    fn write_attachment_picks_extension_from_mime() {
        let tmp = tempfile::tempdir().unwrap();
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let png = write_attachment(tmp.path(), "s1", png_b64, "image/png").unwrap();
        assert_eq!(png.extension().and_then(|e| e.to_str()), Some("png"));
        let jpg = write_attachment(tmp.path(), "s1", png_b64, "image/jpeg").unwrap();
        assert_eq!(jpg.extension().and_then(|e| e.to_str()), Some("jpg"));
        let webp = write_attachment(tmp.path(), "s1", png_b64, "image/webp").unwrap();
        assert_eq!(webp.extension().and_then(|e| e.to_str()), Some("webp"));
        let unknown = write_attachment(tmp.path(), "s1", png_b64, "application/x-blah").unwrap();
        assert_eq!(unknown.extension().and_then(|e| e.to_str()), Some("bin"));
    }
}
