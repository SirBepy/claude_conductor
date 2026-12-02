//! Auto-continue for chats a daemon restart cut off mid-turn.
//!
//! An app update (or a crash) kills the daemon and every `claude` child with
//! it, and nothing runs at exit (see shutdown_guard.rs's note on the detached
//! daemon). What survives is `chat-state.json`, written at every turn start and
//! end, plus the snapshot's last reported status. A chat whose last write there
//! was "busy", or whose last status was "working" (background subagents), was
//! still going when the daemon died; restored as-is it would read Done. Each
//! gets a silent "continue", the same resend `unfreeze_session` uses.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use crate::daemon::state::DaemonState;
use crate::sessions::chat_state::ChatState;
use crate::sessions::persistence::PersistedInteractive;

/// Older than this, a cut-off turn is someone else's forgotten work, not
/// something to restart unannounced.
const MAX_INTERRUPT_AGE_MS: i64 = 24 * 60 * 60 * 1000;

/// Gap between resends, so a restart that cut off several chats doesn't spawn
/// every `claude` process in the same instant.
const STAGGER: std::time::Duration = std::time::Duration::from_millis(500);

/// Session ids from `snapshot` that were mid-turn when the daemon last died.
/// Frozen chats are skipped: unfreeze owns their resume (`frozen_needs_continue`),
/// and an auto-frozen one already has a rate-limit resume queued.
pub fn interrupted_sessions(
    snapshot: &[PersistedInteractive],
    chat_state: impl Fn(&str) -> Option<ChatState>,
    now_ms: i64,
) -> Vec<String> {
    snapshot
        .iter()
        .filter(|s| !s.frozen && !s.auto_frozen)
        .filter(|s| {
            let Some(cs) = chat_state(&s.session_id) else { return false };
            if now_ms - cs.last_reconciled_ms > MAX_INTERRUPT_AGE_MS {
                return false;
            }
            cs.busy || s.awaiting.as_deref() == Some("working")
        })
        .map(|s| s.session_id.clone())
        .collect()
}

/// Chats waiting for their turn in [`spawn_resumes`]' staggered queue, and the
/// ones whose "continue" did not go through. The subchats dead sweep reads both:
/// a sub about to be resumed has no child yet and must not be carded as dead,
/// and a sub whose resume failed is a cut-off turn nothing else will surface.
#[derive(Default)]
struct Pending {
    queued: HashSet<String>,
    failed: HashSet<String>,
}

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

fn with_pending<R>(f: impl FnOnce(&mut Pending) -> R) -> R {
    let mut guard = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(Pending::default))
}

/// Whether this chat is still waiting for its auto-continue.
pub fn is_queued(session_id: &str) -> bool {
    with_pending(|p| p.queued.contains(session_id))
}

/// Whether this chat was cut off mid-turn by the last daemon exit and its
/// auto-continue failed, so its turn is still open with no process.
pub fn resume_failed(session_id: &str) -> bool {
    with_pending(|p| p.failed.contains(session_id))
}

/// A live process was seen for the chat: whatever its resume did, it is running.
pub fn forget(session_id: &str) {
    with_pending(|p| {
        p.queued.remove(session_id);
        p.failed.remove(session_id);
    });
}

pub(crate) fn queue(session_ids: &[String]) {
    with_pending(|p| p.queued.extend(session_ids.iter().cloned()));
}

pub(crate) fn settle(session_id: &str, resumed: bool) {
    with_pending(|p| {
        p.queued.remove(session_id);
        if !resumed {
            p.failed.insert(session_id.to_string());
        }
    });
}

/// `session_ids` without the chats of a put-away family.
fn not_put_away(state: &DaemonState, session_ids: Vec<String>) -> Vec<String> {
    session_ids
        .into_iter()
        .filter(|id| {
            let held = crate::daemon::subchats::put_away::is_gated(state, id);
            if held {
                log::info!("resume_interrupted: not auto-continuing {id}, its family is put away");
            }
            !held
        })
        .collect()
}

/// `session_ids` without finished subs. One cut off mid-turn was answering a sibling's
/// question, and the call waiting for that answer died with the last daemon.
fn not_finished_sub(state: &DaemonState, session_ids: Vec<String>) -> Vec<String> {
    session_ids
        .into_iter()
        .filter(|id| {
            let done = state.registry.get(id).is_some_and(|i| crate::daemon::subchats::is_sub(&i) && i.subchat_finished);
            if done {
                // No turn is coming to clear the flag a later boot reads.
                crate::sessions::chat_state::set_busy(id, false);
            }
            !done
        })
        .collect()
}

/// Resends "continue" to each of `session_ids`, respawning its `claude`
/// process. The pump flips the chat back to busy on the turn's first event.
pub fn spawn_resumes(state: Arc<DaemonState>, session_ids: Vec<String>) {
    // A put-away family is never auto-continued, whatever the cut-off turn was: a reopen
    // (the "Continue the plan?" answer) resumes it. Filtered before `queue`, so the dead
    // sweep does not read a skipped chat as one about to be resumed.
    let session_ids = not_finished_sub(&state, not_put_away(&state, session_ids));
    if session_ids.is_empty() {
        return;
    }
    // Test daemons (wdio, daemon_client tests) must never spend a real turn.
    if std::env::var_os("CC_DAEMON_NO_AUTOSTART").is_some() {
        log::info!(
            "CC_DAEMON_NO_AUTOSTART set: not auto-continuing {} interrupted chat(s)",
            session_ids.len()
        );
        return;
    }
    // Before the task starts, so the dead sweep never sees one of them unqueued.
    queue(&session_ids);
    tokio::spawn(async move {
        for sid in session_ids {
            log::info!("resume_interrupted: auto-continuing {sid}, cut off mid-turn by the last daemon exit");
            let sent = crate::daemon::lifecycle::send_message_with_respawn(&state, &sid, "continue", false).await;
            if let Err(e) = &sent {
                log::warn!("resume_interrupted: auto-continue failed for {sid}: {e}");
                // No process ran, so no exit handler clears the persisted flag;
                // left set, every later boot would retry it and card it again.
                crate::sessions::chat_state::set_busy(&sid, false);
            }
            settle(&sid, sent.is_ok());
            if sent.is_err() {
                // No turn is coming for a move that waited for this one to end.
                crate::daemon::subchats::adopt::complete_pending(&state, &sid);
            }
            tokio::time::sleep(STAGGER).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;

    const NOW: i64 = 1_800_000_000_000;

    fn entry(id: &str, awaiting: Option<&str>) -> PersistedInteractive {
        let mut e: PersistedInteractive = serde_json::from_value(serde_json::json!({
            "session_id": id,
            "cwd": PathBuf::from("."),
            "project_id": "p",
            "name": null,
            "model": "opus",
            "effort": "high",
            "started_at": "2026-10-05T00:00:00Z",
        }))
        .unwrap();
        e.awaiting = awaiting.map(str::to_string);
        e
    }

    fn states(rows: &[(&str, bool, i64)]) -> HashMap<String, ChatState> {
        rows.iter()
            .map(|(id, busy, at)| (id.to_string(), ChatState { busy: *busy, last_reconciled_ms: *at }))
            .collect()
    }

    fn pick(snapshot: &[PersistedInteractive], cs: &HashMap<String, ChatState>) -> Vec<String> {
        interrupted_sessions(snapshot, |id| cs.get(id).copied(), NOW)
    }

    #[test]
    fn a_chat_killed_mid_turn_is_resumed_and_an_idle_one_is_not() {
        let snapshot = [entry("mid-turn", Some("done")), entry("idle", Some("done"))];
        let cs = states(&[("mid-turn", true, NOW - 60_000), ("idle", false, NOW - 60_000)]);
        assert_eq!(pick(&snapshot, &cs), vec!["mid-turn"]);
    }

    #[test]
    fn a_chat_waiting_on_its_background_subagents_is_resumed() {
        let snapshot = [entry("bg", Some("working"))];
        let cs = states(&[("bg", false, NOW - 60_000)]);
        assert_eq!(pick(&snapshot, &cs), vec!["bg"]);
    }

    #[test]
    fn a_turn_cut_off_more_than_a_day_ago_is_left_alone() {
        let snapshot = [entry("old", None), entry("old-bg", Some("working"))];
        let stale = NOW - MAX_INTERRUPT_AGE_MS - 1;
        let cs = states(&[("old", true, stale), ("old-bg", false, stale)]);
        assert!(pick(&snapshot, &cs).is_empty());
    }

    /// pc-1806 step 2: a restart that cut a put-away family off mid-turn does not continue
    /// it, and the skipped chat is never queued (the dead sweep reads a queued chat as
    /// "about to be resumed").
    #[tokio::test]
    async fn a_put_away_family_is_not_auto_continued_after_a_restart() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = crate::daemon::state::DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        for id in ["ri-main", "ri-sub"] {
            state.registry.upsert_interactive(id, std::path::Path::new("."), "p", "2026-11-21T00:00:00Z");
        }
        state.registry.set_subchat_of("ri-sub", Some("ri-main".into()));
        state.registry.upsert_interactive("ri-open", std::path::Path::new("."), "p", "2026-11-21T00:00:00Z");
        crate::daemon::subchats::put_away::put_away(&state, "ri-main", Vec::new(), "2026-11-21T01:00:00Z").unwrap();

        let kept = not_put_away(&state, vec!["ri-main".into(), "ri-sub".into(), "ri-open".into()]);
        assert_eq!(kept, vec!["ri-open".to_string()]);

        spawn_resumes(state.clone(), vec!["ri-main".into(), "ri-sub".into()]);
        assert!(!is_queued("ri-main") && !is_queued("ri-sub"), "nothing was queued for a continue");
        assert!(!resume_failed("ri-main") && !resume_failed("ri-sub"));
    }

    /// A finished sub cut off by a restart was only answering a sibling: "continue"
    /// would restart its finished job.
    #[test]
    fn a_finished_sub_cut_off_mid_turn_is_not_continued() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = crate::daemon::state::DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        for id in ["rf-main", "rf-done", "rf-run"] {
            state.registry.upsert_interactive(id, std::path::Path::new("."), "p", "2026-12-02T00:00:00Z");
        }
        state.registry.set_subchat_of("rf-done", Some("rf-main".into()));
        state.registry.set_subchat_of("rf-run", Some("rf-main".into()));
        state.registry.set_subchat_finished("rf-done", true);
        let kept = not_finished_sub(&state, vec!["rf-main".into(), "rf-done".into(), "rf-run".into()]);
        assert_eq!(kept, vec!["rf-main".to_string(), "rf-run".to_string()]);
        // Through the real door: nothing is queued for it.
        spawn_resumes(state, vec!["rf-done".into()]);
        assert!(!is_queued("rf-done") && !resume_failed("rf-done"));
    }

    #[test]
    fn frozen_chats_and_chats_with_no_turn_record_are_skipped() {
        let mut frozen = entry("frozen", None);
        frozen.frozen = true;
        let mut auto_frozen = entry("auto-frozen", None);
        auto_frozen.auto_frozen = true;
        let snapshot = [frozen, auto_frozen, entry("never-ran", Some("working"))];
        let cs = states(&[("frozen", true, NOW), ("auto-frozen", true, NOW)]);
        assert!(pick(&snapshot, &cs).is_empty());
    }
}
