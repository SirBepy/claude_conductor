//! Why a sub that went quiet or stopped without finishing is not in trouble.
//! One answer for the Stop hook, the stuck sweep, the dead-process sweep, the
//! exit handler and the busy-sub checks, so they cannot drift apart.
//!
//! Three things pause a sub without the sub's say-so, and only one of them
//! sets `Instance::frozen`:
//! - a freeze: Joe's, or the auto-freeze a rate-limit rejection sets;
//! - the account being rate limited, which holds every sub on it, including one
//!   the rejection has not reached yet (`rate_limited_resets_at`);
//! - a gaming-mode park, which sends a message and freezes nothing.

use crate::daemon::state::DaemonState;
use crate::types::Instance;

/// The account is blocked until a time still ahead of `now_ts` (unix seconds).
pub fn is_rate_limited(inst: &Instance, now_ts: i64) -> bool {
    inst.rate_limited_resets_at.is_some_and(|resets_at| resets_at > now_ts)
}

/// Whether `inst` is paused by something other than its own work.
pub fn is_paused(inst: &Instance, now_ts: i64) -> bool {
    inst.frozen || is_rate_limited(inst, now_ts) || crate::daemon::gaming_mode::is_parked(&inst.session_id)
}

/// Joe paused this chat himself. The app's own freezes (a usage limit, a long idle) carry
/// `auto_frozen` and lift by themselves; this one lifts only when he says so, or when a
/// message wakes a chat that already runs.
pub fn paused_by_joe(state: &DaemonState, session_id: &str) -> bool {
    state.registry.get(session_id).is_some_and(|i| i.frozen && !i.auto_frozen)
}

/// Nothing may start or wake `session_id` by itself now: its family is put away, or Joe
/// paused it. A queued sub held back this way keeps its hold, and nothing has failed.
pub(crate) fn held_back(state: &DaemonState, session_id: &str) -> bool {
    super::put_away::is_gated(state, session_id) || paused_by_joe(state, session_id)
}

const REFUSAL_PREFIX: &str = "paused by Joe:";

/// What a start of a chat Joe paused is refused with.
pub(crate) fn refusal(session_id: &str) -> String {
    format!("{REFUSAL_PREFIX} {session_id} starts nothing until he resumes it")
}

pub(crate) fn is_refusal(err: &str) -> bool {
    err.starts_with(REFUSAL_PREFIX)
}

/// Copies gaming mode's park onto every row (`SessionProgress::parked`), reading its
/// file once. A park freezes nothing, so no row flag says it. Returns whether any row
/// changed, so the caller publishes only then. Run where gaming mode flips, at boot
/// and on the sweep tick, which also catches a park a crash left half-applied.
pub fn sync_parked(state: &crate::daemon::state::DaemonState) -> bool {
    let file = crate::daemon::gaming_mode::load_file();
    let parked = |id: &str| file.on && file.paused_sessions.iter().any(|s| s.session_id == id);
    let mut changed = false;
    for inst in state.registry.list() {
        changed |= state.registry.set_parked(&inst.session_id, parked(&inst.session_id));
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub() -> Instance {
        let reg = crate::sessions::registry::Registry::new();
        reg.upsert_interactive("pause-sub", std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        reg.get("pause-sub").unwrap()
    }

    #[test]
    fn a_future_reset_pauses_a_sub_and_a_past_one_does_not() {
        let mut i = sub();
        assert!(!is_paused(&i, 1_000));
        i.rate_limited_resets_at = Some(2_000);
        assert!(is_paused(&i, 1_000), "blocked until 2000");
        assert!(!is_paused(&i, 2_000), "the window is over at the reset");
        assert!(!is_paused(&i, 3_000));
    }

    #[test]
    fn a_gaming_mode_park_shows_on_the_row_and_clears_when_gaming_mode_ends() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = crate::daemon::state::DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        for id in ["parked-sub", "free-sub"] {
            st.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-12T00:00:00Z");
        }

        assert!(!sync_parked(&st), "gaming mode is off, so nothing changes");
        crate::daemon::gaming_mode::set_file_for_test(&["parked-sub"]);
        assert!(sync_parked(&st));
        assert!(st.registry.get("parked-sub").unwrap().progress.is_parked());
        assert!(!st.registry.get("free-sub").unwrap().progress.is_parked(), "only the sessions it parked");
        assert!(!sync_parked(&st), "a second pass finds nothing new, so nothing is published");

        crate::daemon::gaming_mode::set_file_for_test(&[]);
        assert!(sync_parked(&st));
        assert!(!st.registry.get("parked-sub").unwrap().progress.is_parked());
    }

    #[test]
    fn a_freeze_pauses_a_sub() {
        let mut i = sub();
        i.frozen = true;
        assert!(is_paused(&i, 0));
    }

    // ── a sub Joe paused while it waited ───────────────────────────────────

    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::held::{self, Held, LaunchSpec};
    use crate::daemon::subchats::{git::test_repo, queue_watch, queued, store_sub_brief, tool, writers, TempDataDir};
    use crate::types::Settings;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    fn state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    /// A sub of `<tag>-main` in `cwd`; `writes` is stored on its brief.
    fn child(st: &DaemonState, tag: &str, cwd: &Path, writes: bool) -> String {
        let (main, id) = (format!("{tag}-main"), format!("{tag}-sub"));
        st.registry.upsert_interactive(&main, cwd, "proj", "2026-12-03T00:00:00Z");
        st.registry.upsert_interactive(&id, cwd, "proj", "2026-12-03T00:00:00Z");
        st.registry.set_subchat_of(&id, Some(main.clone()));
        st.registry.set_name(&id, tag.to_string());
        store_sub_brief(&id, &main);
        let mut brief = crate::sessions::chat_config::get(&id).unwrap().subchat.unwrap();
        brief.writes = writes;
        crate::sessions::chat_config::set_subchat(&id, Some(brief));
        id
    }

    fn hold(st: &DaemonState, id: &str, cwd: &Path, after: Option<&str>) {
        let launch = LaunchSpec { cwd: cwd.to_path_buf(), account_id: Some("acct".into()), first_message: "go".into(), ..LaunchSpec::default() };
        let entry = Held { sub_id: id.into(), reason: "waiting".into(), after: after.map(str::to_string), after_name: "header".into(), cleared: Vec::new(), launch };
        held::hold(st, entry).unwrap();
    }

    #[tokio::test]
    async fn a_queued_sub_joe_paused_starts_nothing_until_it_is_no_longer_his_pause() {
        let _data = TempDataDir::new();
        let st = state();
        let cwd = Path::new(".");
        let target = child(&st, "pj-target", cwd, false);
        let waiting = child(&st, "pj-waits", cwd, false);
        hold(&st, &waiting, cwd, Some(&target));
        st.registry.set_subchat_finished(&target, true);
        st.registry.set_frozen(&waiting, true);

        let started: Arc<Mutex<Vec<String>>> = Arc::default();
        let launcher = |seen: Arc<Mutex<Vec<String>>>| {
            move |st: Arc<DaemonState>, id: String| {
                seen.lock().unwrap().push(id.clone());
                held::release(&st, &id);
                std::future::ready(Ok::<(), String>(()))
            }
        };
        held::release_ready(&st, launcher(started.clone())).await;
        assert!(started.lock().unwrap().is_empty(), "what it waited for finished, but Joe paused it");
        let err = held::launch_held(&st, &waiting).await.unwrap_err();
        assert!(held::is_held_back_refusal(&err) && !held::is_put_away_refusal(&err), "{err}");
        assert!(held::is_held(&waiting) && !held::parked(&waiting), "nothing failed: it keeps its hold");
        assert!(tool::progress(&st.registry.get(&waiting).unwrap()).contains("Joe paused it"), "the main chat reads why");

        // The app's own freeze is no pause of Joe's.
        st.registry.set_auto_frozen(&waiting, true);
        held::release_ready(&st, launcher(started.clone())).await;
        assert_eq!(*started.lock().unwrap(), [waiting]);
    }

    #[tokio::test]
    async fn a_paused_writer_is_passed_over_and_takes_the_free_slot_when_resumed() {
        let _data = TempDataDir::new();
        let (_repo, root) = test_repo::init();
        let st = state();
        let first = child(&st, "pw-first", &root, true);
        let second = child(&st, "pw-second", &root, true);
        hold(&st, &first, &root, None);
        hold(&st, &second, &root, None);
        st.registry.set_frozen(&first, true);

        writers::requeue_held(&st);
        assert_eq!(writers::holder_of(&root).as_deref(), Some(second.as_str()), "the paused one holds nobody up");
        assert_eq!(writers::queue_of(&root), [first.clone()], "and keeps its place");

        // With the slot free, a paused writer first in line is no stall.
        writers::skip_queue(&st, &second);
        held::release(&st, &second);
        let row = st.registry.get(&first).unwrap();
        assert_eq!(queue_watch::stall_of(&st, &row, &held::all(), &|_| false), None);

        // Resume: the slot is its own at once, not at the next tick.
        crate::daemon::lifecycle::unfreeze_and_continue(&st, &first).await;
        assert_eq!(writers::holder_of(&root).as_deref(), Some(first.as_str()));
        writers::forget_project_for_test(&root);
    }

    #[tokio::test]
    async fn a_free_slot_never_lifts_the_pause_of_a_running_sub() {
        let _data = TempDataDir::new();
        let (_repo, root) = test_repo::init();
        let st = state();
        let waiting = child(&st, "pw-wake", &root, true);
        writers::queue_behind_for_test(&root, "pw-wake-holder", &waiting);
        st.registry.set_frozen(&waiting, true);

        writers::run_start(&st, writers::Start::Wake { sub_id: waiting.clone() }).await;

        let row = st.registry.get(&waiting).unwrap();
        assert!(row.frozen, "still paused");
        assert!(row.frozen_needs_continue, "Resume tells it to carry on");
        assert!(!writers::in_line(&waiting), "it takes the slot again at its next write");
        writers::forget_project_for_test(&root);
    }

    #[tokio::test]
    async fn a_start_that_fails_on_a_pause_made_mid_launch_is_no_failed_start() {
        let _data = TempDataDir::new();
        let st = state();
        let id = child(&st, "pj-mid", Path::new("."), false);
        let failed = || Err::<(), String>("session pj-mid-sub is frozen".into());

        assert_eq!(held::paused_mid_launch(&st, &id, failed()), failed(), "not paused: a real failure");
        st.registry.set_frozen(&id, true);
        let err = held::paused_mid_launch(&st, &id, failed()).unwrap_err();
        assert!(held::is_held_back_refusal(&err), "{err}");
        let ended = Err::<(), String>(held::ENDED_BEFORE_START.into());
        assert_eq!(held::paused_mid_launch(&st, &id, ended.clone()), ended);
    }

    #[tokio::test]
    async fn resuming_one_sub_leaves_a_writer_parked_on_a_failed_start_alone() {
        let _data = TempDataDir::new();
        let (_repo, root) = test_repo::init();
        let st = state();
        let failed = child(&st, "pw-failed", &root, true);
        let paused = child(&st, "pw-paused", &root, true);
        hold(&st, &failed, &root, None);
        hold(&st, &paused, &root, None);
        held::set_parked(&failed, true);
        st.registry.set_frozen(&paused, true);

        crate::daemon::lifecycle::unfreeze_and_continue(&st, &paused).await;

        assert_eq!(writers::holder_of(&root).as_deref(), Some(paused.as_str()));
        assert!(!writers::in_line(&failed), "only a retry starts it again");
        held::set_parked(&failed, false);
        writers::forget_project_for_test(&root);
    }

    #[tokio::test]
    async fn start_it_anyway_on_a_paused_sub_lifts_the_pause_for_the_launch() {
        let _data = TempDataDir::new();
        let st = state();
        let waiting = child(&st, "pj-anyway", Path::new("."), false);
        hold(&st, &waiting, Path::new("."), Some("pj-anyway-target"));
        st.registry.set_frozen(&waiting, true);

        let frozen_at_launch: Arc<Mutex<Vec<bool>>> = Arc::default();
        let seen = frozen_at_launch.clone();
        let launch = move |st: Arc<DaemonState>, id: String| {
            seen.lock().unwrap().push(st.registry.get(&id).unwrap().frozen);
            std::future::ready(Err::<(), String>("no account".into()))
        };
        let answer = crate::daemon::subchats::cards::CardAnswer::Picked(held::START_ANYWAY.into());
        held::apply_answer(&st, &waiting, answer, &launch).await;

        assert_eq!(*frozen_at_launch.lock().unwrap(), [false]);
        assert!(st.registry.get(&waiting).unwrap().frozen, "a failed start leaves it paused");
        held::set_parked(&waiting, false);
    }

    #[tokio::test]
    async fn start_now_lifts_the_pause_for_the_launch_and_puts_it_back_when_that_fails() {
        let _data = TempDataDir::new();
        let st = state();
        let cwd = Path::new(".");
        let waiting = child(&st, "pj-now", cwd, false);
        hold(&st, &waiting, cwd, Some("pj-now-target"));
        st.registry.set_frozen(&waiting, true);

        // The launch has no account in a unit test, so it fails after the pause was lifted.
        let err = queued::start_now(&st, &waiting).await.unwrap_err();

        assert!(!held::is_held_back_refusal(&err), "the pause did not refuse Joe's own start: {err}");
        assert!(held::is_held(&waiting));
        assert!(st.registry.get(&waiting).unwrap().frozen, "a failed start leaves it paused");
    }
}
