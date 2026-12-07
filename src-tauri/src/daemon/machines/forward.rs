//! Peer-forwarding seam for the shared RPC router (see `rpc::Router::set_forwarder`):
//! when a request's session id resolves to a session mirrored from a paired
//! peer machine, this forwards the call to that peer instead of the local
//! handler failing "no such session". Installed once at daemon startup via
//! [`install`].

use std::sync::Arc;

use serde_json::Value;

use crate::daemon::remote_handlers::allowed;
use crate::daemon::rpc::{ConnectionContext, ForwardFuture, Router, RpcError, Transport};
use crate::daemon::state::DaemonState;

use super::peer_client::{client_for, PeerError};

/// The mirrored session's owning machine understood the method (per
/// `remote_transport_table::TRANSPORT_TABLE`'s `PM`/`M` set) but this daemon refuses
/// to relay it - the method has no forwarding story (e.g. it isn't
/// session-scoped in a way a peer accepts).
pub const ERR_NOT_FORWARDABLE: i32 = -32011;
/// The owning peer is not currently reachable - unregistered, or its mirror
/// link is down.
pub const ERR_MACHINE_OFFLINE: i32 = -32012;
/// The peer rejected our bearer token - re-pairing is the fix, not a retry.
pub const ERR_REPAIR_REQUIRED: i32 = -32013;
/// The session's host answered NotFound: its `claude` child is not live over
/// there. Deliberately NOT the host's own -32004: a desktop client reads
/// -32004 as "my local child is gone, respawn it here", which for a mirrored
/// chat resumes it on the wrong machine (`ipc/chat/run.rs`).
pub const ERR_SESSION_NOT_LIVE_ON_PEER: i32 = -32015;

/// The host daemon's `LifecycleError::NotFound` code (`methods::lifecycle::err_to_rpc`).
const PEER_NOT_FOUND_CODE: i64 = -32004;

/// Methods whose session-identifying param is literally named `id` rather
/// than `session_id`. Still empty - NOT because `respond_permission`,
/// `respond_question`, and `confirm_question_rendered` identify a session
/// another way: all three key on a prompt id (`request_id`/`id`), which
/// names a prompt, not a session. The mirrored-prompt cache solves that the
/// other direction instead: every client sends `session_id` ALONGSIDE the
/// prompt id when answering or acking a mirrored chat's prompt, purely so
/// this forwarder can route it - `extract_session_id` above already reads
/// `params.session_id` generically, so all three forward correctly with no
/// further change here as long as `remote_transport_table::TRANSPORT_TABLE`
/// masks them `PM`/`M`. Kept as a named seam for a future method whose only
/// identifying param really is `id`, with no parallel `session_id` a client
/// could send instead.
const ID_PARAM_METHODS: &[&str] = &[];

/// Methods whose successful forward resolves (removes) a prompt on the owning
/// peer - `respond_permission`/`respond_question` both call `settle_prompt`,
/// which drops the record there. Our own `MirrorState` cache of that peer's
/// prompts only learns about the removal on `peer_link`'s next refresh (the
/// next `instances_changed` frame, or its 2s tick) - a caller polling
/// `list_pending_prompts` here in that window would see the just-answered
/// card resurface. Evicting it from our cache the instant the forward
/// succeeds, rather than waiting, closes that window.
const PROMPT_RESOLVING_METHODS: &[&str] = &["respond_permission", "respond_question"];

/// A forwarded call that waits on a model outlives the peer client's 10 s: its
/// own budget, above the host's own call timeout.
fn forward_budget(method: &str) -> Option<std::time::Duration> {
    (method == "feed_recap").then(|| std::time::Duration::from_secs(110))
}

/// Attachment methods that can name a target machine directly via
/// `params.machine_id`. A new chat aimed at a paired machine uploads before it
/// has a session: its `pending-*` placeholder id is in no mirror, so
/// `extract_session_id` + `mirrored_owner` find no host, and the bytes would
/// land on THIS disk while the peer's `claude` is handed that path.
const MACHINE_TARGETED_METHODS: &[&str] = &["paste_attachment", "read_attachment"];

/// The peer a [`MACHINE_TARGETED_METHODS`] call names via `params.machine_id`,
/// or `None` when the param is absent/empty, the method is not one of them, or
/// it names this machine (that stays a local call).
fn machine_target(state: &DaemonState, method: &str, params: &Value) -> Option<String> {
    if !MACHINE_TARGETED_METHODS.contains(&method) {
        return None;
    }
    let target = params.get("machine_id").and_then(Value::as_str).filter(|m| !m.is_empty())?;
    (!super::is_self_machine(state, target)).then(|| target.to_string())
}

/// The first `<file:PATH>` / `<file:PATH::NAME>` path in `text` that lies under
/// `attachments_root`. Compared on `/`-normalised, lower-cased strings so a
/// Windows path matches however its separators or drive letter were written.
pub(crate) fn local_attachment_path(text: &str, attachments_root: &std::path::Path) -> Option<String> {
    let norm = |p: &str| p.replace('\\', "/").to_lowercase();
    let root = format!("{}/", norm(&attachments_root.to_string_lossy()).trim_end_matches('/'));
    text.match_indices("<file:").find_map(|(at, tag)| {
        let rest = &text[at + tag.len()..];
        let path = rest[..rest.find('>')?].split("::").next()?;
        norm(path).starts_with(&root).then(|| path.to_string())
    })
}

/// A refusal message when `text` mentions a file in THIS machine's
/// chat-attachments dir but is about to go to `label`'s `claude`, which cannot
/// read this disk. Refusing beats sending a path that does not exist there;
/// paths are not rewritten because the bytes were never uploaded.
pub(crate) fn local_attachment_refusal(text: &str, label: &str) -> Option<String> {
    if !text.contains("<file:") {
        return None;
    }
    let root = crate::settings::paths::data_dir().ok()?.join("chat-attachments");
    local_attachment_path(text, &root)
        .map(|_| format!("attachment was saved on this machine, not on {label}; re-attach"))
}

/// Extracts the session id a request targets, if any: `params.session_id`,
/// or `params.id` for the small allowlist above. Any other shape (no
/// identifying param, e.g. `start_session`'s `cwd`, or `respond_permission`'s
/// `request_id`) is not a call this seam forwards - see `install`'s doc.
fn extract_session_id(method: &str, params: &Value) -> Option<String> {
    if let Some(s) = params.get("session_id").and_then(Value::as_str) {
        return Some(s.to_string());
    }
    if ID_PARAM_METHODS.contains(&method) {
        return params.get("id").and_then(Value::as_str).map(str::to_string);
    }
    None
}

/// Maps a `PeerClient` failure to the RPC error a caller on THIS daemon sees.
/// `Rejected` passes the peer's own code/message through unchanged - it
/// already reflects the peer's real handler error, no reason to mask it.
pub(crate) fn map_peer_err(e: PeerError) -> RpcError {
    match e {
        PeerError::Unauthorized => RpcError {
            code: ERR_REPAIR_REQUIRED,
            message: "peer rejected our token; re-pair required".into(),
            data: None,
        },
        PeerError::Unreachable(msg) | PeerError::NotSent(msg) => {
            RpcError { code: ERR_MACHINE_OFFLINE, message: format!("machine unreachable: {msg}"), data: None }
        }
        PeerError::Rejected { code, message } => RpcError { code: code as i32, message, data: None },
        PeerError::Protocol(msg) => RpcError::internal(msg),
    }
}

/// `map_peer_err` for a call about one specific mirrored session: the host's
/// NotFound becomes [`ERR_SESSION_NOT_LIVE_ON_PEER`] naming the host, so no
/// caller can mistake it for a dead LOCAL child. Everything else is unchanged.
pub(crate) fn map_peer_session_err(e: PeerError, host_label: &str) -> RpcError {
    match e {
        PeerError::Rejected { code, .. } if code == PEER_NOT_FOUND_CODE => RpcError {
            code: ERR_SESSION_NOT_LIVE_ON_PEER,
            message: format!("session not live on {host_label}"),
            data: None,
        },
        other => map_peer_err(other),
    }
}

/// The label to show for `machine_id` in an error, falling back to its id.
pub(crate) fn peer_label(state: &DaemonState, machine_id: &str) -> String {
    state
        .machines
        .get()
        .and_then(|r| r.peer(machine_id))
        .map(|p| p.label)
        .unwrap_or_else(|| machine_id.to_string())
}

/// Installs the mirrored-session forwarder on `router`. Never forwards a
/// request that itself arrived FROM a peer (`Transport::PeerMachine`) -
/// that's always about OUR own local sessions, and forwarding it again would
/// loop. Every other request whose `session_id`/`id` resolves to a mirrored
/// row (`machines::mirrored_owner`, local registry first) is forwarded if the method is one the
/// owning peer accepts (`remote_handlers::allowed` against
/// `Transport::PeerMachine`, the same allowlist a real peer request is
/// checked against) - a `None` from `extract_session_id` or a local
/// `owner_of` miss falls through to the normal local handler unchanged.
pub fn install(state: Arc<DaemonState>, router: &mut Router) {
    router.set_forwarder(Arc::new(move |method: &str, params: Option<Value>, ctx: &ConnectionContext| {
        let state = state.clone();
        let method = method.to_string();
        let transport = ctx.transport.clone();
        let fut: ForwardFuture = Box::pin(async move { forward_one(&state, &method, params, &transport).await });
        fut
    }));
}

async fn forward_one(
    state: &Arc<DaemonState>,
    method: &str,
    params: Option<Value>,
    transport: &Transport,
) -> Option<Result<Value, RpcError>> {
    if matches!(transport, Transport::PeerMachine(_)) {
        return None;
    }
    // Connection-scoped streaming: the local `attach_session`/`detach_session`
    // handlers already branch on `mirrored_owner` and open a relay to the peer
    // on THIS connection. Forwarding them would instead ask the peer to attach
    // our connection (which it can't, and `TRANSPORT_TABLE` rightly refuses),
    // so a freshly spawned peer chat failed `start_session` at its first attach.
    if matches!(method, "attach_session" | "detach_session") {
        return None;
    }
    let mut params_value = params.unwrap_or(Value::Null);
    // A mirrored session id wins; only without one does a named machine route
    // an attachment call (a pending new chat has no session to look up).
    let machine_id = match extract_session_id(method, &params_value).and_then(|sid| super::mirrored_owner(state, &sid)) {
        Some(owner) => owner,
        None => machine_target(state, method, &params_value)?,
    };
    if MACHINE_TARGETED_METHODS.contains(&method) {
        // The peer always acts locally and has no use for the routing hint.
        if let Some(obj) = params_value.as_object_mut() {
            obj.remove("machine_id");
        }
    }
    if method == "send_message" {
        let text = params_value.get("text").and_then(Value::as_str).unwrap_or("");
        if let Some(msg) = local_attachment_refusal(text, &peer_label(state, &machine_id)) {
            return Some(Err(RpcError::invalid_params(msg)));
        }
    }

    if !allowed(method, &Transport::PeerMachine(machine_id.clone())) {
        return Some(Err(RpcError {
            code: ERR_NOT_FORWARDABLE,
            message: "method is not available for a session hosted on another machine".into(),
            data: None,
        }));
    }
    let client = match resolve_peer_client(state, &machine_id).await {
        Ok(c) => c,
        Err(e) => return Some(Err(e)),
    };
    let request_id = if PROMPT_RESOLVING_METHODS.contains(&method) {
        params_value.get("request_id").and_then(Value::as_str).map(str::to_string)
    } else {
        None
    };
    let label = peer_label(state, &machine_id);
    // Joe's answer to a visiting sub's question is a decision of the main chat that lives
    // here: read the card before the forward drops it from the mirror.
    let answered_card = (method == "respond_question" && is_submitted_answer(&params_value))
        .then(|| request_id.as_deref().and_then(|rid| mirrored_prompt(state, &machine_id, rid)))
        .flatten()
        .map(|prompt| (prompt, params_value.get("answers").cloned().unwrap_or(Value::Null)));
    let sent = match forward_budget(method) {
        Some(budget) => client.call_with_timeout(method, params_value, budget).await,
        None => client.call(method, params_value).await,
    };
    let result = sent.map_err(|e| map_peer_session_err(e, &label));
    // `delivered: false` with no `open` card is the peer saying the card was already settled
    // (answered elsewhere or withdrawn): that answer reached nobody, so it is no decision. A
    // durable question card has no waiter, so it is `delivered: false` while still open.
    let accepted = result.as_ref().is_ok_and(|v| {
        v.get("delivered").and_then(Value::as_bool) != Some(false) || v.get("open").and_then(Value::as_bool) == Some(true)
    });
    if result.is_ok() {
        if let (Some((prompt, answers)), true) = (answered_card, accepted) {
            crate::daemon::subchats::decisions::record_remote_card_answer(&machine_id, &prompt, &answers);
        }
        if let Some(rid) = request_id {
            state.mirror.drop_prompt(&machine_id, &rid);
        }
    }
    Some(result)
}

/// Whether a `respond_question` carries an answer: a Skip is never a decision, and an answer a
/// machine gave (`auto_by`, only honoured on the desktop pipe) is not Joe's.
fn is_submitted_answer(params: &Value) -> bool {
    params.get("skipped").and_then(Value::as_bool) != Some(true) && params.get("auto_by").map_or(true, Value::is_null)
}

/// The prompt `request_id` as `machine_id` last listed it.
fn mirrored_prompt(state: &DaemonState, machine_id: &str, request_id: &str) -> Option<Value> {
    state.mirror.prompts_by_machine().into_iter().find(|(m, p)| m == machine_id && p["id"].as_str() == Some(request_id)).map(|(_, p)| p)
}

/// Registry lookup, online check, and `client_for`, the steps every
/// forwarding path needs before actually calling a peer - shared by
/// `forward_one` and `forward_send_message` here, plus
/// `list_machine_projects` and the project icon/tech reads (the REST send
/// route isn't routed through the shared RPC router's forwarder seam, so it
/// can't reuse `forward_one` itself, only this common tail). A machine id the
/// registry does not know is a caller error (`invalid_params` naming it), not
/// an offline peer: a retry can never succeed, unlike a real offline one.
pub(crate) async fn resolve_peer_client(
    state: &Arc<DaemonState>,
    machine_id: &str,
) -> Result<super::peer_client::PeerClient, RpcError> {
    let registry = state
        .machines
        .get()
        .ok_or_else(|| RpcError::invalid_params("machine registry not initialised"))?;
    let peer = registry
        .peer(machine_id)
        .ok_or_else(|| RpcError::invalid_params(format!("unknown machine: {machine_id}")))?;
    require_online(state, &peer).await?;
    client_for(state, &peer).await.map_err(map_peer_err)
}

/// Refuses an action on a peer only after trying to reach it. The mirror's
/// `online` flag goes false when the peer's link drops and stays false through
/// the link's backoff (up to 30s) and any cold re-dial, so trusting it alone
/// refused the first action after a long idle even when the peer had just come
/// back. An offline-marked peer is probed (`MachineHub::probe_offline_peer`:
/// bounded, shared between concurrent callers) and the refusal is kept only
/// when the probe fails, or has not answered within the few seconds a caller
/// waits for it (`PROBE_WAIT` in hub.rs): the probe then finishes on its own
/// and marks a peer that did answer online for the next call.
pub(crate) async fn require_online(state: &Arc<DaemonState>, peer: &super::PeerMachine) -> Result<(), RpcError> {
    if state.mirror.is_online(&peer.machine_id) {
        return Ok(());
    }
    match super::MachineHub::probe_offline_peer(state, peer).await {
        Ok(()) => Ok(()),
        Err(why) => {
            log::debug!("forward: {} marked offline and the probe failed: {why}", peer.machine_id);
            Err(RpcError { code: ERR_MACHINE_OFFLINE, message: format!("{} is offline", peer.label), data: None })
        }
    }
}

/// Forwards the REST `POST /api/sessions/:id/send` route (remote_handlers.rs)
/// to `machine_id`'s own `send_message` RPC: that endpoint is a dedicated
/// REST route, not an `/api/rpc` call, so it never passes through the shared
/// router's `forward_one` seam above and needs its own entry point - built on
/// the same `resolve_peer_client` tail so the client/offline/error-mapping
/// logic isn't duplicated between the two call sites.
pub(crate) async fn forward_send_message(
    state: &Arc<DaemonState>,
    machine_id: &str,
    session_id: &str,
    text: &str,
) -> Result<(), RpcError> {
    let label = peer_label(state, machine_id);
    // Same guard as `forward_one`'s send_message branch: the phone's REST send
    // reaches the peer through here, not through the RPC forwarder.
    if let Some(msg) = local_attachment_refusal(text, &label) {
        return Err(RpcError::invalid_params(msg));
    }
    let client = resolve_peer_client(state, machine_id).await?;
    // The host revives its own idle chat for a peer-transport `send_message`
    // (`methods/lifecycle/core.rs`), reading cwd/model/effort/account from its
    // registry; nothing about the chat's folder is sent from here.
    client
        .call("send_message", serde_json::json!({"session_id": session_id, "text": text}))
        .await
        .map_err(|e| map_peer_session_err(e, &label))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::device_registry::DeviceRegistry;
    use crate::daemon::machines::registry::PeerMachine;
    use crate::daemon::rpc::{ConnectionContext, Request};
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::Settings;
    use serde_json::json;
    use tempfile::tempdir;

    fn dummy_ctx() -> ConnectionContext {
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        ConnectionContext::new(tx)
    }

    /// An id the registry has never paired is a caller error that names the id,
    /// not an "offline" peer a retry could ever bring back; a known-but-offline
    /// peer keeps `ERR_MACHINE_OFFLINE`.
    #[tokio::test]
    async fn resolve_peer_client_separates_unknown_from_offline() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 1, false).await;

        let unknown = resolve_peer_client(&state, "mach-nobody").await.err().expect("unknown id errors");
        assert_eq!(unknown.code, RpcError::invalid_params("x").code);
        assert!(unknown.message.contains("mach-nobody"), "{}", unknown.message);

        let offline = resolve_peer_client(&state, "mach-b").await.err().expect("offline peer errors");
        assert_eq!(offline.code, ERR_MACHINE_OFFLINE);
    }

    /// A mirrored session whose peer was just unpaired (or whose registry never
    /// initialised) is a caller error: `invalid_params`, not `ERR_MACHINE_OFFLINE`
    /// (HTTP 503), since no retry can bring an unpaired peer back.
    #[tokio::test]
    async fn forward_send_message_to_an_unpaired_peer_is_invalid_params() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        let err = forward_send_message(&state, "mach-unpaired", "s1", "hi").await.expect_err("unpaired peer");
        assert_eq!(err.code, RpcError::invalid_params("x").code);
        assert_ne!(err.code, ERR_MACHINE_OFFLINE);

        let bare = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let err = forward_send_message(&bare, "mach-b", "s1", "hi").await.expect_err("no registry");
        assert_eq!(err.code, RpcError::invalid_params("x").code);
    }

    async fn state_with_machines_and_peer(
        dir: &std::path::Path,
        peer_dir: &std::path::Path,
        b_port: u16,
        online: bool,
    ) -> (Arc<DaemonState>, PeerMachine) {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        state.init_machines(dir.to_path_buf());
        state.machines.get().unwrap().ensure_self();
        let (token, _device_id) = DeviceRegistry::add_machine_device("B", "mach-b", peer_dir).unwrap();
        let peer = PeerMachine {
            machine_id: "mach-b".into(),
            label: "B".into(),
            os: "test".into(),
            iroh_id: None,
            direct_url: Some(format!("http://127.0.0.1:{b_port}")),
            token,
            reverse_device_id: None,
            added_at: 0,
            icon: None,
        };
        state.machines.get().unwrap().upsert_peer(peer.clone());
        state.mirror.set_instances("mach-b", "B", vec![]);
        state.mirror.set_online("mach-b", online);
        (state, peer)
    }

    fn mirror_owned_session(state: &Arc<DaemonState>, session_id: &str) {
        use crate::sessions::kinds::InstanceKind;
        let mut inst = crate::types::Instance {
            session_id: session_id.into(),
            pid: 0,
            cwd: std::path::PathBuf::from("C:/x"),
            project_id: "proj".into(),
            kind: InstanceKind::Interactive,
            is_remote: false,
            started_at: "2026-09-05T00:00:00Z".into(),
            transcript_path: None,
            name: None,
            ended_at: None,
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
        };
        inst.session_id = session_id.into();
        state.mirror.set_instances("mach-b", "B", vec![inst]);
        state.mirror.set_online("mach-b", true);
    }

    #[tokio::test]
    async fn local_session_falls_through_to_none() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        let result = forward_one(&state, "send_message", Some(json!({"session_id": "unmirrored"})), &Transport::Local).await;
        assert!(result.is_none());
    }

    /// A peer reporting one of OUR session ids must not pull Joe's traffic
    /// for that local chat over to itself: local always wins.
    #[tokio::test]
    async fn a_local_session_a_peer_also_claims_is_handled_locally() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        state.registry.upsert_interactive("local-claimed", std::path::Path::new("C:/x"), "proj", "2026-10-18T00:00:00Z");
        mirror_owned_session(&state, "local-claimed");
        for method in ["send_message", "respond_permission", "respond_question", "set_auto_accept"] {
            let result = forward_one(
                &state,
                method,
                Some(json!({"session_id": "local-claimed", "text": "hi"})),
                &Transport::Local,
            )
            .await;
            assert!(result.is_none(), "{method} for a local chat must fall through to the local handler");
        }
    }

    /// Regression: opening the stream on a chat spawned on a paired machine
    /// failed with ERR_NOT_FORWARDABLE (the table rightly keeps the streaming
    /// methods off the peer allowlist), aborting `start_session` before the
    /// first prompt was sent and leaving an empty "Done" chat behind.
    #[tokio::test]
    async fn attach_and_detach_fall_through_to_the_local_mirrored_relay() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        mirror_owned_session(&state, "s1");
        for method in ["attach_session", "detach_session"] {
            let result = forward_one(&state, method, Some(json!({"session_id": "s1"})), &Transport::Local).await;
            assert!(result.is_none(), "{method} must reach the local handler, not be forwarded");
        }
    }

    #[tokio::test]
    async fn peer_machine_transport_never_forwards() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        mirror_owned_session(&state, "s1");
        let result = forward_one(
            &state,
            "send_message",
            Some(json!({"session_id": "s1"})),
            &Transport::PeerMachine("someone-else".into()),
        )
        .await;
        assert!(result.is_none(), "a peer's own request must never be re-forwarded");
    }

    /// A host's NotFound for a mirrored session must not reach a caller as its
    /// own -32004: `ipc/chat/run.rs` reads that as "my local child died" and
    /// resumes the chat on the wrong machine.
    #[test]
    fn a_hosts_not_found_is_remapped_and_other_errors_pass_through() {
        let e = map_peer_session_err(PeerError::Rejected { code: -32004, message: "session id x not found".into() }, "WIN");
        assert_eq!(e.code, ERR_SESSION_NOT_LIVE_ON_PEER);
        assert_eq!(e.message, "session not live on WIN");
        let other = map_peer_session_err(PeerError::Rejected { code: -32602, message: "bad cwd".into() }, "WIN");
        assert_eq!((other.code, other.message.as_str()), (-32602, "bad cwd"));
        assert_eq!(map_peer_session_err(PeerError::Unauthorized, "WIN").code, ERR_REPAIR_REQUIRED);
    }

    /// End to end over loopback: the peer's -32004 reaches the forwarding
    /// daemon's caller as the distinct code, for the RPC seam and the phone's
    /// REST-send entry point alike.
    #[tokio::test]
    async fn a_peers_not_found_reaches_the_caller_as_not_live_on_the_peer() {
        use crate::daemon::rpc::RpcError as RE;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let mut b_router = Router::new();
        b_router.register("send_message", |_params, _ctx| async move {
            Err::<Value, RE>(RE { code: -32004, message: "session id s1 not found".into(), data: None })
        });
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "s1");

        let via_rpc =
            forward_one(&state, "send_message", Some(json!({"session_id": "s1", "text": "hi"})), &Transport::Local).await;
        match via_rpc {
            Some(Err(e)) => {
                assert_eq!(e.code, ERR_SESSION_NOT_LIVE_ON_PEER);
                assert!(e.message.contains('B'), "{}", e.message);
            }
            other => panic!("expected the remapped error, got {other:?}"),
        }
        let via_rest = forward_send_message(&state, "mach-b", "s1", "hi").await.expect_err("peer refused");
        assert_eq!(via_rest.code, ERR_SESSION_NOT_LIVE_ON_PEER);
        b_serve.kill();
    }

    /// After a restart the mirror is empty until the peer's link reconnects.
    /// A send for the peer's chat must still go to the peer's route (and fail
    /// "offline"), not fall through to the local handler that would resume the
    /// chat on this machine.
    #[tokio::test]
    async fn a_send_after_restart_routes_to_the_peer_and_reports_it_offline() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let sid = uuid::Uuid::new_v4().to_string();
        let (before, peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        mirror_owned_session(&before, &sid);
        drop(before);

        let restarted = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        restarted.init_machines(dir.path().to_path_buf());
        assert!(restarted.machines.get().unwrap().peer(&peer.machine_id).is_some());
        assert!(restarted.mirror.owner_of(&sid).is_none(), "nothing mirrored yet");
        let result =
            forward_one(&restarted, "send_message", Some(json!({"session_id": sid, "text": "hi"})), &Transport::Local).await;
        match result {
            Some(Err(e)) => {
                assert_eq!(e.code, ERR_MACHINE_OFFLINE);
                assert!(e.message.contains("B is offline"), "{}", e.message);
            }
            other => panic!("expected an offline refusal from the peer route, got {other:?}"),
        }
    }

    /// A peer's stub `paste_attachment` that records the params it received
    /// and answers with a path only that peer would have.
    fn recording_paste_router(seen: Arc<std::sync::Mutex<Option<Value>>>) -> Router {
        let mut r = Router::new();
        r.register("paste_attachment", move |params, _ctx| {
            let seen = seen.clone();
            async move {
                *seen.lock().unwrap() = params;
                Ok::<Value, RpcError>(json!("/peer/chat-attachments/pending-1-ab/x.png"))
            }
        });
        r
    }

    /// The new-chat-on-a-paired-machine bug: the pane's `pending-*` id is in no
    /// mirror, so only `machine_id` can route the upload to the host, and the
    /// host must get the call with the routing hint stripped.
    #[tokio::test]
    async fn paste_attachment_for_a_pending_chat_forwards_to_the_named_peer() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let seen = Arc::new(std::sync::Mutex::new(None));
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_stt, b_port, b_serve) = crate::daemon::remote_server::spawn_on(
            b_state.clone(),
            peer_dir.path().to_path_buf(),
            recording_paste_router(seen.clone()),
            0,
        );
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;

        let result = forward_one(
            &state,
            "paste_attachment",
            Some(json!({"session_id": "pending-1-ab", "base64_data": "QQ==", "mime": "image/png", "machine_id": "mach-b"})),
            &Transport::Local,
        )
        .await;
        match result {
            Some(Ok(v)) => assert_eq!(v, json!("/peer/chat-attachments/pending-1-ab/x.png")),
            other => panic!("expected the peer's path back, got {other:?}"),
        }
        let received = seen.lock().unwrap().clone().expect("peer must have been called");
        assert_eq!(received["session_id"], json!("pending-1-ab"));
        assert_eq!(received["base64_data"], json!("QQ=="));
        assert!(received.get("machine_id").is_none(), "routing hint must not reach the peer: {received}");
        b_serve.kill();
    }

    /// `machine_id` naming this very machine, no `machine_id`, and a peer's own
    /// request (loop guard) all reach the local handler; only a DIFFERENT
    /// machine from a non-peer caller forwards.
    #[tokio::test]
    async fn attachment_machine_id_naming_self_or_arriving_from_a_peer_stays_local() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        let self_id = state.machines.get().unwrap().self_machine().unwrap().machine_id;

        for method in ["paste_attachment", "read_attachment"] {
            let to_self = json!({"session_id": "pending-1-ab", "path": "/x.png", "machine_id": self_id});
            assert!(forward_one(&state, method, Some(to_self), &Transport::Local).await.is_none(), "{method} naming self");

            let none_named = json!({"session_id": "pending-1-ab", "path": "/x.png"});
            assert!(forward_one(&state, method, Some(none_named), &Transport::Local).await.is_none(), "{method} unnamed");

            let from_peer = json!({"session_id": "pending-1-ab", "path": "/x.png", "machine_id": "mach-b"});
            let transport = Transport::PeerMachine("mach-b".into());
            assert!(forward_one(&state, method, Some(from_peer), &transport).await.is_none(), "{method} from a peer");
        }
        // Only the two attachment methods honour the hint.
        let other = json!({"session_id": "pending-1-ab", "machine_id": "mach-b"});
        assert!(forward_one(&state, "get_git_info", Some(other), &Transport::Local).await.is_none());
    }

    /// A named machine that is not paired is a caller error that names it, not
    /// a silent local write of a path the target cannot read.
    #[tokio::test]
    async fn attachment_for_an_unknown_machine_is_refused_not_written_locally() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        let params = json!({"path": "/x.png", "machine_id": "mach-nobody"});
        match forward_one(&state, "read_attachment", Some(params), &Transport::Local).await {
            Some(Err(e)) => assert!(e.message.contains("mach-nobody"), "{}", e.message),
            other => panic!("expected an unknown-machine refusal, got {other:?}"),
        }
    }

    #[test]
    fn local_attachment_path_matches_only_files_under_the_root() {
        let root = std::path::Path::new("/Users/me/Library/Application Support/claude-conductor/chat-attachments");
        let mine = "see <file:/Users/me/Library/Application Support/claude-conductor/chat-attachments/pending-1/a.png::image.png> ok";
        assert_eq!(
            local_attachment_path(mine, root).as_deref(),
            Some("/Users/me/Library/Application Support/claude-conductor/chat-attachments/pending-1/a.png")
        );
        // Windows separators and case.
        let win_root = std::path::Path::new("C:\\Users\\me\\AppData\\claude-conductor\\chat-attachments");
        assert!(local_attachment_path("<file:c:/users/me/appdata/claude-conductor/chat-attachments/s/a.png>", win_root).is_some());
        // A peer's own path, a sibling dir sharing the prefix, a plain-text mention, no file token.
        assert!(local_attachment_path("<file:/home/w/chat-attachments/s/a.png>", root).is_none());
        let sibling = "<file:/Users/me/Library/Application Support/claude-conductor/chat-attachments-old/a.png>";
        assert!(local_attachment_path(sibling, root).is_none());
        let bare = "/Users/me/Library/Application Support/claude-conductor/chat-attachments/a.png";
        assert!(local_attachment_path(bare, root).is_none());
        // A later token still counts when an earlier one is foreign.
        let two = "<file:/elsewhere/a.png> <file:/Users/me/Library/Application Support/claude-conductor/chat-attachments/b.png>";
        assert!(local_attachment_path(two, root).is_some());
    }

    /// The safety net: a message for a mirrored chat that still carries a path
    /// under THIS machine's chat-attachments is refused with the host's label
    /// instead of sending a path the host cannot read.
    #[tokio::test]
    async fn send_message_with_a_local_attachment_path_is_refused_for_a_mirrored_chat() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        mirror_owned_session(&state, "s1");
        let local = crate::settings::paths::data_dir().unwrap().join("chat-attachments").join("pending-1-ab").join("u.png");
        let text = format!("look <file:{}::image.png>", local.display());

        let result = forward_one(&state, "send_message", Some(json!({"session_id": "s1", "text": text})), &Transport::Local).await;
        match result {
            Some(Err(e)) => {
                assert_eq!(e.message, "attachment was saved on this machine, not on B; re-attach");
            }
            other => panic!("expected the local-attachment refusal, got {other:?}"),
        }
    }

    /// The phone's REST send reaches a peer through `forward_send_message`, not
    /// the RPC forwarder, so it carries the same refusal.
    #[tokio::test]
    async fn rest_send_with_a_local_attachment_path_is_refused_for_a_mirrored_chat() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        let local = crate::settings::paths::data_dir().unwrap().join("chat-attachments").join("pending-1-ab").join("u.png");
        let text = format!("look <file:{}::image.png>", local.display());

        let err = forward_send_message(&state, "mach-b", "s1", &text).await.expect_err("refused");
        assert_eq!(err.message, "attachment was saved on this machine, not on B; re-attach");
    }

    #[tokio::test]
    async fn non_forwardable_method_is_rejected() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;
        mirror_owned_session(&state, "s1");
        // freeze_session/unfreeze_session/get_settings etc are phone-only (P),
        // not machine-callable - any P-only method proves the rejection path.
        let result = forward_one(&state, "get_settings", Some(json!({"session_id": "s1"})), &Transport::Local).await;
        match result {
            Some(Err(e)) => assert_eq!(e.code, ERR_NOT_FORWARDABLE),
            other => panic!("expected Some(Err(ERR_NOT_FORWARDABLE)), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn offline_peer_is_rejected() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, false).await;
        mirror_owned_session(&state, "s1");
        state.mirror.set_online("mach-b", false);
        let result = forward_one(&state, "send_message", Some(json!({"session_id": "s1", "text": "hi"})), &Transport::Local).await;
        match result {
            Some(Err(e)) => assert_eq!(e.code, ERR_MACHINE_OFFLINE),
            other => panic!("expected Some(Err(ERR_MACHINE_OFFLINE)), got {other:?}"),
        }
    }

    /// The phone's todo chip counts a mirrored chat's todos on the host, never
    /// against this daemon's disk (the cwd is a path on the host's).
    #[tokio::test]
    async fn a_mirrored_chats_todo_count_is_answered_by_the_host() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let mut b_router = Router::new();
        b_router.register("count_ai_todos", |params, _ctx| async move {
            let sid = params.and_then(|p| p.get("session_id").and_then(|s| s.as_str().map(str::to_string)));
            Ok::<Value, RpcError>(json!(if sid.as_deref() == Some("s1") { 3 } else { 0 }))
        });
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "s1");

        let result =
            forward_one(&state, "count_ai_todos", Some(json!({"cwd": "C:/x", "session_id": "s1"})), &Transport::Phone).await;
        match result {
            Some(Ok(v)) => assert_eq!(v, json!(3)),
            other => panic!("expected the host's count to round-trip, got {other:?}"),
        }
        b_serve.kill();
    }

    #[tokio::test]
    async fn forwardable_method_lands_on_the_peer() {
        use crate::daemon::rpc::RpcError as RE;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();

        // Peer daemon's own router: register a stub send_message that records
        // the call and errors distinctively, so a round trip is provable
        // without depending on real session/turn machinery.
        let mut b_router = Router::new();
        b_router.register("send_message", |params, _ctx| async move {
            let text = params.and_then(|p| p.get("text").and_then(|t| t.as_str().map(str::to_string)));
            Err::<Value, RE>(RE { code: -32099, message: format!("stub saw: {text:?}"), data: None })
        });
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "s1");

        let result =
            forward_one(&state, "send_message", Some(json!({"session_id": "s1", "text": "hello"})), &Transport::Local)
                .await;
        match result {
            Some(Err(e)) => {
                assert_eq!(e.code, -32099);
                assert!(e.message.contains("hello"), "peer must have received our params: {}", e.message);
            }
            other => panic!("expected the peer's stub error to round-trip, got {other:?}"),
        }
        b_serve.kill();
    }

    #[tokio::test]
    async fn installed_forwarder_short_circuits_dispatch_for_a_mirrored_session() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, false).await;
        mirror_owned_session(&state, "s1");

        let mut router = Router::new();
        install(state.clone(), &mut router);
        let resp = router
            .dispatch(
                Request {
                    jsonrpc: "2.0".into(),
                    id: json!(1),
                    method: "send_message".into(),
                    params: Some(json!({"session_id": "s1", "text": "hi"})),
                },
                dummy_ctx(),
            )
            .await;
        // Offline peer -> forwarder returns Some(Err(..)), never falls through
        // to "method not found" (there is no local send_message handler here).
        assert_eq!(resp.error.unwrap().code, ERR_MACHINE_OFFLINE);
    }

    #[tokio::test]
    async fn installed_forwarder_falls_through_for_an_unmirrored_session() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), 0, true).await;

        let mut router = Router::new();
        router.register("echo", |params, _ctx| async move { Ok(params.unwrap_or(Value::Null)) });
        install(state, &mut router);
        let resp = router
            .dispatch(
                Request { jsonrpc: "2.0".into(), id: json!(1), method: "echo".into(), params: Some(json!("hi")) },
                dummy_ctx(),
            )
            .await;
        assert_eq!(resp.result, Some(json!("hi")));
    }

    // ── An offline mark is a hint, not a verdict: the peer is asked before a caller is refused ──

    /// The link marks a peer offline when its socket drops and then backs off up
    /// to 30s, so the flag routinely outlives the peer's return. A reachable
    /// peer is not refused, is marked online, and its link is woken.
    #[tokio::test]
    async fn an_offline_marked_peer_that_is_reachable_is_not_refused() {
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), Router::new(), 0);
        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, false).await;
        assert!(!state.mirror.is_online("mach-b"));

        resolve_peer_client(&state, "mach-b").await.ok().expect("a reachable peer must not be refused as offline");

        assert!(state.mirror.is_online("mach-b"), "a successful probe marks the peer online");
        let wake = state.hub.wake_handle("mach-b");
        tokio::time::timeout(std::time::Duration::from_millis(200), wake.notified())
            .await
            .expect("the peer's link is woken so it reconnects without waiting out its backoff");
        b_serve.kill();
    }

    /// A TCP listener that accepts and never answers, so a probe against it can
    /// only end by its own bound.
    async fn silent_peer() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                held.push(sock);
            }
        });
        url
    }

    async fn state_paired_to(url: &str, dir: &std::path::Path, peer_dir: &std::path::Path) -> Arc<DaemonState> {
        let (state, mut peer) = state_with_machines_and_peer(dir, peer_dir, 0, false).await;
        peer.direct_url = Some(url.to_string());
        state.machines.get().unwrap().upsert_peer(peer);
        state
    }

    /// The probe is the only extra wait an offline peer costs, and it is bounded:
    /// a peer that never answers still ends in "<label> is offline".
    #[tokio::test]
    async fn an_offline_peer_that_never_answers_is_still_refused_within_the_probe_bound() {
        let (dir, peer_dir) = (tempdir().unwrap(), tempdir().unwrap());
        let state = state_paired_to(&silent_peer().await, dir.path(), peer_dir.path()).await;
        state.hub.set_probe_bound(std::time::Duration::from_millis(300));

        let started = std::time::Instant::now();
        let err = resolve_peer_client(&state, "mach-b").await.err().expect("a silent peer is refused");
        assert_eq!((err.code, err.message.as_str()), (ERR_MACHINE_OFFLINE, "B is offline"));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "the probe must stop at its bound, not at the HTTP client's 10s timeout (took {:?})",
            started.elapsed()
        );
        assert!(!state.mirror.is_online("mach-b"));
    }

    /// Callers that find the same peer offline together ask it once, not once
    /// each, or a burst of actions would stampede a peer that is struggling.
    #[tokio::test]
    async fn concurrent_callers_on_an_offline_peer_share_one_probe() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = accepted.clone();
        tokio::spawn(async move {
            while let Ok((sock, _)) = listener.accept().await {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // Fail slowly enough that every caller is queued behind the one probe.
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                    drop(sock);
                });
            }
        });
        let (dir, peer_dir) = (tempdir().unwrap(), tempdir().unwrap());
        let state = state_paired_to(&url, dir.path(), peer_dir.path()).await;

        let results = futures_util::future::join_all((0..6).map(|_| resolve_peer_client(&state, "mach-b"))).await;

        assert!(results.iter().all(|r| r.as_ref().err().is_some_and(|e| e.code == ERR_MACHINE_OFFLINE)));
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 1, "six callers, one probe");
    }

    /// A peer that is asleep must not hold a request for the whole cold dial:
    /// the phone gives a read 15s and then reports its link to this PC as down.
    /// The first caller is refused once the probe is `probe_wait` old, a later
    /// one at once, and both ride the one probe that is still running.
    #[tokio::test]
    async fn a_caller_is_refused_after_the_probe_wait_while_the_one_probe_runs_on() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = accepted.clone();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                held.push(sock);
            }
        });
        let (dir, peer_dir) = (tempdir().unwrap(), tempdir().unwrap());
        let state = state_paired_to(&url, dir.path(), peer_dir.path()).await;
        state.hub.set_probe_bound(std::time::Duration::from_secs(20));
        state.hub.set_probe_wait(std::time::Duration::from_millis(300));

        let started = std::time::Instant::now();
        let err = resolve_peer_client(&state, "mach-b").await.err().expect("a silent peer is refused");
        assert_eq!((err.code, err.message.as_str()), (ERR_MACHINE_OFFLINE, "B is offline"));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "the caller must be let go at the probe wait, not at the probe's own bound (took {:?})",
            started.elapsed()
        );

        let again = std::time::Instant::now();
        let err = resolve_peer_client(&state, "mach-b").await.err().expect("still refused");
        assert_eq!(err.code, ERR_MACHINE_OFFLINE);
        assert!(
            again.elapsed() < std::time::Duration::from_millis(200),
            "a caller that finds the probe already older than the wait is refused at once (took {:?})",
            again.elapsed()
        );
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 1, "both callers rode the one probe");
    }

    /// The probe outlives the caller it refused: a peer that answers after the
    /// wait is still marked online and its link woken, so the next call goes through.
    #[tokio::test]
    async fn a_peer_that_answers_after_the_probe_wait_is_still_marked_online() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut head = [0u8; 2048];
                    let _ = sock.read(&mut head).await;
                    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK
Content-Type: application/json
Content-Length: 2
Connection: close

{}")
                        .await;
                });
            }
        });
        let (dir, peer_dir) = (tempdir().unwrap(), tempdir().unwrap());
        let state = state_paired_to(&url, dir.path(), peer_dir.path()).await;
        state.hub.set_probe_wait(std::time::Duration::from_millis(100));

        let err = resolve_peer_client(&state, "mach-b").await.err().expect("refused: the answer came after the wait");
        assert_eq!(err.code, ERR_MACHINE_OFFLINE);
        assert!(!state.mirror.is_online("mach-b"));

        let wake = state.hub.wake_handle("mach-b");
        tokio::time::timeout(std::time::Duration::from_secs(5), wake.notified())
            .await
            .expect("the probe finished without its caller and woke the peer's link");
        assert!(state.mirror.is_online("mach-b"), "the late answer still marks the peer online");
    }

    // ── Two-daemon end-to-end coverage for the G5 remask (remote_transport_table.rs) ──

    /// A prompt pending on B (with its owning session marked `awaiting`)
    /// reaches A's mirrored prompt cache purely through A's real `peer_link`
    /// over real loopback HTTP/WS - proving `list_pending_prompts`'s remask
    /// from `P` to `PM` is what makes the fetch succeed (it would 403 under
    /// the old mask, and the cache would stay empty forever).
    #[tokio::test]
    async fn prompt_pending_on_b_reaches_as_mirror_via_a_real_peer_link() {
        use crate::daemon::methods::register_responders;
        use crate::sessions::kinds::InstanceKind;
        use crate::sessions::registry::RegisterInput;

        let a_dir = tempdir().unwrap();
        let b_dir = tempdir().unwrap();

        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        b_state.registry.register(
            RegisterInput {
                session_id: "b-session-1".into(),
                cwd: std::path::PathBuf::from("C:/b-repo"),
                pid: 4242,
                kind: InstanceKind::Interactive,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-09-05T00:00:00Z".into(),
            },
            &settings,
            "2026-09-05T00:00:00Z",
        );
        // awaiting != None is what makes A's link fetch prompts the instant
        // its first resync frame reports this row (`maybe_refresh_prompts_after_frame`).
        b_state.registry.set_awaiting("b-session-1", Some("question".into()));
        b_state.add_prompt("mirrored-1", "question-requested", json!({"session_id": "b-session-1"}), true).await;

        let mut b_router = Router::new();
        register_responders(&mut b_router, b_state.clone());
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), b_dir.path().to_path_buf(), b_router, 0);
        let b_id = b_state.machines.get().unwrap().self_machine().unwrap().machine_id;

        let a_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        a_state.init_machines(a_dir.path().to_path_buf());
        let a_id = a_state.machines.get().unwrap().ensure_self().machine_id;
        let (token, _device_id) = DeviceRegistry::add_machine_device("A", &a_id, b_dir.path()).unwrap();
        a_state.machines.get().unwrap().upsert_peer(PeerMachine {
            machine_id: b_id.clone(),
            label: "B".into(),
            os: "test".into(),
            iroh_id: None,
            direct_url: Some(format!("http://127.0.0.1:{b_port}")),
            token,
            reverse_device_id: None,
            added_at: 0,
            icon: None,
        });

        crate::daemon::machines::MachineHub::sync_links(&a_state);

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if a_state.mirror.has_cached_prompts(&b_id) {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("B's prompt never reached A's mirror within 5s: {:?}", a_state.mirror.prompts());
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let ids: Vec<String> =
            a_state.mirror.prompts().iter().map(|p| p["id"].as_str().unwrap().to_string()).collect();
        assert!(ids.contains(&"mirrored-1".to_string()), "expected mirrored-1 among {ids:?}");

        b_serve.kill();
    }

    /// `respond_question` dispatched on A for a session mirrored from B is
    /// forwarded over real loopback HTTP and resolves B's OWN live waiter -
    /// proving the remask (and the `session_id` every client now sends
    /// alongside `request_id`) actually delivers an answer end to end, not
    /// just that the RPC round-trips.
    #[tokio::test]
    async fn respond_question_dispatched_on_a_resolves_bs_real_waiter() {
        use crate::daemon::methods::register_responders;
        use tokio::sync::oneshot;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();

        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (tx, rx) = oneshot::channel();
        b_state.pending.lock().await.insert("req-1".to_string(), tx);

        let mut b_router = Router::new();
        register_responders(&mut b_router, b_state.clone());
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "b-session-1");

        let mut router = Router::new();
        install(state.clone(), &mut router);
        let resp = router
            .dispatch(
                Request {
                    jsonrpc: "2.0".into(),
                    id: json!(1),
                    method: "respond_question".into(),
                    params: Some(json!({
                        "request_id": "req-1",
                        "session_id": "b-session-1",
                        "answers": {"color": "blue"},
                        "skipped": false
                    })),
                },
                dummy_ctx(),
            )
            .await;
        assert!(resp.error.is_none(), "got {:?}", resp.error);

        let answer = tokio::time::timeout(std::time::Duration::from_secs(5), rx)
            .await
            .expect("B's waiter must resolve within 5s")
            .expect("B's responder dropped the sender");
        assert_eq!(answer, json!({"answers": {"color": "blue"}}));

        b_serve.kill();
    }

    /// A model's question card is durable: B holds no waiter for it and reports
    /// `delivered: false`, yet Joe's answer to a remote sub is still a decision of
    /// the main chat here. A card B no longer holds is none.
    #[tokio::test]
    async fn an_answer_to_a_remote_subs_durable_card_is_logged_here() {
        use crate::daemon::methods::register_responders;
        use crate::daemon::subchats::remote::records;

        let _data = crate::daemon::subchats::TempDataDir::new();
        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let card = json!({"session_id": "fw-sub", "questions": [{"question": "Which name?"}]});

        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        b_state.add_prompt("req-1", "question-requested", card.clone(), true).await;
        let mut b_router = Router::new();
        register_responders(&mut b_router, b_state.clone());
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "fw-sub");
        records::record(records::RemoteSub {
            sub_id: "fw-sub".into(),
            machine_id: "mach-b".into(),
            main_id: "fw-main".into(),
            name: "notes".into(),
            ..Default::default()
        })
        .unwrap();

        for (request_id, answer) in [("req-1", "notes"), ("req-gone", "memo")] {
            state.mirror.set_prompts("mach-b", vec![json!({"id": request_id, "event": "question-requested", "payload": card.clone()})]);
            let result = forward_one(
                &state,
                "respond_question",
                Some(json!({"request_id": request_id, "session_id": "fw-sub", "answers": {"Which name?": answer}})),
                &Transport::Local,
            )
            .await;
            assert!(matches!(result, Some(Ok(_))), "expected the forward to succeed, got {result:?}");
        }

        let log = crate::daemon::subchats::decisions::read_log("fw-main").expect("the answer is logged on the home");
        assert!(log.contains("Answer: notes"), "{log}");
        assert!(!log.contains("memo"), "a card the host no longer holds is no decision: {log}");

        b_serve.kill();
    }

    /// Same round trip as the test above, but asserting the OTHER half of
    /// the fix: A's own mirrored-prompt cache for B must drop "req-1" the
    /// instant the forward succeeds, not wait for B's next
    /// `instances_changed` frame or `peer_link`'s 2s tick - a client polling
    /// `list_pending_prompts` on A right after answering must never see the
    /// already-answered card again.
    #[tokio::test]
    async fn respond_question_forward_evicts_the_prompt_from_as_own_mirror_cache() {
        use crate::daemon::methods::register_responders;
        use tokio::sync::oneshot;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();

        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (tx, _rx) = oneshot::channel();
        b_state.pending.lock().await.insert("req-1".to_string(), tx);

        let mut b_router = Router::new();
        register_responders(&mut b_router, b_state.clone());
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "b-session-1");
        // Seed A's own mirror cache the way `peer_link` would have, as if a
        // prior fetch had already picked up this still-open prompt.
        state.mirror.set_prompts(
            "mach-b",
            vec![json!({"id": "req-1", "event": "question-requested", "payload": {"session_id": "b-session-1"}, "durable": true})],
        );

        let result = forward_one(
            &state,
            "respond_question",
            Some(json!({"request_id": "req-1", "session_id": "b-session-1", "answers": {"color": "blue"}, "skipped": false})),
            &Transport::Local,
        )
        .await;
        assert!(matches!(result, Some(Ok(_))), "expected the forward to succeed, got {result:?}");
        assert!(
            state.mirror.prompts().is_empty(),
            "req-1 must be evicted from A's mirror cache immediately, not left for the next peer_link refresh: {:?}",
            state.mirror.prompts()
        );

        b_serve.kill();
    }

    /// `set_session_model` on A for a session mirrored from B is forwarded
    /// over real loopback HTTP, landing on B's stub with our params intact -
    /// before the remask this method hit `ERR_NOT_FORWARDABLE`.
    #[tokio::test]
    async fn set_session_model_forwards_to_the_mirrored_sessions_owner() {
        use crate::daemon::rpc::RpcError as RE;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();

        let mut b_router = Router::new();
        b_router.register("set_session_model", |params, _ctx| async move {
            let model = params.and_then(|p| p.get("model").and_then(|m| m.as_str().map(str::to_string)));
            Err::<Value, RE>(RE { code: -32098, message: format!("stub saw: {model:?}"), data: None })
        });
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "s1");

        let result =
            forward_one(&state, "set_session_model", Some(json!({"session_id": "s1", "model": "opus"})), &Transport::Local)
                .await;
        match result {
            Some(Err(e)) => {
                assert_eq!(e.code, -32098);
                assert!(e.message.contains("opus"), "peer must have received our params: {}", e.message);
            }
            other => panic!("expected the peer's stub error to round-trip, got {other:?}"),
        }
        b_serve.kill();
    }

    /// A real peer-bearer-token HTTP call hitting A's `/api/rpc` resolves to
    /// `Transport::PeerMachine` through the real auth middleware (not a
    /// scoped-in-test transport) and A's `list_pending_prompts` still excludes
    /// a prompt A itself mirrors from a THIRD machine - the one-hop rule
    /// exercised over the real HTTP boundary, not just at dispatch level.
    #[tokio::test]
    async fn peer_machine_caller_over_real_http_sees_local_prompts_only() {
        use crate::daemon::methods::register_responders;

        let a_dir = tempdir().unwrap();

        let a_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        a_state.add_prompt("local-1", "question-requested", json!({"session_id": "s-local"}), true).await;
        // A prompt A itself mirrors from a third machine - must never be
        // echoed back to a peer calling list_pending_prompts ON us.
        a_state.mirror.set_instances("mach-c", "C", vec![]);
        a_state.mirror.set_prompts(
            "mach-c",
            vec![json!({"id": "mirrored-from-c", "event": "question-requested", "payload": {"session_id": "s-remote"}, "durable": true})],
        );

        let mut a_router = Router::new();
        register_responders(&mut a_router, a_state.clone());
        let (_a_stt, a_port, a_serve) =
            crate::daemon::remote_server::spawn_on(a_state.clone(), a_dir.path().to_path_buf(), a_router, 0);

        // A Machine-kind bearer token minted into A's OWN device registry,
        // same as a real pairing would - so A's auth_mw resolves the caller
        // as Transport::PeerMachine for real, not via a test-scoped transport.
        let (token, _device_id) = DeviceRegistry::add_machine_device("B", "mach-b", a_dir.path()).unwrap();
        let client = crate::daemon::machines::PeerClient::new(&format!("http://127.0.0.1:{a_port}"), &token);
        let result = client.call("list_pending_prompts", Value::Null).await.unwrap();
        let ids: Vec<&str> = result.as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["local-1"], "a peer caller must never see a prompt A mirrored from a third machine");

        a_serve.kill();
    }

    // ── Two-daemon end-to-end coverage for G10's git/file-read PM remask ──

    fn git(cwd: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git").arg("-C").arg(cwd).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// Spins up B as a real HTTP daemon serving `"b-session-1"` against a
    /// scratch git repo (`build_repo` populates it before B's registry is
    /// told the cwd), pairs A to B over loopback, and mirrors that session
    /// into A - the ~35-line two-daemon scaffold both `mirrored_git_*` tests
    /// need before they can drive one forwarded `get_git_*` call. Callers
    /// must hold every returned `TempDir` for the rest of the test: dropping
    /// one early deletes a directory B or A still reads from mid-test.
    async fn spin_up_mirrored_b_with_repo(
        build_repo: impl FnOnce(&std::path::Path),
    ) -> (
        Arc<DaemonState>,
        tempfile::TempDir,
        tempfile::TempDir,
        tempfile::TempDir,
        crate::daemon::remote_server::TestServerHandle,
    ) {
        use crate::daemon::methods::register_statusbar;
        use crate::sessions::kinds::InstanceKind;
        use crate::sessions::registry::RegisterInput;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();
        let repo_dir = tempdir().unwrap();
        let repo = repo_dir.path().to_path_buf();
        build_repo(&repo);

        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        b_state.registry.register(
            RegisterInput {
                session_id: "b-session-1".into(),
                cwd: repo.clone(),
                pid: 4242,
                kind: InstanceKind::Interactive,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-09-05T00:00:00Z".into(),
            },
            &settings,
            "2026-09-05T00:00:00Z",
        );

        let mut b_router = Router::new();
        register_statusbar(&mut b_router, b_state.clone());
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "b-session-1");

        (state, dir, peer_dir, repo_dir, b_serve)
    }

    /// `get_git_dirty` dispatched on A for a session mirrored from B is
    /// forwarded over real loopback HTTP to B's REAL `get_git_dirty` RPC
    /// handler (`register_statusbar`, not a stub) and comes back with B's
    /// actual dirty-file list - proving both halves of this G10 follow-up fix
    /// end to end: the PM remask (`remote_transport_table.rs`) makes the
    /// forward happen at all, and B's own `resolve_cwd` resolves the cwd
    /// from B's OWN session registry rather than trusting the bogus `cwd`
    /// this call sends - a malicious or merely stale forwarding peer could
    /// send any string there, and B must never run `git` against it.
    #[tokio::test]
    async fn mirrored_git_dirty_reaches_bs_own_registry_cwd_not_the_forwarded_one() {
        // B's real git repo, with one dirty (uncommitted) file.
        let (state, _dir, _peer_dir, _repo_dir, b_serve) = spin_up_mirrored_b_with_repo(|repo| {
            git(repo, &["init", "-q"]);
            git(repo, &["config", "user.email", "test@example.com"]);
            git(repo, &["config", "user.name", "test"]);
            std::fs::write(repo.join("tracked.txt"), "one\n").unwrap();
            git(repo, &["add", "tracked.txt"]);
            git(repo, &["commit", "-q", "-m", "base"]);
            std::fs::write(repo.join("tracked.txt"), "one\ntwo\n").unwrap();
        })
        .await;

        // A bogus cwd that is NOT the real repo - B must ignore this and
        // resolve "b-session-1" from its own registry instead.
        let result = forward_one(
            &state,
            "get_git_dirty",
            Some(json!({"session_id": "b-session-1", "cwd": "C:/not-the-real-repo"})),
            &Transport::Local,
        )
        .await;
        let dirty = match result {
            Some(Ok(v)) => v,
            other => panic!("expected the forwarded call to succeed, got {other:?}"),
        };
        let files: Vec<String> = serde_json::from_value(dirty).unwrap();
        assert_eq!(files, vec!["tracked.txt".to_string()], "must reflect B's own registered repo, not the forwarded cwd");

        b_serve.kill();
    }

    /// Same end-to-end shape as above, for `get_git_info`: B's real repo's
    /// branch name comes back through A's forwarded call, proving the PM
    /// remask covers the git-info chip too, not just the dirty chip.
    #[tokio::test]
    async fn mirrored_git_info_reaches_bs_own_registry_cwd() {
        let (state, _dir, _peer_dir, _repo_dir, b_serve) = spin_up_mirrored_b_with_repo(|repo| {
            git(repo, &["init", "-q", "-b", "main"]);
            git(repo, &["config", "user.email", "test@example.com"]);
            git(repo, &["config", "user.name", "test"]);
            std::fs::write(repo.join("a.txt"), "a\n").unwrap();
            git(repo, &["add", "a.txt"]);
            git(repo, &["commit", "-q", "-m", "base"]);
        })
        .await;

        let result = forward_one(
            &state,
            "get_git_info",
            Some(json!({"session_id": "b-session-1", "cwd": "C:/not-the-real-repo"})),
            &Transport::Local,
        )
        .await;
        let info = match result {
            Some(Ok(v)) => v,
            other => panic!("expected the forwarded call to succeed, got {other:?}"),
        };
        assert_eq!(info["branch"], json!("main"), "must reflect B's own registered repo: {info:?}");

        b_serve.kill();
    }

    /// `context_status` dispatched on A for a session mirrored from B is
    /// forwarded over real loopback HTTP to B's REAL `context_status` RPC
    /// handler (`register_context`, not a stub) - proving the PM remask
    /// (`remote_transport_table.rs`) actually unblocks the context chip for a
    /// session hosted on a paired peer machine, which previously always hit
    /// `ERR_NOT_FORWARDABLE` since this method was missed in the G10 remask
    /// sweep that covered the git/file-read methods above.
    #[tokio::test]
    async fn mirrored_context_status_reaches_bs_own_handler() {
        use crate::daemon::methods::register_context;
        use crate::sessions::kinds::InstanceKind;
        use crate::sessions::registry::RegisterInput;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();

        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        b_state.registry.register(
            RegisterInput {
                session_id: "b-session-1".into(),
                cwd: std::path::PathBuf::from("C:/b-repo"),
                pid: 4242,
                kind: InstanceKind::Interactive,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-09-05T00:00:00Z".into(),
            },
            &settings,
            "2026-09-05T00:00:00Z",
        );

        let mut b_router = Router::new();
        register_context(&mut b_router, b_state.clone());
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        let (state, _peer) = state_with_machines_and_peer(dir.path(), peer_dir.path(), b_port, true).await;
        mirror_owned_session(&state, "b-session-1");

        let result =
            forward_one(&state, "context_status", Some(json!({"session_id": "b-session-1"})), &Transport::Local).await;
        // No real transcript exists for this fixture session, so B's handler
        // resolves to `None` - the point here is that the call reaches B's
        // handler at all (`Some(Ok(_))`), not what it finds, which is what
        // `ERR_NOT_FORWARDABLE` (a `Some(Err(_))` with that code) used to block.
        assert!(matches!(result, Some(Ok(_))), "expected the forward to reach B's handler, got {result:?}");

        b_serve.kill();
    }
}

#[cfg(test)]
mod answer_log_tests {
    use super::*;
    use serde_json::json;

    /// A mirrored chat's recap is a model call on its host: the peer client's 10 s
    /// default would drop every one.
    #[test]
    fn only_a_forwarded_recap_gets_a_longer_budget() {
        assert!(forward_budget("feed_recap").is_some_and(|b| b.as_secs() > 100));
        assert_eq!(forward_budget("feed_mark"), None);
    }

    /// Only an answer Joe submitted is a decision: not a Skip, and not one a machine gave.
    #[test]
    fn only_a_submitted_answer_is_a_decision() {
        assert!(is_submitted_answer(&json!({"request_id": "r", "answers": {"q": "a"}})));
        assert!(is_submitted_answer(&json!({"request_id": "r", "answers": {}, "skipped": false})));
        assert!(!is_submitted_answer(&json!({"request_id": "r", "skipped": true})));
        assert!(!is_submitted_answer(&json!({"request_id": "r", "answers": {"q": "a"}, "auto_by": "when_done"})));
    }

    /// The card is read from the machine that listed it: another machine listing the same id
    /// is not the one Joe answered.
    #[test]
    fn a_card_is_read_from_the_machine_that_listed_it() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let state = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        state.mirror.set_instances("mac", "Mac", vec![]);
        state.mirror.set_instances("other", "Other", vec![]);
        state.mirror.set_prompts("mac", vec![json!({"id": "p1", "event": "question-requested", "payload": {"session_id": "s"}})]);
        state.mirror.set_prompts("other", vec![json!({"id": "p2", "event": "question-requested", "payload": {"session_id": "t"}})]);
        assert_eq!(mirrored_prompt(&state, "mac", "p1").unwrap()["payload"]["session_id"], "s");
        assert!(mirrored_prompt(&state, "mac", "p2").is_none());
        assert!(mirrored_prompt(&state, "other", "p1").is_none());
    }
}
