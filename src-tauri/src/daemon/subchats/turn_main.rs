//! "Turn into main chat" (Joe, 2026-12-04): the one way the chat menu makes an open chat a
//! main chat. It is allowed only while nothing covers the chat's project: no open main chat of
//! the project itself, nor of the home repo of a project group the project is in. The "No
//! project" folder is the exception, since every main chat there stands alone.
//!
//! In the same folder the mode is switched on for the same chat. A chat that is still working
//! only reads as a main chat from the click; the switch itself waits in `pending_main.rs`. With
//! a hand-off the chat is
//! then told to write one and call `respawn` (allowed once, `ChatConfig::hand_off_until_ms`, since
//! a main chat is otherwise refused), and `closing::carry_to_successor` moves the mode,
//! the pointer and the family to the fresh chat. A move to another folder is `promote.rs`, which
//! asks its forked successor for the same hand-off, so there is one hand-off path and the app
//! never writes a summary of work it has not read.

use super::main_pointer::{self, mode_on};
use super::promote;
use crate::daemon::state::DaemonState;
use crate::types::{Instance, Settings, TurningMain};
use serde::Serialize;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// How a chat asked to hand off is told to do it, after the sentence that says why.
pub(super) const HAND_OFF_STEPS: &str = "Start no new work. Read ~/.claude/skills/respawn/SKILL.md, follow its Unattended mode with the Same-work prompt, and call `respawn` with a complete handoff prompt (what the work is, what is done, what is open) so the fresh chat carries on as the main chat. Main chats otherwise never respawn; the app allows this one call.";

fn hand_off_note() -> String {
    format!("Joe turned this chat into a main chat and chose to continue it in a fresh one. {HAND_OFF_STEPS}")
}

/// Queues the note and starts its delivery.
pub(crate) fn ask_for_hand_off(state: &Arc<DaemonState>, chat_id: &str) {
    crate::daemon::repo_channel_wake::enqueue_notice(state, chat_id, hand_off_note());
    crate::daemon::repo_channel_wake::spawn_drain(state, chat_id);
}

/// The hand-off ends in a `respawn`, which would kill a background task: the note waits for it.
pub(crate) fn holds_notice(inst: &Instance, notice: &str) -> bool {
    inst.local_task_running && notice == hand_off_note()
}

/// Takes back a hand-off the chat has not been told about yet. True when one was queued.
pub(crate) fn withdraw_hand_off(state: &DaemonState, chat_id: &str) -> bool {
    crate::daemon::repo_channel_wake::retract_notice(state, chat_id, &hand_off_note())
}

/// Called for every daemon notice that reaches a chat. The allowance's window counts from
/// here, since a put-away chat or a failed send can hold the note longer than the window
/// itself. A zeroed one (mode off, spent) stays zero.
pub(crate) fn notice_delivered(chat_id: &str, notice: &str) {
    if notice == hand_off_note() {
        crate::sessions::chat_config::renew_hand_off(chat_id);
    }
}

/// A project a "No project" chat may move into.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Target {
    pub name: String,
    pub path: String,
}

/// What the dialog needs before anything changes.
#[derive(Debug, Clone, Serialize)]
pub struct Preview {
    pub project_name: String,
    pub no_project: bool,
    /// Percent of the context window the chat fills; `None` before its first reply.
    pub context_pct: Option<u8>,
    /// The chat has a conversation, so there is something to copy or hand off.
    pub forks: bool,
    pub moved: promote::Moved,
    pub stays_behind: Vec<String>,
    /// Filled only for a "No project" chat.
    pub projects: Vec<Target>,
}

fn title(i: &Instance) -> String {
    i.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "an untitled chat".to_string())
}

fn covering_in<'a>(
    settings: &Settings,
    rows: impl IntoIterator<Item = &'a Instance>,
    on: &HashSet<String>,
    project_id: &str,
) -> Option<String> {
    let mut ids = vec![project_id];
    if let Some(group) = crate::settings::repo_groups::group_of(settings, project_id) {
        ids.push(group.home_repo_id.as_str());
    }
    ids.retain(|id| !settings.projects.iter().any(|p| p.id == *id && main_pointer::is_no_project_dir(&p.path)));
    // A chat still waiting to become the main chat of one of them covers it already.
    let on_its_way = |i: &Instance| {
        i.ended_at.is_none() && super::pending_main::waiting(i).is_some_and(|t| ids.contains(&t.project_id.as_str()))
    };
    rows.into_iter()
        .find(|i| (ids.contains(&i.project_id.as_str()) && main_pointer::is_live_main(i, on)) || on_its_way(i))
        .map(title)
}

/// The title of an open main chat that covers `project_id`: one of the project itself or of the
/// home repo of a project group it is in, a put-away one included. A main chat in the "No
/// project" folder covers nothing. Read from the registry, not a project's pointer, which can lag
/// a flip or a crash. A chat still waiting to become its main chat counts, except `asking` itself.
pub fn covering_main(state: &DaemonState, project_id: &str, asking: &str) -> Option<String> {
    let rows = state.registry.list();
    covering_in(&state.settings.snapshot(), rows.iter().filter(|i| i.session_id != asking), &mode_on(), project_id)
}

fn already_covered(title: &str) -> String {
    format!("This project already has a main chat, \"{title}\". Use Move into main chat instead.")
}

/// The chat, when it is one that could become a main chat at all.
fn eligible(state: &DaemonState, chat_id: &str) -> Result<Instance, String> {
    let inst = state.registry.get(chat_id).ok_or_else(|| format!("unknown session: {chat_id}"))?;
    if !matches!(inst.kind, crate::sessions::kinds::InstanceKind::Interactive) || inst.machine.is_some() {
        return Err("Only a chat on this machine can become a main chat.".to_string());
    }
    if inst.ended_at.is_some() || inst.end_reason.is_some() {
        return Err("This chat has ended.".to_string());
    }
    if inst.subchat_of.is_some() {
        return Err("A sub cannot be a main chat. Move it to the sidebar first.".to_string());
    }
    if inst.jarvis || inst.worker_of.is_some() {
        return Err("A Jarvis chat cannot become a main chat.".to_string());
    }
    if inst.closing || super::put_away::is_gated(state, chat_id) {
        return Err("This chat is being closed or put away.".to_string());
    }
    Ok(inst)
}

/// Refuses when an open main chat, or one on its way, covers the chat's own project.
fn uncovered(state: &DaemonState, inst: &Instance) -> Result<(), String> {
    if main_pointer::is_no_project_dir(&inst.cwd) {
        return Ok(());
    }
    covering_main(state, &inst.project_id, &inst.session_id).map_or(Ok(()), |main| Err(already_covered(&main)))
}

/// [`eligible`], and not a main chat yet (nor on the way), in a project nothing covers.
fn admit_in_place(state: &DaemonState, chat_id: &str) -> Result<Instance, String> {
    let inst = eligible(state, chat_id)?;
    if mode_on().contains(chat_id) || super::pending_main::waiting(&inst).is_some() {
        return Err("This chat is already a main chat.".to_string());
    }
    uncovered(state, &inst)?;
    Ok(inst)
}

/// The projects with a folder on disk and no main chat, by name.
fn targets(state: &DaemonState) -> Vec<Target> {
    let settings = state.settings.snapshot();
    let rows = state.registry.list();
    let on = mode_on();
    let mut out: Vec<Target> = settings
        .projects
        .iter()
        .filter(|p| !main_pointer::is_no_project_dir(&p.path) && p.path.is_dir())
        .filter(|p| covering_in(&settings, &rows, &on, &p.id).is_none())
        .map(|p| Target { name: p.name.clone(), path: p.path.to_string_lossy().into_owned() })
        .collect();
    out.sort_by_key(|t| t.name.to_lowercase());
    out
}

/// What the chat's project is called: its name, else the folder's.
fn project_name(settings: &Settings, inst: &Instance) -> String {
    settings
        .projects
        .iter()
        .find(|p| p.id == inst.project_id)
        .map(|p| p.name.clone())
        .or_else(|| inst.cwd.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| inst.cwd.display().to_string())
}

/// The dialog's read. A "No project" chat that is already a main chat is allowed through: it can
/// still move its work into a project.
pub fn preview(state: &Arc<DaemonState>, chat_id: &str) -> Result<Preview, String> {
    let inst = eligible(state, chat_id)?;
    let no_project = main_pointer::is_no_project_dir(&inst.cwd);
    if !no_project {
        admit_in_place(state, chat_id)?;
    }
    let project_name = project_name(&state.settings.snapshot(), &inst);
    let moved = promote::preview(state, chat_id);
    let forks = promote::forks(state, chat_id);
    Ok(Preview {
        project_name,
        no_project,
        context_pct: crate::daemon::hooks_server::context_cap::view(state, chat_id).and_then(|v| v.pct_used()),
        forks,
        stays_behind: promote::stays_behind(&moved, forks),
        moved,
        projects: if no_project { targets(state) } else { Vec::new() },
    })
}

/// One flip at a time: two chats of one project turned at once would both find it uncovered.
static FLIP: Mutex<()> = Mutex::new(());

/// Turns the mode on and allows the one `respawn` a chosen hand-off ends in.
fn switch_on(state: &DaemonState, chat_id: &str, hand_off: bool, accounts: &[crate::accounts::Account]) -> Result<(), String> {
    super::set_mode(state, chat_id, true, accounts).map_err(|e| e.message)?;
    crate::sessions::chat_config::set_hand_off_owed(chat_id, hand_off);
    super::pending_main::call_off(state, chat_id);
    Ok(())
}

/// The checked switch itself. `forks` is whether the chat has a conversation to hand off,
/// `working` whether it cannot be ended yet. True when the switch waits for the chat's work.
/// Apart from the notice so a test can run it without waking a real `claude`.
fn flip(
    state: &DaemonState,
    chat_id: &str,
    hand_off: bool,
    forks: bool,
    working: bool,
    accounts: &[crate::accounts::Account],
) -> Result<bool, String> {
    let _one_at_a_time = FLIP.lock().unwrap_or_else(|p| p.into_inner());
    let inst = admit_in_place(state, chat_id)?;
    if hand_off && !forks {
        return Err("This chat has no conversation yet, so there is nothing to hand off.".to_string());
    }
    super::refusal_to_turn_on(state, chat_id, accounts).map_err(|e| e.message)?;
    // `working` is the caller's earlier read, which also counts an open question a hand-off would
    // lose; the chat's own flags are read again here, under the lock.
    let pending = super::pending_main::busy_with_work(&inst) || (hand_off && working);
    if pending {
        let project_name = project_name(&state.settings.snapshot(), &inst);
        let switch = TurningMain { project_id: inst.project_id.clone(), project_name, hand_off, ..Default::default() };
        super::pending_main::begin(state, chat_id, switch);
    } else {
        switch_on(state, chat_id, hand_off, accounts)?;
    }
    Ok(pending)
}

/// The waiting switch in the chat's own folder, now that it is free: `Some(hand_off)` once the
/// mode is on, `None` when it was called off or the chat turned busy again since the caller
/// looked (it keeps waiting then). The record, the chat's work and the project are read again
/// under the lock: a main chat can have appeared in the project meanwhile.
pub(super) fn apply_waiting(
    state: &DaemonState,
    chat_id: &str,
    accounts: &[crate::accounts::Account],
) -> Result<Option<bool>, String> {
    let _one_at_a_time = FLIP.lock().unwrap_or_else(|p| p.into_inner());
    let Some(inst) = state.registry.get(chat_id) else { return Ok(None) };
    let Some(switch) = super::pending_main::waiting(&inst).filter(|t| t.folder.is_none()) else { return Ok(None) };
    if super::pending_main::busy_with_work(&inst) {
        return Ok(None);
    }
    let hand_off = switch.hand_off;
    if !mode_on().contains(chat_id) {
        uncovered(state, &eligible(state, chat_id)?)?;
    }
    switch_on(state, chat_id, hand_off, accounts)?;
    Ok(Some(hand_off))
}

/// Makes `chat_id` the main chat of the folder it already runs in. True when the chat is
/// still working, so the switch waits for it (`pending_main.rs`).
pub async fn turn_into_main(
    state: &Arc<DaemonState>,
    chat_id: &str,
    hand_off: bool,
    accounts: &[crate::accounts::Account],
) -> Result<bool, String> {
    let forks = hand_off && promote::forks(state, chat_id);
    let working = match state.registry.get(chat_id) {
        Some(inst) => super::pending_main::must_wait(state, &inst, hand_off).await,
        None => false,
    };
    let pending = flip(state, chat_id, hand_off, forks, working, accounts)?;
    super::pending_main::forget_failure(state, chat_id).await;
    if pending {
        // The chat may have come free while this was being written, with no turn end left to see it.
        super::pending_main::nudge(state, chat_id);
    } else if hand_off {
        ask_for_hand_off(state, chat_id);
    }
    Ok(pending)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::TempDataDir;
    use crate::types::ProjectConfig;

    const AT: &str = "2026-12-04T10:00:00Z";

    fn project(id: &str, path: &std::path::Path) -> ProjectConfig {
        let raw = serde_json::json!({ "id": id, "path": path, "name": id, "created_at": AT });
        serde_json::from_value(raw).unwrap()
    }

    fn state(projects: &[&str], group: Option<(&str, &[&str])>) -> Arc<DaemonState> {
        let mut s = Settings::default();
        s.projects = projects.iter().map(|id| project(id, std::path::Path::new(env!("CARGO_MANIFEST_DIR")))).collect();
        if let Some((home, repos)) = group {
            let raw = serde_json::json!({ "id": "g", "name": "g", "repos": repos, "home_repo_id": home });
            s.repo_groups.push(serde_json::from_value(raw).unwrap());
        }
        DaemonState::new(new_session_map(), SettingsCache::new(s))
    }

    fn chat(st: &DaemonState, id: &str, project: &str) {
        st.registry.upsert_interactive(id, std::path::Path::new("."), project, AT);
    }

    fn on(id: &str) -> bool {
        mode_on().contains(id)
    }

    #[tokio::test]
    async fn a_chat_of_a_project_with_no_main_chat_becomes_its_main_chat() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-a", "pa");

        turn_into_main(&st, "tm-a", false, &[]).await.unwrap();

        assert!(on("tm-a"));
        assert_eq!(st.settings.snapshot().projects[0].main_chat_id.as_deref(), Some("tm-a"));
        assert_eq!(st.registry.get("tm-a").unwrap().subchat_of, None);
        assert!(st.repo_channel_wakes.lock().unwrap().get("tm-a").is_none(), "no hand-off was asked for");
    }

    #[tokio::test]
    async fn a_second_chat_of_a_covered_project_is_refused_even_when_the_main_chat_is_put_away() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-main", "pa");
        st.registry.set_name("tm-main", "The plan".to_string());
        chat(&st, "tm-small", "pa");
        turn_into_main(&st, "tm-main", false, &[]).await.unwrap();
        st.registry.set_hidden_at("tm-main", Some(AT.to_string()));

        let err = turn_into_main(&st, "tm-small", false, &[]).await.unwrap_err();

        assert!(err.contains("already has a main chat, \"The plan\""), "{err}");
        assert!(!on("tm-small"));
    }

    #[tokio::test]
    async fn a_groups_main_chat_covers_its_member_repos_but_not_an_outsider() {
        let _data = TempDataDir::new();
        let st = state(&["home", "member", "other"], Some(("home", &["home", "member"])));
        chat(&st, "tm-home", "home");
        chat(&st, "tm-member", "member");
        chat(&st, "tm-other", "other");
        turn_into_main(&st, "tm-home", false, &[]).await.unwrap();

        assert!(turn_into_main(&st, "tm-member", false, &[]).await.unwrap_err().contains("already has a main chat"));
        turn_into_main(&st, "tm-other", false, &[]).await.unwrap();
    }

    #[tokio::test]
    async fn an_ended_main_chat_no_longer_covers_its_project() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-old", "pa");
        chat(&st, "tm-new", "pa");
        turn_into_main(&st, "tm-old", false, &[]).await.unwrap();
        st.registry.mark_ended("tm-old", crate::types::EndReason::Manual, AT);

        turn_into_main(&st, "tm-new", false, &[]).await.unwrap();
    }

    #[tokio::test]
    async fn a_sub_and_a_chat_that_is_already_main_are_refused() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-parent", "pa");
        chat(&st, "tm-sub", "pa");
        st.registry.set_subchat_of("tm-sub", Some("tm-parent".to_string()));

        assert!(turn_into_main(&st, "tm-sub", false, &[]).await.unwrap_err().contains("sub"));
        turn_into_main(&st, "tm-parent", false, &[]).await.unwrap();
        assert!(turn_into_main(&st, "tm-parent", false, &[]).await.unwrap_err().contains("already a main chat"));
    }

    #[tokio::test]
    async fn a_hand_off_on_a_chat_with_no_conversation_is_refused_and_changes_nothing() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-empty", "pa");

        let err = turn_into_main(&st, "tm-empty", true, &[]).await.unwrap_err();

        assert!(err.contains("nothing to hand off"), "{err}");
        assert!(!on("tm-empty"));
    }

    #[tokio::test]
    async fn a_chat_asked_to_hand_off_may_respawn_once_and_no_other_main_chat_may() {
        use crate::daemon::subchats::put_away::refuse_respawn;
        let _data = TempDataDir::new();
        let st = state(&["pa", "pb"], None);
        chat(&st, "tm-ho", "pa");
        chat(&st, "tm-keep", "pb");
        flip(&st, "tm-ho", true, true, false, &[]).unwrap();
        flip(&st, "tm-keep", false, false, false, &[]).unwrap();

        assert!(refuse_respawn(&st, "tm-ho").is_ok(), "the hand-off Joe asked for must go through");
        assert!(refuse_respawn(&st, "tm-keep").is_err());

        chat(&st, "tm-next", "pa");
        st.registry.set_successor_of("tm-next", "tm-ho");
        ask_for_hand_off(&st, "tm-ho");
        crate::daemon::subchats::closing::carry_to_successor(&st, "tm-ho", "tm-next").await;
        st.registry.mark_ended("tm-ho", crate::types::EndReason::Manual, AT);

        assert!(!withdraw_hand_off(&st, "tm-next"), "a note still queued does not follow the respawn");
        assert!(!crate::sessions::chat_config::hand_off_owed("tm-ho"), "spent");
        assert!(refuse_respawn(&st, "tm-next").is_err(), "the fresh main chat does not inherit it");
    }

    #[tokio::test]
    async fn a_hand_off_note_held_past_the_window_still_gets_its_respawn_when_delivered() {
        use crate::daemon::subchats::put_away::refuse_respawn;
        use crate::sessions::chat_config::set_hand_off_until;
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-held", "pa");
        flip(&st, "tm-held", true, true, false, &[]).unwrap();
        set_hand_off_until("tm-held", 1);
        assert!(refuse_respawn(&st, "tm-held").is_err(), "the window ran out while the note waited");

        notice_delivered("tm-held", "a sub finished");
        assert!(refuse_respawn(&st, "tm-held").is_err(), "no other notice renews it");
        notice_delivered("tm-held", &hand_off_note());
        assert!(refuse_respawn(&st, "tm-held").is_ok());
    }

    #[tokio::test]
    async fn turning_the_mode_off_takes_the_queued_hand_off_back() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-off", "pa");
        flip(&st, "tm-off", true, true, false, &[]).unwrap();
        crate::daemon::repo_channel_wake::enqueue_notice(&st, "tm-off", hand_off_note());

        crate::daemon::subchats::set_mode(&st, "tm-off", false, &[]).unwrap();

        assert!(!withdraw_hand_off(&st, "tm-off"), "a chat that is no main chat must not be told to respawn");
        notice_delivered("tm-off", &hand_off_note());
        assert!(!crate::sessions::chat_config::hand_off_owed("tm-off"));
    }

    #[test]
    fn a_hand_off_whose_idle_read_is_stale_still_waits_for_a_busy_chat() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-race", "pa");
        st.registry.set_busy("tm-race", true);

        // The caller read `working` as false just before the turn began.
        assert!(flip(&st, "tm-race", true, true, false, &[]).unwrap());

        assert!(!on("tm-race"));
        assert!(!crate::sessions::chat_config::hand_off_owed("tm-race"));
    }

    #[tokio::test]
    async fn a_hand_off_confirmed_mid_turn_leaves_the_chat_as_it_was_until_it_is_free() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-wait", "pa");
        st.registry.set_busy("tm-wait", true);

        assert!(flip(&st, "tm-wait", true, true, true, &[]).unwrap(), "pending, not refused");

        assert!(!on("tm-wait"), "it is not a main chat yet");
        assert!(st.repo_channel_wakes.lock().unwrap().get("tm-wait").is_none(), "nothing is told yet");
        assert!(!crate::sessions::chat_config::hand_off_owed("tm-wait"));

        st.registry.set_busy("tm-wait", false);
        crate::daemon::subchats::pending_main::run(&st, "tm-wait").await;

        assert!(on("tm-wait"));
        assert!(crate::sessions::chat_config::hand_off_owed("tm-wait"), "it may respawn once");
        assert!(withdraw_hand_off(&st, "tm-wait"), "the note is queued now");
    }

    #[test]
    fn the_hand_off_note_waits_while_a_background_task_runs() {
        let st = state(&["pa"], None);
        chat(&st, "tm-note", "pa");
        let quiet = st.registry.get("tm-note").unwrap();
        let mut working = quiet.clone();
        working.local_task_running = true;

        assert!(holds_notice(&working, &hand_off_note()));
        assert!(!holds_notice(&quiet, &hand_off_note()));
        assert!(!holds_notice(&working, "a sub finished"));
    }

    #[test]
    fn the_hand_off_note_names_the_respawn_tool_and_its_skill() {
        let note = hand_off_note();
        assert!(note.contains("`respawn`") && note.contains("respawn/SKILL.md"), "{note}");
    }
}
