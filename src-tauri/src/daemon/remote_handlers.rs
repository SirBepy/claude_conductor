//! Chat/session HTTP+WS handlers for the remote-access server
//! (`remote_server.rs` owns the router, auth middleware, and pairing-file
//! helpers; this module is the per-route business logic for the session/chat
//! surface specifically). Push notifications, the voice/STT relay, device
//! pairing, and SPA static-asset serving live in their own sibling modules
//! (`remote_push.rs`, `remote_voice.rs`, `remote_pairing.rs` - split out in
//! ai_todo 319 - and `remote_static.rs` - ai_todo 514) since none of them
//! share state or helpers with the chat/session core.

use std::sync::Arc;

use axum::{
    extract::{
        ws::WebSocketUpgrade,
        Path as AxPath, Query, State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

use crate::daemon::device_registry::{DeviceKind, DeviceRegistry};
use crate::daemon::machines::peer_scope;
use crate::daemon::rpc::Transport;

use super::remote_server::RemoteCtx;
use super::remote_ws_pump::{
    chat_heartbeat_period, global_heartbeat_period, pump_events, pump_external_session_events, pump_global_events,
    pump_relayed_session_events, StreamOpts,
};

// The TRANSPORT_TABLE allowlist, TransportMask and allowed() live in
// `remote_transport_table` (todo 934: the table's per-method rationale
// comments and its coupled tests were most of this file's regrowth).
// `allowed` alone is re-exported, because `machines/forward.rs` imports it
// from here and `remote_server.rs` picks it up through a glob. The table and
// the mask type have no code callers outside their own module - only doc
// comments name them - so re-exporting those two as well would be an unused
// import the compiler rightly flags.
pub(crate) use super::remote_transport_table::allowed;

// ── Handlers ─────────────────────────────────────────────────────────────────

/// Jarvis worker sub-sessions (todo 272) never reach a remote client: a worker
/// is meaningless outside its parent session's context. The Jarvis row itself
/// reaches the phone, which opens it from its sidemenu the way desktop opens
/// its Jarvis window, and the phone's chat list then hides it client-side
/// (`isJarvisOrWorker`), same as desktop. A paired peer machine gets neither:
/// a mirrored Jarvis would leak into that machine's listings
/// (`methods/channel/peers.rs::visible_for_peers`). Shared by every remote
/// session-list surface below: the `GET /api/sessions` REST route, the
/// `POST /api/rpc {"method":"list_instances"}` allowlisted RPC (the one the
/// phone SPA's `HttpTransport` actually calls - see `http-transport.ts`), the
/// WebSocket global-stream's initial resync frame, and its live-forwarded
/// `instances_changed` notifications.
pub(super) fn strip_hidden_instances(
    instances: Vec<crate::types::Instance>,
    keep_jarvis: bool,
) -> Vec<crate::types::Instance> {
    // A put-away main chat and its subs are closed as far as any client is concerned.
    crate::daemon::subchats::put_away::without_family(instances)
        .into_iter()
        .filter(|i| (keep_jarvis || !i.jarvis) && i.worker_of.is_none())
        .collect()
}

/// JSON-level counterpart of `strip_hidden_instances`, for call sites that
/// already hold a serialized instance array (the shared RPC router's dispatch
/// result, and forwarded notifier frames) rather than typed `Instance`s.
pub(super) fn strip_hidden_instances_json(arr: &mut Vec<serde_json::Value>, keep_jarvis: bool) {
    crate::daemon::subchats::put_away::retain_visible_json(arr);
    arr.retain(|v| {
        let jarvis = v.get("jarvis").and_then(serde_json::Value::as_bool).unwrap_or(false);
        let is_worker = v.get("worker_of").map(|w| !w.is_null()).unwrap_or(false);
        (keep_jarvis || !jarvis) && !is_worker
    });
}

/// The `keep_jarvis` argument for `strip_hidden_instances` on a request
/// served under `transport`: only the phone gets the Jarvis row.
pub(super) fn keeps_jarvis(transport: &Transport) -> bool {
    matches!(transport, Transport::Phone)
}

fn current_transport() -> Transport {
    crate::daemon::rpc::TRANSPORT
        .try_with(|t| t.clone())
        .unwrap_or(Transport::Local)
}

pub(super) async fn list_sessions(State(ctx): State<Arc<RemoteCtx>>) -> Response {
    let keep = keeps_jarvis(&current_transport());
    Json(strip_hidden_instances(crate::daemon::machines::all_instances(&ctx.state), keep)).into_response()
}

#[derive(Deserialize)]
pub(super) struct SendBody {
    text: String,
    /// Idempotency key from the phone page (`remote_send_dedupe::valid_id`);
    /// absent on older pages.
    #[serde(default)]
    client_msg_id: Option<String>,
}

/// Runs `fut` as its own task and awaits it. hyper drops a handler future when
/// the client's socket closes, and a dropped handler must not cancel work that
/// has already set state (the busy flag) or sent a message: the task runs on
/// and its own error arms still run.
async fn run_detached<T, F>(fut: F) -> Result<T, tokio::task::JoinError>
where
    T: Send + 'static,
    F: std::future::Future<Output = T> + Send + 'static,
{
    tokio::spawn(fut).await
}

pub(super) async fn send_message(
    State(ctx): State<Arc<RemoteCtx>>,
    AxPath(id): AxPath<String>,
    Json(body): Json<SendBody>,
) -> Response {
    use super::remote_send_dedupe::{valid_id, Begin, Waited, WAIT_LIMIT};
    // Ahead of the peer forward and `refuse_if_busy`: a repeat of a delivered
    // id must answer 200 even while the chat is busy, because the first copy
    // is what made it busy. Only a success is recorded, so a 409/402/404/500
    // attempt leaves the id reusable for the phone's held-queue retry.
    let mut guard = None;
    if let Some(msg_id) = valid_id(body.client_msg_id.as_deref()) {
        // Three rounds: a first copy that failed hands the id to the next
        // waiter as a fresh attempt, which a third request may win again.
        for _ in 0..3 {
            match ctx.send_dedupe.begin(&id, msg_id, chrono::Utc::now().timestamp_millis()) {
                Begin::Fresh(g) => {
                    guard = Some(g);
                    break;
                }
                Begin::AlreadySent => return StatusCode::OK.into_response(),
                Begin::InFlight(w) => match w.wait(WAIT_LIMIT).await {
                    Waited::Succeeded => return StatusCode::OK.into_response(),
                    Waited::Failed => continue,
                    // 409 so the phone re-stages the send; its retry then finds
                    // the id delivered instead of sending a second copy now.
                    Waited::TimedOut => {
                        return (StatusCode::CONFLICT, "the first copy of this message is still being sent")
                            .into_response();
                    }
                },
            }
        }
    }
    // The task-locals `auth_mw` scopes (`TRANSPORT`, `DEVICE_ID`) belong to the
    // request's own task, so the detached one re-establishes them. The send
    // path reads `TRANSPORT` itself (`current_transport()`); nothing below it
    // reads `DEVICE_ID`.
    let transport = current_transport();
    let device_id = crate::daemon::rpc::DEVICE_ID.try_with(|d| d.clone()).ok().flatten();
    let busy_marked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let marked = busy_marked.clone();
    let task_id = id.clone();
    let task_ctx = ctx.clone();
    let sent_text = body.text.clone();
    let echo_id = valid_id(body.client_msg_id.as_deref()).map(str::to_string);
    let joined = run_detached(async move {
        let work = async {
            let send = deliver_send(&task_ctx, &task_id, body, &marked);
            let resp = super::remote_send_dedupe::echoing(echo_id, send).await;
            if resp.status() == StatusCode::OK {
                if let Some(g) = guard.take() {
                    g.succeed();
                }
                // The phone's own clear of its composer draft rides a separate
                // request that a suspended page never sends (or one overtaken by
                // its typed-text write), which brought the sent text back into
                // its input on the next open.
                // A mirrored chat's send is forwarded, and its owner's own
                // `send_message` RPC does this where that chat's drafts live.
                if task_ctx.state.sessions.get(&task_id).is_some() {
                    task_ctx.state.draft_store.note_sent(&task_id, &sent_text);
                }
            }
            resp
        };
        crate::daemon::rpc::DEVICE_ID
            .scope(device_id, crate::daemon::rpc::TRANSPORT.scope(transport, work))
            .await
    })
    .await;
    match joined {
        Ok(resp) => resp,
        Err(e) => {
            // The task panicked after it raised busy: no error arm ran.
            if busy_marked.load(std::sync::atomic::Ordering::SeqCst) {
                ctx.state.registry.set_busy(&id, false);
                crate::sessions::chat_state::set_busy(&id, false);
            }
            log::error!("remote send for session {id} panicked: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "send failed").into_response()
        }
    }
}

#[derive(Deserialize)]
pub(super) struct DeliveredBody {
    ids: Vec<String>,
}

/// Which of a phone page's `client_msg_id`s this daemon delivered, asked for
/// sends whose answer the link lost. Reads `send_dedupe` only.
pub(super) async fn delivered_sends(
    State(ctx): State<Arc<RemoteCtx>>,
    AxPath(id): AxPath<String>,
    Json(body): Json<DeliveredBody>,
) -> Response {
    let delivered = ctx.send_dedupe.delivered(&id, &body.ids, chrono::Utc::now().timestamp_millis());
    Json(serde_json::json!({ "delivered": delivered })).into_response()
}

async fn deliver_send(
    ctx: &Arc<RemoteCtx>,
    id: &str,
    body: SendBody,
    busy_marked: &std::sync::atomic::AtomicBool,
) -> Response {
    let id = id.to_string();
    // A session not in this daemon's own registry may still be a mirrored
    // row owned by a paired peer - forward to that peer's own send_message
    // RPC instead of falling through to the local 404 below. Never forwards
    // a request that itself arrived FROM a peer (`Transport::PeerMachine`):
    // that would always be about OUR own sessions, and re-forwarding it would
    // loop, same guard `machines/forward.rs::forward_one` applies.
    if let Transport::PeerMachine(peer) = current_transport() {
        let params = serde_json::json!({ "session_id": id });
        if let Err(reason) = peer_scope::check(&ctx.state, "send_message", &params, &peer).await {
            return (StatusCode::FORBIDDEN, reason).into_response();
        }
    }
    if ctx.state.sessions.get(&id).is_none() {
        if let Some(machine_id) = crate::daemon::machines::mirrored_owner(&ctx.state, &id) {
            if matches!(current_transport(), Transport::PeerMachine(_)) {
                return (StatusCode::FORBIDDEN, "a peer machine's own request is never re-forwarded").into_response();
            }
            return match crate::daemon::machines::forward::forward_send_message(&ctx.state, &machine_id, &id, &body.text)
                .await
            {
                Ok(()) => StatusCode::OK.into_response(),
                Err(e) => {
                    use crate::daemon::machines::forward::{ERR_MACHINE_OFFLINE, ERR_NOT_FORWARDABLE, ERR_REPAIR_REQUIRED};
                    let status = match e.code {
                        ERR_MACHINE_OFFLINE | ERR_REPAIR_REQUIRED => StatusCode::SERVICE_UNAVAILABLE,
                        ERR_NOT_FORWARDABLE => StatusCode::BAD_REQUEST,
                        _ => StatusCode::INTERNAL_SERVER_ERROR,
                    };
                    (status, e.message).into_response()
                }
            };
        }
    }
    // First of the local side effects: the stale-launch refresh below kills a child and the
    // answer settle drops a question card, and a send that is refused must have done neither.
    // 423, not 409: the phone's held queue re-stages only the busy sentinel, and a put-away
    // chat takes nothing until Joe reopens it.
    if let Err(e) = crate::daemon::lifecycle::refuse_if_put_away(&ctx.state, &id) {
        return (StatusCode::LOCKED, e.to_string()).into_response();
    }
    // Joe's words entering a sub: what lets that turn start a sibling.
    crate::daemon::subchats::joe_unlock::expect(&id, &body.text);
    // Respawns the session first if its per-turn `claude -p` process already
    // exited since the last turn (the daemon-side equivalent of the desktop's
    // -32004 -> start_session(resume) -> retry dance - see
    // `lifecycle::send_message_with_respawn`). Without this a remote send into
    // an idle chat 404'd here instead of resuming it.

    // The phone's half of core.rs's mid-turn refusal (todo 873). Gated on a
    // live child: a session whose process already exited has a stale `busy` at
    // worst, and the respawn below is its way out. 409, not 500 - the phone's
    // transport re-stages that body into the held queue.
    // A model/effort pick made while the chat was idle lands on this message.
    // Ahead of the busy refusal (a parked-question chat is still `busy`) and of
    // the busy bump below (the respawn's teardown would clear it). The phone's
    // stream follows the new child by itself (`remote_ws_pump`).
    crate::daemon::lifecycle::refresh_stale_launch(&ctx.state, &id).await;
    if ctx.state.sessions.get(&id).is_some() {
        if let Err(e) = crate::daemon::lifecycle::refuse_if_busy(&ctx.state, &id) {
            return (StatusCode::CONFLICT, e.to_string()).into_response();
        }
    }
    // 402, not 409: the phone must not re-stage this into the held queue (a
    // retry cannot succeed until the account's credit or limit changes).
    if let Err(e) = crate::daemon::lifecycle::refuse_if_api_credit_blocked(&ctx.state, &id) {
        return (StatusCode::PAYMENT_REQUIRED, e.to_string()).into_response();
    }
    // A reply typed into a sub opened in the main chat's window: the phone's
    // half of core.rs's routing through `continue_sub`, which clears the sub's
    // finished flag and freeze before the respawn.
    if let Some(done) = crate::daemon::subchats::route_send(&ctx.state, &id, &body.text).await {
        return match done {
            Ok(()) => StatusCode::OK.into_response(),
            Err(crate::daemon::subchats::ContinueError::NotFound(_))
            | Err(crate::daemon::subchats::ContinueError::Send(crate::daemon::lifecycle::LifecycleError::NotFound(_))) => {
                (StatusCode::NOT_FOUND, "no such session").into_response()
            }
            // 409, so the phone holds the message as for any mid-turn send.
            Err(crate::daemon::subchats::ContinueError::Send(e @ crate::daemon::lifecycle::LifecycleError::Busy(_))) => {
                (StatusCode::CONFLICT, e.to_string()).into_response()
            }
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
    }
    // Set busy BEFORE the write, mirroring core.rs's desktop `send_message` RPC
    // (todo 525 root cause 1: a warm child can emit its first `stream_event`
    // before this fn resumes past the write's own `.await`). Without this the
    // guard above refused nothing that mattered: `busy` only became true once
    // the pump's `mark_turn_live` fired off the CLI's first live stdout line,
    // leaving the exact race todo 873 closed for desktop still open on the
    // phone's send path (todo 885).
    crate::daemon::methods::permission::settle_answered_questions(&ctx.state, &id, &body.text).await;
    // What a failed send puts back, as core.rs's desktop send does: a question card that survived
    // the settle above (no child, respawn refused) must keep showing Input Needed.
    let awaiting_before = ctx.state.registry.get(&id).and_then(|i| i.awaiting);
    ctx.state.registry.set_awaiting(&id, None);
    ctx.state.registry.set_busy(&id, true);
    crate::sessions::chat_state::set_busy(&id, true);
    busy_marked.store(true, std::sync::atomic::Ordering::SeqCst);
    let sent = crate::daemon::lifecycle::send_message_with_respawn(&ctx.state, &id, &body.text, false).await;
    let Err(e) = sent else { return StatusCode::OK.into_response() };
    ctx.state.registry.set_busy(&id, false);
    crate::sessions::chat_state::set_busy(&id, false);
    if awaiting_before.as_deref() == Some("question") && ctx.state.session_has_pending_question(&id).await {
        ctx.state.registry.set_awaiting(&id, awaiting_before);
    }
    match e {
        crate::daemon::lifecycle::LifecycleError::NotFound(_) => (StatusCode::NOT_FOUND, "no such session").into_response(),
        e => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
pub(super) struct RpcBody {
    method: String,
    #[serde(default)]
    params: Option<serde_json::Value>,
}

/// Generic command dispatch: forwards an allowlisted daemon RPC method to the
/// shared router. This is how the phone runs the real SPA (its transport calls
/// commands by name). A throwaway ConnectionContext is fine because every
/// allowlisted method is request/response - streaming methods are excluded and
/// served by the WS endpoint instead.
pub(super) async fn rpc_dispatch(
    State(ctx): State<Arc<RemoteCtx>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<RpcBody>,
) -> Response {
    let transport = crate::daemon::rpc::TRANSPORT
        .try_with(|t| t.clone())
        .unwrap_or(Transport::Local);
    if !allowed(&body.method, &transport) {
        return (
            StatusCode::FORBIDDEN,
            format!("method not allowed remotely: {}", body.method),
        )
            .into_response();
    }
    let peer_id = match &transport {
        Transport::PeerMachine(id) => Some(id.clone()),
        _ => None,
    };
    if let Some(id) = &peer_id {
        let params = body.params.clone().unwrap_or(serde_json::Value::Null);
        if let Err(reason) = peer_scope::check(&ctx.state, &body.method, &params, id).await {
            return (StatusCode::FORBIDDEN, reason).into_response();
        }
    }
    let method = body.method.clone();
    let (tx, _rx) = tokio::sync::mpsc::channel(16);
    let conn = crate::daemon::rpc::ConnectionContext::new(tx);
    let req = crate::daemon::rpc::Request {
        jsonrpc: "2.0".into(),
        id: serde_json::json!(0),
        method: body.method,
        params: body.params,
    };
    let resp = ctx.router.dispatch(req, conn).await;
    match resp.error {
        Some(err) => (StatusCode::INTERNAL_SERVER_ERROR, Json(err)).into_response(),
        None => {
            let mut result = resp.result.unwrap_or(serde_json::Value::Null);
            // `list_instances` is the one SAFE_METHODS entry backed by the
            // shared daemon RPC router (also used by the desktop app, whose
            // own Jarvis window needs the UNFILTERED data - see
            // sessions-helpers.ts's isJarvisOrWorker doc), so it can't be
            // filtered centrally. Strip it here instead, remote-transport-only.
            if method == "list_instances" {
                if let Some(arr) = result.as_array_mut() {
                    strip_hidden_instances_json(arr, keeps_jarvis(&transport));
                }
            }
            if let Some(id) = &peer_id {
                // Stamped whatever the switch says now, so turning it off
                // later still leaves the peer its own chats.
                if peer_scope::STARTS_A_CHAT.contains(&method.as_str()) {
                    if let Some(sid) = result.get("session_id").and_then(serde_json::Value::as_str) {
                        crate::sessions::chat_config::set_started_by_machine(sid, id);
                    }
                }
                if method == "list_pending_prompts" && peer_scope::is_view_only(&ctx.state, id) {
                    if let Some(arr) = result.as_array_mut() {
                        peer_scope::retain_own_prompts(arr, id);
                    }
                }
            }
            let accept = headers.get(axum::http::header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok());
            super::remote_static::rpc_json_response(accept, result).await
        }
    }
}

#[derive(Deserialize)]
pub(super) struct StreamQuery {
    pub(super) token: String,
    /// `hb=1` asks the per-chat stream for heartbeat frames; absent or anything
    /// else leaves the stream without them.
    #[serde(default)]
    pub(super) hb: Option<String>,
    /// `delta=1` asks the global stream for `instances_delta` frames (only the
    /// rows that changed) after its first full snapshot.
    #[serde(default)]
    pub(super) delta: Option<String>,
}

/// Wire name for the device kind in the `[remote-ws]` log lines.
fn stream_kind_name(kind: &DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Phone => "phone",
        DeviceKind::Machine => "peer",
    }
}

pub(super) async fn stream_ws(
    State(ctx): State<Arc<RemoteCtx>>,
    AxPath(id): AxPath<String>,
    Query(q): Query<StreamQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let (kind, _machine_id, device_id) = match super::remote_server::authenticate_token(&ctx, q.token).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let opts = StreamOpts {
        dev: device_id,
        kind: stream_kind_name(&kind),
        heartbeat: chat_heartbeat_period(q.hb.as_deref()),
        instances_delta: false,
    };
    if let Some(session) = ctx.state.sessions.get(&id).map(|s| s.clone()) {
        let state = ctx.state.clone();
        return super::remote_server::limited_ws(ws).on_upgrade(move |socket| pump_events(socket, state, id, session, opts));
    }
    // Not a daemon-hosted session - maybe an EXTERNAL (terminal) one this
    // daemon's own registry knows about: no `claude` child/pump of ours, so
    // there's no broadcast channel for `pump_events` to subscribe to. Its
    // live stream instead tails the transcript file this daemon's own hook
    // server already resolved at session-start time (`Instance.transcript_path`,
    // falling back to a scan the same way `locate_transcript` does for a
    // caller that only has `cwd`). Resolved only from THIS daemon's own
    // registry, never from a mirrored row - `machines::all_instances` never
    // tags a row THIS daemon registered itself with a `machine`, so a row
    // reaching here with `kind == External` is always genuinely local. Fixes
    // the gap `docs/multi-machine.md`'s "Known limits" used to name: an
    // external session mirrored to a peer got history but no live updates
    // until reopened, because this branch didn't exist and execution fell
    // through to the mirror lookup below, which 404s for a row that was never
    // mirrored INTO this daemon in the first place.
    if let Some(inst) = ctx.state.registry.get(&id) {
        if inst.kind == crate::sessions::kinds::InstanceKind::External {
            let path = inst.transcript_path.clone().or_else(|| {
                crate::chat::history::locate_transcript(&id, Some(&inst.cwd.to_string_lossy())).ok()
            });
            return match path {
                Some(p) => super::remote_server::limited_ws(ws).on_upgrade(move |socket| pump_external_session_events(socket, p, id, opts)),
                None => (StatusCode::NOT_FOUND, "no transcript for external session").into_response(),
            };
        }
    }
    // Not a local session - maybe one mirrored in from a paired peer.
    let Some(owner) = crate::daemon::machines::mirrored_owner(&ctx.state, &id) else {
        return (StatusCode::NOT_FOUND, "no such session").into_response();
    };
    // Refuse a peer-to-peer relay chain: only a phone/browser or the desktop
    // app may ride a relay, never another peer daemon (see `machines::relay`'s
    // doc) - a peer already gets this session's events over its OWN mirror
    // link, forwarding them back out would loop.
    if matches!(kind, DeviceKind::Machine) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(registry) = ctx.state.machines.get() else {
        return (StatusCode::NOT_FOUND, "no such session").into_response();
    };
    let Some(peer) = registry.peer(&owner) else {
        return (StatusCode::NOT_FOUND, "no such session").into_response();
    };
    let state = ctx.state.clone();
    super::remote_server::limited_ws(ws).on_upgrade(move |socket| pump_relayed_session_events(socket, state, peer, id, opts))
}

/// Not session-scoped: the remote (browser) equivalent of the internal
/// daemon<->app `subscribe_global` pipe link (see `daemon_link.rs`'s
/// `run_app_subscription`). Self-authenticates via `?token=` exactly like
/// `stream_ws`, since browsers cannot set the Authorization header on a WS
/// handshake.
pub(super) async fn global_stream_ws(
    State(ctx): State<Arc<RemoteCtx>>,
    Query(q): Query<StreamQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    // The upgraded socket runs outside auth_mw's TRANSPORT scope, so the
    // device kind is resolved here from the query token instead.
    let (kind, _machine_id, device_id) = match super::remote_server::authenticate_token(&ctx, q.token).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let keep_jarvis = matches!(kind, DeviceKind::Phone);
    let opts = StreamOpts {
        dev: device_id,
        kind: stream_kind_name(&kind),
        heartbeat: global_heartbeat_period(),
        instances_delta: q.delta.as_deref() == Some("1"),
    };
    let state = ctx.state.clone();
    super::remote_server::limited_ws(ws).on_upgrade(move |socket| pump_global_events(socket, state, keep_jarvis, opts))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows() -> Vec<serde_json::Value> {
        vec![
            serde_json::json!({"session_id": "a", "jarvis": false, "worker_of": null}),
            serde_json::json!({"session_id": "b", "jarvis": true, "worker_of": null}),
            serde_json::json!({"session_id": "c", "jarvis": false, "worker_of": "a"}),
        ]
    }

    fn ids(arr: &[serde_json::Value]) -> Vec<&str> {
        arr.iter().map(|v| v["session_id"].as_str().unwrap()).collect()
    }

    #[test]
    fn strip_hidden_instances_json_keeps_jarvis_for_the_phone_but_never_workers() {
        let mut arr = rows();
        strip_hidden_instances_json(&mut arr, keeps_jarvis(&Transport::Phone));
        assert_eq!(ids(&arr), ["a", "b"]);
    }

    #[test]
    fn strip_hidden_instances_json_drops_jarvis_and_workers_for_a_peer_machine() {
        let mut arr = rows();
        strip_hidden_instances_json(&mut arr, keeps_jarvis(&Transport::PeerMachine("m".into())));
        assert_eq!(ids(&arr), ["a"]);
    }

    #[test]
    fn strip_hidden_instances_json_drops_a_put_away_chat_and_its_subs_for_every_client() {
        for keep_jarvis in [true, false] {
            let mut arr = vec![
                serde_json::json!({"session_id": "plain", "jarvis": false, "worker_of": null, "ended_at": null, "subchat_of": null}),
                serde_json::json!({"session_id": "away", "jarvis": false, "worker_of": null, "ended_at": null, "subchat_of": null, "hidden_at": "2026-11-23T10:00:00Z"}),
                serde_json::json!({"session_id": "away-sub", "jarvis": false, "worker_of": null, "ended_at": null, "subchat_of": "away"}),
            ];
            strip_hidden_instances_json(&mut arr, keep_jarvis);
            assert_eq!(ids(&arr), ["plain"]);
        }
    }

    #[test]
    fn strip_hidden_instances_drops_a_put_away_chat_and_its_subs_for_every_client() {
        let state = crate::daemon::state::DaemonState::new(
            crate::daemon::session::new_session_map(),
            crate::daemon::settings_cache::SettingsCache::new(crate::types::Settings::default()),
        );
        let here = std::path::Path::new(".");
        for id in ["plain", "away", "away-sub"] {
            state.registry.upsert_interactive(id, here, "proj", "2026-11-23T00:00:00Z");
        }
        state.registry.set_subchat_of("away-sub", Some("away".into()));
        state.registry.set_hidden_at("away", Some("2026-11-23T10:00:00Z".into()));
        for keep_jarvis in [true, false] {
            let left: Vec<String> =
                strip_hidden_instances(state.registry.list(), keep_jarvis).into_iter().map(|i| i.session_id).collect();
            assert_eq!(left, ["plain"]);
        }
    }

    /// Two real daemons over real loopback HTTP: the REST `POST
    /// /api/sessions/:id/send` route on A for an id mirrored from B forwards
    /// to B's own `send_message` RPC instead of 404ing - before this, the
    /// route only ever consulted `ctx.state.sessions` (local-only).
    #[tokio::test]
    async fn send_message_forwards_to_the_mirrored_sessions_owner() {
        use crate::daemon::machines::registry::PeerMachine;
        use crate::daemon::rpc::Router;
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::state::DaemonState;
        use crate::sessions::kinds::InstanceKind;
        use crate::sessions::registry::RegisterInput;
        use crate::types::Settings;
        use tempfile::tempdir;

        let dir = tempdir().unwrap();
        let peer_dir = tempdir().unwrap();

        // B: a stub send_message that records what text it was asked to send.
        let seen = std::sync::Arc::new(tokio::sync::Mutex::new(None::<String>));
        let seen_for_stub = seen.clone();
        let mut b_router = Router::new();
        b_router.register("send_message", move |params, _ctx| {
            let seen = seen_for_stub.clone();
            async move {
                let text = params.and_then(|p| p.get("text").and_then(|t| t.as_str().map(str::to_string)));
                *seen.lock().await = text;
                Ok(serde_json::json!({"ok": true}))
            }
        });
        let b_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (_b_stt, b_port, b_serve) =
            crate::daemon::remote_server::spawn_on(b_state.clone(), peer_dir.path().to_path_buf(), b_router, 0);

        // A: paired to B, with session "s1" mirrored from it.
        let a_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        a_state.init_machines(dir.path().to_path_buf());
        a_state.machines.get().unwrap().ensure_self();
        let (token, _device_id) = DeviceRegistry::add_machine_device("A", "mach-a", peer_dir.path()).unwrap();
        a_state.machines.get().unwrap().upsert_peer(PeerMachine {
            machine_id: "mach-b".into(),
            label: "B".into(),
            os: "test".into(),
            iroh_id: None,
            direct_url: Some(format!("http://127.0.0.1:{b_port}")),
            token,
            reverse_device_id: None,
            added_at: 0,
            icon: None,
        });
        let settings = std::sync::Mutex::new(Settings::default());
        a_state.registry.register(
            RegisterInput {
                session_id: "scratch".into(),
                cwd: std::path::PathBuf::from("C:/x"),
                pid: 0,
                kind: InstanceKind::Interactive,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-09-05T00:00:00Z".into(),
            },
            &settings,
            "2026-09-05T00:00:00Z",
        );
        let mut inst = a_state.registry.get("scratch").unwrap();
        inst.session_id = "s1".into();
        a_state.mirror.set_instances("mach-b", "B", vec![inst]);
        a_state.mirror.set_online("mach-b", true);

        let a_stt = crate::daemon::stt::SttSupervisor::new(dir.path().to_path_buf());
        let ctx = Arc::new(RemoteCtx {
            state: a_state,
            app_data: dir.path().to_path_buf(),
            router: Router::new(),
            stt: a_stt,
            send_dedupe: Default::default(),
        });
        // A mirrored chat's drafts live on its owner, whose own `send_message`
        // RPC retires them: this host's store must not grow an entry for it.
        let state_for_draft = ctx.state.clone();
        let resp = send_message(
            State(ctx),
            AxPath("s1".to_string()),
            Json(SendBody { text: "hello".into(), client_msg_id: None }),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK, "forwarded send must report success");
        assert_eq!(seen.lock().await.as_deref(), Some("hello"), "B's stub must have received our text");
        state_for_draft.draft_store.set_composer("s1", "hello".into());
        assert_eq!(
            state_for_draft.draft_store.get("s1").composer.unwrap().text,
            "hello",
            "a forwarded send leaves no sent-text memory in the forwarding host's store"
        );

        b_serve.kill();
    }

    /// A request whose `Transport` is itself `PeerMachine` must never be
    /// re-forwarded (same loop guard `machines/forward.rs::forward_one`
    /// applies) - proven here by scoping `TRANSPORT` the way `auth_mw` would
    /// for an incoming peer call, then asserting the REST route refuses
    /// rather than forwarding B's own request back out.
    #[tokio::test]
    async fn send_message_never_reforwards_a_peers_own_request() {
        use crate::daemon::machines::registry::PeerMachine;
        use crate::daemon::rpc::{Router, TRANSPORT};
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::state::DaemonState;
        use crate::sessions::kinds::InstanceKind;
        use crate::sessions::registry::RegisterInput;
        use crate::types::Settings;
        use tempfile::tempdir;

        let dir = tempdir().unwrap();

        let a_state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        a_state.init_machines(dir.path().to_path_buf());
        a_state.machines.get().unwrap().ensure_self();
        a_state.machines.get().unwrap().upsert_peer(PeerMachine {
            machine_id: "mach-b".into(),
            label: "B".into(),
            os: "test".into(),
            iroh_id: None,
            direct_url: Some("http://127.0.0.1:1".into()), // never dialed in this test
            token: "tok".into(),
            reverse_device_id: None,
            added_at: 0,
            icon: None,
        });
        let settings = std::sync::Mutex::new(Settings::default());
        a_state.registry.register(
            RegisterInput {
                session_id: "scratch".into(),
                cwd: std::path::PathBuf::from("C:/x"),
                pid: 0,
                kind: InstanceKind::Interactive,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-09-05T00:00:00Z".into(),
            },
            &settings,
            "2026-09-05T00:00:00Z",
        );
        let mut inst = a_state.registry.get("scratch").unwrap();
        inst.session_id = "s1".into();
        a_state.mirror.set_instances("mach-b", "B", vec![inst]);
        a_state.mirror.set_online("mach-b", true);

        let a_stt = crate::daemon::stt::SttSupervisor::new(dir.path().to_path_buf());
        let ctx = Arc::new(RemoteCtx {
            state: a_state,
            app_data: dir.path().to_path_buf(),
            router: Router::new(),
            stt: a_stt,
            send_dedupe: Default::default(),
        });
        let resp = TRANSPORT
            .scope(Transport::PeerMachine("someone-else".into()), send_message(
                State(ctx),
                AxPath("s1".to_string()),
                Json(SendBody { text: "hi".into(), client_msg_id: None }),
            ))
            .await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    /// pc-1806 step 2: the phone's send to a put-away chat is refused before it settles
    /// a card, bumps the chat busy or restarts a child, and answers 423 (not the 409 the
    /// held queue re-stages).
    #[tokio::test]
    async fn a_phone_send_to_a_put_away_chat_is_refused_423_and_leaves_its_awaiting_mark() {
        use crate::daemon::rpc::Router;
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::state::DaemonState;
        use crate::types::Settings;

        let _data = crate::daemon::subchats::TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        state.registry.upsert_interactive("pa-main", std::path::Path::new("."), "proj", "2026-11-21T00:00:00Z");
        state.registry.set_awaiting("pa-main", Some("question".into()));
        crate::daemon::subchats::put_away::put_away(&state, "pa-main", Vec::new(), "2026-11-21T01:00:00Z").unwrap();
        let ctx = Arc::new(RemoteCtx {
            state: state.clone(),
            app_data: dir.path().to_path_buf(),
            router: Router::new(),
            stt: crate::daemon::stt::SttSupervisor::new(dir.path().to_path_buf()),
            send_dedupe: Default::default(),
        });

        let resp = send_message(
            State(ctx),
            AxPath("pa-main".to_string()),
            Json(SendBody { text: "hello".into(), client_msg_id: None }),
        )
        .await;

        assert_eq!(resp.status(), StatusCode::LOCKED);
        let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        assert!(String::from_utf8_lossy(&body).starts_with(crate::daemon::subchats::put_away::REFUSAL_PREFIX));
        let row = state.registry.get("pa-main").unwrap();
        assert_eq!(row.awaiting.as_deref(), Some("question"), "a refused send settles no card and clears no mark");
        assert!(!row.busy);
    }

    /// pc-1930: the id a phone sent a message under comes back on its echo and
    /// from `/delivered`, so a send whose answer was lost can be seen to have arrived.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_phone_sends_id_comes_back_on_the_echo_and_from_delivered() {
        use crate::daemon::rpc::Router;
        use crate::daemon::session::new_session_map;
        use crate::daemon::session_test_support::spawn_fake_session;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::state::DaemonState;
        use crate::types::chat::ChatEvent;
        use crate::types::Settings;

        let _data = crate::daemon::subchats::TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let mut child = spawn_fake_session(&state.sessions, "echo-id-s").await;
        let session = state.sessions.get("echo-id-s").unwrap().clone();
        let mut events = crate::daemon::broadcast::subscribe(&session);
        let ctx = Arc::new(RemoteCtx {
            state: state.clone(),
            app_data: dir.path().to_path_buf(),
            router: Router::new(),
            stt: crate::daemon::stt::SttSupervisor::new(dir.path().to_path_buf()),
            send_dedupe: Default::default(),
        });

        let resp = send_message(
            State(ctx.clone()),
            AxPath("echo-id-s".to_string()),
            Json(SendBody { text: "hello".into(), client_msg_id: Some("m1".into()) }),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);

        let echoed: Vec<Option<String>> = std::iter::from_fn(|| events.try_recv().ok())
            .filter_map(|e| match e {
                ChatEvent::UserMessage { client_msg_id, .. } => Some(client_msg_id),
                _ => None,
            })
            .collect();
        assert_eq!(echoed, vec![Some("m1".to_string())]);

        let body = DeliveredBody { ids: vec!["m1".into(), "never-sent".into()] };
        let resp = delivered_sends(State(ctx), AxPath("echo-id-s".to_string()), Json(body)).await;
        let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        let answer: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(answer, serde_json::json!({ "delivered": ["m1"] }));
        let _ = child.kill().await;
    }

    /// A handler future dropped mid-flight (client socket closed) must not
    /// cancel the send section: its cleanup still runs. The plain-await half
    /// shows what a dropped future does without the detach.
    #[tokio::test]
    async fn run_detached_work_survives_a_dropped_awaiter() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::Notify;

        async fn work(release: Arc<Notify>, cleaned_up: Arc<AtomicBool>) {
            release.notified().await;
            cleaned_up.store(true, Ordering::SeqCst);
        }

        // Without the detach: dropping the awaiter cancels the work.
        let release = Arc::new(Notify::new());
        let cleaned_up = Arc::new(AtomicBool::new(false));
        let awaiter = tokio::spawn({
            let (r, c) = (release.clone(), cleaned_up.clone());
            async move { work(r, c).await }
        });
        tokio::task::yield_now().await;
        awaiter.abort();
        let _ = awaiter.await;
        release.notify_one();
        tokio::task::yield_now().await;
        assert!(!cleaned_up.load(Ordering::SeqCst), "a dropped plain await cancels its work");

        // With it: the work finishes after the awaiter is gone.
        let release = Arc::new(Notify::new());
        let cleaned_up = Arc::new(AtomicBool::new(false));
        let awaiter = tokio::spawn({
            let (r, c) = (release.clone(), cleaned_up.clone());
            async move { run_detached(work(r, c)).await }
        });
        tokio::task::yield_now().await;
        awaiter.abort();
        let _ = awaiter.await;
        release.notify_one();
        for _ in 0..50 {
            if cleaned_up.load(Ordering::SeqCst) {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(cleaned_up.load(Ordering::SeqCst), "detached work must finish after its awaiter is dropped");
    }

    #[tokio::test]
    async fn run_detached_reports_a_panic_as_a_join_error() {
        let r = run_detached(async { panic!("boom") }).await;
        assert!(r.expect_err("panic surfaces").is_panic());
    }
}
