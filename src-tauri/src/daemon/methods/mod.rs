//! RPC method registration, grouped by category. Each submodule exposes one or
//! more `register_*` fns; the daemon bin (`src/bin/cc_conductor_daemon.rs`)
//! calls them in sequence at startup to populate the Router.

// pub(crate): `hooks_server::channel` (the coordination-tool HTTP routes)
// calls this module's `list_peers`/`post_message`/`read_messages` directly -
// same non-RPC shape as `jarvis` below.
pub(crate) mod channel;
mod api_credit;
mod provider_usage;
mod answers;
mod feed_recap;
mod picks;
mod promote;
mod put_away;
mod sub_view;
mod quick_views;
mod ask;
mod claude_ai_publish;
mod context;
// pub(crate): `hooks_server::nudge` (the PostToolBatch route that drains held
// messages into a running turn) calls this module's `sync_held_count` after
// removing what it delivered - same non-RPC shape as `channel` above.
pub(crate) mod drafts;
// pub(crate): `hooks_server::drafts` (the `write_draft` MCP tool route and
// the drafts half of the per-turn injection, todo 666) calls this module's
// handlers directly - same non-RPC shape as `channel` above.
pub(crate) mod drafts_store;
// Phone mirror of `ipc::drain::chat_drains` (todo 1022): named `drain` to
// match `ipc/drain.rs`, distinct from the unrelated `tokens::drain` module.
mod drain;
// Phone "Create <name>" new-project flow (todo 1058): server-side root
// resolution + name validation, since the phone has no native folder-picker
// dialog to point `create_folder` (files.rs's desktop-only Tauri command) at.
mod create_project;
// "Add a project from GitHub" in the new-chat picker: gh search + clone.
mod github_repos;
mod files;
mod gaming_mode;
/// Shared mechanism (short-id truncation, capped-list overflow line) behind
/// `user_todos`, `drafts_store::inject`, and `schedule_mcp`'s injected blocks.
pub(crate) mod injection_util;
// pub(crate): `hooks_server::jarvis` (the fleet-tool HTTP routes, todo 272
// chunk 2b) calls this module's `spawn_worker`/`send_to_session`/
// `fleet_status`/`respond_worker_prompt` directly - those aren't RPC methods
// (no `Router`/`ConnectionContext` at a hooks-server callsite - see that
// module's header), so plain private-to-`daemon::methods` visibility isn't
// enough; `hooks_server` is a sibling of `daemon::methods`, not a descendant.
pub(crate) mod jarvis;
mod jarvis_assets;
mod jarvis_fleet;
mod chat_heads_order;
mod chat_seen;
mod hidden_chats;
mod history;
mod lifecycle;
mod link_journal;
mod machines;
mod mcp_servers;
/// `find_person`/`remember_person` and the per-turn people block; the vault
/// reader itself is `crate::people`.
pub(crate) mod people;
pub(crate) mod permission;
mod pr_review;
mod preview;
mod push;
// pub(crate): `hooks_server::dashboard_card` (the `dashboard_card` MCP tool route)
// calls `cards::dashboard_card_tool` directly - same non-RPC shape as `channel`.
pub(crate) mod project_dashboard;
// pub(crate): `methods::lifecycle`'s account move reuses
// `registry::lifecycle::restart_live_session` - account is a launch-only
// property, same as the model/effort swaps that helper was written for.
pub(crate) mod registry;
mod schedule;
// Blocking `request_secret` MCP tool's responder RPC, split from
// `permission.rs` the way `hooks_server::secret` is split from
// `hooks_server::permission`: a distinct prompt kind with its own write step.
// `pub(crate)`: `hooks_server::secret_capture` writes through `secret::write_secret`.
mod broker_card;
mod broker_friction;
pub(crate) mod secret;
mod skill_scope;
/// MCP-facing half of the scheduler, kept out of `schedule.rs` so that file
/// stays the desktop RPC surface: different caller, different trust model
/// (an untrusted `session_id` re-derived against the registry, exactly as
/// `spawn_chat` does it).
pub(crate) mod schedule_mcp;
pub(crate) mod spawn_chat;
mod statusbar;
mod step_comments;
// pub(crate): holds the desktop-only `search_ai_todos` Tauri command, which
// `lib.rs` registers by this path - not an RPC method, same non-RPC shape as `channel`.
pub(crate) mod todo_search;
mod worktrees;
// pub(crate): `hooks_server::turn_status` (the `report_turn_status` MCP
// tool's HTTP route, todo 435) calls this module's `report_status` directly -
// same non-RPC shape as `channel` above.
pub(crate) mod turn_status;
mod usage;
// pub(crate): `hooks_server::user_todos` (the `write_user_todo` MCP tool route
// and the per-turn injection hook, todo 692) calls this module's handlers
// directly - same non-RPC shape as `channel` above.
pub(crate) mod user_todos;
mod voice;

pub use claude_ai_publish::register_claude_ai_publish;
pub use context::register_context;
pub use drafts::register_drafts;
pub use drafts_store::register_drafts_store;
pub use drain::register_drain;
pub use create_project::register_create_project;
pub use github_repos::register_github_repos;
pub use files::register_files;
pub use gaming_mode::register_gaming_mode;
pub use chat_heads_order::{register_chat_heads_order, CHAT_HEADS_ORDER_KEY};
pub use hidden_chats::register_hidden_chats;
pub use history::register_history;
pub use jarvis::register_jarvis;
pub use lifecycle::{register, register_notifier, register_settings};
pub use link_journal::register_link_journal;
pub use machines::register_machines;
pub use mcp_servers::register_mcp_servers;
pub use api_credit::register_api_credit;
pub use provider_usage::register_provider_usage;
pub use answers::register_answers;
pub use feed_recap::register_feed_recap;
pub use picks::register_picks;
pub use promote::register_promote;
pub use put_away::register_put_away;
pub use sub_view::register_sub_view;
pub use quick_views::register_quick_views;
pub use ask::register_ask;
pub use permission::register_responders;
pub use pr_review::register_pr_review;
pub use push::{register_push, PUSH_SHOW_CHAT_NAME_KEY};
pub use preview::register_preview;
pub use project_dashboard::register_project_dashboard;
pub use registry::register_chat_registry;
pub use schedule::register_schedule;
pub use broker_card::register_broker_card;
pub use broker_friction::register_broker_friction;
pub use secret::register_secret;
pub use skill_scope::register_skill_scope;
pub use statusbar::register_statusbar;
pub use step_comments::register_step_comments;
pub use usage::register_usage;
pub use user_todos::register_user_todos;
pub use voice::register_voice;
pub use worktrees::register_worktrees;

#[cfg(test)]
mod tests {
    use super::{register, register_chat_registry, register_responders, register_schedule};
    use crate::daemon::rpc::{ConnectionContext, Request, Router};
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::types::Settings;
    use serde_json::json;

    fn dummy_ctx() -> ConnectionContext {
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        ConnectionContext::new(tx)
    }

    fn dummy_state() -> std::sync::Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    #[tokio::test]
    async fn unknown_session_returns_not_found_rpc_error() {
        let mut r = Router::new();
        register(&mut r, dummy_state());
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "send_message".into(),
            params: Some(json!({"session_id": "nope", "text": "hi"})),
        }, dummy_ctx()).await;
        let err = resp.error.expect("error");
        assert_eq!(err.code, -32004);
    }

    #[tokio::test]
    async fn missing_params_returns_invalid_params() {
        let mut r = Router::new();
        register(&mut r, dummy_state());
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "send_message".into(),
            params: Some(json!({})),
        }, dummy_ctx()).await;
        let err = resp.error.expect("error");
        assert_eq!(err.code, -32602);
    }

    #[tokio::test]
    async fn attach_session_unknown_returns_not_found() {
        let mut r = Router::new();
        register(&mut r, dummy_state());
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "attach_session".into(),
            params: Some(json!({"session_id": "ghost"})),
        }, dummy_ctx()).await;
        let err = resp.error.expect("error");
        assert_eq!(err.code, -32004);
    }

    #[tokio::test]
    async fn detach_session_unknown_is_ok() {
        let mut r = Router::new();
        register(&mut r, dummy_state());
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "detach_session".into(),
            params: Some(json!({"session_id": "ghost"})),
        }, dummy_ctx()).await;
        // detach on unknown session is a no-op, not an error
        assert!(resp.error.is_none());
        assert_eq!(resp.result, Some(json!({"ok": true})));
    }

    #[tokio::test]
    async fn respond_permission_resolves_pending_oneshot() {
        let st = dummy_state();
        let (tx, rx) = tokio::sync::oneshot::channel();
        st.pending.lock().await.insert("req-1".to_string(), tx);

        let mut r = Router::new();
        register_responders(&mut r, st.clone());
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "respond_permission".into(),
            params: Some(json!({"request_id": "req-1", "allow": true, "updated_input": {"k": 1}})),
        }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "expected no error, got {:?}", resp.error);

        let payload = rx.await.expect("oneshot resolved");
        assert_eq!(payload["behavior"], json!("allow"));
        assert_eq!(payload["updatedInput"]["k"], json!(1));
    }

    #[tokio::test]
    async fn respond_permission_unknown_request_id_settles_ok() {
        // Ghost prompts (child died while the prompt was open) are settled,
        // not rejected: -32004 here used to leave the record + awaiting flag
        // stuck forever. See daemon/methods/permission.rs module docs.
        let mut r = Router::new();
        register_responders(&mut r, dummy_state());
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "respond_permission".into(),
            params: Some(json!({"request_id": "ghost", "allow": true})),
        }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "expected no error, got {:?}", resp.error);
        assert_eq!(resp.result, Some(json!({"ok": true, "delivered": false})));
    }

    #[tokio::test]
    async fn mark_session_ended_unknown_is_ok() {
        let mut r = Router::new();
        register_chat_registry(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "mark_session_ended".into(), params: Some(json!({"session_id":"ghost"})) }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "got {:?}", resp.error);
    }

    #[tokio::test]
    async fn list_instances_empty_returns_array() {
        let mut r = Router::new();
        register_chat_registry(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "list_instances".into(), params: None }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "got {:?}", resp.error);
        assert_eq!(resp.result, Some(json!([])));
    }

    #[tokio::test]
    async fn list_accounts_dispatches_to_registered_handler() {
        // Guards ai_todo 241: the phone's new-chat picker calls list_accounts
        // over the remote API. If the daemon route is missing, dispatch returns
        // method-not-found (-32601) and mobile can't start chats. Assert it
        // resolves to a handler returning a JSON array (empty or not, depending
        // on the machine's accounts.json - load_registry falls back to []).
        let mut r = Router::new();
        register_chat_registry(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "list_accounts".into(), params: None }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "list_accounts not registered? got {:?}", resp.error);
        assert!(
            resp.result.as_ref().map(serde_json::Value::is_array).unwrap_or(false),
            "expected a JSON array, got {:?}", resp.result
        );
    }

    #[tokio::test]
    async fn list_slash_commands_dispatches_to_registered_handler() {
        // Guards the remote `/` autocomplete popup bug: HttpTransport had no
        // case for list_slash_commands and the daemon had no RPC registered for
        // it, so the phone/browser popup was always empty. Assert it resolves
        // to a handler returning a JSON array (scan_all always returns at least
        // the builtins, even with no project_dir).
        let mut r = Router::new();
        register_chat_registry(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "list_slash_commands".into(), params: None }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "list_slash_commands not registered? got {:?}", resp.error);
        assert!(
            resp.result.as_ref().map(serde_json::Value::is_array).unwrap_or(false),
            "expected a JSON array, got {:?}", resp.result
        );
    }

    #[tokio::test]
    async fn schedule_list_dispatches_to_registered_handler() {
        // Guards ai_todo 257: the phone's scheduled-chip and Schedule view call
        // schedule_list over the remote API. If the daemon route is missing,
        // dispatch returns method-not-found (-32601) and both surfaces render
        // nothing. Assert it resolves to a handler returning a JSON array
        // (empty or not, depending on the machine's scheduled-items.json -
        // scheduled_items::list falls back to []).
        let mut r = Router::new();
        register_schedule(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "schedule_list".into(), params: None }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "schedule_list not registered? got {:?}", resp.error);
        assert!(
            resp.result.as_ref().map(serde_json::Value::is_array).unwrap_or(false),
            "expected a JSON array, got {:?}", resp.result
        );
    }

    #[tokio::test]
    async fn ensure_session_character_dispatches_to_registered_handler() {
        // Guards the remote-avatar bug: `ensure_session_character` (the
        // ASSIGNMENT mutator) previously existed only as a Tauri app-process
        // command, so a session started on the remote/browser transport never
        // got a character - HttpTransport had no case for it and the daemon
        // had no RPC registered, so dispatch would 404 with -32601 (method not
        // found). With an empty registry (dummy_state) the session_id is
        // unknown, so the handler can't resolve a project_id and returns
        // `null` rather than erroring - the point of this test is that the
        // ROUTE resolves at all.
        let mut r = Router::new();
        register_chat_registry(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "ensure_session_character".into(), params: Some(json!({"session_id": "ghost"})) }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "ensure_session_character not registered? got {:?}", resp.error);
        assert_eq!(resp.result, Some(json!(null)));
    }

    #[tokio::test]
    async fn shutdown_daemon_returns_ok() {
        let mut r = Router::new();
        register(&mut r, dummy_state());
        let resp = r.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1),
            method: "shutdown_daemon".into(), params: None }, dummy_ctx()).await;
        assert!(resp.error.is_none(), "got {:?}", resp.error);
        assert_eq!(resp.result, Some(json!({"ok": true})));
    }

    #[tokio::test]
    async fn start_session_invalid_cwd_does_not_register() {
        let st = dummy_state();
        let reg = st.registry.clone();
        let mut r = Router::new();
        register(&mut r, st);
        let resp = r.dispatch(Request {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "start_session".into(),
            params: Some(json!({"cwd": "Z:\\does\\not\\exist", "model": "opus", "effort": "high", "resume_id": null})),
        }, dummy_ctx()).await;
        assert!(resp.error.is_some(), "invalid cwd must error");
        assert_eq!(reg.list().len(), 0, "no registry entry on failed spawn");
    }
}
