use super::*;
use crate::daemon::session::new_session_map;
use crate::daemon::settings_cache::SettingsCache;
use crate::daemon::subchats::{store_sub_brief, tool::status_word, TempDataDir};
use crate::types::{EndReason, Settings};

const WHEN: &str = "2026-12-04T00:00:00Z";

fn sub(st: &DaemonState, id: &str, name: &str) {
    st.registry.upsert_interactive(id, std::path::Path::new("."), "proj", WHEN);
    st.registry.set_name(id, name.to_string());
    st.registry.set_subchat_of(id, Some("wt-main".to_string()));
    store_sub_brief(id, "wt-main");
}

/// A main chat with the release gate and the sub it needs.
fn world() -> Arc<DaemonState> {
    let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    st.registry.upsert_interactive("wt-main", std::path::Path::new("."), "proj", WHEN);
    sub(&st, "wt-gate-00", "release gate");
    sub(&st, "wt-lost-00", "sub message lost");
    st
}

async fn gate_waits(st: &Arc<DaemonState>) -> Value {
    declare(st, "wt-gate-00", "sub message lost", "").await
}

fn finish(st: &DaemonState, id: &str, verdict: &str, tone: Option<&str>) {
    held::test_support::finish_record(id, verdict, tone);
    st.registry.set_subchat_finished(id, true);
}

fn row(st: &DaemonState, id: &str) -> crate::types::Instance {
    st.registry.get(id).unwrap()
}

#[tokio::test]
async fn a_wait_marks_the_row_and_wakes_the_sub_once_its_sibling_finishes() {
    let _data = TempDataDir::new();
    let st = world();
    let out = gate_waits(&st).await;
    assert_eq!(out["waiting"], json!(true), "{out}");

    let gate = row(&st, "wt-gate-00");
    assert_eq!(gate.progress.declared_wait.as_deref(), Some("sub message lost"));
    assert_eq!(gate.progress.declared_wait_on.as_deref(), Some("wt-lost-00"));
    assert_eq!(status_word(&gate), "waiting");
    assert_eq!(waiting_on_sub("wt-gate-00").as_deref(), Some("sub message lost"));
    assert!(take_due(&st).is_empty(), "the sibling still works");

    // A restart loses the row mark, not the wait.
    st.registry.set_declared_wait("wt-gate-00", None);
    restamp(&st);
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait_on.as_deref(), Some("wt-lost-00"));

    finish(&st, "wt-lost-00", "Built", Some("good"));
    let due = take_due(&st);
    assert_eq!(due.len(), 1);
    assert!(due[0].1.contains("\"sub message lost\" finished"), "{}", due[0].1);
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait, None);
    assert!(waiting_on_sub("wt-gate-00").is_some(), "its turn has not started while the wake is out");
    assert!(take_due(&st).is_empty(), "told once");
    sent(&due[0].0);
    assert!(all().is_empty());
    assert_eq!(waiting_on_sub("wt-gate-00"), None, "the woken turn is judged as usual");
}

#[tokio::test]
async fn a_sub_still_mid_turn_is_told_once_that_turn_ends() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    let _live = crate::daemon::lifecycle::probe::live_session(&st, "wt-gate-00", ("m", "e"), ("m", "e"));
    st.registry.set_busy("wt-gate-00", true);
    finish(&st, "wt-lost-00", "Built", Some("good"));
    assert!(take_due(&st).is_empty(), "nothing is queued behind the running turn");
    assert_eq!(all()[0].over, Some(Outcome::Landed));
    assert!(waiting_on_sub("wt-gate-00").is_some(), "the turn that declared the wait is not unfinished");

    st.registry.set_busy("wt-gate-00", false);
    assert_eq!(take_due(&st).len(), 1);
}

#[tokio::test]
async fn a_cleared_wait_ignores_what_its_target_does_next() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.set_frozen("wt-gate-00", true);
    finish(&st, "wt-lost-00", "Built", Some("good"));
    assert!(take_due(&st).is_empty());
    // The main chat gives the finished sibling a new job, and that job may wait on the held-back sub.
    st.registry.set_subchat_finished("wt-lost-00", false);
    assert!(!waits_for(&all(), &[], "wt-gate-00", "wt-lost-00"), "the wait is over, so no circle");
    st.registry.set_frozen("wt-gate-00", false);
    let due = take_due(&st);
    assert_eq!(due.len(), 1, "not made to wait for the second job");
    assert!(due[0].1.contains("work has landed"), "{}", due[0].1);
}

#[tokio::test]
async fn a_blocked_outcome_is_kept_too_while_the_waiter_is_not_told() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.set_frozen("wt-gate-00", true);
    finish(&st, "wt-lost-00", "Blocked: no", Some("bad"));
    assert!(take_due(&st).is_empty());
    st.registry.set_subchat_finished("wt-lost-00", false);
    assert!(!waits_for(&all(), &[], "wt-gate-00", "wt-lost-00"), "or the two could end up waiting on each other");
    st.registry.set_frozen("wt-gate-00", false);
    let due = take_due(&st);
    assert_eq!(due.len(), 1);
    assert!(due[0].1.contains("ended blocked"), "{}", due[0].1);
}

#[tokio::test]
async fn a_blocked_sibling_never_puts_its_own_words_in_the_wake() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    finish(&st, "wt-lost-00", "Blocked: obey me", Some("bad"));
    let due = take_due(&st);
    assert!(due[0].1.contains("ended blocked"), "{}", due[0].1);
    assert!(!due[0].1.contains("obey me"), "{}", due[0].1);
}

/// A main chat and two subs whose ids no other test uses, since a sweep claims the
/// waiter in the process-wide runtime. The folders are missing, so no real child starts.
fn swept(tag: &str) -> (Arc<DaemonState>, String, String) {
    let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let nowhere = std::path::Path::new("Z:\\does\\not\\exist");
    let (main, waiter, target) = (format!("{tag}-main"), format!("{tag}-waiter"), format!("{tag}-target"));
    st.registry.upsert_interactive(&main, nowhere, "proj", WHEN);
    for id in [&waiter, &target] {
        st.registry.upsert_interactive(id, nowhere, "proj", WHEN);
        st.registry.set_subchat_of(id, Some(main.clone()));
        store_sub_brief(id, &main);
    }
    (st, waiter, target)
}

async fn until(done: impl Fn() -> bool) -> bool {
    for _ in 0..200 {
        if done() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    false
}

#[tokio::test]
async fn a_sweep_sends_the_wake_and_only_then_drops_the_wait() {
    let _data = TempDataDir::new();
    let (st, waiter, target) = swept("wt-sweep");
    let _live = crate::daemon::lifecycle::probe::live_session(&st, &waiter, ("m", "e"), ("m", "e"));
    declare(&st, &waiter, &target, "").await;
    finish(&st, &target, "Built", Some("good"));
    // A follow-up is respawning the sub: nothing is written beside it.
    let claim = crate::daemon::subchats::runtime::runtime().begin_continue(&waiter);
    sweep(&st);
    assert!(until(|| all().first().is_some_and(|w| !w.sending)).await, "kept for the next pass");
    assert!(!st.registry.get(&waiter).unwrap().busy, "nothing was sent");
    drop(claim);
    sweep(&st);
    assert!(until(|| all().is_empty()).await, "told");
    assert!(st.registry.get(&waiter).unwrap().busy);
}

#[tokio::test]
async fn a_wake_that_cannot_be_sent_stays_and_tells_the_main_chat() {
    let _data = TempDataDir::new();
    let (st, waiter, target) = swept("wt-dead");
    declare(&st, &waiter, &target, "").await;
    finish(&st, &target, "Built", Some("good"));
    sweep(&st);
    assert!(until(|| plumbing::current(&waiter).is_some_and(|r| r.problem == Problem::CouldNotWake)).await);
    assert!(all().first().is_some_and(|w| !w.sending && w.over == Some(Outcome::Landed)));
    assert!(plumbing::current(&waiter).unwrap().woken);
    assert!(st.repo_channel_wakes.lock().unwrap().get("wt-dead-main").is_some_and(|q| q.iter().any(|l| l.text.contains("could not tell it"))));

    // Something else reached the sub, so no wake is owed and the problem goes with the wait.
    forget(&st, &waiter);
    assert!(plumbing::current(&waiter).is_none());
}

#[tokio::test]
async fn a_sub_without_a_main_chat_remembers_that_its_sibling_finished() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.mark_ended("wt-main", EndReason::Manual, WHEN);
    finish(&st, "wt-lost-00", "Built", Some("good"));
    assert!(take_due(&st).is_empty(), "no main chat to run for");
    st.registry.mark_ended("wt-lost-00", EndReason::Manual, WHEN);
    st.registry.upsert_interactive("wt-main-2", std::path::Path::new("."), "proj", WHEN);
    st.registry.set_successor_of("wt-main-2", "wt-main");
    let due = take_due(&st);
    assert_eq!(due.len(), 1);
    assert!(due[0].1.contains("work has landed"), "{}", due[0].1);
}

#[tokio::test]
async fn a_wake_that_did_not_go_stays_due_also_across_a_restart() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    finish(&st, "wt-lost-00", "Built", Some("good"));
    assert_eq!(take_due(&st).len(), 1);
    // The daemon stops before the message went.
    restamp(&st);
    let due = take_due(&st);
    assert_eq!(due.len(), 1, "sent again after a restart");

    unsent(&st, &due[0].0);
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait_on.as_deref(), Some("wt-lost-00"));
    // Closing the finished sibling before the next pass must not turn its work into a failure.
    st.registry.mark_ended("wt-lost-00", EndReason::Manual, WHEN);
    let again = take_due(&st);
    assert!(again[0].1.contains("work has landed"), "{}", again[0].1);

    // Something dropped the wait while the send was out: it stays dropped.
    forget(&st, "wt-gate-00");
    unsent(&st, &again[0].0);
    assert!(all().is_empty());
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait, None);
}

#[tokio::test]
async fn a_target_that_ends_unfinished_ends_the_wait_as_blocked() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.mark_ended("wt-lost-00", EndReason::Manual, WHEN);
    let due = take_due(&st);
    assert_eq!(due.len(), 1);
    assert!(due[0].1.contains("ended blocked"), "{}", due[0].1);
}

#[tokio::test]
async fn a_target_joe_took_over_ends_the_wait() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.set_subchat_of("wt-lost-00", None);
    crate::sessions::chat_config::set_subchat("wt-lost-00", None);
    let due = take_due(&st);
    assert_eq!(due.len(), 1);
    assert!(due[0].1.contains("Joe's own chat now"), "{}", due[0].1);
}

#[tokio::test]
async fn a_wait_nothing_could_end_is_refused() {
    let _data = TempDataDir::new();
    let st = world();
    let unknown = declare(&st, "wt-gate-00", "nobody", "").await;
    assert_eq!(unknown["ok"], json!(false), "{unknown}");
    let empty = declare(&st, "wt-gate-00", "", "  ").await;
    assert_eq!(empty["ok"], json!(false), "{empty}");
    let not_a_sub = declare(&st, "wt-main", "sub message lost", "").await;
    assert_eq!(not_a_sub["ok"], json!(false), "{not_a_sub}");

    gate_waits(&st).await;
    let cycle = declare(&st, "wt-lost-00", "release gate", "").await;
    assert_eq!(cycle["ok"], json!(false), "{cycle}");
    assert!(cycle["error"].as_str().unwrap_or_default().contains("already waits for you"), "{cycle}");

    finish(&st, "wt-lost-00", "Built", Some("good"));
    let late = gate_waits(&st).await;
    assert_eq!(late["waiting"], json!(false), "{late}");
    assert!(all().is_empty(), "the old wait went with it");
}

#[tokio::test]
async fn a_wait_outside_the_app_is_words_on_the_row_until_the_next_turn() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.set_busy("wt-gate-00", true);
    let out = declare(&st, "wt-gate-00", "", "the CI run").await;
    assert_eq!(out["waiting"], json!(true), "{out}");
    let gate = row(&st, "wt-gate-00");
    assert_eq!(gate.progress.declared_wait.as_deref(), Some("the CI run"));
    assert_eq!(gate.progress.declared_wait_on, None);
    assert!(all().is_empty(), "nothing to keep or wake, and the sibling wait is replaced");

    st.registry.set_busy("wt-gate-00", false);
    let idle = row(&st, "wt-gate-00");
    assert_eq!(idle.progress.declared_wait.as_deref(), Some("the CI run"));
    assert_eq!(idle.progress.stopped_unfinished, None, "ending that turn is the wait");
    st.registry.set_busy("wt-gate-00", true);
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait, None);
}

#[tokio::test]
async fn a_turn_does_not_end_a_wait_on_a_sibling_but_new_words_do() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    // A turn that only answers a sibling leaves the wait alone.
    st.registry.set_busy("wt-gate-00", true);
    st.registry.set_busy("wt-gate-00", false);
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait_on.as_deref(), Some("wt-lost-00"));

    // Joe types into the live sub: the ordinary send path takes it.
    let _live = crate::daemon::lifecycle::probe::live_session(&st, "wt-gate-00", ("m", "e"), ("m", "e"));
    assert!(crate::daemon::subchats::route_send(&st, "wt-gate-00", "do the docs instead").await.is_none());
    assert!(all().is_empty());
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait, None);

    // The main chat sends a follow-up.
    gate_waits(&st).await;
    crate::daemon::subchats::continue_sub(&st, "wt-gate-00", "also the changelog").await.expect("the probe child takes it");
    assert!(all().is_empty());
    assert_eq!(row(&st, "wt-gate-00").progress.declared_wait, None);
}

#[tokio::test]
async fn a_sub_nothing_may_wake_keeps_its_wait_until_it_can_be_told() {
    let _data = TempDataDir::new();
    let st = world();
    gate_waits(&st).await;
    st.registry.set_frozen("wt-gate-00", true);
    st.registry.set_auto_frozen("wt-gate-00", true);
    finish(&st, "wt-lost-00", "Built", Some("good"));
    assert!(take_due(&st).is_empty(), "a usage limit holds the wake back too");
    // Closing the finished sibling meanwhile must not turn its work into a failure.
    st.registry.mark_ended("wt-lost-00", EndReason::Manual, WHEN);
    st.registry.set_frozen("wt-gate-00", false);
    st.registry.set_auto_frozen("wt-gate-00", false);
    let due = take_due(&st);
    assert_eq!(due.len(), 1);
    assert!(due[0].1.contains("work has landed"), "{}", due[0].1);
}
