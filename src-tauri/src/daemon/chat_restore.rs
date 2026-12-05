//! Boot: brings the in-app chats back from the session snapshot.
//!
//! The registry is in memory only. Boot runs [`restore`] right after it knows it is
//! the one daemon, before any pass that reads chat rows is started: the 60s
//! watchdog's first tick fires at once, and against an empty registry it read every
//! queued sub as gone and deleted its saved instructions (2026-12-05).

use crate::daemon::resume_interrupted;
use crate::daemon::state::DaemonState;
use crate::sessions::persistence;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Left beside a snapshot that could not be read. What the daemon saves over it
/// lacks the old chats, so later boots must not take those for gone either. It
/// stays until someone deletes it, once the chats are back or given up.
fn unread_mark(snapshot: &Path) -> PathBuf {
    snapshot.with_extension("unread")
}

/// Reads the snapshot at `path` into the registry and returns the chats the last
/// daemon exit cut off mid-turn, for [`resume_interrupted::spawn_resumes`].
///
/// Only a snapshot that was read, with no [`unread_mark`] beside it, clears
/// [`DaemonState::rows_unrestored`]. Otherwise the registry may be missing chats
/// nobody ended.
pub(crate) fn restore(state: &Arc<DaemonState>, path: Option<&Path>) -> Vec<String> {
    let Some(path) = path else {
        log::warn!("chat restore: no path for the session snapshot; nothing saved for a missing chat is dropped this run");
        return Vec::new();
    };
    let mark = unread_mark(path);
    let Some(snapshot) = persistence::read_snapshot(path) else {
        if let Err(e) = std::fs::write(&mark, "") {
            log::warn!("chat restore: could not write {}: {e}", mark.display());
        }
        log::warn!("chat restore: the session snapshot could not be read; nothing saved for a missing chat is dropped");
        return Vec::new();
    };
    let interrupted = resume_interrupted::interrupted_sessions(
        &snapshot,
        crate::sessions::chat_state::get,
        chrono::Utc::now().timestamp_millis(),
    );
    let restored = persistence::populate_registry(&state.registry, snapshot);
    if mark.exists() {
        log::warn!("chat restore: an earlier snapshot was never read back; nothing saved for a missing chat is dropped until {} is deleted", mark.display());
    } else {
        state.mark_rows_restored();
    }
    // A put-away main chat's record and its row flag are written one after the
    // other; a crash between them is repaired here, before the resumes and any wake
    // path ask.
    crate::daemon::subchats::put_away::restore(state);
    if restored > 0 {
        log::info!("restored {restored} interactive session(s) from snapshot");
        crate::daemon::machines::publish_instances_changed(state);
    }
    // populate_registry skips a chat whose project folder is gone.
    interrupted.into_iter().filter(|id| state.registry.get(id).is_some()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::TempDataDir;

    fn booting() -> Arc<DaemonState> {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        state.mark_rows_unrestored();
        state
    }

    #[test]
    fn boot_reads_the_rows_back_before_anything_reads_them() {
        let boot = include_str!("boot.rs");
        let at = |line: &str| boot.find(line).unwrap_or_else(|| panic!("boot has no {line}"));
        let restore = at("chat_restore::restore(&state");
        assert!(at("state.mark_rows_unrestored()") < restore);
        for pass in ["detector_task::spawn(", "schedule::spawn(state", "busy_watchdog::spawn("] {
            assert!(restore < at(pass), "{pass} is started before the rows are back");
        }
    }

    #[test]
    fn a_read_snapshot_brings_the_rows_back_and_says_so() {
        let _data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("interactive-sessions.json");
        let rows = serde_json::json!([{
            "session_id": "cr-one", "cwd": dir.path(), "project_id": "p", "name": null,
            "model": "opus", "effort": "high", "started_at": "2026-12-05T00:00:00Z"
        }]);
        std::fs::write(&path, rows.to_string()).unwrap();
        let state = booting();
        restore(&state, Some(&path));
        assert!(state.registry.get("cr-one").is_some());
        assert!(!state.rows_unrestored());
    }

    #[test]
    fn a_first_run_with_no_snapshot_counts_as_read() {
        let _data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let state = booting();
        restore(&state, Some(&dir.path().join("none.json")));
        assert!(!state.rows_unrestored());
    }

    #[test]
    fn the_boot_after_an_unread_snapshot_still_leaves_the_rows_unrestored() {
        let _data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("interactive-sessions.json");
        std::fs::write(&path, "[{").unwrap();
        restore(&booting(), Some(&path));
        // What that run saved over it: readable, and without the old chats.
        std::fs::write(&path, "[]").unwrap();
        let state = booting();
        restore(&state, Some(&path));
        assert!(state.rows_unrestored());
        std::fs::remove_file(unread_mark(&path)).unwrap();
        restore(&state, Some(&path));
        assert!(!state.rows_unrestored());
    }

    #[test]
    fn a_snapshot_that_cannot_be_read_leaves_the_rows_unrestored() {
        let _data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let broken = dir.path().join("interactive-sessions.json");
        std::fs::write(&broken, "[{\"session_id\": ").unwrap();
        // A folder where the file should be: there, and unreadable.
        let folder = dir.path().join("a-folder.json");
        std::fs::create_dir(&folder).unwrap();
        for path in [Some(broken.as_path()), Some(folder.as_path()), None] {
            let state = booting();
            assert!(restore(&state, path).is_empty());
            assert!(state.rows_unrestored(), "{path:?}");
        }
    }
}
