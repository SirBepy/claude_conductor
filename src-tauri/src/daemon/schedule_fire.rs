//! Per-kind fire handlers for `daemon::schedule`'s tick loop (todo 419, split
//! out of `schedule.rs`): the `fire_kind` dispatcher and one handler per
//! `ScheduledKind` variant - `fire_jarvis_hygiene`, `fire_message` (plus its
//! `respawn_for_message` helper), and `fire_new_chat`. Called from
//! `schedule::compute_fired`; owns no store I/O or tick bookkeeping itself.

use super::schedule::{RATE_LIMITED_PREFIX, SPAWN_CAPPED_PREFIX};
use crate::daemon::jarvis_wake;
use crate::daemon::lifecycle::{self, LifecycleError, StartSessionParams};
use crate::daemon::state::DaemonState;
use crate::sessions::scheduled_items::{ScheduledItem, ScheduledKind};
use std::path::PathBuf;
use std::sync::Arc;

/// Marks a fired `/schedule` item in the transcript, same convention
/// `[repo-channel]`/`[fleet]` already use for `chat-classifiers.ts`'s buckets.
pub(crate) const SCHEDULE_PREFIX: &str = "[schedule]";

/// Idempotent: a rate-limited turn is requeued from `Session::last_prompt`,
/// which already carries the tag, so re-firing must not stack a second one.
fn tag_schedule(prompt: &str) -> String {
    if prompt.starts_with(SCHEDULE_PREFIX) {
        prompt.to_string()
    } else {
        format!("{SCHEDULE_PREFIX} {prompt}")
    }
}

/// `Ok(Some(session_id))` on success: the session id the fire sent into
/// (spawned fresh for `NewChat`, or the existing target for `Message`).
pub(crate) async fn fire_kind(state: &Arc<DaemonState>, item: &ScheduledItem) -> Result<Option<String>, String> {
    match &item.kind {
        ScheduledKind::Message { session_id, cwd } => {
            fire_message(state, session_id, cwd, &item.prompt).await?;
            Ok(Some(session_id.clone()))
        }
        ScheduledKind::NewChat { cwd, model, effort, account_id, character_id, auto_accept, subchats_on, .. } => {
            fire_new_chat(
                state, cwd, model, effort, account_id.as_deref(),
                character_id.as_deref(), *auto_accept, *subchats_on, &item.prompt,
            ).await
        }
        ScheduledKind::JarvisHygiene => fire_jarvis_hygiene(state, &item.prompt).await,
        ScheduledKind::MainChat { cwd, model, effort, account_id, auto_accept } => match main_chat_of(state, cwd) {
            Some(sid) => {
                fire_message(state, &sid, cwd, &item.prompt).await?;
                Ok(Some(sid))
            }
            // The spawn takes the project's main pointer (`fire_new_chat`'s
            // reconcile), so the next firing lands in this chat.
            None => {
                fire_new_chat(state, cwd, model, effort, account_id.as_deref(), None, *auto_accept, true, &item.prompt).await
            }
        },
    }
}

/// The project's main chat for `cwd` right now. The pointer is cleared when the
/// main chat closes and kept while it is put away (`subchats::main_pointer`), so
/// a put-away main chat resolves here and the put-away gate defers the firing.
pub(crate) fn main_chat_of(state: &DaemonState, cwd: &str) -> Option<String> {
    let settings = state.settings.snapshot();
    crate::routing::project_for(&settings, std::path::Path::new(cwd))
        .and_then(|p| p.main_chat_id.clone())
        .filter(|id| !id.is_empty())
}

/// The existing chat a firing would write into, if it writes into one: a
/// `Message`'s pinned id, or a `MainChat`'s main chat as of now. The busy and
/// put-away gates ask this rather than matching on `Message` alone.
pub(crate) fn existing_target(state: &DaemonState, item: &ScheduledItem) -> Option<String> {
    match &item.kind {
        ScheduledKind::Message { session_id, .. } => Some(session_id.clone()),
        ScheduledKind::MainChat { cwd, .. } => main_chat_of(state, cwd),
        ScheduledKind::NewChat { .. } | ScheduledKind::JarvisHygiene => None,
    }
}

/// `ScheduledKind::JarvisHygiene` fire path: resolves the CURRENT jarvis
/// session id from `Settings.jarvis_session_id` at fire time (never a value
/// baked into the item - see the kind's doc comment), so a Jarvis respawn
/// under a new session id never orphans this recurring item. "Live" mirrors
/// `ensure_jarvis_session`'s own "ended == gone" treatment of the pointer.
///
/// Delivery reuses the jarvis wake queue (`jarvis_wake::enqueue`/`drain`)
/// instead of writing into Jarvis's stdin directly - `drain` alone decides
/// whether it's safe to send now (idle) or leaves the line queued for the
/// next trigger (busy: a worker terminal wake, or Jarvis's own turn ending
/// drains it). This is the same discipline every other write into Jarvis
/// follows; nothing here re-checks `busy` itself.
///
/// Returns `Err` (never a panic) when there's no live jarvis session to
/// target. `compute_fired` advances a recurring item to its next occurrence
/// regardless of `Ok`/`Err`, so a quiet stretch with no Jarvis spawned yet is
/// a graceful skip, not a stuck or terminally-failed item.
async fn fire_jarvis_hygiene(state: &Arc<DaemonState>, prompt: &str) -> Result<Option<String>, String> {
    let jarvis_id = state.settings.snapshot().jarvis_session_id;
    let live = jarvis_id
        .as_deref()
        .and_then(|id| state.registry.get(id))
        .map(|inst| inst.ended_at.is_none())
        .unwrap_or(false);
    let Some(jarvis_id) = jarvis_id.filter(|_| live) else {
        return Err("no live jarvis session configured; hygiene pass skipped".to_string());
    };
    jarvis_wake::enqueue(state, &jarvis_id, jarvis_wake::tag_hygiene(prompt));
    jarvis_wake::drain(state, &jarvis_id).await;
    Ok(Some(jarvis_id))
}

/// Sends `prompt` into `session_id`, respawning it first (via `resume_id`,
/// daemon-internal) if it isn't currently live. Mirrors the app-side -32004
/// retry in `ipc/chat/run.rs::send_message_daemon` (~line 126), but without
/// the RPC hop: this runs inside the daemon itself.
async fn fire_message(
    state: &Arc<DaemonState>,
    session_id: &str,
    cwd: &str,
    prompt: &str,
) -> Result<(), String> {
    // Belt for a caller that skipped `compute_fired`'s deferral: a put-away family is
    // refused before the auto-freeze below is cleared, so the chat stays frozen.
    lifecycle::refuse_if_put_away(state, session_id).map_err(|e| e.to_string())?;
    // The account may still be blocked even though this item came due: a
    // seven-day window can outlast the five-hour reset we scheduled against.
    // Bail with the requeue sentinel rather than spending the turn to learn
    // that the hard way.
    if let Some(resets_at) = state
        .registry
        .get(session_id)
        .and_then(|i| i.rate_limited_resets_at)
        .filter(|ts| *ts > chrono::Utc::now().timestamp())
    {
        return Err(format!("{RATE_LIMITED_PREFIX}{resets_at}"));
    }
    // Clear an auto-freeze now that the window's clear - never a manual one
    // (`auto_frozen` only pairs with it) - or spawn_session's guard below refuses.
    if state.registry.get(session_id).map(|i| i.frozen && i.auto_frozen).unwrap_or(false) {
        state.registry.set_frozen(session_id, false);
        state.registry.set_auto_frozen(session_id, false);
        crate::daemon::subchats::idle_freeze::forget(state, session_id);
    }
    // Mirror jarvis_fleet::send_to_session's guard: the daemon has no turn
    // queue, so writing into a mid-turn child's stdin is undefined behavior.
    if lifecycle::is_busy(state, session_id) {
        return Err(
            "target session is still mid-turn; the daemon has no turn queue so sending now \
             would be undefined behavior - wait until it goes idle and retry"
                .to_string(),
        );
    }
    lifecycle::refuse_if_api_credit_blocked(state, session_id).map_err(|e| e.to_string())?;
    // A sub that ended with its main chat is not respawned for a schedule, and a
    // finished one is continued through the same door a reply to it uses.
    let sub_prior = crate::daemon::subchats::before_scheduled_fire(state, session_id)?;
    let sent = async {
        // A model/effort pick made on the idle chat waits for the next send
        // (`apply_launch_change`); a fire is that send when Joe did not type
        // one first, and the picker already shows the new pair. Its respawn
        // swaps the channel, which the app re-attaches to on `channel_epoch`.
        lifecycle::refresh_stale_launch(state, session_id).await;
        // Busy goes up before the freeze wait (as the send RPC does): a freeze that starts
        // after the wait then sees it and leaves the child alone, and one already tearing
        // the child down is waited out so the text goes to the respawn, not the dying child.
        let gen_before = state.registry.current_turn_gen(session_id);
        state.registry.set_busy_from_wake(session_id);
        log::info!(
            "daemon: fire_message {session_id}: turn_gen {gen_before} -> {} (scheduled respawn/wake)",
            state.registry.current_turn_gen(session_id)
        );
        crate::sessions::chat_state::set_busy(session_id, true);
        crate::daemon::subchats::idle_freeze::wait_while_freezing(session_id).await;
        let session = match state.sessions.get(session_id).map(|s| s.clone()) {
            Some(s) => s,
            None => respawn_for_message(state, session_id, cwd).await?,
        };
        lifecycle::send_message(&session, &tag_schedule(prompt), true).await.map_err(|e| e.to_string())
    }
    .await;
    if let Err(e) = sent {
        state.registry.set_busy(session_id, false);
        crate::sessions::chat_state::set_busy(session_id, false);
        if let Some(prior) = sub_prior {
            crate::daemon::subchats::restore(state, session_id, prior);
        }
        return Err(e);
    }
    // A durable question card still open needs Joe whatever the fired turn does: clearing
    // `awaiting` would leave a card on screen that the sidebar and the idle sweep read as
    // answered (the sweep would then freeze a chat that is waiting on it with no card state).
    if !state.session_has_pending_question(session_id).await {
        state.registry.set_awaiting(session_id, None);
    }
    crate::daemon::machines::publish_instances_changed(&state);
    Ok(())
}

/// Respawns a not-currently-live session with `--resume`, using the
/// registry's last-known model/effort/account (falling back to opus/high/
/// default when the registry has nothing recorded, same fallback
/// `ipc/chat/run.rs::send_message` uses for a cold cache).
async fn respawn_for_message(
    state: &Arc<DaemonState>,
    session_id: &str,
    cwd: &str,
) -> Result<Arc<crate::daemon::session::Session>, String> {
    restore_missing_row(state, session_id, cwd);
    let (model, effort, account_id) = state
        .registry
        .get(session_id)
        .map(|inst| {
            let (model, effort) = lifecycle::model_effort_or_default(&inst);
            (model, effort, inst.account_id)
        })
        .unwrap_or_else(|| (lifecycle::SPAWN_DEFAULT_MODEL.to_string(), lifecycle::SPAWN_DEFAULT_EFFORT.to_string(), None));
    let params = StartSessionParams {
        cwd: PathBuf::from(cwd),
        model,
        effort,
        resume_id: Some(session_id.to_string()),
        account_id,
        fork: false,
        new_session_id: None,
    };
    let session = lifecycle::spawn_session(state, params).await.map_err(err_to_string)?;
    reopen_ended_row(state, session_id);
    Ok(session)
}

/// A chat whose row ended (its last turn died on a rate limit and the SessionEnd
/// hook closed an External row) and that a schedule just resumed is running again,
/// so its row reads open. Left ended, everything that asks "is the main chat still
/// there" (the held-sub sweep, the orphan heal) read the live chat as gone and
/// dropped the sub it spawned 20 seconds after the wake (2026-11-14).
fn reopen_ended_row(state: &Arc<DaemonState>, session_id: &str) {
    let Some(row) = state.registry.get(session_id).filter(|i| i.ended_at.is_some()) else { return };
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    state.registry.upsert_interactive(session_id, &row.cwd, &row.project_id, &now);
}

/// A chat whose row left the registry (ended rows are not in the snapshot, so a
/// restart drops them) can still have a schedule item, e.g. a rate-limit retry.
/// Spawning it with no row let its SessionStart hook create one, which carried no
/// account and read as a terminal session: sidebar "Remote", and a ghost the
/// project's main chat pointer could pick. The row comes back from `chat_config`,
/// the same Interactive shape a restart restores.
fn restore_missing_row(state: &Arc<DaemonState>, session_id: &str, cwd: &str) {
    if state.registry.get(session_id).is_some() {
        return;
    }
    let cfg = crate::sessions::chat_config::get(session_id).unwrap_or_default();
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let cwd = PathBuf::from(cwd);
    let (project_id, _) = crate::daemon::session_registration::register_project(state, &cwd, &now);
    state.registry.upsert_interactive(session_id, &cwd, &project_id, &now);
    if !cfg.model.is_empty() && !cfg.effort.is_empty() {
        state.registry.set_model_effort(session_id, &cfg.model, &cfg.effort);
    }
    // An empty id would read as an account that does not exist.
    if !cfg.account_id.is_empty() {
        state.registry.set_account(session_id, &cfg.account_id);
    }
}

/// Spawns a brand-new chat and sends `prompt` as its first turn. Registers it
/// via the shared `session_registration::register_new_session` (todo 420) -
/// same bookkeeping the `start_session` RPC handler performs around
/// `spawn_session` - since this fires with no RPC round trip to replicate
/// that path automatically. Respects the metered-billing gate already inside
/// `spawn_session` (surfaces as `Err` -> `Failed{reason}`).
///
/// `character_id`/`auto_accept` are the new-chat modal's settings, captured
/// on `ScheduledKind::NewChat` at scheduling time (they'd otherwise be lost
/// before this fire path ever runs - the modal's own settings only reach a
/// session via two follow-up client calls, `pending-pane.ts`, that a
/// scheduled fire has no client to make). Carried onto the new session id via
/// the shared helper's own `auto_accept`/`character_id` params.
///
/// `subchats_on` is persisted under the id the child is about to get, before the
/// spawn, because `lifecycle::spawn` reads `chat-config.json` while building argv
/// (the `start_session` RPC does the same for a chat sent now).
async fn fire_new_chat(
    state: &Arc<DaemonState>,
    cwd: &str,
    model: &str,
    effort: &str,
    account_id: Option<&str>,
    character_id: Option<&str>,
    auto_accept: bool,
    subchats_on: bool,
    prompt: &str,
) -> Result<Option<String>, String> {
    // Early, not broken: `compute_fired` requeues the item past the wait instead
    // of failing it, so a capped schedule is not lost.
    crate::daemon::spawn_rate::admit("scheduled new chat")
        .map_err(|r| format!("{SPAWN_CAPPED_PREFIX}{}", r.wait.as_secs().max(1)))?;
    let (model, effort, account_id) = route_fired(state, cwd, subchats_on, model, effort, account_id);
    let (model, effort, account_id) = (model.as_str(), effort.as_str(), account_id.as_deref());
    let mode_sid = prepare_fired_mode(
        state,
        subchats_on,
        account_id,
        &crate::accounts::load_registry(),
        crate::sessions::chat_config::set_subchats_on,
    )?;
    let params = StartSessionParams {
        cwd: PathBuf::from(cwd),
        model: model.to_string(),
        effort: effort.to_string(),
        resume_id: None,
        account_id: account_id.map(|s| s.to_string()),
        fork: false,
        new_session_id: mode_sid.clone(),
    };
    let spawned = lifecycle::spawn_session(state, params).await;
    if spawned.is_err() {
        if let Some(sid) = mode_sid.as_deref() {
            // Nothing spawned, so no chat should be left holding the mode.
            crate::sessions::chat_config::set_subchats_on(sid, false);
            crate::daemon::subchats::publish_mode_changed(state);
        }
    }
    let session = spawned.map_err(err_to_string)?;
    let sid = session.session_id.clone();

    let now = chrono::Utc::now().to_rfc3339();
    crate::daemon::session_registration::register_new_session(
        state, &sid, &PathBuf::from(cwd), model, effort, &session.account_id, &now,
        auto_accept, character_id, false,
    );
    // The mode was set before the row existed (see start_session), so the fired
    // chat becomes its project's main chat here.
    crate::daemon::subchats::main_pointer::reconcile(state);
    crate::sessions::persistence::save_snapshot_default(&state.registry);

    lifecycle::send_message(&session, &tag_schedule(prompt), true).await.map_err(|e| e.to_string())?;
    state.registry.set_awaiting(&sid, None);
    state.registry.set_busy_from_wake(&sid);
    crate::sessions::chat_state::set_busy(&sid, true);
    crate::daemon::machines::publish_instances_changed(&state);
    Ok(Some(sid))
}

/// What a routing rule (`crate::routing`) makes of a fired new chat's account, model
/// and effort. The item's own picks are explicit, so a rule fills in what the draft
/// left open (the account, for a draft on "default") and clamps the rest into its
/// range. No rule for the kind (`new_chat`, or `main_chat` when the fire turns the
/// mode on) leaves all three as they were, and reads no accounts file.
fn route_fired(
    state: &DaemonState,
    cwd: &str,
    subchats_on: bool,
    model: &str,
    effort: &str,
    account_id: Option<&str>,
) -> (String, String, Option<String>) {
    let kind = crate::daemon::methods::spawn_chat::plain_kind(subchats_on);
    let settings = state.settings.snapshot();
    let project = crate::routing::project_for(&settings, std::path::Path::new(cwd));
    let unchanged = || (model.to_string(), effort.to_string(), account_id.map(str::to_string));
    if !crate::routing::has_rules(&settings, project, kind) {
        return unchanged();
    }
    let explicit = crate::routing::Explicit { account_id, model: Some(model), effort: Some(effort) };
    let base = account_id.or(settings.default_account_id.as_deref());
    let probe = crate::routing::limits::prober(state, settings.poll_interval_secs);
    let r = crate::routing::resolve_with(&settings, project, &crate::accounts::load_registry(), kind, base, explicit, &probe);
    for note in &r.notes {
        log::info!("[routing] scheduled {kind} chat: {note}");
    }
    (
        r.model.filter(|m| !m.is_empty()).unwrap_or_else(|| model.to_string()),
        r.effort.filter(|e| !e.is_empty()).unwrap_or_else(|| effort.to_string()),
        r.account_id.or_else(|| account_id.map(str::to_string)),
    )
}

/// The pre-spawn half of a fired new chat that asked for subchats: picks the id
/// the child will get, persists the mode under it and nudges clients. `None` when
/// the item did not ask. Refuses an API-credit account the same way the
/// `start_session` RPC does; the fire then fails with that reason instead of
/// starting an ordinary chat the draft never asked for.
fn prepare_fired_mode(
    state: &DaemonState,
    subchats_on: bool,
    account_id: Option<&str>,
    accounts: &[crate::accounts::Account],
    persist: impl FnOnce(&str, bool),
) -> Result<Option<String>, String> {
    if !subchats_on {
        return Ok(None);
    }
    let sid = uuid::Uuid::new_v4().to_string();
    crate::daemon::subchats::prepare_new_main(state, &sid, account_id, accounts, persist)
        .map_err(|e| e.message)?;
    Ok(Some(sid))
}

fn err_to_string(e: LifecycleError) -> String {
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::Settings;

    fn test_state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    #[test]
    fn a_chat_whose_row_is_gone_gets_an_interactive_row_back_before_a_scheduled_respawn() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = test_state();
        crate::sessions::chat_config::record("gone-1", "sonnet", "medium");
        crate::sessions::chat_config::set_account("gone-1", "acct-a");

        restore_missing_row(&state, "gone-1", ".");

        let row = state.registry.get("gone-1").expect("row restored");
        assert_eq!(row.kind, crate::sessions::kinds::InstanceKind::Interactive);
        assert_eq!(row.account_id.as_deref(), Some("acct-a"));
        assert_eq!(row.model, "sonnet");
    }

    #[test]
    fn restoring_a_row_leaves_an_existing_one_alone() {
        let state = test_state();
        state.registry.upsert_interactive("here-1", std::path::Path::new("."), "proj-1", "2026-11-14T00:00:00Z");
        state.registry.set_account("here-1", "acct-b");

        restore_missing_row(&state, "here-1", ".");

        assert_eq!(state.registry.get("here-1").unwrap().account_id.as_deref(), Some("acct-b"));
    }

    fn account(id: &str, kind: crate::accounts::AccountKind) -> crate::accounts::Account {
        crate::accounts::Account {
            id: id.into(),
            label: id.into(),
            colour: "#fff".into(),
            icon: "key".into(),
            config_dir: PathBuf::from("C:/home/.claude-x"),
            chrome_profile_dir: PathBuf::from("C:/appdata/chrome-profiles/x"),
            email: String::new(),
            org_uuid: "ORG".into(),
            subscription_tier: String::new(),
            created_at: "2026-11-04T00:00:00Z".into(),
            fleet_eligible: false,
            kind,
            endpoint: None,
        }
    }

    #[test]
    fn a_fired_new_chat_with_subchats_on_persists_the_mode_under_the_id_it_will_spawn_with() {
        let state = test_state();
        let wrote = std::cell::RefCell::new(Vec::new());
        let accounts = [account("sub-1", crate::accounts::AccountKind::Subscription)];
        let sid = prepare_fired_mode(&state, true, Some("sub-1"), &accounts, |id, v| {
            wrote.borrow_mut().push((id.to_string(), v))
        })
        .expect("a subscription account may start with the mode on")
        .expect("the spawn needs the id the mode was written under");
        assert_eq!(*wrote.borrow(), vec![(sid, true)]);
    }

    #[test]
    fn a_fired_new_chat_without_subchats_writes_nothing_and_keeps_a_daemon_chosen_id() {
        let state = test_state();
        let wrote = std::cell::RefCell::new(Vec::new());
        let sid = prepare_fired_mode(&state, false, None, &[], |id, v| wrote.borrow_mut().push((id.to_string(), v))).unwrap();
        assert_eq!(sid, None);
        assert!(wrote.borrow().is_empty());
    }

    #[test]
    fn a_fired_new_chat_on_an_api_credit_account_fails_before_any_spawn_or_write() {
        let state = test_state();
        let wrote = std::cell::RefCell::new(Vec::new());
        let accounts = [account("api-1", crate::accounts::AccountKind::ApiCredit)];
        let err = prepare_fired_mode(&state, true, Some("api-1"), &accounts, |id, v| {
            wrote.borrow_mut().push((id.to_string(), v))
        })
        .expect_err("an ordinary chat must not start in place of the requested main chat");
        assert!(err.contains("API-credit"), "{err}");
        assert!(wrote.borrow().is_empty());
    }

    #[test]
    fn a_new_chat_item_from_before_the_field_loads_with_subchats_off() {
        let old = r#"{"type":"new_chat","cwd":"C:/p","model":"opus","effort":"high","account_id":null}"#;
        match serde_json::from_str::<ScheduledKind>(old).unwrap() {
            ScheduledKind::NewChat { subchats_on, .. } => assert!(!subchats_on),
            other => panic!("expected NewChat, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn fire_message_unknown_session_and_missing_cwd_fails_with_reason() {
        let state = test_state();
        let result = fire_message(&state, "no-such-session", "Z:\\does\\not\\exist", "hi").await;
        assert!(result.is_err(), "respawn of a session with a missing cwd must fail, not panic");
    }

    #[tokio::test]
    async fn fire_message_refuses_a_busy_target_instead_of_writing_stdin() {
        // No live ChildStdin exists in this test, so a successful send would
        // panic - exactly why the busy guard must short-circuit before ever
        // reaching lifecycle::send_message.
        let state = test_state();
        state.registry.upsert_interactive("sess-1", std::path::Path::new("."), "proj-1", "2026-08-01T00:00:00Z");
        state.registry.set_busy("sess-1", true);

        let result = fire_message(&state, "sess-1", ".", "hi").await;

        let err = result.expect_err("a busy target must refuse, not write into its stdin");
        assert!(err.contains("mid-turn"), "{err}");
    }

    /// The belt behind `compute_fired`'s deferral: a direct fire (a caller that skipped the
    /// tick) is refused before the auto-freeze is cleared, so the put-away chat stays frozen.
    #[tokio::test]
    async fn fire_message_refuses_a_put_away_chat_and_keeps_its_auto_freeze() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = test_state();
        state.registry.upsert_interactive("away-1", std::path::Path::new("."), "proj-1", "2026-11-21T00:00:00Z");
        state.registry.set_frozen("away-1", true);
        state.registry.set_auto_frozen("away-1", true);
        crate::daemon::subchats::put_away::put_away(&state, "away-1", Vec::new(), "2026-11-21T01:00:00Z").unwrap();

        let err = fire_message(&state, "away-1", ".", "hi").await.expect_err("a put-away chat takes no scheduled message");

        assert!(err.starts_with(crate::daemon::subchats::put_away::REFUSAL_PREFIX), "{err}");
        let row = state.registry.get("away-1").unwrap();
        assert!(row.frozen && row.auto_frozen, "the freeze is not cleared by a refused fire");
    }

    #[tokio::test]
    async fn fire_message_clears_a_rate_limit_auto_freeze_before_respawning() {
        // The respawn itself still fails in this test env, but never at
        // spawn_session's frozen guard - the auto-unfreeze below runs first.
        let state = test_state();
        state.registry.upsert_interactive("sess-1", std::path::Path::new("."), "proj-1", "2026-08-11T00:00:00Z");
        state.registry.set_frozen("sess-1", true);
        state.registry.set_auto_frozen("sess-1", true);

        let result = fire_message(&state, "sess-1", "Z:\\does\\not\\exist", "hi").await;

        let err = result.expect_err("the respawn attempt must still fail in this test env");
        assert!(!err.contains("frozen"), "auto-freeze must be cleared before the respawn attempt: {err}");
        let inst = state.registry.get("sess-1").unwrap();
        assert!(!inst.frozen, "auto-freeze must be cleared once the resume is ready to fire");
        assert!(!inst.auto_frozen);
    }

    /// `expected_exit` marks a respawn attempt (set before the kill). The
    /// respawn cannot finish here, since it would start `claude`.
    #[cfg(windows)]
    /// Returns whether a respawn was attempted, with what `fire_message` answered
    /// (for the failure message). The id is per test: the send path writes
    /// process-wide chat state keyed by it.
    #[cfg(windows)]
    async fn fire_into_live_chat(sid: &str, registry_pair: (&str, &str)) -> (bool, Result<(), String>) {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = test_state();
        let (_child, session) = lifecycle::probe::live_session(&state, sid, ("opus", "high"), registry_pair);
        let fired = fire_message(&state, sid, "Z:\\does\\not\\exist", "hi").await;
        (session.expected_exit.load(std::sync::atomic::Ordering::SeqCst), fired)
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn fire_message_applies_a_pending_model_pick_by_respawning_the_idle_chat() {
        let (attempted, fired) = fire_into_live_chat("sched-pick-stale", ("sonnet", "low")).await;
        assert!(attempted, "the picker shows sonnet, so the fired turn must run on it: {fired:?}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn fire_message_leaves_a_chat_already_on_its_pick_alone() {
        let (attempted, fired) = fire_into_live_chat("sched-pick-current", ("opus", "high")).await;
        assert!(!attempted, "{fired:?}");
    }

    /// A durable question card open on the chat keeps `awaiting` at question when a
    /// scheduled message fires into it, and a chat with no card is cleared as before.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_scheduled_fire_keeps_awaiting_while_a_durable_question_card_is_open() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = test_state();
        let (_child, _session) = lifecycle::probe::live_session(&state, "sched-card", ("opus", "high"), ("opus", "high"));
        state.registry.set_awaiting("sched-card", Some("question".into()));
        state.add_prompt("q1", "question-requested", serde_json::json!({"session_id": "sched-card"}), true).await;
        fire_message(&state, "sched-card", r"Z:\does\not\exist", "hi").await.expect("the live child takes the message");
        assert_eq!(state.registry.get("sched-card").unwrap().awaiting.as_deref(), Some("question"), "the card is still open");
        assert_eq!(state.list_prompts().await.len(), 1);

        let (_child2, _s2) = lifecycle::probe::live_session(&state, "sched-nocard", ("opus", "high"), ("opus", "high"));
        state.registry.set_awaiting("sched-nocard", Some("done".into()));
        fire_message(&state, "sched-nocard", r"Z:\does\not\exist", "hi").await.expect("the live child takes the message");
        assert_eq!(state.registry.get("sched-nocard").unwrap().awaiting, None, "no card, the fired turn owns the state");
    }

    /// The chat is busy before the fire waits out an idle freeze: a freeze that reads the
    /// row after the wait must see it, or it kills the child the text was just written to.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_scheduled_fire_holds_the_chat_busy_while_it_waits_out_a_freeze() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = test_state();
        let (_child, _session) = lifecycle::probe::live_session(&state, "sched-freeze", ("opus", "high"), ("opus", "high"));
        let freezing = crate::daemon::subchats::idle_freeze::Freezing::begin("sched-freeze");
        let fire = {
            let state = state.clone();
            tokio::spawn(async move { fire_message(&state, "sched-freeze", r"Z:\does\not\exist", "hi").await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(!fire.is_finished(), "the fire waits for the teardown");
        assert!(state.registry.get("sched-freeze").unwrap().busy, "busy is up while it waits");
        drop(freezing);
        fire.await.unwrap().expect("the live child takes the message");
        assert!(state.registry.get("sched-freeze").unwrap().busy);
    }

    #[tokio::test]
    async fn fire_message_refuses_a_manually_frozen_target_without_clearing_it() {
        // frozen=true, auto_frozen=false: a manual freeze - never auto-cleared,
        // regardless of which guard actually trips the failure.
        let state = test_state();
        state.registry.upsert_interactive("sess-1", std::path::Path::new("."), "proj-1", "2026-08-11T00:00:00Z");
        state.registry.set_frozen("sess-1", true);

        let result = fire_message(&state, "sess-1", ".", "hi").await;

        assert!(result.is_err(), "a manually frozen target must not succeed");
        let inst = state.registry.get("sess-1").unwrap();
        assert!(inst.frozen, "a manual freeze must survive a fire attempt");
        assert!(!inst.auto_frozen, "auto_frozen must stay false for a manual freeze");
    }

    // --- a sub as the target ---

    fn sub_pair(state: &Arc<DaemonState>, tag: &str) -> (String, String) {
        let (main, sub) = (format!("{tag}-main"), format!("{tag}-sub"));
        for id in [&main, &sub] {
            state.registry.upsert_interactive(id, std::path::Path::new("."), "proj-1", "2026-11-05T00:00:00Z");
        }
        state.registry.set_subchat_of(&sub, Some(main.clone()));
        (main, sub)
    }

    /// A sub ended with its parent has no row anyone can see or close. Respawning
    /// it for a schedule (a `this_chat` item of its own, a rate-limit resume) would
    /// start a billed child for it.
    #[tokio::test]
    async fn a_scheduled_message_does_not_revive_a_sub_that_ended_with_its_parent() {
        let state = test_state();
        let (_main, sub) = sub_pair(&state, "sched-ended");
        state.registry.mark_ended(&sub, crate::types::EndReason::Manual, "2026-11-05T00:00:01Z");

        let err = fire_message(&state, &sub, "Z:\\does\\not\\exist", "hi").await.expect_err("must refuse");

        assert!(err.contains("ended with its main chat"), "refused for the right reason, not by chance: {err}");
        assert!(state.sessions.is_empty(), "no child was started");
        assert!(state.registry.get(&sub).unwrap().ended_at.is_some(), "still ended");
    }

    #[tokio::test]
    async fn a_scheduled_message_does_not_revive_a_sub_whose_row_left_the_snapshot_either() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = test_state();
        // After a restart only the brief says it was a sub.
        crate::daemon::subchats::store_sub_brief("sched-gone-sub", "sched-gone-main");

        let err = fire_message(&state, "sched-gone-sub", "Z:\\does\\not\\exist", "hi").await.expect_err("must refuse");

        assert!(err.contains("ended with its main chat"), "{err}");
    }

    /// A finished sub resumes through the same door a reply uses, so the finished
    /// flag is cleared for the turn; a failed send puts it back.
    #[tokio::test]
    async fn a_scheduled_message_continues_a_finished_sub_and_a_failed_send_leaves_it_finished() {
        let state = test_state();
        let (_main, sub) = sub_pair(&state, "sched-finished");
        state.registry.set_subchat_finished(&sub, true);

        let err = fire_message(&state, &sub, "Z:\\does\\not\\exist", "hi").await.expect_err("the respawn fails in this env");

        assert!(!err.contains("ended with its main chat"), "it was not refused as ended: {err}");
        let row = state.registry.get(&sub).unwrap();
        assert!(row.subchat_finished, "a failed continue leaves the sub as it was found");
        assert!(row.ended_at.is_none());
    }

    #[test]
    fn before_scheduled_fire_clears_the_finished_flag_for_a_sub_that_can_continue() {
        let state = test_state();
        let (_main, sub) = sub_pair(&state, "sched-prep");
        state.registry.set_subchat_finished(&sub, true);
        let prior = crate::daemon::subchats::before_scheduled_fire(&state, &sub).unwrap();
        assert!(prior.is_some(), "a finished sub is continued");
        assert!(!state.registry.get(&sub).unwrap().subchat_finished);
        // A sub still running and an ordinary chat are untouched.
        let (_m2, running) = sub_pair(&state, "sched-run");
        assert!(crate::daemon::subchats::before_scheduled_fire(&state, &running).unwrap().is_none());
        assert!(crate::daemon::subchats::before_scheduled_fire(&state, "sched-run-main").unwrap().is_none());
        assert!(crate::daemon::subchats::before_scheduled_fire(&state, "nobody").unwrap().is_none());
    }

    // --- ScheduledKind::JarvisHygiene fire path ---

    #[tokio::test]
    async fn fire_jarvis_hygiene_skips_gracefully_when_no_jarvis_session_configured() {
        let state = test_state(); // Settings::default() -> jarvis_session_id is None
        let result = fire_jarvis_hygiene(&state, "hi").await;
        assert!(result.is_err(), "no jarvis session configured must be a graceful skip, not a panic");
    }

    #[tokio::test]
    async fn fire_jarvis_hygiene_skips_gracefully_when_pointer_is_a_stale_ended_session() {
        let state = test_state();
        state.registry.upsert_interactive("jv-1", std::path::Path::new("."), "proj-1", "2026-07-27T00:00:00Z");
        state.registry.mark_ended("jv-1", crate::types::EndReason::Manual, "2026-07-27T00:00:01Z");
        state.settings.set_jarvis_session_id("jv-1");

        let result = fire_jarvis_hygiene(&state, "hi").await;

        assert!(result.is_err(), "an ended jarvis pointer is treated the same as no pointer at all");
    }

    #[tokio::test]
    async fn fire_jarvis_hygiene_routes_through_the_wake_queue_when_jarvis_is_busy() {
        // No live ChildStdin exists in this test, so a successful direct send
        // would panic - which is exactly why this must go through `enqueue`
        // + `drain` (whose own busy guard short-circuits) rather than writing
        // into Jarvis's stdin itself.
        let state = test_state();
        state.registry.upsert_interactive("jv-1", std::path::Path::new("."), "proj-1", "2026-07-27T00:00:00Z");
        state.registry.set_busy("jv-1", true);
        state.settings.set_jarvis_session_id("jv-1");

        let result = fire_jarvis_hygiene(&state, "hi").await;

        assert_eq!(result, Ok(Some("jv-1".to_string())));
        let queues = state.jarvis_wakes.lock().unwrap();
        let pending = queues.get("jv-1").expect("hygiene prompt queued for the busy jarvis");
        assert_eq!(pending.iter().cloned().collect::<Vec<_>>(), vec!["[hygiene] hi".to_string()]);
    }

    // --- ScheduledKind::MainChat target resolution ---

    fn main_chat_item(cwd: &str) -> ScheduledItem {
        ScheduledItem::new(
            ScheduledKind::MainChat { cwd: cwd.into(), model: "opus".into(), effort: "high".into(), account_id: None, auto_accept: false },
            "kickoff".into(),
            "2026-01-01T09:00:00Z".into(),
            None,
        )
    }

    fn state_with_main(main: Option<&str>) -> Arc<DaemonState> {
        let mut settings = Settings::default();
        let (pid, _) = crate::settings::upsert_project_for_cwd(&mut settings, std::path::Path::new("C:/w/app"), "2026-12-01T00:00:00Z");
        settings.projects.iter_mut().find(|p| p.id == pid).unwrap().main_chat_id = main.map(str::to_string);
        DaemonState::new(new_session_map(), SettingsCache::new(settings))
    }

    #[test]
    fn a_main_chat_item_targets_whichever_chat_holds_the_pointer_when_asked() {
        let state = state_with_main(Some("main-a"));
        let item = main_chat_item("C:/w/app");
        assert_eq!(existing_target(&state, &item).as_deref(), Some("main-a"));
        // Joe replaces the main chat: the same item now resolves to the new one.
        let pid = state.settings.snapshot().projects[0].id.clone();
        state.settings.set_project_main_chat(&pid, Some("main-b"));
        assert_eq!(existing_target(&state, &item).as_deref(), Some("main-b"));
    }

    #[test]
    fn a_main_chat_item_with_no_main_chat_or_another_project_has_no_existing_target() {
        assert_eq!(existing_target(&state_with_main(None), &main_chat_item("C:/w/app")), None);
        assert_eq!(existing_target(&state_with_main(Some("main-a")), &main_chat_item("C:/w/other")), None);
    }

    #[test]
    fn tag_schedule_marks_a_fire_once_even_across_a_rate_limited_replay() {
        assert_eq!(tag_schedule("run the report"), "[schedule] run the report");
        assert_eq!(tag_schedule("[schedule] run the report"), "[schedule] run the report");
    }

    #[test]
    fn a_chat_a_schedule_resumed_reads_open_again_when_its_row_had_ended() {
        let state = test_state();
        state.registry.upsert_interactive("ended-1", std::path::Path::new("."), "proj", "2026-11-14T00:00:00Z");
        state.registry.mark_ended("ended-1", crate::types::EndReason::HookSessionEnd, "2026-11-14T17:16:02Z");
        assert!(state.registry.get("ended-1").unwrap().ended_at.is_some());

        reopen_ended_row(&state, "ended-1");

        let row = state.registry.get("ended-1").unwrap();
        assert!(row.ended_at.is_none() && row.end_reason.is_none());
        assert_eq!(row.kind, crate::sessions::kinds::InstanceKind::Interactive);
        reopen_ended_row(&state, "never-had-a-row");
        assert!(state.registry.get("never-had-a-row").is_none(), "no row is made up");
    }
}

#[cfg(test)]
mod route_tests;
