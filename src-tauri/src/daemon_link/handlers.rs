//! Per-kind daemon-notification handlers, called from
//! `super::handle_daemon_notification`'s match arms. Extracted from
//! `daemon_link.rs` (ai_todo 540); pure move, no behavior change.

/// Given the set of currently-attached session ids and the latest instance
/// snapshot, return the attached ids that should be detached: those that have
/// ended (`ended_at` set) or have vanished from the snapshot entirely. Used to
/// stop the per-session bridge pump when a session ends (ai_todo 66 #2).
fn stale_attached_sessions(
    attached: &std::collections::HashMap<String, u64>,
    instances: &[crate::types::Instance],
) -> Vec<String> {
    let live: std::collections::HashSet<&str> = instances
        .iter()
        .filter(|i| i.ended_at.is_none())
        .map(|i| i.session_id.as_str())
        .collect();
    attached
        .keys()
        .filter(|id| !live.contains(id.as_str()))
        .cloned()
        .collect()
}

/// Attached sessions whose `channel_epoch` moved past what we attached at -
/// a daemon-internal respawn swapped the channel without the -32004 path.
fn respawned_attached_sessions(
    attached: &std::collections::HashMap<String, u64>,
    instances: &[crate::types::Instance],
) -> Vec<String> {
    instances
        .iter()
        .filter(|i| i.ended_at.is_none())
        .filter(|i| attached.get(&i.session_id).is_some_and(|e| *e != i.channel_epoch))
        .map(|i| i.session_id.clone())
        .collect()
}

/// True only for a session actively awaiting a free-text/AskUserQuestion reply
/// - the registry's single source of truth for "needs Joe" (read `awaiting`
/// and nothing else, no tray-local notion). Mirrors the frontend's `deriveQuestionSet` guard
/// (`sessions-helpers.ts:57-59`): `Registry::mark_ended` never clears
/// `awaiting`, and "question" is persisted across daemon restarts
/// (`sessions/persistence.rs:205-206`), so a dead session would otherwise
/// light the dot forever. Mirrored (peer-machine) rows are not special-cased:
/// they render in the sidebar's Input Needed segment too, so they also count.
/// Jarvis and its workers never do (`isJarvisOrWorker` drops them before the
/// sidebar derives its question set): a worker's question is Jarvis's to
/// relay, with no row for Joe to open.
fn is_awaiting_input(i: &crate::types::Instance) -> bool {
    i.awaiting.as_deref() == Some("question")
        && i.ended_at.is_none()
        && i.end_reason.is_none()
        && !i.jarvis
        && i.worker_of.is_none()
}

/// Session ids newly awaiting input in `now` that were not already in `prev`.
fn newly_awaiting(
    prev: &std::collections::HashSet<String>,
    now: &std::collections::HashSet<String>,
) -> Vec<String> {
    now.difference(prev).cloned().collect()
}

/// Combines seeding with the transition: `known` is `None` only on the very
/// first `instances_changed` of this app run, and that first call must seed
/// the known set WITHOUT reporting any id as "newly" awaiting - sessions that
/// were already waiting before the app started should not flash the taskbar
/// on boot. Every later call reports only the genuinely new ids. Returns
/// `(ids to glow, new known set to store)`.
fn apply_awaiting_transition(
    known: Option<&std::collections::HashSet<String>>,
    now: std::collections::HashSet<String>,
) -> (Vec<String>, std::collections::HashSet<String>) {
    match known {
        None => (Vec::new(), now),
        Some(prev) => {
            let newly = newly_awaiting(prev, &now);
            (newly, now)
        }
    }
}

/// `instances_changed`: detach any attached session that just ended/vanished
/// (ai_todo 66 #2), reattach any whose channel was replaced by a daemon-internal
/// respawn, reseed `cached_instances`, recompute the tray's awaiting-input dot
/// and fire the taskbar glow for any session newly awaiting input, then
/// forward the raw payload.
pub(super) async fn handle_instances_changed(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::{Emitter, Manager};
    use std::sync::atomic::Ordering;
    let state = app.state::<crate::state::AppState>();
    if let Some(instances) = params.get("instances").cloned() {
        if let Ok(parsed) = serde_json::from_value::<Vec<crate::types::Instance>>(instances.clone()) {
            // Collect under the sync lock, then release it BEFORE awaiting.
            let (stale, respawned) = {
                let attached = state.attached_sessions.lock().unwrap();
                (stale_attached_sessions(&attached, &parsed), respawned_attached_sessions(&attached, &parsed))
            };
            if !stale.is_empty() {
                if let Some(client) = state.client().await {
                    for id in &stale {
                        let _ = client.detach_session(id).await;
                    }
                }
            }
            // `reattach` is idempotent, so a race with the -32004 path is harmless.
            for id in respawned {
                let app2 = app.clone();
                tokio::spawn(async move {
                    let _ = crate::ipc::chat::daemon_bridge::reattach(&app2, &id).await;
                });
            }

            // The tray's dot and the OS glow are for chats Joe can see: a put-away chat is closed.
            let now_awaiting: std::collections::HashSet<String> = crate::daemon::subchats::put_away::without_family(parsed.clone())
                .iter()
                .filter(|i| is_awaiting_input(i))
                .map(|i| i.session_id.clone())
                .collect();
            let any_awaiting = !now_awaiting.is_empty();
            let was_awaiting = state.input_needed.swap(any_awaiting, Ordering::Relaxed);
            if was_awaiting != any_awaiting {
                let h = app.clone();
                let _ = app.run_on_main_thread(move || crate::tray::render_tray_now(&h));
            }
            let (newly, new_known) = {
                let known = state.known_awaiting_sessions.lock().unwrap();
                apply_awaiting_transition(known.as_ref(), now_awaiting)
            };
            *state.known_awaiting_sessions.lock().unwrap() = Some(new_known);
            if !newly.is_empty() {
                crate::tray::glow_if_unfocused(app);
            }

            super::store_cached_instances(&state, parsed);
        }
        // The webview never sees a put-away family (the reopen doors read `list_put_away`).
        let mut instances = instances;
        if let Some(arr) = instances.as_array_mut() {
            crate::daemon::subchats::put_away::retain_visible_json(arr);
        }
        let _ = app.emit("instances-changed", instances);
    }
}

/// The daemon already updated its own in-memory settings cache for an instant
/// read; here the app process (if running) merges the same project upsert into
/// its AppState and persists it to settings.json.
pub(super) fn handle_project_created(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    if let (Some(project_id), Some(cwd), Some(now)) = (
        params.get("project_id").and_then(|v| v.as_str()),
        params.get("cwd").and_then(|v| v.as_str()),
        params.get("now").and_then(|v| v.as_str()),
    ) {
        let state = app.state::<crate::state::AppState>();
        let mut settings_guard = state.settings.lock().unwrap();
        crate::settings::upsert_project_with_id_for_cwd(
            &mut settings_guard,
            project_id,
            &std::path::PathBuf::from(cwd),
            now,
        );
        let snapshot = settings_guard.clone();
        drop(settings_guard);
        crate::settings::persist(app, &snapshot);
    }
}

/// A paired machine picked an account for one of this machine's projects
/// (`peer_set_project_account`). The daemon already bound it in its own cache;
/// the app process merges the same binding and persists it to settings.json.
/// Mirrors `handle_project_created` above.
pub(super) fn handle_project_account_set(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    if let (Some(cwd), Some(account_id), Some(now)) = (
        params.get("cwd").and_then(|v| v.as_str()),
        params.get("account_id").and_then(|v| v.as_str()),
        params.get("now").and_then(|v| v.as_str()),
    ) {
        let state = app.state::<crate::state::AppState>();
        let mut settings_guard = state.settings.lock().unwrap();
        if !crate::settings::bind_project_account_for_cwd(
            &mut settings_guard,
            std::path::Path::new(cwd),
            account_id,
            now,
        ) {
            return;
        }
        let snapshot = settings_guard.clone();
        drop(settings_guard);
        crate::settings::persist(app, &snapshot);
    }
}

/// The daemon pointed a project at its main chat, or cleared the pointer
/// (`subchats::main_pointer`). It already holds the value in its own cache; the
/// app process merges the same value and persists it to settings.json.
pub(super) fn handle_project_main_chat_set(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    let Some(project_id) = params.get("project_id").and_then(|v| v.as_str()) else { return };
    let session_id = params.get("session_id").and_then(|v| v.as_str());
    let state = app.state::<crate::state::AppState>();
    let mut settings_guard = state.settings.lock().unwrap();
    if !crate::settings::set_project_main_chat(&mut settings_guard, project_id, session_id) {
        return;
    }
    let snapshot = settings_guard.clone();
    drop(settings_guard);
    crate::settings::persist(app, &snapshot);
}

/// A chat's `project_mcp` add or remove was approved (`hooks_server::project_mcp`).
/// The daemon already holds the list in its own cache; the app process merges the
/// same list and persists it to settings.json.
pub(super) fn handle_project_mcp_servers_set(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    let Some(project_id) = params.get("project_id").and_then(|v| v.as_str()) else { return };
    let Some(servers) = params
        .get("servers")
        .and_then(|v| serde_json::from_value::<Vec<crate::types::project::ProjectMcpServer>>(v.clone()).ok())
    else {
        return;
    };
    let state = app.state::<crate::state::AppState>();
    let mut settings_guard = state.settings.lock().unwrap();
    if !crate::settings::set_project_mcp_servers(&mut settings_guard, project_id, &servers) {
        return;
    }
    let snapshot = settings_guard.clone();
    drop(settings_guard);
    crate::settings::persist(app, &snapshot);
}

/// A repo group was created, edited or deleted (`daemon::methods::registry::repo_groups`).
/// The daemon already holds the list in its own cache; the app process merges the
/// same list, drops ids of projects it does not have, and persists it.
pub(super) fn handle_repo_groups_set(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    let Some(groups) = params
        .get("groups")
        .and_then(|v| serde_json::from_value::<Vec<crate::types::RepoGroup>>(v.clone()).ok())
    else {
        return;
    };
    let state = app.state::<crate::state::AppState>();
    let mut settings_guard = state.settings.lock().unwrap();
    if !crate::settings::repo_groups::replace_all(&mut settings_guard, groups) {
        return;
    }
    let snapshot = settings_guard.clone();
    drop(settings_guard);
    crate::settings::persist(app, &snapshot);
    // Puts the daemon cache back in line with what was just persisted: the app's prune
    // may have dropped ids the daemon still lists, and an unrelated settings push that
    // landed before this notification may have reverted the daemon's own edit.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<crate::state::AppState>();
        crate::daemon_link::push_settings_to_daemon(&state, &snapshot).await;
    });
}

/// The daemon assigned a character to a session created on the remote
/// (phone/browser) transport, where there is no app-process Tauri command to
/// do this in-process (ipc/characters.rs's `ensure_session_character`).
/// Mirrors `handle_project_created` above.
pub(super) fn handle_session_character_assigned(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    if let (Some(session_id), Some(character_id)) = (
        params.get("session_id").and_then(|v| v.as_str()),
        params.get("character_id").and_then(|v| v.as_str()),
    ) {
        let state = app.state::<crate::state::AppState>();
        let mut settings_guard = state.settings.lock().unwrap();
        settings_guard.session_characters.insert(session_id.to_string(), character_id.to_string());
        settings_guard.bump_generation();
        let snapshot = settings_guard.clone();
        drop(settings_guard);
        crate::settings::persist(app, &snapshot);
    }
}

/// The daemon spawned the singleton Jarvis session (ensure_jarvis_session,
/// todo 272) and updated its own in-memory settings cache for an instant read.
/// Mirrors `handle_session_character_assigned` above.
pub(super) fn handle_jarvis_session_created(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    if let Some(session_id) = params.get("session_id").and_then(|v| v.as_str()) {
        let state = app.state::<crate::state::AppState>();
        let mut settings_guard = state.settings.lock().unwrap();
        settings_guard.jarvis_session_id = Some(session_id.to_string());
        settings_guard.bump_generation();
        let snapshot = settings_guard.clone();
        drop(settings_guard);
        crate::settings::persist(app, &snapshot);
    }
}

/// The phone flipped "Show chat name in notifications" (`set_push_show_chat_name`)
/// and the daemon updated its own cache; merge the same value here and persist.
pub(super) fn handle_push_show_chat_name_set(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    if let Some(value) = params.get("value").and_then(|v| v.as_bool()) {
        let state = app.state::<crate::state::AppState>();
        let mut settings_guard = state.settings.lock().unwrap();
        settings_guard.extra.insert(
            crate::daemon::methods::PUSH_SHOW_CHAT_NAME_KEY.to_string(),
            serde_json::Value::Bool(value),
        );
        settings_guard.bump_generation();
        let snapshot = settings_guard.clone();
        drop(settings_guard);
        crate::settings::persist(app, &snapshot);
    }
}

/// The phone dragged a chat head (`set_chat_heads_order`) and the daemon updated its own
/// cache; merge the same order here, persist, and tell the desktop windows so their
/// stacks redraw in the new order.
pub(super) fn handle_chat_heads_order_set(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::{Emitter, Manager};
    let Some(order) = params.get("order").filter(|v| v.is_array()).cloned() else { return };
    let state = app.state::<crate::state::AppState>();
    let mut settings_guard = state.settings.lock().unwrap();
    settings_guard.extra.insert(crate::daemon::methods::CHAT_HEADS_ORDER_KEY.to_string(), order);
    settings_guard.bump_generation();
    let snapshot = settings_guard.clone();
    drop(settings_guard);
    crate::settings::persist(app, &snapshot);
    let _ = app.emit("settings-changed", snapshot);
}

/// A paired peer's personal-settings changes, handed over by the daemon
/// (`settings_sync_incoming`). Merged under the live settings' lock and written
/// with the stamps they arrived with (`settings::sync_store`), so the next save is
/// not mistaken for an edit of those keys and nothing bounces back as a new one.
pub(super) fn handle_settings_sync_incoming(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::{Emitter, Manager};
    let Some(changes) = params
        .get("changes")
        .cloned()
        .and_then(|v| serde_json::from_value::<Vec<crate::settings::sync::Change>>(v).ok())
    else {
        return;
    };
    let Ok(path) = crate::settings::paths::settings_file() else { return };
    let state = app.state::<crate::state::AppState>();
    match crate::settings::sync_store::apply_to_live(&state.settings, &path, &changes, chrono::Utc::now()) {
        Ok(merged) => {
            if !merged.refused.is_empty() {
                log::warn!("[settings-sync] refused {} from a peer", merged.refused.join(", "));
            }
            if merged.applied.is_empty() {
                return;
            }
            log::info!("[settings-sync] took {} from a peer", merged.applied.join(", "));
            let snapshot = merged.settings;
            let _ = app.emit("settings-changed", snapshot.clone());
            let app2 = app.clone();
            tokio::spawn(async move {
                let state = app2.state::<crate::state::AppState>();
                crate::daemon_link::push_settings_to_daemon(&state, &snapshot).await;
            });
        }
        Err(e) => log::error!("[settings-sync] could not store a peer's settings: {e:#}"),
    }
}

/// The phone enabled a skill for a project (`add_project_to_skill_scope`) and
/// the daemon updated its own cache; merge the same add here and persist, so
/// the next app-side settings push cannot drop it.
pub(super) fn handle_skill_scope_project_added(app: &tauri::AppHandle, params: serde_json::Value) {
    use tauri::Manager;
    let state = app.state::<crate::state::AppState>();
    let mut settings_guard = state.settings.lock().unwrap();
    if !merge_skill_scope_project(&mut settings_guard, &params) {
        return;
    }
    settings_guard.bump_generation();
    let snapshot = settings_guard.clone();
    drop(settings_guard);
    crate::settings::persist(app, &snapshot);
}

/// Applies the event to `settings`; false when it was malformed or changed nothing.
fn merge_skill_scope_project(settings: &mut crate::types::Settings, params: &serde_json::Value) -> bool {
    let (Some(key), Some(project)) =
        (params.get("key").and_then(|v| v.as_str()), params.get("project").and_then(|v| v.as_str()))
    else {
        return false;
    };
    crate::slash::scope::add_project(settings, key, project)
}

#[cfg(test)]
mod skill_scope_merge_tests {
    use super::merge_skill_scope_project;
    use crate::slash::scope;
    use crate::types::Settings;
    use serde_json::json;

    #[test]
    fn merges_one_project_into_an_existing_scope_only() {
        let mut s = Settings::default();
        s.extra.insert(scope::SETTINGS_KEY.into(), json!({ "figma-tiles": { "projects": ["a"] } }));

        assert!(merge_skill_scope_project(&mut s, &json!({ "key": "figma-tiles", "project": "b" })));
        assert_eq!(scope::scopes(&s)["figma-tiles"].projects, vec!["a".to_string(), "b".to_string()]);

        // Already there, unscoped key, and malformed events change nothing.
        assert!(!merge_skill_scope_project(&mut s, &json!({ "key": "figma-tiles", "project": "b" })));
        assert!(!merge_skill_scope_project(&mut s, &json!({ "key": "commit", "project": "b" })));
        assert!(!merge_skill_scope_project(&mut s, &json!({ "key": "figma-tiles" })));
        assert_eq!(scope::scopes(&s).len(), 1);
    }
}

#[cfg(test)]
mod tests {
    use super::{respawned_attached_sessions, stale_attached_sessions};
    use crate::sessions::kinds::InstanceKind;
    use crate::types::Instance;
    use std::collections::HashMap;

    fn instance(session_id: &str, ended: bool) -> Instance {
        Instance {
            session_id: session_id.to_string(),
            pid: 0,
            cwd: std::path::PathBuf::from("C:/x"),
            project_id: "proj".into(),
            kind: InstanceKind::Interactive,
            is_remote: false,
            started_at: "2026-05-22T00:00:00Z".into(),
            transcript_path: None,
            name: None,
            ended_at: if ended { Some("2026-05-22T00:00:01Z".to_string()) } else { None },
            end_reason: None,
            busy: false,
            model: String::new(),
            effort: String::new(),
            awaiting: None,
            last_notified_awaiting: None,
            autopilot: false,
            jarvis: false,
            worker_of: None,
            subchat_of: None,
            subchat_finished: false,
            subchat_moving: false,
            turning_main: None,
            pinned_to_sidebar: false,
            hidden_at: None,
            closing: false,
            turn_gen: 0,
            last_event_at: None,
            channel_epoch: 0,
            account_id: None,
            rate_limited_resets_at: None,
            rate_limited_type: None,
            rate_limit_refused: None,
            idle_frozen: None,
            frozen: false,
            frozen_needs_continue: false,
            auto_frozen: false,
            held_count: 0,
            progress: Default::default(),
            local_task_running: false,
            successor_of: None,
            machine: None,
        }
    }

    fn instance_with_epoch(session_id: &str, ended: bool, channel_epoch: u64) -> Instance {
        let mut i = instance(session_id, ended);
        i.channel_epoch = channel_epoch;
        i
    }

    fn attached(ids: &[&str]) -> HashMap<String, u64> {
        ids.iter().map(|s| (s.to_string(), 0)).collect()
    }

    fn attached_at(pairs: &[(&str, u64)]) -> HashMap<String, u64> {
        pairs.iter().map(|(id, ep)| (id.to_string(), *ep)).collect()
    }

    #[test]
    fn live_attached_session_is_not_stale() {
        let stale = stale_attached_sessions(&attached(&["a"]), &[instance("a", false)]);
        assert!(stale.is_empty());
    }

    #[test]
    fn ended_attached_session_is_stale() {
        let stale = stale_attached_sessions(&attached(&["a"]), &[instance("a", true)]);
        assert_eq!(stale, vec!["a".to_string()]);
    }

    #[test]
    fn vanished_attached_session_is_stale() {
        // Attached id no longer present in the snapshot at all.
        let stale = stale_attached_sessions(&attached(&["a"]), &[instance("b", false)]);
        assert_eq!(stale, vec!["a".to_string()]);
    }

    #[test]
    fn unattached_ended_session_is_ignored() {
        // We only detach sessions we are actually attached to.
        let stale = stale_attached_sessions(&attached(&[]), &[instance("a", true)]);
        assert!(stale.is_empty());
    }

    #[test]
    fn same_epoch_is_not_respawned() {
        let attached = attached_at(&[("a", 3)]);
        let out = respawned_attached_sessions(&attached, &[instance_with_epoch("a", false, 3)]);
        assert!(out.is_empty());
    }

    #[test]
    fn bumped_epoch_on_live_session_is_respawned() {
        // A daemon-internal respawn (jarvis wake / schedule fire / etc) bumped
        // the epoch without ever calling the app's -32004 reattach path.
        let attached = attached_at(&[("a", 3)]);
        let out = respawned_attached_sessions(&attached, &[instance_with_epoch("a", false, 4)]);
        assert_eq!(out, vec!["a".to_string()]);
    }

    #[test]
    fn bumped_epoch_on_ended_session_is_ignored() {
        // stale_attached_sessions already detaches an ended session; this must
        // not also try to reattach it.
        let attached = attached_at(&[("a", 3)]);
        let out = respawned_attached_sessions(&attached, &[instance_with_epoch("a", true, 4)]);
        assert!(out.is_empty());
    }

    #[test]
    fn unattached_session_epoch_change_is_ignored() {
        // Only currently-attached sessions are candidates for reattach.
        let out = respawned_attached_sessions(&attached(&[]), &[instance_with_epoch("a", false, 4)]);
        assert!(out.is_empty());
    }

    mod input_needed {
        use super::super::{apply_awaiting_transition, is_awaiting_input, newly_awaiting};
        use crate::sessions::kinds::InstanceKind;
        use crate::types::{EndReason, Instance};
        use std::collections::HashSet;

        fn instance(awaiting: Option<&str>, ended: bool, end_reason: Option<EndReason>) -> Instance {
            Instance {
                session_id: "q1".to_string(),
                pid: 0,
                cwd: std::path::PathBuf::from("C:/x"),
                project_id: "proj".into(),
                kind: InstanceKind::Interactive,
                is_remote: false,
                started_at: "2026-05-22T00:00:00Z".into(),
                transcript_path: None,
                name: None,
                ended_at: if ended { Some("2026-05-22T00:00:01Z".to_string()) } else { None },
                end_reason,
                busy: false,
                model: String::new(),
                effort: String::new(),
                awaiting: awaiting.map(str::to_string),
                last_notified_awaiting: None,
                autopilot: false,
                jarvis: false,
                worker_of: None,
                subchat_of: None,
                subchat_finished: false,
                subchat_moving: false,
                turning_main: None,
                pinned_to_sidebar: false,
                hidden_at: None,
                closing: false,
                turn_gen: 0,
                last_event_at: None,
                channel_epoch: 0,
                account_id: None,
                rate_limited_resets_at: None,
                rate_limited_type: None,
                rate_limit_refused: None,
                idle_frozen: None,
                frozen: false,
                frozen_needs_continue: false,
                auto_frozen: false,
                held_count: 0,
                progress: Default::default(),
                local_task_running: false,
                successor_of: None,
                machine: None,
            }
        }

        fn set(ids: &[&str]) -> HashSet<String> {
            ids.iter().map(|s| s.to_string()).collect()
        }

        #[test]
        fn live_question_is_awaiting_input() {
            assert!(is_awaiting_input(&instance(Some("question"), false, None)));
        }

        #[test]
        fn question_on_ended_session_is_not_awaiting_input() {
            // Registry::mark_ended never clears `awaiting`, and "question" is
            // persisted across daemon restarts - without this guard a dead
            // session would light the dot forever.
            assert!(!is_awaiting_input(&instance(Some("question"), true, None)));
        }

        #[test]
        fn question_with_end_reason_but_no_ended_at_is_not_awaiting_input() {
            assert!(!is_awaiting_input(&instance(Some("question"), false, Some(EndReason::Manual))));
        }

        #[test]
        fn non_question_awaiting_value_is_not_awaiting_input() {
            for value in ["done", "working", "waiting"] {
                assert!(!is_awaiting_input(&instance(Some(value), false, None)));
            }
        }

        #[test]
        fn no_awaiting_value_is_not_awaiting_input() {
            assert!(!is_awaiting_input(&instance(None, false, None)));
        }

        #[test]
        fn a_jarvis_or_worker_question_is_not_awaiting_input() {
            let mut worker = instance(Some("question"), false, None);
            worker.worker_of = Some("jarvis-1".into());
            assert!(!is_awaiting_input(&worker));
            let mut jarvis = instance(Some("question"), false, None);
            jarvis.jarvis = true;
            assert!(!is_awaiting_input(&jarvis));
        }

        #[test]
        fn newly_awaiting_reports_only_ids_absent_from_prev() {
            let prev = set(&["a"]);
            let now = set(&["a", "b"]);
            assert_eq!(newly_awaiting(&prev, &now), vec!["b".to_string()]);
        }

        #[test]
        fn newly_awaiting_reports_nothing_when_unchanged() {
            let prev = set(&["a"]);
            let now = set(&["a"]);
            assert!(newly_awaiting(&prev, &now).is_empty());
        }

        #[test]
        fn first_call_seeds_without_glowing_even_if_already_awaiting() {
            // The first instances_changed of this app run must not flash the
            // taskbar for sessions that were already waiting before the app
            // started watching.
            let (glow, known) = apply_awaiting_transition(None, set(&["a", "b"]));
            assert!(glow.is_empty());
            assert_eq!(known, set(&["a", "b"]));
        }

        #[test]
        fn second_call_glows_only_for_the_new_id() {
            let (glow, known) = apply_awaiting_transition(Some(&set(&["a"])), set(&["a", "b"]));
            assert_eq!(glow, vec!["b".to_string()]);
            assert_eq!(known, set(&["a", "b"]));
        }

        #[test]
        fn a_session_already_known_never_reglows() {
            let (glow, _) = apply_awaiting_transition(Some(&set(&["a"])), set(&["a"]));
            assert!(glow.is_empty());
        }
    }
}
