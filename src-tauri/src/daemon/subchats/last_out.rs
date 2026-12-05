//! The last sub out. A finish that neither asked for `report_back` nor says the job is
//! not done wakes nobody (`wake.rs`), so a main chat whose last sub finished that way
//! would sit idle until Joe types. Once nothing of its family runs, queues or waits, and
//! it is idle itself, the daemon wakes it once for the finishes it has not been told
//! about.
//!
//! A finish counts only while its line back (`back.rs`) is unserved: a main chat that
//! got a turn since has heard of it.
//!
//! The set is in memory on purpose: lines still waiting from days ago must not wake
//! every old main chat at once after a restart.

use super::family::{self, Member};
use crate::daemon::state::DaemonState;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// `(sub id, round)` of each finish that woke nobody, per main chat.
static ARMED: Mutex<Option<HashMap<String, HashSet<(String, u32)>>>> = Mutex::new(None);

fn armed<R>(f: impl FnOnce(&mut HashMap<String, HashSet<(String, u32)>>) -> R) -> R {
    f(ARMED.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new))
}

/// The wake text. A count and fixed words: no byte a sub wrote.
fn notice(finished: usize, plan_open: bool) -> String {
    let s = if finished == 1 { "" } else { "s" };
    let base = format!(
        "Nothing is running and nothing is queued, and {finished} sub{s} finished since your last turn. Read what came back (the subchat tool: action status), queue any work that is left, and send Joe one short line on where things stand."
    );
    if plan_open { format!("{base} {}", super::wake::PLAN_NUDGE) } else { base }
}

/// `sub_id` finished and its finish woke nobody: remember it for `main`, and wake now
/// if it was the last thing moving.
pub(super) fn on_finished(state: &Arc<DaemonState>, main: &str, sub_id: &str) {
    // A main chat on another machine is that machine's to wake.
    if state.registry.get(main).is_none() {
        return;
    }
    // A finish that answers one of Joe's questions is already in front of him.
    if let Some(record) = super::finish::read_record(sub_id).filter(|r| r.question.is_none()) {
        armed(|a| a.entry(main.to_string()).or_default().insert((sub_id.to_string(), record.round)));
    }
    check(state, main);
}

/// Whether the commits of the finished `sub_id` are still on their way: merging now, or
/// held until files in the main checkout are clean, which the 60 second tick lands. A
/// refusal of any other kind has its own wake.
fn still_landing(sub_id: &str) -> bool {
    super::merge_followup::landing_in_flight(sub_id)
        || super::worktree::landing_now(sub_id)
        || super::pending_merges::get(sub_id).is_some_and(|p| p.cause == super::pending_merges::Cause::DirtyFiles)
}

/// Whether `m` still runs, waits to start or waits on someone: its main chat will hear
/// from it, or from whatever watches it.
fn outstanding(state: &DaemonState, m: &Member) -> bool {
    // Being told to resolve the conflict that refused its merge.
    if super::merge_followup::telling(&m.sub_id) {
        return true;
    }
    if m.finished {
        return still_landing(&m.sub_id);
    }
    if m.remote {
        return true;
    }
    super::held::is_held(&m.sub_id)
        || super::waits::waiting_on_sub(&m.sub_id).is_some()
        || state.sessions.contains_key(&m.sub_id)
        || state.registry.get(&m.sub_id).is_some_and(|i| {
            i.busy || i.local_task_running || i.awaiting.as_deref() == Some("question") || super::pause::is_paused(&i, chrono::Utc::now().timestamp())
        })
}

/// Whether `main` sits idle with nothing that would bring it a turn.
fn stranded(state: &DaemonState, main: &str) -> bool {
    let Some(inst) = state.registry.get(main) else { return false };
    super::held::chat_live(state, main)
        && !inst.busy
        && !inst.local_task_running
        && inst.awaiting.as_deref() != Some("question")
        && !super::put_away::is_gated(state, main)
        && !super::pause::is_paused(&inst, chrono::Utc::now().timestamp())
        && !super::closing::is_closing(main)
        && !super::run::has_open_run(main)
        && !state.repo_channel_wakes.lock().unwrap().get(main).is_some_and(|q| q.iter().any(|l| l.code_built))
        && !family::live_subs(state, main).iter().any(|m| outstanding(state, m))
}

/// Forgets the finishes in `seen`, all heard of. Never the whole entry: a finish armed
/// since `seen` was read is still owed its wake.
fn disarm(main: &str, seen: &HashSet<(String, u32)>) {
    armed(|a| {
        let Some(set) = a.get_mut(main) else { return };
        set.retain(|f| !seen.contains(f));
        if set.is_empty() {
            a.remove(main);
        }
    })
}

/// Takes everything armed for `main`, if any of `seen` is still there. The whole entry:
/// of two passes that read it at different moments, only one may wake, and its wake
/// covers what was armed in between.
fn claim(main: &str, seen: &HashSet<(String, u32)>) -> Option<HashSet<(String, u32)>> {
    armed(|a| if a.get(main).is_some_and(|set| !set.is_disjoint(seen)) { a.remove(main) } else { None })
}

/// How many subs `main` has not heard from among `finishes`: subs, not rounds.
fn unheard_subs(main: &str, finishes: &HashSet<(String, u32)>) -> usize {
    let unserved = super::back::unserved(main);
    finishes.iter().filter(|f| unserved.contains(f)).map(|(sub, _)| sub).collect::<HashSet<_>>().len()
}

/// Wakes `main` if it is owed the last-sub wake and nothing stands in the way.
fn check(state: &Arc<DaemonState>, main: &str) -> bool {
    let Some(finishes) = armed(|a| a.get(main).cloned()) else { return false };
    if unheard_subs(main, &finishes) == 0 {
        disarm(main, &finishes);
        return false;
    }
    if !stranded(state, main) {
        return false;
    }
    let Some(taken) = claim(main, &finishes) else { return false };
    let unheard = unheard_subs(main, &taken);
    if unheard == 0 {
        return false;
    }
    log::info!("subchats: {main} is idle with nothing running or queued and {unheard} unheard finish(es), waking it");
    super::wake::wake_main_chat(state, main, notice(unheard, super::wake::plan_is_open(state, main)));
    true
}

/// The periodic pass, for a main chat that was busy, or had something moving, when its
/// last sub finished. Returns the main chats woken.
pub(crate) fn tick(state: &Arc<DaemonState>) -> Vec<String> {
    let mains: Vec<String> = armed(|a| a.keys().cloned().collect());
    mains.into_iter().filter(|m| state.registry.get(m).is_some() && check(state, m)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::{back, held, run, store_sub_brief, wake, TempDataDir};
    use crate::types::Settings;

    fn state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    fn sub_of(st: &DaemonState, main: &str, id: &str) {
        for row in [main, id] {
            if st.registry.get(row).is_none() {
                st.registry.upsert_interactive(row, std::path::Path::new("."), "proj", "2026-12-04T00:00:00Z");
            }
        }
        st.registry.set_subchat_of(id, Some(main.into()));
        st.registry.set_name(id, id.into());
        store_sub_brief(id, main);
    }

    fn finish_record(main: &str, sub: &str, question: Option<&str>) {
        let record = crate::daemon::subchats::finish::FinishRecord {
            sub_id: sub.into(),
            parent_id: Some(main.into()),
            round: 1,
            verdict: "Done".into(),
            text: "did it".into(),
            question: question.map(String::from),
            ..Default::default()
        };
        crate::daemon::subchats::finish::write_record_in(&crate::settings::paths::data_dir().unwrap(), &record).unwrap();
    }

    /// What a finish does, in the order `finished_rest` runs the two hooks.
    fn finish(st: &Arc<DaemonState>, main: &str, sub: &str, question: Option<&str>) {
        finish_record(main, sub, question);
        st.registry.set_busy(sub, false);
        st.registry.set_subchat_finished(sub, true);
        back::on_finished(st, sub);
        wake::on_finished(st, sub);
    }

    fn wakes(st: &DaemonState, main: &str) -> Vec<String> {
        st.repo_channel_wakes.lock().unwrap().get(main).map(|q| q.iter().map(|l| l.text.clone()).collect()).unwrap_or_default()
    }

    #[test]
    fn the_last_of_two_quiet_subs_wakes_the_idle_main_chat_exactly_once() {
        let _d = TempDataDir::new();
        let st = state();
        sub_of(&st, "lo-main", "lo-a");
        sub_of(&st, "lo-main", "lo-b");
        st.registry.set_busy("lo-b", true);
        finish(&st, "lo-main", "lo-a", None);
        assert!(wakes(&st, "lo-main").is_empty(), "a sub is still running");
        assert!(tick(&st).is_empty());
        finish(&st, "lo-main", "lo-b", None);
        let woken = wakes(&st, "lo-main");
        assert_eq!(woken.len(), 1, "{woken:?}");
        assert!(woken[0].contains("Nothing is running") && woken[0].contains("2 subs finished"), "{}", woken[0]);
        st.repo_channel_wakes.lock().unwrap().clear();
        assert!(tick(&st).is_empty(), "one wake per set of finishes");
    }

    #[test]
    fn a_queued_sub_holds_the_wake_back_until_it_is_gone() {
        let _d = TempDataDir::new();
        let st = state();
        sub_of(&st, "loq-main", "loq-a");
        sub_of(&st, "loq-main", "loq-next");
        held::hold(
            &st,
            held::Held {
                sub_id: "loq-next".into(),
                reason: "waiting for loq-a".into(),
                after: Some("loq-a".into()),
                after_name: "loq-a".into(),
                cleared: Vec::new(),
                launch: held::LaunchSpec::default(),
            },
        )
        .unwrap();
        finish(&st, "loq-main", "loq-a", None);
        assert!(wakes(&st, "loq-main").is_empty(), "work is queued");
        held::release(&st, "loq-next");
        st.registry.mark_ended("loq-next", crate::types::EndReason::Manual, "2026-12-04T00:00:01Z");
        assert_eq!(tick(&st), vec!["loq-main".to_string()], "the queue is gone, so nothing else will wake it");
    }

    #[test]
    fn a_main_chat_busy_at_the_finish_is_woken_once_it_idles_unless_it_heard_meanwhile() {
        let _d = TempDataDir::new();
        let st = state();
        sub_of(&st, "lob-main", "lob-a");
        st.registry.set_busy("lob-main", true);
        finish(&st, "lob-main", "lob-a", None);
        assert!(wakes(&st, "lob-main").is_empty());
        st.registry.set_busy("lob-main", false);
        assert_eq!(tick(&st), vec!["lob-main".to_string()]);

        sub_of(&st, "loh-main", "loh-a");
        st.registry.set_busy("loh-main", true);
        finish(&st, "loh-main", "loh-a", None);
        let served = back::peek("loh-main").expect("the line back is waiting");
        back::drain("loh-main", &served);
        st.registry.set_busy("loh-main", false);
        assert!(tick(&st).is_empty(), "a prompt already served the line");
    }

    #[test]
    fn an_open_run_a_pending_question_and_an_answered_question_wake_nobody() {
        let _d = TempDataDir::new();
        let st = state();
        sub_of(&st, "lor-main", "lor-a");
        let root = crate::settings::paths::data_dir().unwrap();
        run::save_in(&root, &run::Run { main_id: "lor-main".into(), ..Default::default() }).unwrap();
        finish(&st, "lor-main", "lor-a", None);
        assert!(wakes(&st, "lor-main").is_empty(), "the run has the work queued");

        sub_of(&st, "loa-main", "loa-a");
        st.registry.set_awaiting("loa-main", Some("question".into()));
        finish(&st, "loa-main", "loa-a", None);
        assert!(wakes(&st, "loa-main").is_empty(), "it waits on Joe");

        sub_of(&st, "loj-main", "loj-a");
        finish(&st, "loj-main", "loj-a", Some("Why does it fail?"));
        assert!(wakes(&st, "loj-main").is_empty(), "Joe has the answer in front of him");
    }

    #[test]
    fn a_merge_waiting_on_dirty_files_holds_the_wake_until_it_lands() {
        use crate::daemon::subchats::pending_merges;
        let _d = TempDataDir::new();
        let st = state();
        sub_of(&st, "lom-main", "lom-a");
        pending_merges::store("lom-a", pending_merges::Cause::DirtyFiles, vec!["a.txt".into()]);
        finish(&st, "lom-main", "lom-a", None);
        assert!(wakes(&st, "lom-main").is_empty(), "the commits are still on their way");
        assert!(tick(&st).is_empty());
        pending_merges::remove("lom-a");
        assert_eq!(tick(&st), vec!["lom-main".to_string()]);
    }

    #[test]
    fn a_sub_told_to_resolve_its_conflict_is_not_nothing_running() {
        use crate::daemon::subchats::merge_followup;
        let _d = TempDataDir::new();
        let st = state();
        sub_of(&st, "lot-main", "lot-a");
        sub_of(&st, "lot-main", "lot-b");
        // As `on_blocked` leaves it before the message is on its way: unfinished and idle.
        let mark = merge_followup::Telling::mark("lot-a");
        finish(&st, "lot-main", "lot-b", None);
        assert!(wakes(&st, "lot-main").is_empty(), "the told sub is going back to work");
        assert!(tick(&st).is_empty());
        // The send is over: a sub that then neither runs nor waits holds nothing back.
        drop(mark);
        assert_eq!(tick(&st), vec!["lot-main".to_string()]);
    }

    #[test]
    fn two_passes_that_read_at_different_moments_claim_once_and_a_heard_read_keeps_newer_finishes() {
        let (a_only, both): (HashSet<(String, u32)>, HashSet<(String, u32)>) =
            ([("lod-a".to_string(), 1)].into(), [("lod-a".to_string(), 1), ("lod-b".to_string(), 1)].into());
        armed(|a| a.insert("lod-main".into(), both.clone()));
        assert_eq!(claim("lod-main", &a_only), Some(both.clone()));
        assert_eq!(claim("lod-main", &both), None);
        armed(|a| a.insert("lod-main".into(), both));
        disarm("lod-main", &a_only);
        assert_eq!(armed(|a| a.remove("lod-main")), Some([("lod-b".to_string(), 1)].into()));
    }

    #[test]
    fn the_notice_is_fixed_text_and_a_count() {
        for n in [notice(1, false), notice(3, true)] {
            assert!(!n.contains('\u{2014}') && !n.contains('"'), "{n}");
        }
        assert!(notice(1, false).contains("1 sub finished"));
        assert!(notice(3, true).contains("write_plan"));
    }
}
