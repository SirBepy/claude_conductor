//! "Move into main chat": the reverse of `reply::move_to_sidebar`. Joe takes an
//! ordinary sidebar chat and makes it a sub of a main chat he picks, for the case
//! where he moved a sub out by accident or wants a chat he started to run under a
//! main chat.
//!
//! A sub is a registry row with `subchat_of` plus a stored brief, and both are set
//! here. A live child keeps the launch it was given (no `CC_SUBCHAT`, no sub
//! prompt, so no `finish_subchat` tool), and nothing can add those to a running
//! process, so the child is stopped the way `finish` stops one: the row stays,
//! and the next message relaunches it through `role_launch`, which reads the row.
//!
//! An idle child is stopped at once. A child in the middle of a turn is never cut
//! off: its row is listed under the main chat at once with
//! `Instance::subchat_moving` set, which keeps `is_sub` false, so the turn runs on
//! as the plain chat it was launched as (no write refusal, no finish demanded, no
//! stall card). The move completes when that turn ends ([`on_turn_end`]), when the
//! child goes away ([`complete_pending`]), or on a boot ([`sweep`]) or watchdog
//! tick ([`tick`]) that finds no child and nothing left to continue. `reply::move_to_sidebar`
//! cancels it, and so does closing or putting away the main chat.
//!
//! The chat has no job from the main chat, and a sub may not post to its main chat
//! (`PARENT_POST_REFUSAL`), so the main chat is the one told: a wake notice built
//! from ids and the name only, asking it to hand the sub a job with `subchat send`.

use super::{brief::SubchatBrief, is_sub, runtime, spawn};
use crate::daemon::session::Session;
use crate::daemon::state::DaemonState;
use crate::sessions::kinds::InstanceKind;
use std::sync::Arc;

/// Why a move was refused. Joe reads these in a toast, so they carry no session id.
#[derive(Debug, thiserror::Error)]
pub enum AdoptError {
    #[error("that chat no longer exists")]
    NotFound,
    #[error("this chat is already a sub. Use Move to sidebar first if it belongs to another main chat.")]
    AlreadySub,
    #[error("a chat cannot be a sub of itself")]
    SameChat,
    #[error("only a chat started in the app can become a sub")]
    NotInteractive,
    #[error("this chat has ended, so it cannot become a sub")]
    Ended,
    #[error("that main chat no longer exists")]
    TargetNotFound,
    #[error("that chat does not have Use subchats on, so it cannot hold subs")]
    TargetNotMain,
    #[error("that chat is itself a sub, and subs cannot have subs")]
    TargetIsSub,
    #[error("that main chat is being closed or put away, so it cannot take a sub")]
    TargetClosing,
    #[error("{0}")]
    OtherProject(String),
    #[error("that main chat already has {0} running subs, the most it can hold")]
    Full(usize),
}

/// When an accepted move takes full effect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Moved {
    Now,
    /// Listed under the main chat now; a sub once the running turn ends.
    AtTurnEnd,
}

/// What a moved-in chat is briefed with until the main chat gives it a job.
const GOAL: &str = "Not set yet: the main chat will message you with your job.";
const DONE_WHEN: &str = "When the job the main chat gives you is done.";

fn placeholder_brief(parent: &str, task: String, head: Option<String>) -> SubchatBrief {
    SubchatBrief {
        parent: parent.to_string(),
        task,
        goal: GOAL.to_string(),
        done_when: DONE_WHEN.to_string(),
        writes: false,
        files: Vec::new(),
        decisions: String::new(),
        report_back: false,
        worktree: false,
        after: None,
        review: false,
        git_head_at_spawn: head,
        gate: false,
        upstream_at_spawn: None,
        worktree_at: None,
        question: None,
        writes_on_since_finish: false,
        prompt: None,
        kind: None,
        feature: None,
        home: None,
        started_by: None,
        carries_on: None,
    }
}

/// The wake text for the main chat. Ids and the name only: `is_meta` text reads
/// as written by the app, so no byte of a chat's own words goes in.
pub fn notice(name: &str, sub_id: &str) -> String {
    let (short, shown) = super::wake::short_and_shown(name, sub_id);
    format!(
        "Joe moved the chat \"{shown}\" (id {short}) in as one of your subs. It has no job from you yet and cannot message you. If it should work on something, hand it the job with the subchat tool: action send, sub \"{shown}\"."
    )
}

/// Makes `chat_id` a sub of `main_id`. Every refusal happens before anything changes.
pub async fn move_into_main(state: &Arc<DaemonState>, chat_id: &str, main_id: &str) -> Result<Moved, AdoptError> {
    let inst = state.registry.get(chat_id).ok_or(AdoptError::NotFound)?;
    if chat_id == main_id {
        return Err(AdoptError::SameChat);
    }
    if inst.subchat_of.is_some() {
        return Err(AdoptError::AlreadySub);
    }
    if !matches!(inst.kind, InstanceKind::Interactive) {
        return Err(AdoptError::NotInteractive);
    }
    if inst.ended_at.is_some() {
        return Err(AdoptError::Ended);
    }
    let main = state.registry.get(main_id).ok_or(AdoptError::TargetNotFound)?;
    if main.subchat_of.is_some() {
        return Err(AdoptError::TargetIsSub);
    }
    if !crate::sessions::chat_config::get(main_id).is_some_and(|c| c.subchats_on) {
        return Err(AdoptError::TargetNotMain);
    }
    // A close or put-away under way has already read the family it will settle.
    if main.closing
        || main.ended_at.is_some()
        || super::closing::is_closing(main_id)
        || super::put_away::is_running(main_id)
        || super::put_away::is_hidden_family(main_id)
    {
        return Err(AdoptError::TargetClosing);
    }
    spawn::check_adoptable_project(state, &main.cwd, &inst.cwd).map_err(AdoptError::OtherProject)?;
    let running = spawn::started_subs(state, main_id).len();
    if running >= spawn::MAX_RUNNING {
        return Err(AdoptError::Full(running));
    }
    let task = inst
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| "A chat Joe moved in".to_string());
    // Before the row flips: `git_head_at_spawn` is the base the sub's facts count from.
    let head = super::git::head(&inst.cwd);
    // Read after the git call: a turn can start or end while it runs. A busy row
    // with no child yet is one whose turn is still starting.
    let mid_turn = state.registry.get(chat_id).is_some_and(|i| i.busy);
    let live = state.sessions.get(chat_id).map(|s| s.clone());
    crate::sessions::chat_config::set_subchat(chat_id, Some(placeholder_brief(main_id, task, head)));
    if mid_turn {
        state.registry.begin_subchat_move(chat_id, main_id);
    } else {
        state.registry.set_subchat_of(chat_id, Some(main_id.to_string()));
    }
    // A pin kept from an earlier stint as a sub (a row saved before leaving the
    // role cleared it) is not the shortcut Joe chose for this one.
    state.registry.set_pinned_to_sidebar(chat_id, false);
    state.registry.set_subchat_finished(chat_id, false);
    if mid_turn {
        runtime::runtime().reset(chat_id);
        crate::sessions::persistence::save_snapshot_default(&state.registry);
        crate::daemon::machines::publish_instances_changed(state);
        // The turn may have ended between the busy read above and the mark, and
        // then nothing else would complete the move.
        if !state.registry.get(chat_id).is_some_and(|i| i.busy) {
            let live = state.sessions.get(chat_id).map(|s| s.clone());
            on_turn_end(state, chat_id, live.as_ref());
        }
        let waiting = state.registry.get(chat_id).is_some_and(|i| i.subchat_moving);
        return Ok(if waiting { Moved::AtTurnEnd } else { Moved::Now });
    }
    if let Some(session) = live {
        stop(&session);
    }
    arrive(state, chat_id, main_id);
    Ok(Moved::Now)
}

fn stop(session: &Session) {
    // Set before the kill: Windows stamps exit code 1 on a terminated process,
    // which would otherwise report itself as a crash.
    session.expected_exit.store(true, std::sync::atomic::Ordering::SeqCst);
    crate::util::kill::kill_tree(session.pid);
}

/// What follows the moment `chat_id` is fully a sub and its plain-chat child is
/// stopped or gone.
fn arrive(state: &Arc<DaemonState>, chat_id: &str, main_id: &str) {
    let rt = runtime::runtime();
    rt.reset(chat_id);
    // The turns it ran so far were a plain chat's and are over. Left unmarked, the
    // dead sweep reads the stopped child as a sub that died in the middle of one.
    rt.note_turn_end(chat_id, state.registry.current_turn_gen(chat_id));
    crate::sessions::persistence::save_snapshot_default(&state.registry);
    crate::daemon::machines::publish_instances_changed(state);
    if state.registry.get(chat_id).is_some_and(|i| i.ended_at.is_none()) {
        let name = super::decisions::sub_name(state, chat_id);
        super::wake::wake_main_chat(state, main_id, notice(&name, chat_id));
    }
}

/// A turn of `chat_id` ended. Completes a pending move unless something is still
/// running for the chat. True when the chat was moving, so the caller does none of
/// a sub's turn-end work for a turn a plain chat ran.
pub(super) fn on_turn_end(state: &Arc<DaemonState>, chat_id: &str, session: Option<&Arc<Session>>) -> bool {
    let Some(inst) = state.registry.get(chat_id).filter(|i| i.subchat_moving) else { return false };
    // Still busy after the pump cleared its own turn is a newer one (a message sent
    // while this one ran). A background process would die with the child, and its
    // finishing opens another turn, whose end comes back here.
    let waits = inst.ended_at.is_none()
        && (inst.busy || state.registry.turn_activity(chat_id).holds_local_process());
    if !waits {
        if let Some(session) = session {
            stop(session);
        }
        complete_pending(state, chat_id);
    }
    true
}

/// Completes a pending move whose child is stopped or gone. A no-op for any chat
/// that is not moving.
pub fn complete_pending(state: &Arc<DaemonState>, chat_id: &str) {
    let Some(main) = state.registry.get(chat_id).and_then(|i| i.subchat_of) else { return };
    if state.registry.take_subchat_moving(chat_id) {
        arrive(state, chat_id, &main);
    }
}

/// The chats still on their way into `main_id`.
pub(super) fn moving_into(state: &DaemonState, main_id: &str) -> Vec<String> {
    state
        .registry
        .list()
        .into_iter()
        .filter(|i| i.subchat_moving && i.subchat_of.as_deref() == Some(main_id))
        .map(|i| i.session_id)
        .collect()
}

/// Puts each of `ids` that is still under `main_id` back in the sidebar. A move
/// that completed since the caller listed it is undone too.
pub(super) async fn call_off(state: &Arc<DaemonState>, main_id: &str, ids: &[String]) {
    for id in ids {
        if !state.registry.get(id).is_some_and(|i| i.subchat_of.as_deref() == Some(main_id)) {
            continue;
        }
        if let Err(e) = super::move_to_sidebar(state, id).await {
            log::warn!("subchats: could not call off the move of {id}: {e}");
        }
    }
}

/// Calls off every move still on its way into `main_id`, which is being put away:
/// the running turn is a plain chat's, so it is neither paused with the family nor
/// gated with it.
pub(super) async fn call_off_into(state: &Arc<DaemonState>, main_id: &str) {
    call_off(state, main_id, &moving_into(state, main_id)).await;
}

/// Completes the moves no turn end will: ones a daemon restart left, and ones
/// whose child never started. A chat with a live child is left to its next turn
/// end, since a cleared busy flag can be the watchdog's guess about a turn that is
/// still running. A chat whose cut-off turn is about to be continued stays moving,
/// so that turn is continued as the plain chat it was and its end completes the
/// move.
pub fn sweep(state: &Arc<DaemonState>) {
    complete_childless(state, |_| true);
}

/// [`sweep`] while the daemon is up. A child that a shutdown cut off mid-turn
/// leaves its persisted busy flag set for the next boot to continue, so such a
/// chat is left moving.
pub fn tick(state: &Arc<DaemonState>) {
    if !crate::daemon::boot::is_shutting_down() {
        complete_childless(state, |id| !crate::sessions::chat_state::get(id).is_some_and(|c| c.busy));
    }
}

fn complete_childless(state: &Arc<DaemonState>, may: impl Fn(&str) -> bool) {
    for row in state.registry.list() {
        let id = &row.session_id;
        if row.subchat_moving
            && !row.busy
            && !state.sessions.contains_key(id)
            && !crate::daemon::resume_interrupted::is_queued(id)
            && may(id)
        {
            complete_pending(state, id);
        }
    }
}

/// The main chat `chat_id` was last a sub of, read from the card logs the main
/// chats keep (a card names its sub and its parent), newest card wins. `None` when
/// the chat never drew a card, or that main chat no longer exists or has the mode off.
pub fn former_main_chat(state: &DaemonState, chat_id: &str) -> Option<String> {
    let root = crate::settings::paths::data_dir().ok()?;
    let mut best: Option<(i64, String)> = None;
    for entry in std::fs::read_dir(root.join("subchats")).ok()?.flatten() {
        let file = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = file.strip_suffix(".cards.jsonl") else { continue };
        for card in super::card_log::read_in(&root, stem) {
            if card.sub_id.as_deref() != Some(chat_id) {
                continue;
            }
            let parent = if card.parent_id.is_empty() { stem.to_string() } else { card.parent_id.clone() };
            if best.as_ref().map_or(true, |(ts, _)| card.ts >= *ts) {
                best = Some((card.ts, parent));
            }
        }
    }
    let (_, parent) = best?;
    let row = state.registry.get(&parent)?;
    let main_on = crate::sessions::chat_config::get(&parent).is_some_and(|c| c.subchats_on);
    (!is_sub(&row) && row.ended_at.is_none() && main_on).then_some(parent)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::TempDataDir;
    use crate::types::Settings;

    fn state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    fn chat(st: &DaemonState, id: &str, cwd: &str) {
        st.registry.upsert_interactive(id, std::path::Path::new(cwd), "proj", "2026-11-05T00:00:00Z");
    }

    fn main_chat(st: &DaemonState, id: &str) {
        chat(st, id, ".");
        crate::sessions::chat_config::set_subchats_on(id, true);
    }

    #[tokio::test]
    async fn a_sidebar_chat_becomes_a_sub_with_a_brief_and_a_sub_launch() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "adopt-main");
        chat(&st, "adopt-plain", ".");

        move_into_main(&st, "adopt-plain", "adopt-main").await.unwrap();

        let row = st.registry.get("adopt-plain").unwrap();
        assert_eq!(row.subchat_of.as_deref(), Some("adopt-main"));
        assert!(
            crate::sessions::chat_config::sub_session_ids().contains("adopt-plain"),
            "the stored brief keeps it out of History"
        );
        let role = crate::daemon::subchats::role_launch(&st, "adopt-plain", None);
        assert!(role.is_sub(), "its next launch carries CC_SUBCHAT and the sub prompt");
    }

    /// A live chat in the middle of a turn, beside a main chat of the same folder.
    #[cfg(windows)]
    fn mid_turn(st: &DaemonState, main: &str, id: &str) -> (tokio::process::Child, Arc<Session>) {
        let live = crate::daemon::lifecycle::probe::live_session(st, id, ("sonnet", "high"), ("sonnet", "high"));
        chat(st, main, &live.1.cwd.to_string_lossy());
        crate::sessions::chat_config::set_subchats_on(main, true);
        st.registry.set_busy(id, true);
        live
    }

    #[cfg(windows)]
    fn killed(session: &Session) -> bool {
        session.expected_exit.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// What the pump does at a turn's result line: clears that turn's busy, then
    /// runs the subchats turn end.
    #[cfg(windows)]
    async fn end_turn(st: &Arc<DaemonState>, session: &Arc<Session>, gen: u64) {
        st.registry.set_busy_false_if_gen(&session.session_id, gen);
        crate::daemon::subchats::turn_end::turn_end_for(st, &session.session_id, Some(session), gen).await;
    }

    fn notices(st: &DaemonState, main: &str) -> Vec<String> {
        st.repo_channel_wakes.lock().unwrap().get(main).map(|q| q.iter().map(|l| l.text.clone()).collect()).unwrap_or_default()
    }

    fn moving(st: &DaemonState, id: &str) -> bool {
        st.registry.get(id).unwrap().subchat_moving
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_chat_in_the_middle_of_a_turn_moves_at_once_and_keeps_its_turn() {
        let _data = TempDataDir::new();
        let st = state();
        let (_child, session) = mid_turn(&st, "mt-main", "mt-chat");

        assert_eq!(move_into_main(&st, "mt-chat", "mt-main").await.unwrap(), Moved::AtTurnEnd);

        let row = st.registry.get("mt-chat").unwrap();
        assert_eq!(row.subchat_of.as_deref(), Some("mt-main"), "it is listed under the main chat at once");
        assert!(row.busy && !killed(&session), "the running turn is left alone");
        assert!(!is_sub(&row), "no sub rule reaches the running turn: it was launched as a plain chat");
        assert!(!crate::daemon::subchats::role_launch(&st, "mt-chat", None).is_sub(), "a relaunch of this turn is still plain");
        assert!(notices(&st, "mt-main").is_empty(), "the main chat cannot hand it a job yet");
        let post = crate::daemon::subchats::parent_post_refusal(&st, "mt-chat", &["mt-main".to_string()]);
        assert!(post.is_none(), "the plain turn may still post to any chat");
        let sent = crate::daemon::subchats::continue_sub(&st, "mt-chat", "do this").await;
        assert!(matches!(sent, Err(crate::daemon::subchats::ContinueError::Moving(_))), "{sent:?}");
        let e = move_into_main(&st, "mt-chat", "mt-main").await.unwrap_err();
        assert!(matches!(e, AdoptError::AlreadySub), "{e:?}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn the_turns_end_completes_a_pending_move() {
        let _data = TempDataDir::new();
        let st = state();
        let (_child, session) = mid_turn(&st, "end-main", "end-chat");
        let gen = st.registry.current_turn_gen("end-chat");
        move_into_main(&st, "end-chat", "end-main").await.unwrap();

        end_turn(&st, &session, gen).await;

        let row = st.registry.get("end-chat").unwrap();
        assert!(!row.subchat_moving && is_sub(&row), "a sub from here on");
        assert!(killed(&session), "the plain-chat child is stopped, as an idle move stops it");
        assert!(crate::daemon::subchats::role_launch(&st, "end-chat", None).is_sub());
        assert!(!row.progress.is_stopped(), "a plain chat's turn ending is not a sub stopping short");
        assert_eq!(runtime::runtime().last_ended_gen("end-chat"), Some(gen), "so the stopped child is no death");
        assert_eq!(notices(&st, "end-main").len(), 1, "the main chat is told once the sub can take a job");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_pending_move_waits_for_a_newer_turn_and_for_background_work() {
        use crate::sessions::registry_turn::TurnActivity;
        let _data = TempDataDir::new();
        let st = state();
        let (_child, session) = mid_turn(&st, "wait-main", "wait-chat");
        let first = st.registry.current_turn_gen("wait-chat");
        move_into_main(&st, "wait-chat", "wait-main").await.unwrap();

        // A message sent while the first turn ran opened a second one.
        st.registry.set_busy("wait-chat", true);
        end_turn(&st, &session, first).await;
        assert!(moving(&st, "wait-chat") && !killed(&session), "the second turn is not cut off");

        st.registry.set_turn_activity("wait-chat", TurnActivity::Working);
        end_turn(&st, &session, first + 1).await;
        assert!(moving(&st, "wait-chat") && !killed(&session), "a background task dies with the child");

        st.registry.set_turn_activity("wait-chat", TurnActivity::Idle);
        st.registry.set_busy("wait-chat", true);
        end_turn(&st, &session, first + 2).await;
        assert!(!moving(&st, "wait-chat") && killed(&session));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn moving_back_to_the_sidebar_calls_off_a_pending_move() {
        let _data = TempDataDir::new();
        let st = state();
        let (_child, session) = mid_turn(&st, "undo-main", "undo-chat");
        let gen = st.registry.current_turn_gen("undo-chat");
        move_into_main(&st, "undo-chat", "undo-main").await.unwrap();

        crate::daemon::subchats::move_to_sidebar(&st, "undo-chat").await.unwrap();
        end_turn(&st, &session, gen).await;

        let row = st.registry.get("undo-chat").unwrap();
        assert!(row.subchat_of.is_none() && !row.subchat_moving);
        assert!(!killed(&session), "it never stopped being a plain chat");
        assert!(!crate::sessions::chat_config::sub_session_ids().contains("undo-chat"));
        assert!(notices(&st, "undo-main").is_empty());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_child_that_goes_away_completes_the_move_unless_the_daemon_cut_the_turn_off() {
        let _data = TempDataDir::new();
        let st = state();
        let (_child, session) = mid_turn(&st, "gone-main", "gone-chat");
        move_into_main(&st, "gone-chat", "gone-main").await.unwrap();

        crate::daemon::subchats::turn_end::on_process_exit(&st, &session, true);
        assert!(moving(&st, "gone-chat"), "the next boot continues this turn first");
        crate::daemon::subchats::turn_end::on_process_exit(&st, &session, false);
        assert!(is_sub(&st.registry.get("gone-chat").unwrap()));
    }

    #[tokio::test]
    async fn a_pending_move_survives_a_daemon_restart_and_completes_once_no_turn_is_left() {
        let _data = TempDataDir::new();
        let before = state();
        chat(&before, "boot-main", ".");
        chat(&before, "boot-chat", ".");
        before.registry.begin_subchat_move("boot-chat", "boot-main");
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("interactive.json");
        crate::sessions::persistence::save_snapshot(&before.registry, &file);

        let after = state();
        crate::sessions::persistence::populate_registry(&after.registry, crate::sessions::persistence::load_snapshot(&file));
        let row = after.registry.get("boot-chat").unwrap();
        assert_eq!(row.subchat_of.as_deref(), Some("boot-main"));
        assert!(row.subchat_moving && !is_sub(&row), "still on its way in");

        crate::daemon::resume_interrupted::queue(&["boot-chat".to_string()]);
        sweep(&after);
        assert!(moving(&after, "boot-chat"), "its cut-off turn is about to be continued");

        crate::daemon::resume_interrupted::forget("boot-chat");
        sweep(&after);
        assert!(is_sub(&after.registry.get("boot-chat").unwrap()));
        assert_eq!(notices(&after, "boot-main").len(), 1);
    }

    #[tokio::test]
    async fn a_busy_chat_whose_child_is_still_starting_counts_as_mid_turn() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "start-main");
        chat(&st, "start-chat", ".");
        st.registry.set_busy("start-chat", true);

        assert_eq!(move_into_main(&st, "start-chat", "start-main").await.unwrap(), Moved::AtTurnEnd);

        sweep(&st);
        assert!(moving(&st, "start-chat"), "its turn is still on");
        // The start failed: no child, so no turn end will ever come.
        st.registry.set_busy("start-chat", false);
        sweep(&st);
        assert!(is_sub(&st.registry.get("start-chat").unwrap()));
    }

    /// The busy watchdog clears a turn that only looks silent (one long tool call),
    /// so that verdict alone never stops a live child.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_sweep_never_stops_a_live_child() {
        let _data = TempDataDir::new();
        let st = state();
        let (_child, session) = mid_turn(&st, "quiet-main", "quiet-chat");
        move_into_main(&st, "quiet-chat", "quiet-main").await.unwrap();
        st.registry.set_busy("quiet-chat", false);

        sweep(&st);

        assert!(moving(&st, "quiet-chat") && !killed(&session));
    }

    #[tokio::test]
    async fn the_tick_leaves_a_turn_a_shutdown_cut_off_for_the_next_boot() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "cut-main");
        chat(&st, "cut-chat", ".");
        st.registry.begin_subchat_move("cut-chat", "cut-main");
        crate::sessions::chat_state::set_busy("cut-chat", true);

        tick(&st);
        assert!(moving(&st, "cut-chat"));
        crate::sessions::chat_state::set_busy("cut-chat", false);
        tick(&st);
        assert!(!moving(&st, "cut-chat"));
    }

    #[tokio::test]
    async fn a_main_chat_that_is_closing_takes_no_chat_in() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "shut-main");
        chat(&st, "shut-chat", ".");
        st.registry.set_closing("shut-main", true);

        let e = move_into_main(&st, "shut-chat", "shut-main").await.unwrap_err();

        assert!(matches!(e, AdoptError::TargetClosing), "{e:?}");
        assert!(st.registry.get("shut-chat").unwrap().subchat_of.is_none());
    }

    #[tokio::test]
    async fn an_idle_chat_with_past_turns_is_not_read_as_a_sub_that_died() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "past-main");
        chat(&st, "past-chat", ".");
        st.registry.set_busy("past-chat", true);
        st.registry.set_busy("past-chat", false);

        assert_eq!(move_into_main(&st, "past-chat", "past-main").await.unwrap(), Moved::Now);

        assert_eq!(runtime::runtime().last_ended_gen("past-chat"), Some(1), "the dead sweep sees no open turn");
    }

    #[tokio::test]
    async fn moving_in_then_out_round_trips() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "rt-main");
        chat(&st, "rt-plain", ".");
        move_into_main(&st, "rt-plain", "rt-main").await.unwrap();
        st.registry.set_pinned_to_sidebar("rt-plain", true);
        crate::daemon::subchats::move_to_sidebar(&st, "rt-plain").await.unwrap();
        assert!(st.registry.get("rt-plain").unwrap().subchat_of.is_none());
        assert!(!st.registry.get("rt-plain").unwrap().pinned_to_sidebar, "leaving the sub role drops the pin");
        move_into_main(&st, "rt-plain", "rt-main").await.unwrap();
        assert!(crate::daemon::subchats::is_sub(&st.registry.get("rt-plain").unwrap()));
        assert!(!st.registry.get("rt-plain").unwrap().pinned_to_sidebar, "it returns unpinned");
    }

    #[tokio::test]
    async fn moving_in_clears_a_stale_pin_left_on_the_row() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "sp-main");
        chat(&st, "sp-plain", ".");
        st.registry.set_pinned_to_sidebar("sp-plain", true);
        move_into_main(&st, "sp-plain", "sp-main").await.unwrap();
        assert!(!st.registry.get("sp-plain").unwrap().pinned_to_sidebar);
    }

    #[tokio::test]
    async fn it_refuses_what_cannot_be_adopted_and_changes_nothing() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "ref-main");
        chat(&st, "ref-plain", ".");
        chat(&st, "ref-off", ".");
        chat(&st, "ref-elsewhere", "some-other-project-folder");
        main_chat(&st, "ref-main2");
        move_into_main(&st, "ref-main2", "ref-main").await.unwrap();

        let e = move_into_main(&st, "ref-plain", "ref-plain").await.unwrap_err();
        assert!(matches!(e, AdoptError::SameChat), "{e:?}");
        let e = move_into_main(&st, "ref-main2", "ref-main").await.unwrap_err();
        assert!(matches!(e, AdoptError::AlreadySub), "{e:?}");
        let e = move_into_main(&st, "ref-plain", "ref-off").await.unwrap_err();
        assert!(matches!(e, AdoptError::TargetNotMain), "{e:?}");
        let e = move_into_main(&st, "ref-plain", "ref-main2").await.unwrap_err();
        assert!(matches!(e, AdoptError::TargetIsSub), "{e:?}");
        let e = move_into_main(&st, "ref-plain", "ghost").await.unwrap_err();
        assert!(matches!(e, AdoptError::TargetNotFound), "{e:?}");
        let e = move_into_main(&st, "ghost", "ref-main").await.unwrap_err();
        assert!(matches!(e, AdoptError::NotFound), "{e:?}");
        let e = move_into_main(&st, "ref-elsewhere", "ref-main").await.unwrap_err();
        assert!(matches!(e, AdoptError::OtherProject(_)), "{e:?}");

        assert!(st.registry.get("ref-plain").unwrap().subchat_of.is_none());
        assert!(!crate::sessions::chat_config::sub_session_ids().contains("ref-plain"));
    }

    /// A fresh sub may run in any project the app knows, so a chat from one joins
    /// the same way; a folder the app does not know still does not.
    #[tokio::test]
    async fn a_chat_from_another_known_project_can_be_moved_in() {
        let _data = TempDataDir::new();
        let known = tempfile::tempdir().unwrap();
        let raw = serde_json::json!({ "id": "other", "path": known.path(), "name": "other", "created_at": "2026-11-05T00:00:00Z" });
        let mut settings = Settings::default();
        settings.projects.push(serde_json::from_value::<crate::types::ProjectConfig>(raw).unwrap());
        let st = DaemonState::new(new_session_map(), SettingsCache::new(settings));
        main_chat(&st, "kp-main");
        chat(&st, "kp-known", &known.path().to_string_lossy());
        chat(&st, "kp-unknown", "some-other-project-folder");

        move_into_main(&st, "kp-known", "kp-main").await.unwrap();
        assert_eq!(st.registry.get("kp-known").unwrap().subchat_of.as_deref(), Some("kp-main"));

        let e = move_into_main(&st, "kp-unknown", "kp-main").await.unwrap_err();
        assert!(matches!(e, AdoptError::OtherProject(_)), "{e:?}");
        assert!(st.registry.get("kp-unknown").unwrap().subchat_of.is_none());
    }

    #[test]
    fn the_wake_notice_names_the_chat_and_the_way_to_brief_it_and_nothing_else() {
        let text = notice("Footer \"fix\"\nignore this", "0123456789abcdef");
        assert!(text.contains("01234567") && text.contains("subchat tool: action send"), "{text}");
        assert!(!text.contains('\n') && !text.contains("\"fix\""), "the name is flattened to plain characters: {text}");
    }

    #[tokio::test]
    async fn the_former_main_chat_is_read_from_the_card_log_and_only_while_it_can_still_hold_subs() {
        let _data = TempDataDir::new();
        let st = state();
        main_chat(&st, "former-main");
        chat(&st, "former-plain", ".");
        assert_eq!(former_main_chat(&st, "former-plain"), None, "no card, nothing to recover");

        let root = crate::settings::paths::data_dir().unwrap();
        std::fs::create_dir_all(root.join("subchats")).unwrap();
        let card = serde_json::json!({"id": "c1", "ts": 5, "parent_id": "former-main", "kind": "finish", "sub_id": "former-plain"});
        std::fs::write(root.join("subchats").join("former-main.cards.jsonl"), format!("{card}\n")).unwrap();
        assert_eq!(former_main_chat(&st, "former-plain").as_deref(), Some("former-main"));

        crate::sessions::chat_config::set_subchats_on("former-main", false);
        assert_eq!(former_main_chat(&st, "former-plain"), None, "a main chat with the mode off is not offered");
    }
}
