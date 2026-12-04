//! "Turn into main chat" (Joe, 2026-12-04): the one way the chat menu makes an open chat a
//! main chat. It is allowed only while nothing covers the chat's project: no open main chat of
//! the project itself, nor of the home repo of a project group the project is in. The "No
//! project" folder is the exception, since every main chat there stands alone.
//!
//! In the same folder the mode is switched on for the same chat. With a hand-off the chat is
//! then told to write one and call `respawn` (allowed once, `ChatConfig::hand_off_until_ms`, since
//! a main chat is otherwise refused), and `closing::carry_to_successor` moves the mode,
//! the pointer and the family to the fresh chat. A move to another folder is `promote.rs`, which
//! asks its forked successor for the same hand-off, so there is one hand-off path and the app
//! never writes a summary of work it has not read.

use super::{main_pointer, promote};
use crate::daemon::state::DaemonState;
use crate::types::{Instance, Settings};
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

/// Takes back a hand-off the chat has not been told about yet. True when one was queued.
pub(super) fn withdraw_hand_off(state: &DaemonState, chat_id: &str) -> bool {
    crate::daemon::repo_channel_wake::retract_notice(state, chat_id, &hand_off_note())
}

/// Called for every daemon notice that reaches a chat. The allowance's window counts from
/// here, since a put-away chat or a failed send can hold the note longer than the window
/// itself. A zeroed one (mode off, spent) stays zero.
pub(crate) fn notice_delivered(chat_id: &str, notice: &str) {
    if notice == hand_off_note() && crate::sessions::chat_config::get(chat_id).is_some_and(|c| c.hand_off_until_ms != 0) {
        crate::sessions::chat_config::set_hand_off_owed(chat_id, true);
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

fn mode_on() -> HashSet<String> {
    crate::sessions::chat_config::list_subchats_on().into_iter().collect()
}

fn title(i: &Instance) -> String {
    i.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "an untitled chat".to_string())
}

fn covering_in(settings: &Settings, rows: &[Instance], on: &HashSet<String>, project_id: &str) -> Option<String> {
    let mut ids = vec![project_id];
    if let Some(group) = crate::settings::repo_groups::group_of(settings, project_id) {
        ids.push(group.home_repo_id.as_str());
    }
    ids.retain(|id| !settings.projects.iter().any(|p| p.id == *id && main_pointer::is_no_project_dir(&p.path)));
    rows.iter().find(|i| ids.contains(&i.project_id.as_str()) && main_pointer::is_live_main(i, on)).map(title)
}

/// The title of the open main chat that covers `project_id`, a put-away one included. Read from
/// the registry, not the project's pointer, which can lag a flip or a crash.
pub fn covering_main(state: &DaemonState, project_id: &str) -> Option<String> {
    covering_in(&state.settings.snapshot(), &state.registry.list(), &mode_on(), project_id)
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

/// [`eligible`], and not a main chat yet, in a project nothing covers.
fn admit_in_place(state: &DaemonState, chat_id: &str) -> Result<Instance, String> {
    let inst = eligible(state, chat_id)?;
    let on = mode_on();
    if on.contains(chat_id) {
        return Err("This chat is already a main chat.".to_string());
    }
    if !main_pointer::is_no_project_dir(&inst.cwd) {
        if let Some(main) = covering_in(&state.settings.snapshot(), &state.registry.list(), &on, &inst.project_id) {
            return Err(already_covered(&main));
        }
    }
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

/// The dialog's read. A "No project" chat that is already a main chat is allowed through: it can
/// still move its work into a project.
pub fn preview(state: &Arc<DaemonState>, chat_id: &str) -> Result<Preview, String> {
    let inst = eligible(state, chat_id)?;
    let no_project = main_pointer::is_no_project_dir(&inst.cwd);
    if !no_project {
        admit_in_place(state, chat_id)?;
    }
    let settings = state.settings.snapshot();
    let project_name = settings
        .projects
        .iter()
        .find(|p| p.id == inst.project_id)
        .map(|p| p.name.clone())
        .or_else(|| inst.cwd.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| inst.cwd.display().to_string());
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

/// The checked switch itself. `forks` is whether the chat has a conversation to hand off.
/// Apart from the notice so a test can run it without waking a real `claude`.
fn flip(
    state: &DaemonState,
    chat_id: &str,
    hand_off: bool,
    forks: bool,
    accounts: &[crate::accounts::Account],
) -> Result<(), String> {
    let _one_at_a_time = FLIP.lock().unwrap_or_else(|p| p.into_inner());
    let inst = admit_in_place(state, chat_id)?;
    if hand_off {
        if inst.busy || inst.local_task_running {
            return Err("This chat is still working. Turn the hand-off off, or try once it is idle.".to_string());
        }
        if !forks {
            return Err("This chat has no conversation yet, so there is nothing to hand off.".to_string());
        }
    }
    super::set_mode(state, chat_id, true, accounts).map_err(|e| e.message)?;
    crate::sessions::chat_config::set_hand_off_owed(chat_id, hand_off);
    Ok(())
}

/// Makes `chat_id` the main chat of the folder it already runs in.
pub fn turn_into_main(
    state: &Arc<DaemonState>,
    chat_id: &str,
    hand_off: bool,
    accounts: &[crate::accounts::Account],
) -> Result<(), String> {
    let forks = hand_off && promote::forks(state, chat_id);
    flip(state, chat_id, hand_off, forks, accounts)?;
    if hand_off {
        ask_for_hand_off(state, chat_id);
    }
    Ok(())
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

        turn_into_main(&st, "tm-a", false, &[]).unwrap();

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
        turn_into_main(&st, "tm-main", false, &[]).unwrap();
        st.registry.set_hidden_at("tm-main", Some(AT.to_string()));

        let err = turn_into_main(&st, "tm-small", false, &[]).unwrap_err();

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
        turn_into_main(&st, "tm-home", false, &[]).unwrap();

        assert!(turn_into_main(&st, "tm-member", false, &[]).unwrap_err().contains("already has a main chat"));
        turn_into_main(&st, "tm-other", false, &[]).unwrap();
    }

    #[tokio::test]
    async fn an_ended_main_chat_no_longer_covers_its_project() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-old", "pa");
        chat(&st, "tm-new", "pa");
        turn_into_main(&st, "tm-old", false, &[]).unwrap();
        st.registry.mark_ended("tm-old", crate::types::EndReason::Manual, AT);

        turn_into_main(&st, "tm-new", false, &[]).unwrap();
    }

    #[tokio::test]
    async fn a_sub_and_a_chat_that_is_already_main_are_refused() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-parent", "pa");
        chat(&st, "tm-sub", "pa");
        st.registry.set_subchat_of("tm-sub", Some("tm-parent".to_string()));

        assert!(turn_into_main(&st, "tm-sub", false, &[]).unwrap_err().contains("sub"));
        turn_into_main(&st, "tm-parent", false, &[]).unwrap();
        assert!(turn_into_main(&st, "tm-parent", false, &[]).unwrap_err().contains("already a main chat"));
    }

    #[tokio::test]
    async fn a_hand_off_on_a_chat_with_no_conversation_is_refused_and_changes_nothing() {
        let _data = TempDataDir::new();
        let st = state(&["pa"], None);
        chat(&st, "tm-empty", "pa");

        let err = turn_into_main(&st, "tm-empty", true, &[]).unwrap_err();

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
        flip(&st, "tm-ho", true, true, &[]).unwrap();
        flip(&st, "tm-keep", false, false, &[]).unwrap();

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
        flip(&st, "tm-held", true, true, &[]).unwrap();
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
        flip(&st, "tm-off", true, true, &[]).unwrap();
        crate::daemon::repo_channel_wake::enqueue_notice(&st, "tm-off", hand_off_note());

        crate::daemon::subchats::set_mode(&st, "tm-off", false, &[]).unwrap();

        assert!(!withdraw_hand_off(&st, "tm-off"), "a chat that is no main chat must not be told to respawn");
        notice_delivered("tm-off", &hand_off_note());
        assert!(!crate::sessions::chat_config::hand_off_owed("tm-off"));
    }

    #[test]
    fn the_hand_off_note_names_the_respawn_tool_and_its_skill() {
        let note = hand_off_note();
        assert!(note.contains("`respawn`") && note.contains("respawn/SKILL.md"), "{note}");
    }
}
