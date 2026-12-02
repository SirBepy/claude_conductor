use super::*;
use crate::daemon::session::new_session_map;
use crate::daemon::settings_cache::SettingsCache;
use crate::daemon::state::DaemonState;
use crate::types::Settings;

fn blocked_status(account_id: &str) -> crate::accounts::ApiCreditStatus {
    crate::accounts::ApiCreditStatus {
        account_id: account_id.into(),
        blocked: true,
        block_reason: Some("API credit for this cycle is used up, expires 2026-11-02".into()),
        ..Default::default()
    }
}

#[test]
fn api_credit_gate_refuses_a_blocked_account_by_registry_binding() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let settings = std::sync::Mutex::new(Settings::default());
    for sid in ["on-api", "on-sub", "unbound"] {
        state.registry.record_interactive_session(sid, std::path::Path::new("/tmp/x"), &settings, "2026-10-26T00:00:00Z");
    }
    state.registry.set_account("on-api", "api-1");
    state.registry.set_account("on-sub", "sub-1");
    crate::daemon::api_credit::store(&state, blocked_status("api-1"));

    let err = refuse_if_api_credit_blocked(&state, "on-api").expect_err("blocked account must refuse");
    assert!(matches!(err, LifecycleError::ApiCreditBlocked(_)), "{err:?}");
    assert!(err.to_string().starts_with("API_CREDIT_BLOCKED: API credit for this cycle is used up"), "{err}");
    assert!(refuse_if_api_credit_blocked(&state, "on-sub").is_ok(), "another account is untouched");
    assert!(refuse_if_api_credit_blocked(&state, "unbound").is_ok(), "no account bound: unknown never blocks");
    assert!(refuse_if_api_credit_blocked(&state, "ghost").is_ok(), "unknown session is the caller's NotFound");

    // Lifting the block (a new cycle, a raised limit) lets turns through again.
    let mut ok = blocked_status("api-1");
    ok.blocked = false;
    ok.block_reason = None;
    crate::daemon::api_credit::store(&state, ok);
    assert!(refuse_if_api_credit_blocked(&state, "on-api").is_ok());
}

/// 2026-11-13: a chat started on an API-credit account that ran out, then moved
/// to another account, refused every "continue" with API_CREDIT_BLOCKED: the
/// gate read the old child's account, which only the respawn behind the gate
/// replaces. The chat's registry account (where the next turn runs) decides.
#[cfg(windows)]
#[tokio::test]
async fn api_credit_gate_follows_an_account_move_not_the_stale_child() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    // The probe child runs under the account "acct".
    let (_child, _session) = probe::live_session(&state, "moved", ("opus", "high"), ("opus", "high"));
    crate::daemon::api_credit::store(&state, blocked_status("acct"));
    state.registry.set_account("moved", "acct");
    assert!(refuse_if_api_credit_blocked(&state, "moved").is_err(), "still on the blocked account");

    state.registry.set_account("moved", "sub-1");
    assert!(refuse_if_api_credit_blocked(&state, "moved").is_ok(), "moved off it: the send must reach the respawn");

    // The other direction: a move ONTO a blocked account refuses before the respawn.
    state.registry.set_account("moved", "api-2");
    crate::daemon::api_credit::store(&state, blocked_status("api-2"));
    assert!(refuse_if_api_credit_blocked(&state, "moved").is_err());
}

#[tokio::test]
async fn a_blocked_api_credit_chat_refuses_before_any_respawn() {
    // The session is not live, so an unguarded send would try to respawn
    // it (and fail with CwdMissing for this bogus cwd). The gate must win.
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    state.registry.upsert_interactive("blocked-sid", std::path::Path::new("Z:\\does\\not\\exist"), "p", "2026-10-26T00:00:00Z");
    state.registry.set_account("blocked-sid", "api-1");
    crate::daemon::api_credit::store(&state, blocked_status("api-1"));

    let r = send_message_with_respawn(&state, "blocked-sid", "hi", false).await;
    assert!(matches!(r, Err(LifecycleError::ApiCreditBlocked(_))), "{r:?}");
}

#[test]
fn launch_differs_reads_empty_as_the_spawn_default() {
    assert!(!launch_differs("opus", "high", "opus", "high"));
    assert!(!launch_differs("opus", "high", "", ""), "an unrecorded pair respawns as opus/high");
    assert!(launch_differs("opus", "high", "sonnet", "high"), "a model pick is a change");
    assert!(launch_differs("opus", "high", "opus", "max"), "an effort pick is a change");
    assert!(!launch_differs("sonnet", "low", "sonnet", "low"), "picking the original back cancels it");
}

#[test]
fn model_effort_or_default_fills_only_the_empty_half() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    state.registry.upsert_interactive("s", std::path::Path::new("/tmp/x"), "p", "2026-11-08T00:00:00Z");
    state.registry.set_model_effort("s", "", "");
    let inst = state.registry.get("s").unwrap();
    assert_eq!(model_effort_or_default(&inst), (SPAWN_DEFAULT_MODEL.to_string(), SPAWN_DEFAULT_EFFORT.to_string()));
    state.registry.set_model_effort("s", "sonnet", "");
    let inst = state.registry.get("s").unwrap();
    assert_eq!(model_effort_or_default(&inst), ("sonnet".to_string(), SPAWN_DEFAULT_EFFORT.to_string()));
}

#[test]
fn the_spawn_default_pair_is_never_a_launch_change() {
    assert!(!launch_differs(SPAWN_DEFAULT_MODEL, SPAWN_DEFAULT_EFFORT, "", ""));
    assert!(!launch_differs("", "", SPAWN_DEFAULT_MODEL, SPAWN_DEFAULT_EFFORT));
}

#[test]
fn only_a_chat_mid_turn_with_no_card_open_would_lose_its_turn_to_a_respawn() {
    assert!(respawn_would_kill_a_turn(true, false), "a running turn dies with the child");
    assert!(!respawn_would_kill_a_turn(false, false), "idle: nothing runs");
    assert!(!respawn_would_kill_a_turn(true, true), "a question card parks the child, nothing runs");
    assert!(!respawn_would_kill_a_turn(false, true));
}

#[test]
fn a_stale_pick_is_applied_on_the_next_send_unless_a_turn_is_running() {
    // (busy, has_prompt, stale)
    assert!(stale_respawn_due(false, false, true), "idle chat: the send applies the pick");
    assert!(stale_respawn_due(true, true, true), "open question card: the send applies the pick");
    assert!(!stale_respawn_due(true, false, true), "mid-turn: refused as busy, the child is left alone");
    assert!(!stale_respawn_due(false, false, false), "nothing pending");
    assert!(!stale_respawn_due(true, true, false));
    assert!(!stale_respawn_due(true, false, false));
}

/// The live-child cases below read `expected_exit` as "a respawn was
/// attempted": the respawn itself cannot complete here (it would start
/// `claude`), so it fails at the cwd check after the kill.
#[cfg(windows)]
async fn refresh_with(busy: bool, card: bool, stale: bool) -> (bool, bool) {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let registry_pair = if stale { ("sonnet", "low") } else { ("opus", "high") };
    let (_child, session) = probe::live_session(&state, "s", ("opus", "high"), registry_pair);
    state.registry.set_busy("s", busy);
    if card {
        state.add_prompt("p1", "question-requested", serde_json::json!({"session_id": "s", "seq": 1}), false).await;
    }
    let returned = refresh_stale_launch(&state, "s").await;
    (returned, session.expected_exit.load(std::sync::atomic::Ordering::SeqCst))
}

#[cfg(windows)]
#[tokio::test]
async fn refresh_stale_launch_respawns_an_idle_chat_and_one_parked_on_a_card() {
    assert!(refresh_with(false, false, true).await.1, "idle and stale: the send applies the pick");
    assert!(refresh_with(true, true, true).await.1, "a question card open: nothing runs, the send applies the pick");
}

#[cfg(windows)]
#[tokio::test]
async fn refresh_stale_launch_refuses_a_chat_mid_turn_without_a_card() {
    assert_eq!(refresh_with(true, false, true).await, (false, false), "the running turn must not be killed");
}

#[cfg(windows)]
#[tokio::test]
async fn refresh_stale_launch_leaves_a_chat_running_its_pick_alone() {
    assert_eq!(refresh_with(false, false, false).await, (false, false));
}

/// Every daemon-originated send door applies a pending pick before it writes:
/// each is called on an idle chat whose child runs opus/high while the registry
/// holds sonnet/low, and `expected_exit` shows the respawn was attempted.
#[cfg(windows)]
#[tokio::test]
async fn every_respawning_send_door_applies_a_pending_pick_first() {
    for door in 0..3 {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_child, session) = probe::live_session(&state, "s", ("opus", "high"), ("sonnet", "low"));
        let _ = match door {
            0 => send_message_with_respawn(&state, "s", "hi", false).await,
            1 => send_message_with_respawn_and_author(&state, "s", "hi", "jarvis").await,
            _ => send_message_with_respawn_meta_and_author(&state, "s", "hi", "peer").await,
        };
        assert!(
            session.expected_exit.load(std::sync::atomic::Ordering::SeqCst),
            "send door {door} wrote into a child on the stale pick"
        );
    }
}

/// A child stopped on purpose stays in the map until its pump reaps it. A message
/// written into it is lost, so the send waits and takes the respawn path.
#[cfg(windows)]
#[tokio::test]
async fn a_send_never_writes_into_a_child_that_is_being_stopped() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let (_child, session) = probe::live_session(&state, "s", ("opus", "high"), ("opus", "high"));
    session.expected_exit.store(true, std::sync::atomic::Ordering::SeqCst);
    let reaper = {
        let state = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            state.sessions.remove("s");
        })
    };

    let sent = send_message_with_respawn(&state, "s", "hi", false).await;

    assert!(sent.is_err(), "written into the dying child instead of respawning: {sent:?}");
    reaper.await.unwrap();
}

/// 2026-11-13: a rate-limited chat keeps its child alive on the exhausted
/// account. After Joe moved it to another account, every send still went into
/// that child, was rejected again, and re-froze the chat. The account is a
/// launch-only pick like model/effort, so the next send must respawn.
#[cfg(windows)]
#[tokio::test]
async fn a_moved_account_makes_the_live_child_stale_and_the_next_send_respawns() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let (_child, session) = probe::live_session(&state, "s", ("opus", "high"), ("opus", "high"));
    assert!(!launch_is_stale(&state, "s"), "no account recorded: the child already runs the default");
    // The probe child runs on "acct"; the registry agrees until the move.
    state.registry.set_account("s", "acct");
    assert!(!launch_is_stale(&state, "s"), "same account, same pair: nothing pending");

    state.registry.set_account("s", "other-acct");
    assert!(launch_is_stale(&state, "s"), "the child still runs the old account's config dir");

    let _ = send_message_with_respawn(&state, "s", "continue", true).await;
    assert!(
        session.expected_exit.load(std::sync::atomic::Ordering::SeqCst),
        "the send wrote into the child on the old account instead of respawning"
    );
}

#[test]
fn launch_is_stale_is_false_without_a_live_child() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    state.registry.upsert_interactive("s", std::path::Path::new("/tmp/x"), "p", "2026-11-04T00:00:00Z");
    state.registry.set_model_effort("s", "sonnet", "low");
    assert!(!launch_is_stale(&state, "s"), "no live child means the next spawn already uses the pick");
}

#[test]
fn refuse_if_busy_only_refuses_a_mid_turn_session() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let settings = std::sync::Mutex::new(Settings::default());
    state.registry.record_interactive_session(
        "s",
        std::path::Path::new("/tmp/x"),
        &settings,
        "2026-09-03T00:00:00Z",
    );

    assert!(refuse_if_busy(&state, "s").is_ok(), "an idle session must accept a send");
    assert!(refuse_if_busy(&state, "ghost").is_ok(), "an unknown session is NotFound's call, not ours");

    state.registry.set_busy("s", true);
    let err = refuse_if_busy(&state, "s").expect_err("a mid-turn session must be refused");
    assert!(
        err.to_string().starts_with("SESSION_BUSY:"),
        "the frontend re-stage path keys off this prefix: {err}"
    );
}

/// Holds the env lock with `CC_DATA_DIR` on a temp dir, where the idle freeze keeps its marks.
struct OwnData {
    _lock: std::sync::MutexGuard<'static, ()>,
    _dir: tempfile::TempDir,
}

impl OwnData {
    fn new() -> Self {
        let lock = crate::util::env_lock();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("CC_DATA_DIR", dir.path());
        Self { _lock: lock, _dir: dir }
    }
}

impl Drop for OwnData {
    fn drop(&mut self) {
        std::env::remove_var("CC_DATA_DIR");
    }
}

#[tokio::test]
async fn only_a_non_durable_open_card_holds_a_live_call() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let sid = serde_json::json!({ "session_id": "s" });
    assert!(!holds_live_call(&state, "s").await);
    state.add_prompt("q", "question-requested", sid.clone(), true).await;
    assert!(has_open_prompt(&state, "s").await, "any card still counts for the callers that ask about all of them");
    assert!(!holds_live_call(&state, "s").await, "a durable question card parks no call: its turn ended when it posted");
    state.add_prompt("other", "permission-requested", serde_json::json!({ "session_id": "t" }), false).await;
    assert!(!holds_live_call(&state, "s").await, "another chat's card is not this chat's");
    state.add_prompt("quiet", "permission-requested", serde_json::json!({ "session_id": "s", "quiet": true }), false).await;
    assert!(!holds_live_call(&state, "s").await, "a quiet card asks for nothing");
    state.add_prompt("p", "permission-requested", sid.clone(), false).await;
    assert!(holds_live_call(&state, "s").await);
    state.remove_prompt("p").await;
    state.add_prompt("sec", "secret-requested", sid, false).await;
    assert!(holds_live_call(&state, "s").await, "a secret card blocks its child too");
}

#[tokio::test]
async fn the_frozen_guard_wakes_an_idle_freeze_and_refuses_a_limit_or_manual_one() {
    let _data = OwnData::new();
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    for id in ["idle", "limit", "manual", "restarted", "live"] {
        state.registry.upsert_interactive(id, std::path::Path::new("C:/p"), "p", "2026-11-16T10:00:00Z");
        state.registry.set_account(id, "acct");
    }
    for id in ["idle", "limit", "manual", "restarted"] {
        state.registry.set_frozen(id, true);
    }
    for id in ["idle", "limit", "restarted"] {
        state.registry.set_auto_frozen(id, true);
    }
    assert!(crate::daemon::subchats::idle_freeze::mark("idle"));
    assert!(crate::daemon::subchats::idle_freeze::mark("limit"));
    state.registry.set_rate_limited_for_account("acct", 4_000_000_000, "five_hour");
    state.registry.mark_rate_limit_refused("limit");

    assert!(spawn::refuse_if_frozen(&state, "idle").is_ok(), "the sweep's own freeze cancelled nothing");
    let woke = state.registry.get("idle").unwrap();
    assert!(!woke.frozen && !woke.auto_frozen, "and it is woken, so the spawn that follows is not refused again");
    for id in ["limit", "manual", "restarted"] {
        let r = spawn::refuse_if_frozen(&state, id);
        assert!(matches!(r, Err(LifecycleError::Frozen(_))), "{id}: {r:?}");
        assert!(state.registry.get(id).unwrap().frozen, "{id} stays frozen");
    }
    assert!(spawn::refuse_if_frozen(&state, "live").is_ok(), "a chat that is not frozen passes");
}

/// pc-1806 step 2: the frozen guard every spawn passes asks the put-away gate FIRST, so
/// a put-away member's idle freeze is neither woken nor thawed by a start that is refused.
#[tokio::test]
async fn the_frozen_guard_refuses_a_put_away_member_before_it_wakes_an_idle_freeze() {
    let _data = OwnData::new();
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    for id in ["away-main", "away-sub", "open"] {
        state.registry.upsert_interactive(id, std::path::Path::new("C:/p"), "p", "2026-11-21T10:00:00Z");
        state.registry.set_account(id, "acct");
    }
    state.registry.set_subchat_of("away-sub", Some("away-main".into()));
    for id in ["away-sub", "open"] {
        state.registry.set_frozen(id, true);
        state.registry.set_auto_frozen(id, true);
        assert!(crate::daemon::subchats::idle_freeze::mark(id));
    }
    crate::daemon::subchats::put_away::put_away(&state, "away-main", Vec::new(), "2026-11-21T11:00:00Z").unwrap();

    let r = spawn::refuse_if_frozen(&state, "away-sub");
    assert!(matches!(&r, Err(LifecycleError::PutAway(text)) if text.starts_with("PUT_AWAY:")), "{r:?}");
    let row = state.registry.get("away-sub").unwrap();
    assert!(row.frozen && row.auto_frozen, "the family stays asleep");
    assert!(crate::daemon::subchats::idle_freeze::is_marked("away-sub"), "its idle-freeze mark is kept");
    assert!(spawn::refuse_if_frozen(&state, "open").is_ok(), "control: an open family's idle freeze still wakes");

    // The respawn door names the gate, not a missing chat, and leaves the freeze alone.
    let respawn = spawn::respawn_interactive(&state, "away-sub").await.err().expect("refused");
    assert!(matches!(respawn, LifecycleError::PutAway(_)), "{respawn}");
    assert!(crate::daemon::subchats::idle_freeze::is_marked("away-sub"));
}

/// A restart of a put-away chat is refused before the kill: the live child of a hidden
/// family is not torn down by a pick or send that the respawn would then refuse.
#[cfg(windows)]
#[tokio::test]
async fn a_restart_of_a_put_away_chat_with_a_live_child_kills_nothing() {
    let _data = OwnData::new();
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    let (_child, session) = probe::live_session(&state, "away-live", ("opus", "high"), ("opus", "high"));
    crate::daemon::subchats::put_away::put_away(&state, "away-live", Vec::new(), "2026-11-21T11:00:00Z").unwrap();

    let r = restart_session(&state, "away-live").await;

    assert!(matches!(&r, Err(LifecycleError::PutAway(_))), "{r:?}");
    assert!(state.sessions.contains_key("away-live"), "the child is still in the map");
    assert!(!session.expected_exit.load(std::sync::atomic::Ordering::SeqCst), "no kill was started");
}

#[test]
fn a_plain_chat_without_a_child_is_told_from_subs_workers_and_live_chats() {
    let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
    for id in ["plain", "sub", "jarvis", "worker", "ended"] {
        state.registry.upsert_interactive(id, std::path::Path::new("C:/p"), "p", "2026-11-16T10:00:00Z");
    }
    state.registry.set_subchat_of("sub", Some("plain".into()));
    state.registry.set_worker_of("worker", Some("jarvis".into()));
    state.registry.set_jarvis("jarvis", true);
    state.registry.mark_ended("ended", crate::types::EndReason::Manual, "2026-11-16T10:00:01Z");
    assert!(plain_chat_without_child(&state, "plain"));
    for id in ["sub", "jarvis", "worker", "ended", "ghost"] {
        assert!(!plain_chat_without_child(&state, id), "{id}");
    }
}
