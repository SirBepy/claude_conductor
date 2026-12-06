//! Registration and mutation methods split out of `registry.rs` (todo 801):
//! `register`, `record_interactive_session`, `upsert_interactive`,
//! `externalize_session`, `mark_ended`, `set_pid`,
//! `set_name`, `prune_ended_keeping_newest`.

use super::kinds::InstanceKind;
use super::registry::{RegisterInput, Registry};
use crate::settings;
use crate::types::{EndReason, Instance, Settings};
use std::sync::Mutex;

impl Registry {
    /// Inserts or updates an instance. Returns `(project_id, created_new)`.
    /// `project_id` is resolved via `settings::upsert_project_for_cwd`.
    /// If the session is already registered, the existing project id is
    /// kept and `created_new` is `false`.
    pub fn register(
        &self,
        input: RegisterInput,
        settings: &Mutex<Settings>,
        now: &str,
    ) -> (String, bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(existing) = guard.get(&input.session_id) {
            return (existing.project_id.clone(), false);
        }
        let (project_id, _) = {
            let mut s = settings.lock().unwrap();
            settings::upsert_project_for_cwd(&mut s, &input.cwd, now)
        };
        let instance = Instance {
            session_id: input.session_id.clone(),
            pid: input.pid,
            cwd: input.cwd,
            project_id: project_id.clone(),
            kind: input.kind,
            is_remote: input.is_remote,
            started_at: input.started_at,
            transcript_path: input.transcript_path,
            name: None,
            ended_at: None,
            end_reason: None,
            busy: false,
            model: String::new(),
            effort: String::new(),
            awaiting: None,
            last_notified_awaiting: None,
            autopilot: false,
            jarvis: false,
            worker_of: None,
            subchat_of: None,
            subchat_finished: false,
            subchat_moving: false,
            turning_main: None,
            pinned_to_sidebar: false,
            hidden_at: None,
            closing: false,
            turn_gen: 0,
            last_event_at: None,
            channel_epoch: 0,
            account_id: None,
            rate_limited_resets_at: None,
            rate_limited_type: None,
            rate_limit_refused: None,
            idle_frozen: None,
            frozen: false,
            frozen_needs_continue: false,
            auto_frozen: false,
            held_count: 0,
            progress: Default::default(),
            local_task_running: false,
            successor_of: None,
            machine: None,
        };
        guard.insert(input.session_id, instance);
        (project_id, true)
    }

    /// Path C helper: insert (or upgrade) an Interactive session entry.
    /// Unknown `session_id` inserts fresh (pid=0, Path C has no persistent
    /// process between turns). Existing `session_id` (e.g. takeover from
    /// Manual) mutates in place: kind/busy/ended_at/end_reason reset, project_id and pid preserved.
    pub fn record_interactive_session(
        &self,
        session_id: &str,
        cwd: &std::path::Path,
        settings: &Mutex<Settings>,
        now: &str,
    ) -> String {
        let mut guard = self.inner.lock().unwrap();
        if let Some(existing) = guard.get_mut(session_id) {
            existing.kind = InstanceKind::Interactive;
            existing.busy = false;
            existing.ended_at = None;
            existing.end_reason = None;
            return existing.project_id.clone();
        }
        let (project_id, _) = {
            let mut s = settings.lock().unwrap();
            settings::upsert_project_for_cwd(&mut s, cwd, now)
        };
        let instance = Instance {
            session_id: session_id.to_string(),
            pid: 0,
            cwd: cwd.to_path_buf(),
            project_id: project_id.clone(),
            kind: InstanceKind::Interactive,
            is_remote: false,
            started_at: now.to_string(),
            transcript_path: None,
            name: None,
            ended_at: None,
            end_reason: None,
            busy: false,
            model: String::new(),
            effort: String::new(),
            awaiting: None,
            last_notified_awaiting: None,
            autopilot: false,
            jarvis: false,
            worker_of: None,
            subchat_of: None,
            subchat_finished: false,
            subchat_moving: false,
            turning_main: None,
            pinned_to_sidebar: false,
            hidden_at: None,
            closing: false,
            turn_gen: 0,
            last_event_at: None,
            channel_epoch: 0,
            account_id: None,
            rate_limited_resets_at: None,
            rate_limited_type: None,
            rate_limit_refused: None,
            idle_frozen: None,
            frozen: false,
            frozen_needs_continue: false,
            auto_frozen: false,
            held_count: 0,
            progress: Default::default(),
            local_task_running: false,
            successor_of: None,
            machine: None,
        };
        guard.insert(session_id.to_string(), instance);
        project_id
    }

    /// Like `record_interactive_session` but takes a pre-resolved `project_id`
    /// instead of locking settings to upsert one. Used from the chat IPC layer
    /// where settings has already been read on the calling thread (the
    /// `&Mutex<Settings>` reference can't survive a `spawn_blocking` move).
    pub fn upsert_interactive(
        &self,
        session_id: &str,
        cwd: &std::path::Path,
        project_id: &str,
        now: &str,
    ) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(existing) = guard.get_mut(session_id) {
            existing.kind = InstanceKind::Interactive;
            existing.busy = false;
            existing.ended_at = None;
            existing.end_reason = None;
            return;
        }
        let instance = Instance {
            session_id: session_id.to_string(),
            pid: 0,
            cwd: cwd.to_path_buf(),
            project_id: project_id.to_string(),
            kind: InstanceKind::Interactive,
            is_remote: false,
            started_at: now.to_string(),
            transcript_path: None,
            name: None,
            ended_at: None,
            end_reason: None,
            busy: false,
            model: String::new(),
            effort: String::new(),
            awaiting: None,
            last_notified_awaiting: None,
            autopilot: false,
            jarvis: false,
            worker_of: None,
            subchat_of: None,
            subchat_finished: false,
            subchat_moving: false,
            turning_main: None,
            pinned_to_sidebar: false,
            hidden_at: None,
            closing: false,
            turn_gen: 0,
            last_event_at: None,
            channel_epoch: 0,
            account_id: None,
            rate_limited_resets_at: None,
            rate_limited_type: None,
            rate_limit_refused: None,
            idle_frozen: None,
            frozen: false,
            frozen_needs_continue: false,
            auto_frozen: false,
            held_count: 0,
            progress: Default::default(),
            local_task_running: false,
            successor_of: None,
            machine: None,
        };
        guard.insert(session_id.to_string(), instance);
    }

    /// Convert an Interactive session to External so the terminal owns it after
    /// "Open in Terminal". Sets pid=0 (terminal will update it via `set_pid`
    /// when its SessionStart hook fires). Returns true if the entry was found
    /// and actually changed.
    pub fn externalize_session(&self, session_id: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(inst) = guard.get_mut(session_id) else { return false };
        if inst.kind == InstanceKind::External { return false; }
        inst.kind = InstanceKind::External;
        inst.pid = 0;
        inst.busy = false;
        true
    }

    /// Marks an instance as ended. Idempotent: returns `true` only the
    /// first time (when `end_reason` flips from None to Some).
    pub fn mark_ended(&self, session_id: &str, reason: EndReason, when: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(inst) = guard.get_mut(session_id) else { return false };
        if inst.end_reason.is_some() { return false; }
        inst.end_reason = Some(reason);
        inst.ended_at = Some(when.to_string());
        // An ended row is not "stopped short" and waits for nothing.
        inst.progress.stopped_unfinished = None;
        inst.progress.queue_place = None;
        inst.progress.queue_behind = None;
        inst.progress.waits_on = None;
        drop(guard);
        // Non-interactive kinds never hit `expire_prompts_for_session`'s reset,
        // so a session-end sweep here is the only cleanup they get. Also the
        // only eviction path for every other per-turn side map (`turn_activity`
        // included: since todo 888 `set_turn_activity` inserts `Idle` instead
        // of removing) - without this, six of them leaked forever on an
        // abnormal end that never reached their normal per-turn consumer.
        self.clear_all_turn_state(session_id);
        crate::sessions::repo_channel::forget_session(session_id);
        // Cloned out so the hook runs without the hook lock held: it may read
        // the registry and spawn work.
        let hook = self.ended_hook.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(hook) = hook {
            hook(session_id);
        }
        true
    }

    /// Late-binding pid update, used when the SessionStart hook payload
    /// omitted pid and it was resolved later from `~/.claude/sessions/*.json`.
    /// Returns true if pid actually changed.
    pub fn set_pid(&self, session_id: &str, pid: u32) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        if i.pid == pid { return false; }
        i.pid = pid;
        true
    }

    /// Late-binding name update. Resolved from the transcript's first
    /// user prompt. Returns true if the name actually changed.
    pub fn set_name(&self, session_id: &str, name: String) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        if i.name.as_deref() == Some(name.as_str()) { return false; }
        i.name = Some(name);
        true
    }

    /// Keep the `keep` most recently ended instances, drop the rest. Live
    /// instances are never counted or removed. Bounds the registry by volume
    /// rather than by age, so a chat is only ever evicted once `keep` newer
    /// ones exist - a clock never retires one the dev might still want.
    pub fn prune_ended_keeping_newest(&self, keep: usize) -> usize {
        let mut guard = self.inner.lock().unwrap();
        let mut ended: Vec<(String, String)> = guard
            .iter()
            .filter_map(|(id, i)| i.ended_at.clone().map(|t| (t, id.clone())))
            .collect();
        if ended.len() <= keep {
            return 0;
        }
        // RFC3339 with a `Z` suffix sorts chronologically as a plain string,
        // so a lexicographic sort is already newest-last.
        ended.sort_unstable();
        let drop_count = ended.len() - keep;
        let doomed: std::collections::HashSet<String> =
            ended.into_iter().take(drop_count).map(|(_, id)| id).collect();
        let before = guard.len();
        guard.retain(|id, _| !doomed.contains(id));
        before - guard.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn fresh_settings() -> Mutex<Settings> {
        Mutex::new(Settings::default())
    }

    #[test]
    fn record_interactive_session_inserts_with_pid_zero_and_idle() {
        let registry = Registry::new();
        let settings = fresh_settings();
        let project_id = registry.record_interactive_session(
            "sess-abc",
            Path::new("/tmp/x"),
            &settings,
            "2026-05-08T04:30:00Z",
        );
        assert!(!project_id.is_empty());
        let entry = registry.get("sess-abc").expect("recorded");
        assert!(matches!(entry.kind, InstanceKind::Interactive));
        assert_eq!(entry.busy, false);
        assert_eq!(entry.pid, 0);
        assert_eq!(entry.project_id, project_id);
    }

    #[test]
    fn record_interactive_session_upgrades_existing_external_to_interactive() {
        let registry = Registry::new();
        let settings = fresh_settings();
        // Pre-register as External via `register`.
        let (orig_pid_proj, _) = registry.register(
            RegisterInput {
                session_id: "manual-1".into(),
                cwd: PathBuf::from("/tmp/y"),
                pid: 1234,
                kind: InstanceKind::External,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-05-08T04:00:00Z".into(),
            },
            &settings,
            "2026-05-08T04:00:00Z",
        );
        assert_eq!(registry.get("manual-1").unwrap().kind, InstanceKind::External);

        // Takeover: convert to Interactive.
        let new_pid_proj = registry.record_interactive_session(
            "manual-1",
            Path::new("/tmp/y"),
            &settings,
            "2026-05-08T04:30:00Z",
        );
        let entry = registry.get("manual-1").unwrap();
        assert_eq!(entry.kind, InstanceKind::Interactive);
        assert_eq!(entry.pid, 1234, "pid preserved on takeover");
        assert_eq!(entry.busy, false);
        assert_eq!(entry.project_id, orig_pid_proj, "project_id preserved");
        assert_eq!(new_pid_proj, orig_pid_proj);
    }

    #[test]
    fn record_interactive_session_clears_ended_state_on_takeover() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.register(
            RegisterInput {
                session_id: "ended-1".into(),
                cwd: PathBuf::from("/tmp/z"),
                pid: 99,
                kind: InstanceKind::External,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-05-08T03:00:00Z".into(),
            },
            &settings,
            "2026-05-08T03:00:00Z",
        );
        registry.mark_ended("ended-1", EndReason::Manual, "2026-05-08T03:30:00Z");
        assert!(registry.get("ended-1").unwrap().ended_at.is_some());

        registry.record_interactive_session(
            "ended-1",
            Path::new("/tmp/z"),
            &settings,
            "2026-05-08T04:30:00Z",
        );
        let entry = registry.get("ended-1").unwrap();
        assert_eq!(entry.kind, InstanceKind::Interactive);
        assert!(entry.ended_at.is_none());
        assert!(entry.end_reason.is_none());
    }

    fn register_ended(registry: &Registry, settings: &Mutex<Settings>, id: &str, ended_at: &str) {
        registry.register(
            RegisterInput {
                session_id: id.into(),
                cwd: PathBuf::from("/tmp/prune"),
                pid: 1,
                kind: InstanceKind::External,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-05-08T00:00:00Z".into(),
            },
            settings,
            "2026-05-08T00:00:00Z",
        );
        registry.mark_ended(id, EndReason::Manual, ended_at);
    }

    #[test]
    fn prune_ended_keeping_newest_drops_only_the_oldest_over_the_cap() {
        let registry = Registry::new();
        let settings = fresh_settings();
        register_ended(&registry, &settings, "oldest", "2026-05-08T01:00:00Z");
        register_ended(&registry, &settings, "middle", "2026-05-08T02:00:00Z");
        register_ended(&registry, &settings, "newest", "2026-05-08T03:00:00Z");

        assert_eq!(registry.prune_ended_keeping_newest(2), 1);
        assert!(registry.get("oldest").is_none(), "the oldest ended chat is the one evicted");
        assert!(registry.get("middle").is_some());
        assert!(registry.get("newest").is_some());
    }

    #[test]
    fn prune_ended_keeping_newest_is_a_noop_under_the_cap() {
        let registry = Registry::new();
        let settings = fresh_settings();
        register_ended(&registry, &settings, "a", "2026-05-08T01:00:00Z");
        register_ended(&registry, &settings, "b", "2026-05-08T02:00:00Z");

        // However old they are, volume is what evicts - never elapsed time.
        assert_eq!(registry.prune_ended_keeping_newest(200), 0);
        assert!(registry.get("a").is_some());
        assert!(registry.get("b").is_some());
    }

    #[test]
    fn prune_ended_keeping_newest_never_counts_or_removes_a_live_session() {
        let registry = Registry::new();
        let settings = fresh_settings();
        register_ended(&registry, &settings, "ended-1", "2026-05-08T01:00:00Z");
        register_ended(&registry, &settings, "ended-2", "2026-05-08T02:00:00Z");
        registry.register(
            RegisterInput {
                session_id: "live".into(),
                cwd: PathBuf::from("/tmp/prune"),
                pid: 2,
                kind: InstanceKind::External,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-05-08T00:00:00Z".into(),
            },
            &settings,
            "2026-05-08T00:00:00Z",
        );

        assert_eq!(registry.prune_ended_keeping_newest(1), 1);
        assert!(registry.get("ended-1").is_none());
        assert!(registry.get("ended-2").is_some());
        assert!(registry.get("live").is_some(), "a live session is never evicted");
    }

}
