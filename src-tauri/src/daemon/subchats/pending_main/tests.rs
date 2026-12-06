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

fn reads_as_main(st: &DaemonState, id: &str) -> bool {
    shown_as_main(st).iter().any(|i| i == id)
}

#[tokio::test]
async fn a_chat_mid_turn_only_reads_as_a_main_chat_until_its_turn_ends() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-busy");
    chat(&st, "pm-other");
    st.registry.set_busy("pm-busy", true);
    let before = row(&st, "pm-busy").effort;

    assert!(turn_into_main(&st, "pm-busy", false, &[]).await.unwrap(), "something is left to do");

    assert!(reads_as_main(&st, "pm-busy"), "every client draws it as a main chat at once");
    assert!(!on("pm-busy"), "but it is still the chat it was");
    assert_eq!(row(&st, "pm-busy").effort, before);
    assert_eq!(st.settings.snapshot().projects[0].main_chat_id, None);
    assert!(turn_into_main(&st, "pm-other", false, &[]).await.is_err(), "its project is spoken for");
    assert!(turn_into_main(&st, "pm-busy", false, &[]).await.is_err(), "and so is the chat");
    run(&st, "pm-busy").await;
    assert!(!on("pm-busy"), "the turn is still running");

    st.registry.set_busy("pm-busy", false);
    run(&st, "pm-busy").await;

    assert_eq!(row(&st, "pm-busy").turning_main, None);
    assert!(on("pm-busy"));
    assert_eq!(st.settings.snapshot().projects[0].main_chat_id.as_deref(), Some("pm-busy"));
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
async fn an_open_question_holds_only_a_switch_that_asks_the_chat_for_something() {
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-quiet");
    st.add_prompt("q-2", "question-requested", serde_json::json!({ "session_id": "pm-quiet" }), true).await;
    begin(&st, "pm-quiet", TurningMain { hand_off: false, ..waiting_hand_off() });

    run(&st, "pm-quiet").await;

    assert_eq!(row(&st, "pm-quiet").turning_main, None, "nothing is asked of the chat, so its card is safe");
    assert!(on("pm-quiet"));
}

#[tokio::test]
async fn a_switch_called_off_or_busy_again_since_the_caller_looked_is_not_carried_out() {
    use crate::daemon::subchats::turn_main::apply_waiting;
    let _data = TempDataDir::new();
    let st = state();
    chat(&st, "pm-late");
    assert_eq!(apply_waiting(&st, "pm-late", &[]).unwrap(), None, "nothing waits: Joe called it off");
    assert!(!on("pm-late"));

    begin(&st, "pm-late", waiting_hand_off());
    st.registry.set_busy("pm-late", true);
    assert_eq!(apply_waiting(&st, "pm-late", &[]).unwrap(), None, "a turn began after the caller looked");
    assert!(!on("pm-late") && waiting(&row(&st, "pm-late")).is_some(), "it keeps waiting");

    st.registry.set_busy("pm-late", false);
    assert_eq!(apply_waiting(&st, "pm-late", &[]).unwrap(), Some(true));
    assert!(on("pm-late"));
}

#[tokio::test]
async fn a_waiting_hand_off_survives_a_daemon_restart_and_the_tick_runs_it() {
    let _data = TempDataDir::new();
    let before = state();
    chat(&before, "pm-boot");
    begin(&before, "pm-boot", waiting_hand_off());
    let path = crate::settings::paths::interactive_sessions_file().unwrap();

    let after = state();
    crate::sessions::persistence::populate_registry(&after.registry, crate::sessions::persistence::load_snapshot(&path));
    assert_eq!(row(&after, "pm-boot").turning_main, Some(waiting_hand_off()));

    tick(&after).await;
    settle(|| row(&after, "pm-boot").turning_main.is_none()).await;

    assert_eq!(row(&after, "pm-boot").turning_main, None);
    assert!(on("pm-boot"), "the switch happened");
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
    st.registry.set_busy("pm-off", false);
    run(&st, "pm-off").await;
    assert!(!on("pm-off") && !reads_as_main(&st, "pm-off"));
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
    assert!(reads_as_main(&st, "pm-move"), "it reads as a main chat at once");
    assert!(!on("pm-move"), "but it is still the chat it was");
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
    assert!(!reads_as_main(&st, "pm-move"), "it stops reading as one");
    assert!(cards::open_card_for(&st, CARD_KIND, "pm-move").await.is_some(), "Joe is told");
    tick(&st).await;
    assert_eq!(cards(&st).await, 1, "one card, however often the tick looks");

    apply_answer(&st, "pm-move", CardAnswer::Picked(LEAVE_IT.to_string())).await;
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
async fn a_respawn_carries_a_waiting_switch_to_the_fresh_chat() {
    let _data = TempDataDir::new();
    let st = state();
    for id in ["pm-old", "pm-new", "pm-here", "pm-here-next"] {
        chat(&st, id);
    }
    let switch = TurningMain { folder: Some("C:/code/shop".into()), ..waiting_hand_off() };
    begin(&st, "pm-old", switch.clone());
    begin(&st, "pm-here", waiting_hand_off());

    crate::daemon::subchats::closing::carry_to_successor(&st, "pm-old", "pm-new").await;
    crate::daemon::subchats::closing::carry_to_successor(&st, "pm-here", "pm-here-next").await;

    assert_eq!(row(&st, "pm-old").turning_main, None);
    assert_eq!(row(&st, "pm-new").turning_main, Some(switch));
    let here = row(&st, "pm-here-next").turning_main.expect("it still becomes the main chat");
    assert!(!here.hand_off, "the respawn was already the fresh start");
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
    assert!(reads_as_main(&st, "pm-bg"));

    // Nothing about the chat changed, so no send relaunches over the task.
    assert!(!crate::daemon::lifecycle::launch_is_stale(&st, "pm-bg"));
    tick(&st).await;
    assert!(!session.expected_exit.load(std::sync::atomic::Ordering::SeqCst), "the task's process is left alive");
    assert!(waiting(&row(&st, "pm-bg")).is_some());

    st.registry.set_turn_activity("pm-bg", TurnActivity::Idle);
    let gen = st.registry.current_turn_gen("pm-bg");
    crate::daemon::subchats::turn_end::turn_end_for(&st, "pm-bg", Some(&session), gen).await;
    settle(|| row(&st, "pm-bg").turning_main.is_none()).await;

    assert_eq!(row(&st, "pm-bg").turning_main, None, "the turn end carried it out");
    assert!(on("pm-bg"));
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
