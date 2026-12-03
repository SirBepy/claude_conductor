//! What Joe can do to a queued sub from its menu on the dashboard: start it now,
//! or drop it. "Queued" means the daemon holds the sub without a child (`held`):
//! it waits for the sub named in `after`, for the writer slot, or for its worktree.
//! A sub that already started is not queued, so both actions refuse it.

use super::{held, lost_hold, writers};
use crate::daemon::state::DaemonState;
use std::sync::Arc;

/// The name Joe sees for `sub_id`, for the messages below.
fn name_of(state: &DaemonState, sub_id: &str) -> String {
    state.registry.get(sub_id).map(|i| super::tool::label(&i)).unwrap_or_else(|| sub_id.chars().take(8).collect())
}

/// Checks that `sub_id` is a live sub the daemon is holding without a child.
fn check_queued(state: &DaemonState, sub_id: &str) -> Result<(), String> {
    let inst = state.registry.get(sub_id).ok_or_else(|| format!("unknown session: {sub_id}"))?;
    if !super::is_sub(&inst) {
        return Err(format!("{} is not a sub.", name_of(state, sub_id)));
    }
    if inst.ended_at.is_some() || inst.end_reason.is_some() {
        return Err(format!("{} has already ended.", name_of(state, sub_id)));
    }
    let has = |id: &str| crate::context_status::resolve_transcript(&state.registry, id).is_some();
    if !lost_hold::never_started(state, &inst, &has) {
        return Err(format!(
            "{} has started, so it is not queued: only a sub that never ran can be dropped or started now. Ask Joe to end it from its card or the chat menu.",
            name_of(state, sub_id)
        ));
    }
    Ok(())
}

/// The record of the sub `sub_id` when it runs on a paired machine (it has no row here),
/// checked as `check_queued` checks a local one: only a sub registered on its host and
/// still waiting can be started or dropped from the menu.
fn queued_remote(state: &DaemonState, sub_id: &str) -> Option<Result<super::remote::records::RemoteSub, String>> {
    use super::remote::records::{self, RemoteState};
    if state.registry.get(sub_id).is_some() {
        return None;
    }
    let rec = records::get(sub_id)?;
    let name = super::remote::actions::name_of(&rec);
    Some(match rec.state {
        RemoteState::Held => Ok(rec),
        RemoteState::Ended => Err(format!("{name} has already ended.")),
        RemoteState::Running | RemoteState::Finished => Err(format!(
            "{name} has started, so it is not queued: only a sub that never ran can be dropped or started now. Ask Joe to end it from its card or the chat menu."
        )),
    })
}

/// [`drop_now`] for a menu that may name a sub on a paired machine: its host decides
/// whether it ever ran, so this is a call and the host's refusal is the answer.
pub async fn drop_any(state: &Arc<DaemonState>, sub_id: &str) -> Result<String, String> {
    match queued_remote(state, sub_id) {
        Some(rec) => super::remote::actions::drop_never_started(state, &rec?).await,
        None => drop_now(state, sub_id),
    }
}

/// Ends a sub that never started, for a job nobody wants any more. It ran nothing, so
/// nothing is lost, and it stops counting toward the cap. Returns its name. This is
/// `subchat drop`, shared with Joe's menu.
pub fn drop_now(state: &Arc<DaemonState>, sub_id: &str) -> Result<String, String> {
    check_queued(state, sub_id)?;
    let name = name_of(state, sub_id);
    held::drop_held(state, sub_id);
    Ok(name)
}

/// Starts a held sub's child at once, in its own worktree when it has one, without
/// waiting for the sub it was told to follow or for its turn in the writer queue.
/// A writer on the shared checkout that starts ahead of the slot is not unsafe: its
/// first edit is refused and queues it, as for any sub that lost the slot. A failed
/// start changes nothing (it stays held, in line and parked as it was) and says why.
pub async fn start_now(state: &Arc<DaemonState>, sub_id: &str) -> Result<(), String> {
    // A sub on a paired machine: its host starts it, after bringing its tree up to date.
    if let Some(rec) = queued_remote(state, sub_id) {
        let rec = rec?;
        // Ahead of the claim and the unpark: a refused start leaves the sub parked as it was.
        if super::put_away::is_paused_sub(&rec.main_id, &rec.sub_id) {
            return Err(super::put_away::refusal(&rec.main_id));
        }
        let Some(_claim) = super::remote::after::claim(sub_id) else {
            return Err(format!("{} is already starting.", super::remote::actions::name_of(&rec)));
        };
        super::remote::after::set_parked(sub_id, false);
        return super::remote::actions::start(state, &rec).await;
    }
    check_queued(state, sub_id)?;
    // A gate waits for the commits of finished subs to land and for the gate before it,
    // and its work (a push) is not something the write guard can refuse afterwards.
    if super::is_gate(sub_id) {
        return Err(format!("{} is a gate sub: it pushes from the main checkout after the merges in flight, so it starts by itself when they are done.", name_of(state, sub_id)));
    }
    // The claim is taken here and kept until the queue is cleaned up: `launch_held` answers Ok to
    // a caller that lost the claim, which would read here as "started" and release the slot of a
    // launch that may still fail.
    let Some(_claim) = held::claim_launch(sub_id) else {
        return Err(format!("{} is already starting.", name_of(state, sub_id)));
    };
    // "Start now" on a paused sub takes the pause back.
    let paused = super::pause::paused_by_joe(state, sub_id);
    if paused {
        state.registry.set_frozen(sub_id, false);
    }
    let started = held::launch_claimed(state, sub_id).await;
    if started.is_err() {
        if paused {
            state.registry.set_frozen(sub_id, true);
        }
        // A launch that failed after the spawn put the hold back without its place in line.
        if writers::stamp_places_of(state, sub_id) {
            crate::daemon::machines::publish_instances_changed(state);
        }
        return started;
    }
    // Only once it runs: out of the line, or the queue would start it a second time
    // when its turn came. Doing this first would need a way back into the line on
    // failure, and putting it back re-queues every other parked sub with it.
    writers::skip_queue(state, sub_id);
    held::set_parked(sub_id, false);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::held::{Held, LaunchSpec};
    use crate::daemon::subchats::{store_sub_brief, TempDataDir};
    use crate::types::Settings;
    use std::path::Path;

    fn state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    /// A sub held behind `after`, registered and held the way `spawn_chat` leaves it.
    fn queued_sub(st: &DaemonState, tag: &str) -> String {
        let (main, id) = (format!("{tag}-main"), format!("{tag}-sub"));
        st.registry.upsert_interactive(&main, Path::new("."), "proj", "2026-11-12T00:00:00Z");
        st.registry.upsert_interactive(&id, Path::new("."), "proj", "2026-11-12T00:00:00Z");
        st.registry.set_subchat_of(&id, Some(main.clone()));
        st.registry.set_name(&id, tag.to_string());
        store_sub_brief(&id, &main);
        held::hold(
            st,
            Held {
                sub_id: id.clone(),
                reason: "waiting for header".into(),
                after: Some(format!("{tag}-target")),
                after_name: "header".into(),
                cleared: Vec::new(),
                launch: LaunchSpec { cwd: Path::new(".").to_path_buf(), first_message: "go".into(), ..LaunchSpec::default() },
            },
        )
        .unwrap();
        id
    }

    #[tokio::test]
    async fn dropping_a_queued_sub_ends_it_without_running_it_and_refuses_one_that_ran() {
        let _data = TempDataDir::new();
        let st = state();
        let id = queued_sub(&st, "qd-drop");
        assert_eq!(drop_now(&st, &id).unwrap(), "qd-drop");
        assert!(st.registry.get(&id).unwrap().ended_at.is_some());
        assert!(!held::is_held(&id), "its recipe is forgotten, so it can never start later");
        assert!(drop_now(&st, &id).unwrap_err().contains("already ended"));

        let ran = format!("qd-drop-ran-sub");
        st.registry.upsert_interactive(&ran, Path::new("."), "proj", "2026-11-12T00:00:00Z");
        st.registry.set_subchat_of(&ran, Some("qd-drop-main".into()));
        st.registry.set_busy(&ran, true);
        assert!(drop_now(&st, &ran).unwrap_err().contains("has started"));
        assert!(st.registry.get(&ran).unwrap().ended_at.is_none());
    }

    #[tokio::test]
    async fn start_now_refuses_a_gate_and_a_sub_whose_launch_is_already_in_flight() {
        let _data = TempDataDir::new();
        let st = state();
        let gate = queued_sub(&st, "qd-gate");
        let mut brief = crate::sessions::chat_config::get(&gate).unwrap().subchat.unwrap();
        brief.gate = true;
        crate::sessions::chat_config::set_subchat(&gate, Some(brief));
        assert!(start_now(&st, &gate).await.unwrap_err().contains("gate sub"));
        assert!(held::is_held(&gate), "a refused start leaves it queued");

        let busy = queued_sub(&st, "qd-busy");
        let _claim = held::claim_launch(&busy).expect("nobody is launching it yet");
        assert!(start_now(&st, &busy).await.unwrap_err().contains("already starting"));
        assert!(held::is_held(&busy));
    }

    #[tokio::test]
    async fn starting_a_queued_sub_refuses_one_that_is_not_held_or_not_a_sub_and_leaves_a_held_one_held_when_the_launch_fails() {
        let _data = TempDataDir::new();
        let st = state();
        st.registry.upsert_interactive("qd-plain", Path::new("."), "proj", "2026-11-12T00:00:00Z");
        assert!(start_now(&st, "qd-plain").await.unwrap_err().contains("not a sub"));
        assert!(start_now(&st, "qd-ghost").await.unwrap_err().contains("unknown session"));

        // The launch has no `claude` to run in a unit test, so it fails; the sub
        // must still be held (and parked is cleared) rather than lost.
        let id = queued_sub(&st, "qd-start");
        held::set_parked(&id, true);
        assert!(start_now(&st, &id).await.is_err());
        assert!(held::is_held(&id), "a failed start keeps the sub queued so subchat retry still works");
        assert!(st.registry.get(&id).unwrap().ended_at.is_none());
    }
}
