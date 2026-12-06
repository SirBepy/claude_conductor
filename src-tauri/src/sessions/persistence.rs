//! Persistence for Interactive (Path C) sessions.
//!
//! The in-memory `Registry` is rebuilt on every app start. External /
//! Automated entries get rehydrated from `~/.claude/sessions/*.json` (the
//! live-pid files Claude writes). Interactive entries have NO live process
//! between turns, so they'd vanish on app close without a separate store.
//!
//! This module owns that store: a single JSON file at
//! `<app-data>/interactive-sessions.json` containing one record per
//! resumable Interactive session. Written atomically (tmp + rename) after
//! every Interactive-mutating IPC call. Read once on app startup and
//! merged into the registry via `upsert_interactive`.
//!
//! Eviction policy: entries marked ended (via `clear_session`) are excluded
//! from the snapshot, so they disappear on the next save. On load, entries
//! whose cwd no longer exists are skipped (project deleted) - the file
//! self-cleans the next time we save.

use crate::sessions::kinds::InstanceKind;
use crate::sessions::registry::Registry;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PersistedInteractive {
    pub session_id: String,
    pub cwd: PathBuf,
    pub project_id: String,
    pub name: Option<String>,
    pub model: String,
    pub effort: String,
    pub started_at: String,
    /// The registry account this session was spawned under. `#[serde(default)]`
    /// so snapshots written before milestone 02 still load (as `None`).
    #[serde(default)]
    pub account_id: Option<String>,
    /// Last self-reported turn status ("done" / "question" / "waiting" /
    /// "working"). Persisted so a daemon restart doesn't silently reset every
    /// backgrounded chat's sidebar state to "Done". `#[serde(default)]` for
    /// pre-existing snapshots.
    #[serde(default)]
    pub awaiting: Option<String>,
    /// True for the singleton Jarvis orchestrator session (todo 272).
    /// `#[serde(default)]` so snapshots written before this field existed
    /// still load (as `false`).
    #[serde(default)]
    pub jarvis: bool,
    /// Jarvis session id this session was spawned as a worker of, if any.
    /// `#[serde(default)]` for pre-existing snapshots.
    #[serde(default)]
    pub worker_of: Option<String>,
    /// Main chat this session is a hidden sub of, if any. Whitelisted here or a
    /// sub silently turns back into a normal sidebar chat on every restart.
    #[serde(default)]
    pub subchat_of: Option<String>,
    /// A sub that called its finish tool: idle and hidden, can be continued.
    #[serde(default)]
    pub subchat_finished: bool,
    /// A move into a main chat still waiting for its turn to end; see
    /// `Instance::subchat_moving`.
    #[serde(default)]
    pub subchat_moving: bool,
    /// A switch to main chat still waiting; see `Instance::turning_main`.
    #[serde(default)]
    pub turning_main: Option<crate::types::TurningMain>,
    /// A sub pinned to the sidebar; see `Instance::pinned_to_sidebar`.
    #[serde(default)]
    pub pinned_to_sidebar: bool,
    /// A put-away main chat; see `Instance::hidden_at`. Whitelisted here or a
    /// restart brings the chat back into every list.
    #[serde(default)]
    pub hidden_at: Option<String>,
    /// User-frozen flag (Chat menu's Freeze/Unfreeze toggle). Must survive a
    /// daemon restart same as every other Interactive field here - freeze
    /// never implies `ended_at`, so a frozen session stays in this snapshot.
    #[serde(default)]
    pub frozen: bool,
    /// Whether the frozen turn was cancelled mid-flight (vs already idle),
    /// so unfreeze still auto-continues after a daemon restart in between.
    #[serde(default)]
    pub frozen_needs_continue: bool,
    /// Whether `frozen` was set by a rate-limit rejection rather than the
    /// user - see `Instance::auto_frozen`. Must survive a restart so the
    /// queued resume still knows it may clear the freeze itself.
    #[serde(default)]
    pub auto_frozen: bool,
}

/// Best-effort write of every live Interactive entry to `path`. Failures
/// are logged, never propagated: a chat turn must not crash because the
/// snapshot file is read-only or full.
///
/// Guards against wiping the snapshot: a legitimate close removes ONE session
/// per call, so the count only ever drops by 1 per save. A save that would
/// jump straight from several entries to zero means the in-memory registry
/// itself is anomalously empty (e.g. a startup race, or a bug reordering the
/// restore-from-disk step) rather than the user actually closing every chat
/// at once — refuse that write and keep the on-disk history intact. Only
/// blocks the many-to-zero case; a single lingering chat can still close
/// normally down to zero.
pub fn save_snapshot(registry: &Registry, path: &Path) {
    let snapshot: Vec<PersistedInteractive> = registry
        .list()
        .into_iter()
        .filter(|i| matches!(i.kind, InstanceKind::Interactive) && i.ended_at.is_none())
        // `name` here is the resolved title (curated override or first prompt);
        // re-persisting it means disk converges to a transcript rename on the next
        // save. The jsonl override stays the source of truth — this snapshot is
        // just a cache so a session shows its name before its transcript is
        // re-resolved on restore.
        .map(|i| PersistedInteractive {
            session_id: i.session_id,
            cwd: i.cwd,
            project_id: i.project_id,
            name: i.name,
            model: i.model,
            effort: i.effort,
            started_at: i.started_at,
            account_id: i.account_id,
            awaiting: i.awaiting,
            jarvis: i.jarvis,
            worker_of: i.worker_of,
            subchat_of: i.subchat_of,
            subchat_finished: i.subchat_finished,
            subchat_moving: i.subchat_moving,
            turning_main: i.turning_main,
            pinned_to_sidebar: i.pinned_to_sidebar,
            hidden_at: i.hidden_at,
            frozen: i.frozen,
            frozen_needs_continue: i.frozen_needs_continue,
            auto_frozen: i.auto_frozen,
        })
        .collect();
    if snapshot.is_empty() && load_snapshot(path).len() > 1 {
        log::warn!(
            "persist sessions: refusing to overwrite non-empty snapshot at {} with an empty one; \
             registry looks unexpectedly empty, leaving the on-disk history untouched",
            path.display()
        );
        return;
    }
    let json = match serde_json::to_string_pretty(&snapshot) {
        Ok(s) => s,
        Err(e) => {
            log::warn!("persist sessions: serialize failed: {e}");
            return;
        }
    };
    if let Err(e) = crate::util::write_json_atomic(path, &json) {
        log::warn!("persist sessions: write failed: {e}");
    }
}

/// Convenience wrapper: resolve the default snapshot path and call
/// [`save_snapshot`]. Used by IPC handlers that mutate Interactive state.
pub fn save_snapshot_default(registry: &Registry) {
    // A test's registry holds made-up rows; with no `CC_DATA_DIR` this path is
    // the real data folder's dev snapshot, which a dev daemon restores from.
    #[cfg(test)]
    if !crate::daemon::names_own_data_dir(std::env::var("CC_DATA_DIR").ok().as_deref()) {
        return;
    }
    let path = match crate::settings::paths::interactive_sessions_file() {
        Ok(p) => p,
        Err(e) => {
            log::warn!("persist sessions: path: {e}");
            return;
        }
    };
    save_snapshot(registry, &path);
}

pub fn load_snapshot(path: &Path) -> Vec<PersistedInteractive> {
    read_snapshot(path).unwrap_or_default()
}

/// [`load_snapshot`] that tells a snapshot holding no chat from one that could not
/// be read: `None` for a file that is there and cannot be read or does not parse.
/// No file at all is an empty list, as on a first run.
pub fn read_snapshot(path: &Path) -> Option<Vec<PersistedInteractive>> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Distinguishes "no snapshot file at all" (first run, or the file
            // was never written) from "file present but 0/N entries" below -
            // both used to collapse into a silent empty Vec, which made a
            // "restored 8 sessions" -> "no restored line" transition between
            // two daemon restarts un-diagnosable from daemon.log alone.
            log::info!("persist sessions: no snapshot file at {}", path.display());
            return Some(Vec::new());
        }
        Err(e) => {
            log::warn!("persist sessions: could not read {} ({e}); loaded none", path.display());
            return None;
        }
    };
    match serde_json::from_str::<Vec<PersistedInteractive>>(&raw) {
        Ok(v) => {
            log::info!(
                "persist sessions: loaded snapshot at {} with {} entries",
                path.display(),
                v.len()
            );
            Some(v)
        }
        Err(e) => {
            // Preserve the corrupt file for diagnosis instead of letting the next
            // save_snapshot silently clobber it (mirrors settings::store::load).
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let backup = path.with_extension(format!("json.broken-{ts}"));
            let _ = fs::rename(path, &backup);
            log::warn!("persist sessions: parse failed ({e}); preserved at {} and loaded none", backup.display());
            None
        }
    }
}

/// Replay a loaded snapshot into the registry. Entries whose cwd is gone
/// from disk are skipped (project deleted off the machine - resuming would
/// fail anyway). All others are upserted as inactive Interactive entries
/// with `busy: false`.
pub fn populate_registry(registry: &Registry, sessions: Vec<PersistedInteractive>) -> usize {
    let mut added = 0usize;
    for s in sessions {
        if !s.cwd.exists() {
            continue;
        }
        registry.upsert_interactive(&s.session_id, &s.cwd, &s.project_id, &s.started_at);
        if !s.model.is_empty() || !s.effort.is_empty() {
            registry.set_model_effort(&s.session_id, &s.model, &s.effort);
        }
        if let Some(account_id) = &s.account_id {
            registry.set_account(&s.session_id, account_id);
        }
        // "working" means a process is running RIGHT NOW, so it is false by
        // construction after a restart - restoring it strands the row as
        // in-progress and blocks when-done forever (todo 888).
        // "close_failed" was a stand-down state of the retired /close skill run;
        // an old snapshot may still carry it, and nothing clears it now.
        if s.awaiting.is_some() && !matches!(s.awaiting.as_deref(), Some("working" | "close_failed")) {
            registry.set_awaiting(&s.session_id, s.awaiting.clone());
        }
        if s.jarvis {
            registry.set_jarvis(&s.session_id, true);
        }
        if s.worker_of.is_some() {
            registry.set_worker_of(&s.session_id, s.worker_of.clone());
        }
        match &s.subchat_of {
            Some(main) if s.subchat_moving => registry.begin_subchat_move(&s.session_id, main),
            Some(main) => registry.set_subchat_of(&s.session_id, Some(main.clone())),
            None => {}
        }
        if s.turning_main.is_some() {
            registry.set_turning_main(&s.session_id, s.turning_main.clone());
        }
        if s.subchat_finished {
            registry.set_subchat_finished(&s.session_id, true);
        }
        if s.pinned_to_sidebar {
            registry.set_pinned_to_sidebar(&s.session_id, true);
        }
        if s.hidden_at.is_some() {
            registry.set_hidden_at(&s.session_id, s.hidden_at.clone());
        }
        if s.frozen {
            registry.set_frozen(&s.session_id, true);
        }
        if s.frozen_needs_continue {
            registry.set_frozen_needs_continue(&s.session_id, true);
        }
        if s.auto_frozen {
            registry.set_auto_frozen(&s.session_id, true);
            crate::daemon::subchats::idle_freeze::restore_marker(registry, &s.session_id);
        }
        // A rename written since the last save lives in the transcript,
        // so a fresh override beats everything; then the AI milestone title (so
        // a chat that re-titled itself keeps that name across a restart); then
        // the persisted snapshot name; and only if none exist do we derive from
        // the first prompt. This is what makes a rename survive an app restart.
        let tpath = crate::tokens::transcript_for_session(&s.cwd, &s.session_id);
        // A sub keeps the name it was given at spawn; no transcript title replaces it.
        let from_title = if s.subchat_of.is_some() {
            None
        } else {
            tpath.as_deref().and_then(|p| crate::tokens::curated_or_ai_title(p, 60))
        };
        let resolved_name = from_title
            .or(s.name)
            .or_else(|| {
                if s.subchat_of.is_some() {
                    return None;
                }
                tpath.as_deref().and_then(|p| crate::tokens::first_user_prompt(p, 60))
            });
        if let Some(name) = resolved_name {
            registry.set_name(&s.session_id, name);
        }
        added += 1;
    }
    added
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn save_then_load_roundtrip() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("sess-1", &cwd, "proj-x", "2026-05-13T00:00:00Z");
        registry.set_model_effort("sess-1", "opus", "high");
        registry.set_name("sess-1", "First chat".into());

        save_snapshot(&registry, &path);
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].session_id, "sess-1");
        assert_eq!(loaded[0].model, "opus");
        assert_eq!(loaded[0].effort, "high");
        assert_eq!(loaded[0].name.as_deref(), Some("First chat"));
    }

    #[test]
    fn populate_skips_missing_cwd() {
        let registry = Registry::new();
        let sessions = vec![PersistedInteractive {
            session_id: "ghost".into(),
            cwd: PathBuf::from("/definitely/does/not/exist/abc123"),
            project_id: "p".into(),
            name: None,
            model: String::new(),
            effort: String::new(),
            started_at: "2026-05-13T00:00:00Z".into(),
            account_id: None,
            awaiting: None,
            jarvis: false,
            worker_of: None,
            subchat_of: None,
            subchat_finished: false,
            subchat_moving: false,
            turning_main: None,
            pinned_to_sidebar: false,
            hidden_at: None,
            frozen: false,
            frozen_needs_continue: false,
            auto_frozen: false,
        }];
        let added = populate_registry(&registry, sessions);
        assert_eq!(added, 0);
        assert!(registry.get("ghost").is_none());
    }

    // PersistedInteractive is a whitelist: without these fields a sub turns back
    // into a visible sidebar chat on every daemon restart.
    #[test]
    fn subchat_link_and_finished_flag_survive_a_snapshot_roundtrip() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("sub-1", &cwd, "proj-x", "2026-11-04T00:00:00Z");
        registry.set_subchat_of("sub-1", Some("main-1".into()));
        registry.set_subchat_finished("sub-1", true);
        registry.set_pinned_to_sidebar("sub-1", true);
        registry.upsert_interactive("plain", &cwd, "proj-x", "2026-11-04T00:00:00Z");

        save_snapshot(&registry, &path);
        let restored = Registry::new();
        populate_registry(&restored, load_snapshot(&path));
        let sub = restored.get("sub-1").expect("sub restored");
        assert_eq!(sub.subchat_of.as_deref(), Some("main-1"));
        assert!(sub.subchat_finished);
        assert!(sub.pinned_to_sidebar, "a pin must outlive a daemon restart");
        let plain = restored.get("plain").expect("plain restored");
        assert_eq!(plain.subchat_of, None);
        assert!(!plain.subchat_finished);
        assert!(!plain.pinned_to_sidebar);
    }

    #[test]
    fn a_put_away_main_chat_stays_put_away_across_a_snapshot_roundtrip() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");
        registry.upsert_interactive("away", &cwd, "proj-x", "2026-11-21T00:00:00Z");
        registry.set_hidden_at("away", Some("2026-11-21T10:00:00Z".into()));
        registry.upsert_interactive("shown", &cwd, "proj-x", "2026-11-21T00:00:00Z");

        save_snapshot(&registry, &path);
        let restored = Registry::new();
        populate_registry(&restored, load_snapshot(&path));

        let away = restored.get("away").expect("a hidden chat is an open row, so the snapshot keeps it");
        assert_eq!(away.hidden_at.as_deref(), Some("2026-11-21T10:00:00Z"));
        assert!(away.ended_at.is_none());
        assert_eq!(restored.get("shown").unwrap().hidden_at, None);
    }

    #[test]
    fn snapshot_written_before_subchats_existed_still_loads() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("snap.json");
        std::fs::write(
            &path,
            r#"[{"session_id":"old","cwd":"C:/x","project_id":"p","name":null,"model":"","effort":"","started_at":"2026-05-13T00:00:00Z"}]"#,
        )
        .unwrap();
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].subchat_of, None);
        assert!(!loaded[0].subchat_finished);
    }

    #[test]
    fn account_id_persists_through_snapshot_roundtrip() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("sess-1", &cwd, "proj-x", "2026-07-07T00:00:00Z");
        registry.set_account("sess-1", "acct-work");

        save_snapshot(&registry, &path);
        let loaded = load_snapshot(&path);
        assert_eq!(loaded[0].account_id.as_deref(), Some("acct-work"));

        // Replaying into a fresh registry must restore the attribution.
        let registry2 = Registry::new();
        populate_registry(&registry2, loaded);
        assert_eq!(registry2.get("sess-1").unwrap().account_id.as_deref(), Some("acct-work"));
    }

    /// A snapshot written before `closing_flagged` was removed carries the key
    /// (and may carry `awaiting: "close_failed"`, a state nothing sets now). It
    /// must still load, the chat must not come back Closing, and the retired
    /// failure state must not be restored as a status nothing can clear.
    #[test]
    fn an_old_snapshot_with_the_removed_close_keys_still_loads_clean() {
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_string_lossy().replace('\\', "\\\\");
        let path = tmp.path().join("snap.json");
        let json = format!(
            r#"[{{"session_id":"old","cwd":"{cwd}","project_id":"p","name":null,"model":"opus","effort":"high","started_at":"2026-07-01T00:00:00Z","awaiting":"close_failed","closing_flagged":true}},{{"session_id":"q","cwd":"{cwd}","project_id":"p","name":null,"model":"opus","effort":"high","started_at":"2026-07-01T00:00:00Z","awaiting":"question","closing_flagged":true}}]"#
        );
        std::fs::write(&path, json).unwrap();
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 2, "the removed key must not make the snapshot unreadable");
        let registry = Registry::new();
        populate_registry(&registry, loaded);
        let old = registry.get("old").expect("the chat is restored");
        assert!(!old.closing, "a stale mid-close flag never resurrects");
        assert!(old.awaiting.is_none(), "close_failed is dropped, not restored");
        assert_eq!(registry.get("q").unwrap().awaiting.as_deref(), Some("question"), "other states still restore");
    }

    /// Regression: a daemon restart used to wipe every backgrounded chat's
    /// self-reported status ("question"/"waiting") back to "Done" because the
    /// snapshot never carried `awaiting`.
    #[test]
    fn awaiting_persists_through_snapshot_roundtrip() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("sess-q", &cwd, "proj-x", "2026-07-11T00:00:00Z");
        registry.set_awaiting("sess-q", Some("question".into()));

        save_snapshot(&registry, &path);
        let loaded = load_snapshot(&path);
        assert_eq!(loaded[0].awaiting.as_deref(), Some("question"));

        let registry2 = Registry::new();
        populate_registry(&registry2, loaded);
        assert_eq!(
            registry2.get("sess-q").unwrap().awaiting.as_deref(),
            Some("question"),
            "restored session must keep its Input-needed state across a daemon restart"
        );
    }

    /// Old snapshots (no `awaiting` key) must still load, as None.
    #[test]
    fn snapshot_without_awaiting_field_loads_as_none() {
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_string_lossy().replace('\\', "\\\\");
        let path = tmp.path().join("snap.json");
        let json = format!(
            r#"[{{"session_id":"old","cwd":"{cwd}","project_id":"p","name":null,"model":"opus","effort":"high","started_at":"2026-07-01T00:00:00Z"}}]"#
        );
        std::fs::write(&path, json).unwrap();
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].awaiting.is_none());
    }

    #[test]
    fn save_excludes_ended_entries() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("live", &cwd, "p", "2026-05-13T00:00:00Z");
        registry.upsert_interactive("dead", &cwd, "p", "2026-05-13T00:00:00Z");
        registry.mark_ended("dead", crate::types::EndReason::Manual, "2026-05-13T01:00:00Z");

        save_snapshot(&registry, &path);
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].session_id, "live");
    }

    /// Regression for the incident where an unexpectedly-empty registry (a
    /// startup race, a bug) overwrote a healthy multi-session snapshot with
    /// `[]`, permanently losing every previously-known chat.
    #[test]
    fn save_refuses_to_wipe_a_populated_snapshot() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("s1", &cwd, "p", "2026-07-10T00:00:00Z");
        registry.upsert_interactive("s2", &cwd, "p", "2026-07-10T00:00:00Z");
        registry.upsert_interactive("s3", &cwd, "p", "2026-07-10T00:00:00Z");
        save_snapshot(&registry, &path);
        assert_eq!(load_snapshot(&path).len(), 3);

        // A second, unrelated, anomalously-empty registry tries to save over it.
        let empty_registry = Registry::new();
        save_snapshot(&empty_registry, &path);

        // The original 3 entries must survive untouched.
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 3, "empty save over a populated file must be refused");
    }

    /// Freeze is orthogonal to `ended_at`, so a frozen session must survive
    /// a save/load roundtrip like any other live Interactive entry.
    #[test]
    fn save_includes_frozen_entries() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("frozen-1", &cwd, "p", "2026-08-05T00:00:00Z");
        registry.set_frozen("frozen-1", true);
        registry.set_frozen_needs_continue("frozen-1", true);

        save_snapshot(&registry, &path);
        let loaded = load_snapshot(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].session_id, "frozen-1");
        assert!(loaded[0].frozen);
        assert!(loaded[0].frozen_needs_continue);

        // Replaying into a fresh registry must restore both flags.
        let registry2 = Registry::new();
        populate_registry(&registry2, loaded);
        let restored = registry2.get("frozen-1").unwrap();
        assert!(restored.frozen, "frozen must survive a daemon restart");
        assert!(restored.frozen_needs_continue);
        assert!(restored.ended_at.is_none(), "frozen must never imply ended");
    }

    /// The idle sweep's stored mark is what tells an idle freeze from a limit freeze across
    /// a restart, so a restored automatic freeze must get its `idle_frozen` marker back at
    /// once, before the first sweep tick.
    #[test]
    fn an_idle_frozen_chat_gets_its_marker_back_on_restore() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");
        for id in ["idle", "limit"] {
            registry.upsert_interactive(id, &cwd, "p", "2026-11-18T00:00:00Z");
            registry.set_frozen(id, true);
            registry.set_auto_frozen(id, true);
        }
        assert!(crate::daemon::subchats::idle_freeze::mark("idle"));
        save_snapshot(&registry, &path);

        let restored = Registry::new();
        populate_registry(&restored, load_snapshot(&path));
        assert_eq!(restored.get("idle").unwrap().idle_frozen, Some(true));
        assert_eq!(restored.get("limit").unwrap().idle_frozen, None, "a limit freeze has no stored mark");
    }

    /// The guard must not block the legitimate case: closing the single
    /// remaining chat really does mean the snapshot should go to empty.
    #[test]
    fn save_allows_wiping_down_from_a_single_entry() {
        let registry = Registry::new();
        let tmp = TempDir::new().unwrap();
        let cwd = tmp.path().to_path_buf();
        let path = tmp.path().join("snap.json");

        registry.upsert_interactive("only", &cwd, "p", "2026-07-10T00:00:00Z");
        save_snapshot(&registry, &path);
        assert_eq!(load_snapshot(&path).len(), 1);

        registry.mark_ended("only", crate::types::EndReason::Manual, "2026-07-10T01:00:00Z");
        save_snapshot(&registry, &path);

        assert_eq!(load_snapshot(&path).len(), 0, "closing the last chat must still persist as empty");
    }
}
