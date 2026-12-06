use super::*;
use crate::daemon::session::new_session_map;
use crate::daemon::settings_cache::SettingsCache;
use crate::daemon::subchats::main_pointer::mode_on;
use crate::daemon::subchats::turn_main::turn_into_main;
use crate::daemon::subchats::TempDataDir;
use crate::settings::identity::test_support::non_ephemeral_tempdir;
use crate::types::{ProjectConfig, Settings};

const AT: &str = "2026-12-06T10:00:00Z";

fn state() -> Arc<DaemonState> {
    let raw = serde_json::json!({ "id": "pa", "path": env!("CARGO_MANIFEST_DIR"), "name": "Shop", "created_at": AT });
    let project: ProjectConfig = serde_json::from_value(raw).unwrap();
    let mut settings = Settings::default();
    settings.projects.push(project);
    DaemonState::new(new_session_map(), SettingsCache::new(settings))
}

fn chat(st: &DaemonState, id: &str) {
    st.registry.upsert_interactive(id, Path::new("."), "pa", AT);
}

fn row(st: &DaemonState, id: &str) -> Instance {
    st.registry.get(id).unwrap()
}

fn on(id: &str) -> bool {
    mode_on().contains(id)
}

/// A switch waiting in the chat's own folder, as a hand-off confirmed mid-turn leaves it.
fn waiting_hand_off() -> TurningMain {
    TurningMain { project_id: "pa".into(), project_name: "Shop".into(), hand_off: true, ..Default::default() }
}

async fn cards(st: &Arc<DaemonState>) -> usize {
    st.list_prompts().await.iter().filter(|p| p["payload"]["daemon_card"].as_bool() == Some(true)).count()
}

/// Lets the detached tasks a `nudge` started run to their end.
async fn settle(done: impl Fn() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn a_chat_mid_turn_is_a_main_chat_from_the_click_and_the_rest_waits() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-busy");
    st.registry.set_busy("pm-busy", true);

    assert!(turn_into_main(&st, "pm-busy", false, &[]).await.unwrap(), "something is left to do");

    assert!(on("pm-busy"), "it reads as a main chat at once");
    assert_eq!(st.settings.snapshot().projects[0].main_chat_id.as_deref(), Some("pm-busy"));
    assert!(waiting(&row(&st, "pm-busy")).is_some());
    run(&st, "pm-busy").await;
    assert!(waiting(&row(&st, "pm-busy")).is_some(), "the turn is still running");
    st.registry.set_busy("pm-busy", false);
    run(&st, "pm-busy").await;
    assert_eq!(row(&st, "pm-busy").turning_main, None);
    assert!(on("pm-busy"));
}

#[tokio::test]
async fn an_open_question_of_the_chat_holds_the_switch_until_it_is_answered() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-ask");
    st.add_prompt("q-1", "question-requested", serde_json::json!({ "session_id": "pm-ask" }), true).await;
    begin(&st, "pm-ask", waiting_hand_off());

    run(&st, "pm-ask").await;
    assert!(waiting(&row(&st, "pm-ask")).is_some(), "ending the chat now would lose the card");

    st.remove_prompt("q-1").await;
    run(&st, "pm-ask").await;
    assert_eq!(row(&st, "pm-ask").turning_main, None);
}

#[tokio::test]
async fn a_waiting_hand_off_survives_a_daemon_restart_and_the_tick_runs_it() {
    let _data = TempDataDir::new();
    let before = state();
    chat(&before, "pm-boot");
    crate::sessions::chat_config::set_subchats_on("pm-boot", true);
    begin(&before, "pm-boot", waiting_hand_off());
    let path = crate::settings::paths::interactive_sessions_file().unwrap();

    let after = state();
    crate::sessions::persistence::populate_registry(&after.registry, crate::sessions::persistence::load_snapshot(&path));
    assert_eq!(row(&after, "pm-boot").turning_main, Some(waiting_hand_off()));

    tick(&after).await;
    settle(|| row(&after, "pm-boot").turning_main.is_none()).await;

    assert_eq!(row(&after, "pm-boot").turning_main, None);
    assert!(crate::sessions::chat_config::hand_off_owed("pm-boot"), "it may respawn once");
    assert!(crate::daemon::subchats::turn_main::withdraw_hand_off(&after, "pm-boot"), "and it was told to");
}

#[tokio::test]
async fn turning_the_mode_off_calls_the_waiting_switch_off() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-off");
    st.registry.set_busy("pm-off", true);
    turn_into_main(&st, "pm-off", false, &[]).await.unwrap();

    crate::daemon::subchats::set_mode(&st, "pm-off", false, &[]).unwrap();

    assert_eq!(row(&st, "pm-off").turning_main, None);
}

#[tokio::test]
async fn a_move_confirmed_mid_turn_reads_as_that_projects_main_chat_and_a_failure_is_told() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-move");
    st.registry.set_busy("pm-move", true);
    let target = non_ephemeral_tempdir();

    let done = promote::promote_to_project(&st, "pm-move", target.path(), false).await.unwrap();

    assert!(matches!(done, promote::Outcome::Waiting { .. }), "{done:?}");
    let switch = waiting(&row(&st, "pm-move")).cloned().expect("the move is recorded");
    assert!(on("pm-move"), "it reads as a main chat at once");
    assert!(row(&st, "pm-move").ended_at.is_none() && row(&st, "pm-move").busy, "its turn is left alone");
    assert!(
        crate::daemon::subchats::turn_main::covering_main(&st, &switch.project_id, "someone-else").is_some(),
        "the target project counts as covered while the move is on its way"
    );
    chat(&st, "pm-second");
    let refused = promote::promote_to_project(&st, "pm-second", target.path(), false).await.unwrap_err().to_string();
    assert!(refused.contains("already has a main chat"), "{refused}");

    // The project gets a real main chat while the move waits, so the move cannot happen.
    st.registry.upsert_interactive("pm-rival", target.path(), &switch.project_id, AT);
    crate::sessions::chat_config::set_subchats_on("pm-rival", true);
    st.registry.set_busy("pm-move", false);
    run(&st, "pm-move").await;

    let failed = row(&st, "pm-move").turning_main.expect("kept to ask about");
    assert!(failed.failed.as_deref().is_some_and(|r| r.contains("already has a main chat")), "{failed:?}");
    assert!(!on("pm-move"), "it was no main chat before the click");
    assert!(cards::open_card_for(&st, CARD_KIND, "pm-move").await.is_some(), "Joe is told");
    tick(&st).await;
    assert_eq!(cards(&st).await, 1, "one card, however often the tick looks");

    apply_answer(&st, "pm-move", CardAnswer::Picked(LEAVE_IT.to_string()), &[]).await;
    assert_eq!(row(&st, "pm-move").turning_main, None);
}

#[tokio::test]
async fn a_new_attempt_takes_an_old_failure_card_down_and_does_not_wait_on_it() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-retry");
    fail(&st, "pm-retry", waiting_hand_off(), "no".into()).await;
    assert_eq!(cards(&st).await, 1);

    assert!(!turn_into_main(&st, "pm-retry", false, &[]).await.unwrap(), "nothing is left to wait for");

    assert_eq!(cards(&st).await, 0);
    assert_eq!(row(&st, "pm-retry").turning_main, None);
}

#[tokio::test]
async fn a_respawn_carries_a_waiting_move_to_the_fresh_chat() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-old");
    chat(&st, "pm-new");
    let switch = TurningMain { folder: Some("C:/code/shop".into()), ..waiting_hand_off() };
    begin(&st, "pm-old", switch.clone());

    crate::daemon::subchats::closing::carry_to_successor(&st, "pm-old", "pm-new").await;

    assert_eq!(row(&st, "pm-old").turning_main, None);
    assert_eq!(row(&st, "pm-new").turning_main, Some(switch));
}

#[cfg(windows)]
#[tokio::test]
async fn a_background_task_is_never_killed_for_the_switch_and_its_end_lets_it_run() {
    let _data = TempDataDir::new();
    let st = state();
    let (_child, session) =
        crate::daemon::lifecycle::probe::live_session(&st, "pm-bg", ("sonnet", "medium"), ("sonnet", "medium"));
    st.registry.set_turn_activity("pm-bg", TurnActivity::WaitingOnProcess);

    assert!(turn_into_main(&st, "pm-bg", false, &[]).await.unwrap());
    assert!(on("pm-bg"));

    // The next send would relaunch the child for the main chat's effort.
    assert!(!crate::daemon::lifecycle::refresh_stale_launch(&st, "pm-bg").await);
    tick(&st).await;
    assert!(!session.expected_exit.load(std::sync::atomic::Ordering::SeqCst), "the task's process is left alive");
    assert!(waiting(&row(&st, "pm-bg")).is_some());

    st.registry.set_turn_activity("pm-bg", TurnActivity::Idle);
    let gen = st.registry.current_turn_gen("pm-bg");
    crate::daemon::subchats::turn_end::turn_end_for(&st, "pm-bg", Some(&session), gen).await;
    settle(|| row(&st, "pm-bg").turning_main.is_none()).await;

    assert_eq!(row(&st, "pm-bg").turning_main, None, "the turn end carried it out");
}

#[cfg(windows)]
#[tokio::test]
async fn a_send_cannot_cut_a_waiting_turn_and_calling_off_never_costs_the_background_task() {
    let _data = TempDataDir::new();
    let st = state();
    let (_child, session) =
        crate::daemon::lifecycle::probe::live_session(&st, "pm-off-bg", ("sonnet", "medium"), ("sonnet", "medium"));
    st.registry.set_busy("pm-off-bg", true);
    st.add_prompt("perm-1", "permission-requested", serde_json::json!({ "session_id": "pm-off-bg" }), false).await;
    turn_into_main(&st, "pm-off-bg", false, &[]).await.unwrap();

    assert!(crate::daemon::lifecycle::launch_is_stale(&st, "pm-off-bg"), "the main chat wants a higher effort");
    assert!(!crate::daemon::lifecycle::refresh_stale_launch(&st, "pm-off-bg").await, "a card must not let it cut the turn");

    st.registry.set_busy("pm-off-bg", false);
    st.registry.set_turn_activity("pm-off-bg", TurnActivity::WaitingOnProcess);
    crate::daemon::subchats::set_mode(&st, "pm-off-bg", false, &[]).unwrap();

    assert_eq!(row(&st, "pm-off-bg").effort, "medium");
    assert!(!crate::daemon::lifecycle::launch_is_stale(&st, "pm-off-bg"), "so no send relaunches over the task");
    assert!(!session.expected_exit.load(std::sync::atomic::Ordering::SeqCst));
}

#[cfg(windows)]
#[tokio::test]
async fn the_tick_trusts_only_a_live_childs_own_word_that_it_is_free() {
    let _data = TempDataDir::new();
    let st = state();
    let (_child, _session) =
        crate::daemon::lifecycle::probe::live_session(&st, "pm-quiet", ("sonnet", "high"), ("sonnet", "high"));
    begin(&st, "pm-quiet", waiting_hand_off());

    tick(&st).await;
    settle(|| row(&st, "pm-quiet").turning_main.is_none()).await;
    assert!(waiting(&row(&st, "pm-quiet")).is_some(), "flags the watchdog may have cleared prove nothing");

    st.registry.set_turn_activity("pm-quiet", TurnActivity::Idle);
    tick(&st).await;
    settle(|| row(&st, "pm-quiet").turning_main.is_none()).await;
    assert_eq!(row(&st, "pm-quiet").turning_main, None);
}
