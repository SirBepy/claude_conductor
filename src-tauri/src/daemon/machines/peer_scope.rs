//! The per-peer "can drive this PC's chats" switch
//! (`MachineRegistry::can_drive`). A peer with it off still SEES every chat
//! (list, history, git and file reads), and may start chats here and drive
//! those (`ChatConfig::started_by_machine`). Every other peer-callable method
//! counts as acting on a chat and is refused for a chat that peer didn't
//! start - default-deny, so a method added to the transport table later is
//! limited until someone lists it in `SEE_ONLY` on purpose.
//!
//! Enforced on the two doors a peer's calls come through: `/api/rpc`
//! (`remote_handlers::rpc_dispatch`) and the REST send route.

use serde_json::Value;

use crate::daemon::state::DaemonState;

/// Peer-callable methods that only read. Everything else a peer may call
/// acts on a chat (`remote_transport_table::TRANSPORT_TABLE`'s `PM`/`M` rows).
const SEE_ONLY: &[&str] = &[
    "list_instances",
    "list_pending_prompts",
    "get_skipped_question_marks",
    "list_auto_accept",
    "list_subchats_on",
    "list_subchat_cards",
    "list_done_history",
    // The dashboard's reads of a mirrored chat: its Feed state, Joe's messages behind one
    // row and the card digest, all views of what that chat shows. `feed_mark` writes and
    // `feed_recap` spends, so neither is listed.
    "answers_state",
    "feed_context",
    "load_dashboard_digest",
    "load_history_page",
    "load_event_detail",
    "load_history",
    "transcript_stats",
    "instance_token_stats",
    "chat_drain",
    "read_attachment",
    // Read-only views of a chat's previews and images; a view-only peer still
    // sees what a mirrored chat shows.
    "list_previews",
    "get_preview",
    "read_image_file",
    "list_projects",
    // The new-chat picker's project list and its row icons: a view-only peer
    // still starts chats here, so it must be able to choose a project.
    "new_session_bundle",
    "get_project_icon",
    "get_project_tech",
    // The account step of the same picker: a view-only peer still starts chats
    // here, so it must see which accounts it can start them on. Saving a pick
    // as the project's binding (`peer_set_project_account`) is not listed, so it
    // is refused for a view-only peer.
    "peer_accounts",
    // A machine's name and icon are not a chat: a view-only peer may still
    // rename this machine, the same as Joe can from any of his devices.
    "set_machine_profile",
    "get_recent_branches",
    "get_range_files",
    "get_file_diff",
    "get_file_at_rev",
    "list_branch_files",
    "get_git_info",
    "get_git_dirty",
    "get_commit_sync",
    "get_commit_history",
    "list_project_files",
    "count_ai_todos",
    "list_ai_todos",
    "list_ai_backlog",
    "read_ai_todo",
    "get_session_drafts",
    "get_hidden_chats",
    "peer_unpaired",
    // A peer announcing its own name and icon touches no chat.
    "peer_profile_changed",
    // Personal settings touch no chat, and the owner's own "Sync settings"
    // switch (not the drive switch) is what gates them.
    "settings_sync",
    "character_assets_manifest",
    "character_asset_chunk",
    // Which commits of a list a project's clone has: read-only, and a view-only
    // peer still starts subs here (`sub_spawn`), which needs this first.
    "sub_git_have",
    // The question a home asks before it offloads a research or test sub here: the `scratch`
    // and `copy` capability flags and the free disk bytes, no chat touched.
    "sub_host_info",
    // The chat heads' viewed marks: one forward-only number per chat, and the list of them.
    // Clearing a badge is not driving a chat, so a view-only peer that watches a chat here
    // clears its badge here too (`chat_seen_list` names `session_ids`, which `target_session`
    // does not read, so it would otherwise be refused as unresolved).
    "chat_seen_mark",
    "chat_seen_list",
];

/// Methods that create a new chat here. Always allowed; `rpc_dispatch`
/// stamps the result as the calling peer's own chat. `sub_spawn` starts a hidden
/// sub for the peer's own main chat, the same as the peer starting a chat here.
pub(crate) const STARTS_A_CHAT: &[&str] = &["start_session", "spawn_chat", "sub_spawn"];

/// Prompt answers name a prompt, and the prompt's own session is what they
/// act on, whatever `session_id` the caller sends alongside it.
const PROMPT_METHODS: &[(&str, &str)] = &[
    ("respond_permission", "request_id"),
    ("respond_question", "request_id"),
    ("confirm_question_rendered", "id"),
    // A visiting sub's secret card, answered on its home (the handler also checks it).
    ("respond_secret", "request_id"),
];

/// True when the owner switched `machine_id`'s drive switch off.
pub(crate) fn is_view_only(state: &DaemonState, machine_id: &str) -> bool {
    state.machines.get().is_some_and(|r| !r.can_drive(machine_id))
}

/// Whether `machine_id` started `session_id` on this machine, or started the main
/// chat it is a hidden sub of. A sub is spawned here by its main chat, never over
/// the peer's own RPC, so it carries no stamp of its own; without this a
/// view-only peer that started a main chat could not see or answer its subs'
/// cards, which is the whole point of a main chat.
pub(crate) fn started_by(session_id: &str, machine_id: &str) -> bool {
    owned_by(machine_id, session_id, crate::sessions::chat_config::get)
}

/// [`started_by`] with the config lookup passed in, so tests never touch the
/// real chat-config.json.
fn owned_by(
    machine_id: &str,
    session_id: &str,
    config: impl Fn(&str) -> Option<crate::sessions::chat_config::ChatConfig>,
) -> bool {
    let Some(cfg) = config(session_id) else { return false };
    cfg.started_by_machine == machine_id
        || cfg
            .subchat
            .is_some_and(|brief| config(&brief.parent).is_some_and(|p| p.started_by_machine == machine_id))
}

/// The chat a call acts on: the owning session of a named prompt for a
/// prompt answer, otherwise `session_id` or `to_session_id`.
async fn target_session(state: &DaemonState, method: &str, params: &Value) -> Option<String> {
    if let Some((_, key)) = PROMPT_METHODS.iter().find(|(m, _)| *m == method) {
        let prompt_id = params.get(*key).and_then(Value::as_str)?;
        return state.prompt_session_id(prompt_id).await;
    }
    params
        .get("session_id")
        .or_else(|| params.get("to_session_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// `Err(reason)` when a view-only peer calls a chat-acting method on a chat
/// it didn't start here. A call whose target can't be resolved is refused
/// too: ownership that can't be shown isn't assumed.
pub(crate) async fn check(state: &DaemonState, method: &str, params: &Value, machine_id: &str) -> Result<(), String> {
    put_away_check(state, method, params).await?;
    check_with(state, method, params, machine_id, |sid| started_by(sid, machine_id)).await
}

/// A put-away family takes no call that acts on it from any peer, driving or
/// view-only: the drive switch says who may act on a chat, not whether it is awake.
/// Reads and chat starts stay allowed, and so does a call that names no chat of
/// this machine (a sub's host reporting home carries `sub_id`, not `session_id`).
async fn put_away_check(state: &DaemonState, method: &str, params: &Value) -> Result<(), String> {
    if SEE_ONLY.contains(&method) || STARTS_A_CHAT.contains(&method) {
        return Ok(());
    }
    match target_session(state, method, params).await {
        Some(sid) if crate::daemon::subchats::put_away::is_gated(state, &sid) => {
            Err(format!("{method} refused: {}", crate::daemon::subchats::put_away::refusal(&sid)))
        }
        _ => Ok(()),
    }
}

/// `check` with the ownership lookup passed in, so tests never touch the
/// real chat-config.json the live daemon also writes.
async fn check_with(
    state: &DaemonState,
    method: &str,
    params: &Value,
    machine_id: &str,
    is_own: impl Fn(&str) -> bool,
) -> Result<(), String> {
    if !is_view_only(state, machine_id) || SEE_ONLY.contains(&method) || STARTS_A_CHAT.contains(&method) {
        return Ok(());
    }
    // A sub's host reporting to its home names the sub, not a chat of this machine: it
    // passes when the remote-subs record says that machine hosts that sub.
    // The home landing a visiting sub: the sub's stored brief names the machine that started it.
    if matches!(method, "sub_update_branch" | "sub_fetch_branch" | "sub_cleanup" | "sub_deliver" | "sub_status" | "sub_start" | "sub_end" | "sub_drop" | "sub_to_sidebar" | "sub_reparent" | "sub_pause" | "sub_resume") {
        let ours = params.get("sub_id").and_then(Value::as_str).is_some_and(|sub| {
            crate::sessions::chat_config::get(sub)
                .and_then(|c| c.subchat)
                .and_then(|b| b.home)
                .is_some_and(|h| h.machine_id == machine_id)
        });
        return if ours { Ok(()) } else { Err(format!("that sub was not started by this machine; {method} refused")) };
    }
    if method == "sub_event" {
        let hosts = params.get("sub_id").and_then(Value::as_str).is_some_and(|sub| {
            crate::daemon::subchats::remote::records::accepts(sub, machine_id)
        });
        return if hosts { Ok(()) } else { Err(format!("this machine does not host a sub with that id for a chat here; {method} refused")) };
    }
    match target_session(state, method, params).await {
        Some(sid) if is_own(&sid) => Ok(()),
        _ => Err(format!(
            "this machine can view chats here but only drive the ones it started; {method} refused"
        )),
    }
}

/// Keeps only the prompts of chats `machine_id` started, for a view-only
/// peer's `list_pending_prompts`: it can't answer the others, so showing
/// them would only strand cards on its screen.
pub(crate) fn retain_own_prompts(prompts: &mut Vec<Value>, machine_id: &str) {
    retain_prompts_where(prompts, |sid| started_by(sid, machine_id));
}

fn retain_prompts_where(prompts: &mut Vec<Value>, is_own: impl Fn(&str) -> bool) {
    prompts.retain(|p| p["payload"]["session_id"].as_str().is_some_and(&is_own));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::machines::registry::PeerMachine;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::Settings;
    use serde_json::json;
    use std::sync::Arc;

    fn state_with_peer(dir: &std::path::Path, view_only: bool) -> Arc<DaemonState> {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        state.init_machines(dir.to_path_buf());
        let reg = state.machines.get().unwrap();
        reg.upsert_peer(PeerMachine {
            machine_id: "mac".into(),
            label: "Mac".into(),
            os: "macos".into(),
            iroh_id: None,
            direct_url: None,
            token: "dummy-token".into(),
            reverse_device_id: None,
            added_at: 0,
            icon: None,
        });
        assert!(reg.set_can_drive("mac", !view_only));
        state
    }

    const MINE: &str = "mac-started-chat";

    fn is_own(sid: &str) -> bool {
        sid == MINE
    }

    async fn check(state: &DaemonState, method: &str, params: &Value, machine_id: &str) -> Result<(), String> {
        check_with(state, method, params, machine_id, is_own).await
    }

    fn config_of(started_by: &str, parent: Option<&str>) -> crate::sessions::chat_config::ChatConfig {
        let mut cfg = crate::sessions::chat_config::ChatConfig::default();
        cfg.started_by_machine = started_by.to_string();
        cfg.subchat = parent.map(|p| {
            serde_json::from_str(&format!(r#"{{"parent":"{p}","task":"t","goal":"g","done_when":"d"}}"#)).unwrap()
        });
        cfg
    }

    /// A sub is spawned on this machine by its main chat, so it has no
    /// `started_by_machine` of its own. A view-only peer that started the main
    /// chat still has to see and answer its subs' cards.
    #[test]
    fn a_sub_belongs_to_the_machine_that_started_its_main_chat() {
        let table = |id: &str| match id {
            "main-mac" => Some(config_of("mac", None)),
            "main-desktop" => Some(config_of("", None)),
            "sub-of-mac" => Some(config_of("", Some("main-mac"))),
            "sub-of-desktop" => Some(config_of("", Some("main-desktop"))),
            "plain" => Some(config_of("", None)),
            _ => None,
        };
        assert!(owned_by("mac", "main-mac", table));
        assert!(owned_by("mac", "sub-of-mac", table), "its main chat is the peer's");
        assert!(!owned_by("mac", "sub-of-desktop", table), "a desktop chat's sub stays the desktop's");
        assert!(!owned_by("mac", "plain", table));
        assert!(!owned_by("mac", "unknown", table));
        assert!(!owned_by("other", "sub-of-mac", table), "another peer gains nothing");
    }

    /// pc-1806 step 2: a put-away family takes no acting call from any peer, driving or
    /// view-only; reads, chat starts and calls naming no chat of this machine pass.
    #[tokio::test]
    async fn a_put_away_chat_or_its_sub_takes_no_acting_call_from_any_peer() {
        let dir = tempfile::tempdir().unwrap();
        for view_only in [false, true] {
            // One data folder per round: the put-away record lives in it.
            let _data = crate::daemon::subchats::TempDataDir::new();
            let state = state_with_peer(dir.path(), view_only);
            state.registry.upsert_interactive("away-main", std::path::Path::new("."), "proj", "2026-11-21T00:00:00Z");
            state.registry.upsert_interactive("away-sub", std::path::Path::new("."), "proj", "2026-11-21T00:00:00Z");
            state.registry.set_subchat_of("away-sub", Some("away-main".into()));
            state.registry.upsert_interactive("open-chat", std::path::Path::new("."), "proj", "2026-11-21T00:00:00Z");
            crate::daemon::subchats::put_away::put_away(&state, "away-main", Vec::new(), "2026-11-21T01:00:00Z").unwrap();

            for sid in ["away-main", "away-sub"] {
                let err = put_away_check(&state, "send_message", &json!({"session_id": sid})).await.expect_err("refused");
                assert!(err.contains(crate::daemon::subchats::put_away::REFUSAL_PREFIX), "{view_only} {sid}: {err}");
            }
            assert_eq!(put_away_check(&state, "send_message", &json!({"session_id": "open-chat"})).await, Ok(()), "an open chat is not held");
            assert_eq!(put_away_check(&state, "load_history", &json!({"session_id": "away-main"})).await, Ok(()), "reads stay allowed");
            assert_eq!(put_away_check(&state, "start_session", &json!({"session_id": "away-main"})).await, Ok(()), "a start has its own gate in the lifecycle");
            assert_eq!(put_away_check(&state, "sub_status", &json!({"sub_id": "away-sub"})).await, Ok(()), "a host reporting home names no session");
        }
    }

    #[tokio::test]
    async fn a_peer_with_the_switch_on_drives_any_chat() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), false);
        let r = check(&state, "send_message", &json!({"session_id": "desktop-chat"}), "mac").await;
        assert_eq!(r, Ok(()));
    }

    #[tokio::test]
    async fn a_view_only_peer_is_refused_on_a_desktop_chat_but_drives_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        let mine = MINE;
        for method in [
            "send_message", "cancel_turn", "set_auto_accept", "set_subchats_on", "end_session", "peer_channel_post",
            "list_session_images", "sub_gallery_image", "list_chat_questions", "correct_card_answer",
        ] {
            let desktop = json!({"session_id": "desktop-chat", "to_session_id": "desktop-chat"});
            assert!(check(&state, method, &desktop, "mac").await.is_err(), "{method} on a desktop chat");
            let own = json!({"session_id": mine, "to_session_id": mine});
            assert_eq!(check(&state, method, &own, "mac").await, Ok(()), "{method} on its own chat");
        }
    }

    #[tokio::test]
    async fn a_view_only_peer_may_still_rename_this_machine() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        let r = check(&state, "set_machine_profile", &json!({"label": "Studio"}), "mac").await;
        assert_eq!(r, Ok(()));
    }

    #[tokio::test]
    async fn a_view_only_peer_may_still_sync_settings() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        let r = check(&state, "settings_sync", &json!({"changes": []}), "mac").await;
        assert_eq!(r, Ok(()), "the sync switch, not the drive switch, gates settings");
    }

    /// The Mac's sub reports to the PC even while the PC's drive switch is off for the
    /// Mac: the record of what the PC sent out is the check, not the switch.
    #[tokio::test]
    async fn a_view_only_peer_may_report_a_sub_it_hosts_and_no_other() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        crate::daemon::subchats::remote::records::record(crate::daemon::subchats::remote::records::RemoteSub {
            sub_id: "ps-sub".into(),
            machine_id: "mac".into(),
            main_id: "ps-main".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(check(&state, "sub_event", &json!({"sub_id": "ps-sub"}), "mac").await, Ok(()));
        assert!(check(&state, "sub_event", &json!({"sub_id": "someone-elses"}), "mac").await.is_err(), "a sub it was not sent");
        assert!(check(&state, "sub_event", &json!({}), "mac").await.is_err(), "no sub named");
    }

    /// The same for the other direction: the PC lands a sub of its own on the Mac while the
    /// Mac's drive switch for the PC is off, but never a sub another machine started.
    #[tokio::test]
    async fn a_view_only_peer_may_land_the_sub_it_started_and_no_other() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        crate::daemon::subchats::store_visiting_brief("pl-mine", "pl-main", "mac");
        crate::daemon::subchats::store_visiting_brief("pl-theirs", "pl-main", "another");
        for method in ["sub_update_branch", "sub_fetch_branch", "sub_cleanup"] {
            assert_eq!(check(&state, method, &json!({"sub_id": "pl-mine"}), "mac").await, Ok(()), "{method}");
            assert!(check(&state, method, &json!({"sub_id": "pl-theirs"}), "mac").await.is_err(), "{method}: a sub another machine started");
            assert!(check(&state, method, &json!({"sub_id": "a-local-chat"}), "mac").await.is_err(), "{method}: no stored home");
        }
    }

    /// The dashboard's reads show a view-only peer what a chat shows; dismissing a Feed
    /// row writes into the chat's state, so it needs the drive switch on a chat that is
    /// not the peer's own. The picks and queued-sub writes have no peer row at all.
    #[tokio::test]
    async fn a_view_only_peer_reads_a_dashboard_but_cannot_mark_it() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        let desktop = json!({"session_id": "desktop-chat"});
        for method in ["answers_state", "feed_context", "load_dashboard_digest"] {
            assert_eq!(check(&state, method, &desktop, "mac").await, Ok(()), "{method}");
        }
        assert!(check(&state, "feed_mark", &desktop, "mac").await.is_err());
        assert!(check(&state, "feed_recap", &desktop, "mac").await.is_err());
        assert!(check(&state, "feed_recap_keep", &desktop, "mac").await.is_err());
        assert_eq!(check(&state, "feed_mark", &json!({"session_id": MINE}), "mac").await, Ok(()));

        let dir2 = tempfile::tempdir().unwrap();
        let driving = state_with_peer(dir2.path(), false);
        assert_eq!(check(&driving, "feed_mark", &desktop, "mac").await, Ok(()));
    }

    #[tokio::test]
    async fn a_view_only_peer_still_sees_and_starts_chats() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        for method in [
            "list_instances", "load_history_page", "get_git_info", "start_session", "spawn_chat", "list_subchats_on",
            "new_session_bundle", "get_project_icon", "get_project_tech", "peer_accounts", "sub_spawn", "sub_git_have", "sub_host_info",
            "chat_seen_mark", "chat_seen_list",
        ] {
            assert_eq!(check(&state, method, &json!({"session_id": "desktop-chat"}), "mac").await, Ok(()), "{method}");
        }
    }

    /// Reading the host's accounts is allowed to a view-only peer (it still
    /// starts chats), but rebinding a project's account is a write on the host
    /// and is refused; a peer with the switch on may do both.
    #[tokio::test]
    async fn saving_a_project_account_binding_needs_the_drive_switch() {
        let dir = tempfile::tempdir().unwrap();
        let params = json!({"cwd": "C:/proj", "account_id": "acct"});
        let view_only = state_with_peer(dir.path(), true);
        assert!(check(&view_only, "peer_set_project_account", &params, "mac").await.is_err());
        assert_eq!(check(&view_only, "peer_accounts", &json!({"cwd": "C:/proj"}), "mac").await, Ok(()));

        let dir2 = tempfile::tempdir().unwrap();
        let driving = state_with_peer(dir2.path(), false);
        assert_eq!(check(&driving, "peer_set_project_account", &params, "mac").await, Ok(()));
    }

    /// The prompt's own session decides, so a peer can't answer a desktop
    /// chat's card by sending one of its own session ids next to it.
    #[tokio::test]
    async fn a_prompt_answer_is_judged_by_the_prompts_session_not_the_claimed_one() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        let mine = MINE;
        state.add_prompt("desk-card", "permission-requested", json!({"session_id": "desktop-chat"}), false).await;
        state.add_prompt("own-card", "permission-requested", json!({"session_id": mine}), false).await;

        let smuggled = json!({"request_id": "desk-card", "session_id": mine});
        assert!(check(&state, "respond_permission", &smuggled, "mac").await.is_err());
        let own = json!({"request_id": "own-card", "session_id": mine});
        assert_eq!(check(&state, "respond_permission", &own, "mac").await, Ok(()));
        let unknown = json!({"request_id": "gone", "session_id": mine});
        assert!(check(&state, "respond_permission", &unknown, "mac").await.is_err(), "unprovable ownership is refused");
    }

    #[test]
    fn a_view_only_peers_prompt_list_keeps_only_its_own_chats() {
        let mine = MINE;
        let mut prompts = vec![
            json!({"id": "a", "payload": {"session_id": "desktop-chat"}}),
            json!({"id": "b", "payload": {"session_id": mine}}),
        ];
        retain_prompts_where(&mut prompts, is_own);
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0]["id"], "b");
    }

    #[test]
    fn the_switch_survives_a_reload_and_an_unpair_clears_it() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with_peer(dir.path(), true);
        let reloaded = crate::daemon::machines::MachineRegistry::load(dir.path());
        assert!(!reloaded.can_drive("mac"));
        assert!(!reloaded.view(&reloaded.peer("mac").unwrap()).can_drive);
        state.machines.get().unwrap().remove_peer("mac");
        let reloaded = crate::daemon::machines::MachineRegistry::load(dir.path());
        assert!(reloaded.can_drive("mac"), "a re-pair after unpair starts from the default");
        assert!(!reloaded.set_can_drive("never-paired", false), "no switch for a machine that isn't paired");
    }
}
