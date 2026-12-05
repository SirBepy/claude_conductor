//! Per-turn chat execution (daemon-backed).
//!
//! - `start_session`: first turn. Spawns the session in the daemon via RPC,
//!   bridges its events to `chat:<real_id>`, and hands the real id to the
//!   frontend via a synthetic `SessionStarted` on the placeholder channel.
//! - `send_message`: subsequent turns on an existing daemon session.
//! - `cancel_turn`: cancels the in-flight turn via daemon RPC.
//!
//! Mutations to the Registry also emit `instances-changed` (per existing
//! convention, the IPC layer fires it after the registry call).

use super::start_retry::start_session_with_retry;
use crate::daemon::lifecycle::{SPAWN_DEFAULT_EFFORT, SPAWN_DEFAULT_MODEL};
use crate::daemon_client::ClientError;
use crate::state::AppState;
use crate::types::chat::{ChatEvent, ContentBlock};
use chrono::Utc;
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
pub async fn start_session(
    cwd: String,
    prompt: String,
    model: String,
    effort: String,
    placeholder_id: Option<String>,
    account_id: Option<String>,
    auto_accept: Option<bool>,
    subchats_on: Option<bool>,
    machine_id: Option<String>,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<String, String> {
    start_session_daemon(
        cwd, prompt, model, effort, placeholder_id, account_id, auto_accept.unwrap_or(false),
        subchats_on.unwrap_or(false), machine_id, &state, &app,
    )
    .await
}

/// The refusal for a first message aimed at paired machine `target` that
/// mentions a file saved in THIS machine's chat-attachments (the peer's
/// `claude` cannot read it). `None` when there is nothing to refuse, or the
/// machine list is unavailable: the daemon's `send_message` forward runs the
/// same check, so a miss here only costs the empty-chat tidiness.
async fn local_attachment_refusal_for(state: &State<'_, AppState>, target: &str, prompt: &str) -> Option<String> {
    if !prompt.contains("<file:") {
        return None;
    }
    let client = state.client().await?;
    let machines = client.call("list_machines", serde_json::Value::Null).await.ok()?;
    if machines["self"]["machine_id"].as_str() == Some(target) {
        return None;
    }
    let label = machines["peers"]
        .as_array()?
        .iter()
        .find(|p| p["machine_id"].as_str() == Some(target))
        .and_then(|p| p["label"].as_str())
        .unwrap_or(target);
    crate::daemon::machines::forward::local_attachment_refusal(prompt, label)
}

/// Daemon-backed new session: spawn via RPC, bridge events, hand the real id
/// to the frontend via a synthetic SessionStarted on the placeholder channel.
async fn start_session_daemon(
    cwd: String,
    prompt: String,
    model: String,
    effort: String,
    placeholder_id: Option<String>,
    account_id: Option<String>,
    auto_accept: bool,
    subchats_on: bool,
    machine_id: Option<String>,
    state: &State<'_, AppState>,
    app: &AppHandle,
) -> Result<String, String> {
    // Before the spawn, not after: a refused first message would otherwise leave
    // an empty chat behind on the target machine.
    if let Some(target) = machine_id.as_deref().filter(|m| !m.is_empty()) {
        if let Some(msg) = local_attachment_refusal_for(state, target, &prompt).await {
            return Err(msg);
        }
    }
    // account_id: None (unbound project, default untouched) resolves to
    // Settings.default_account_id daemon-side - docs/multi-account/02-chat-routing.md step 5.
    let spawn = || async {
        let client = { state.daemon_client.lock().await.clone() };
        let Some(client) = client else {
            return Err((0, ClientError::Closed));
        };
        let generation = client.generation;
        client
            .start_session(&cwd, &model, &effort, None, account_id.as_deref(), auto_accept, subchats_on, placeholder_id.as_deref(), machine_id.as_deref())
            .await
            .map_err(|e| (generation, e))
    };
    let real_id = start_session_with_retry(state, spawn).await?;

    // Bridge daemon chat_event -> chat:<real_id> BEFORE sending the prompt so
    // no turn events are missed.
    super::daemon_bridge::ensure_attached(app, &real_id).await?;

    // Reseed cached_instances BEFORE the SessionStarted emit below (moved
    // ahead of send_message) so the frontend's session_started handler can
    // call list_instances and immediately see the real session instead of
    // racing this reseed - otherwise the sidebar keeps rendering the frozen
    // "starting..." placeholder (which ignores live status) until some later,
    // unrelated instances-changed broadcast happens to land.
    if let Some(client) = state.client().await {
        crate::daemon_link::fetch_and_reseed_instances(&client, state).await;
    }

    // Hand the real id to the frontend: emit a synthetic SessionStarted on the
    // placeholder channel the frontend is listening on. The frontend swaps its
    // renderer subscription to chat:<real_id>, matching Path C.
    if let Some(ph) = placeholder_id.as_deref() {
        let synthetic = ChatEvent::SessionStarted {
            session_id: real_id.clone(),
            model: model.clone(),
            cwd: cwd.clone(),
            timestamp: Utc::now().timestamp_millis(),
        };
        let _ = app.emit(&format!("chat:{}", ph), &synthetic);
    }

    // Send the first turn's prompt. Events flow over the attached bridge.
    {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        client.send_message(&real_id, &prompt).await.map_err(|e| e.to_string())?;
    }

    Ok(real_id)
}

#[tauri::command]
pub async fn send_message(
    session_id: String,
    cwd: String,
    blocks: Vec<ContentBlock>,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<String, String> {
    let prompt = blocks_to_prompt_text(&blocks);
    let (model, effort, account_id, mirrored, wakes_sub) = {
        let inst = state
            .cached_instances
            .lock()
            .unwrap()
            .iter()
            .find(|i| i.session_id == session_id)
            .cloned();
        match inst {
            // Model/effort fall back to defaults when unset (e.g. a
            // `register_historical_session` entry never had them recorded),
            // but account_id must NOT ride on that same guard - a historical
            // session's account was just explicitly picked in the "Continue
            // this chat" flow and lives on the instance regardless of
            // whether model/effort are empty. Coupling the two silently
            // dropped account_id to None, which then resolved to
            // `Settings.default_account_id` (often unset) instead of the
            // account the user chose.
            Some(i) => {
                let (model, effort) = if !i.model.is_empty() && !i.effort.is_empty() {
                    (i.model.clone(), i.effort.clone())
                } else {
                    (SPAWN_DEFAULT_MODEL.to_string(), SPAWN_DEFAULT_EFFORT.to_string())
                };
                // A finished or frozen sub has no child: the daemon wakes it with a new
                // one, whose broadcast channel this window is not attached to yet.
                let wakes_sub = i.subchat_of.is_some() && (i.subchat_finished || i.frozen);
                (model, effort, i.account_id.clone(), i.machine.is_some(), wakes_sub)
            }
            None => (SPAWN_DEFAULT_MODEL.to_string(), SPAWN_DEFAULT_EFFORT.to_string(), None, false, false),
        }
    };

    let sent = send_message_daemon(&session_id, &cwd, &prompt, &model, &effort, account_id.as_deref(), mirrored, &state, &app).await;
    if wakes_sub && sent.is_ok() {
        // Reseed first: the attach is keyed on the row's channel epoch, which the
        // wake just bumped and the cache has not heard about yet.
        if let Some(client) = state.client().await {
            crate::daemon_link::fetch_and_reseed_instances(&client, &state).await;
        }
        if let Err(e) = super::daemon_bridge::reattach(&app, &session_id).await {
            log::warn!("send_message: re-attach after waking sub {session_id} failed: {e}");
        }
    }
    sent
}

/// Whether a failed first send may be answered by respawning the chat through
/// THIS machine's daemon. Only a local chat can: a mirrored one lives on its
/// host, where its transcript and folder are, so resuming it here can only
/// fail on a missing cwd (or fork a diverging copy); the host revives it
/// itself when it receives the forwarded send.
fn respawn_locally(err: &crate::daemon_client::ClientError, mirrored: bool) -> bool {
    !mirrored && matches!(err, crate::daemon_client::ClientError::Rpc { code: -32004, .. })
}

/// Daemon-backed turn on an existing session. If the daemon no longer holds the
/// session, respawn with resume_id and retry once.
async fn send_message_daemon(
    session_id: &str,
    cwd: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    account_id: Option<&str>,
    mirrored: bool,
    state: &State<'_, AppState>,
    app: &AppHandle,
) -> Result<String, String> {
    super::daemon_bridge::ensure_attached(app, session_id).await.ok();

    // A model/effort pick made while the chat was idle is applied here, on the
    // message that follows it. A question-card answer is such a message: a
    // question never parks a oneshot in `DaemonState::pending`, so its answer
    // always travels as this send, never in-band. Its own try: a mirrored chat
    // is refreshed by its host's send, and a failure must not cost the send itself.
    if !mirrored {
        let refreshed = match state.client().await {
            Some(client) => client.refresh_stale_launch(session_id).await.unwrap_or(false),
            None => false,
        };
        if refreshed {
            if let Err(e) = super::daemon_bridge::reattach(app, session_id).await {
                log::warn!("send_message: re-attach after a model/effort respawn failed for {session_id}: {e}");
            }
        }
    }

    // First attempt.
    let first = {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        client.send_message(session_id, prompt).await
    };

    match first {
        Ok(()) => Ok(session_id.to_string()),
        Err(e) if respawn_locally(&e, mirrored) => {
            // Session not live in the daemon: respawn with resume_id, re-attach, retry.
            // Pass the session's ORIGINAL account_id (not the current default) so a
            // resume never silently rebinds to a different account.
            {
                let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
                client
                    // auto_accept: false - this session_id already exists, so
                    // register_new_session's "only write when true" semantics
                    // leave its already-persisted chat_config flag untouched.
                    // machine_id: None - a resume always respawns locally, the
                    // existing session's owner never changes mid-lifecycle.
                    .start_session(cwd, model, effort, Some(session_id), account_id, false, false, None, None)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            // Force re-attach: the respawned session has a NEW daemon broadcast
            // channel, so the prior subscription is dead. ensure_attached alone
            // would no-op (id still in attached_sessions).
            super::daemon_bridge::reattach(app, session_id).await?;
            {
                let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
                client.send_message(session_id, prompt).await.map_err(|e| e.to_string())?;
                // Reseed cache so the pane-clear check sees the revived session
                // (same race as start_session_daemon; see comment there).
                crate::daemon_link::fetch_and_reseed_instances(&client, state).await;
            }
            Ok(session_id.to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn set_session_effort(
    session_id: String,
    effort: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let valid = ["low", "medium", "high", "xhigh", "max"];
    if !valid.contains(&effort.as_str()) {
        return Err(format!("invalid effort: {effort}"));
    }
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.set_session_effort(&session_id, &effort).await.map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn set_session_model(
    session_id: String,
    model: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    // Account-aware validation: an Endpoint account serves its own model ids
    // (k3.1-pro), which the Claude-only family check would refuse (pc-1836).
    // The registry is read after the lock is released: it is a file read.
    let account_id = state
        .cached_instances
        .lock()
        .unwrap()
        .iter()
        .find(|i| i.session_id == session_id)
        .and_then(|i| i.account_id.clone())
        .filter(|a| !a.is_empty());
    let account = account_id.and_then(|id| crate::accounts::load_registry().into_iter().find(|a| a.id == id));
    let valid = match &account {
        Some(a) => crate::daemon::lifecycle::is_valid_model_for(&model, a),
        None => crate::daemon::lifecycle::is_valid_model(&model),
    };
    if !valid {
        return Err(format!("invalid model: {model}"));
    }
    let restarted = {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        client.set_session_model(&session_id, &model).await.map_err(|e| e.to_string())?
    };
    // The daemon respawned the live process on a NEW broadcast channel - force a
    // fresh attach so this window keeps streaming, exactly like the -32004
    // respawn-and-retry path below does after its own daemon-side respawn.
    if restarted {
        super::daemon_bridge::reattach(&app, &session_id).await?;
    }
    Ok(())
}

/// Persist a chat's auto-accept-permissions toggle. Forwarded to the daemon so
/// it stays the sole writer of chat-config.json (the read side is the local
/// `list_auto_accept` command in misc.rs, which reads the same shared file).
#[tauri::command]
pub async fn set_auto_accept(
    session_id: String,
    value: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.set_auto_accept(&session_id, value).await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Persist a chat's "Use subchats" toggle. Forwarded to the daemon, which owns
/// the API-credit refusal and the effort raise to high; a refusal comes
/// back as the `Err` text.
#[tauri::command]
pub async fn set_subchats_on(
    session_id: String,
    value: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.set_subchats_on(&session_id, value).await.map_err(|e| e.to_string())?;
    Ok(())
}

/// "Move to sidebar" on a sub read in place. Forwarded to the daemon, which owns
/// the registry row and the stored brief it clears.
#[tauri::command]
pub async fn move_sub_to_sidebar(session_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.move_sub_to_sidebar(&session_id).await.map_err(|e| e.to_string())
}

/// "Move into main chat": the reverse of the above. The daemon sets the parent link
/// and the stored brief, and refuses what cannot be a sub. Its reply goes to the
/// page unchanged, so a phone and the desktop read the same shape.
#[tauri::command]
pub async fn move_chat_into_main(session_id: String, main_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.move_chat_into_main(&session_id, &main_id).await.map_err(|e| e.to_string())
}

/// The main chat this chat was last a sub of, for the picker's default.
#[tauri::command]
pub async fn former_main_chat(session_id: String, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.former_main_chat(&session_id).await.map_err(|e| e.to_string())
}

/// Answers whether an interrupt went out: with `only_if_stalled` the daemon
/// leaves a turn that is still working alone.
#[tauri::command]
pub async fn cancel_turn(
    session_id: String,
    only_if_stalled: Option<bool>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.cancel_turn(&session_id, only_if_stalled.unwrap_or(false)).await.map_err(|e| e.to_string())
}

/// Convert ContentBlocks to the single string `claude -p` accepts as its
/// positional prompt arg. Path C does NOT use stream-json input format
/// (interactive doesn't support it), so we flatten to plain text.
/// Image attachments are surfaced as `<file:path>` mentions in Phase 6;
/// this helper just renders Image blocks as a placeholder if they ever
/// arrive without going through the disk-path conversion in the composer.
pub(crate) fn blocks_to_prompt_text(blocks: &[ContentBlock]) -> String {
    let mut out = String::new();
    for b in blocks {
        match b {
            ContentBlock::Text { text } => out.push_str(text),
            ContentBlock::Image { .. } => {
                out.push_str("<image not yet persisted to disk>");
            }
        }
        out.push('\n');
    }
    out.trim_end().to_string()
}

/// Register a historical (ended) session as an Interactive entry in the
/// registry so the Sessions view can find and display it. Called by the
/// History view "Continue this chat" flow before navigating back to Sessions.
#[tauri::command]
pub async fn register_historical_session(
    session_id: String,
    cwd: String,
    account_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    super::attachments::validate_session_id(&session_id)?;
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.register_historical(&session_id, &cwd, &account_id).await.map_err(|e| e.to_string())?;
    // Sync the instance cache immediately so the Sessions view's list_instances
    // call sees the new entry before the async instances_changed notification
    // arrives via daemon_link (avoids a race that caused the resume to silently
    // no-op when the cache was still stale on mount).
    crate::daemon_link::fetch_and_reseed_instances(&client, &state).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_local_chat_is_respawned_on_a_not_found_send() {
        use crate::daemon_client::ClientError;
        let not_found = ClientError::Rpc { code: -32004, message: "session id x not found".into() };
        assert!(respawn_locally(&not_found, false));
        assert!(!respawn_locally(&not_found, true), "a mirrored chat must never be resumed on this machine");
        let other = ClientError::Rpc { code: -32602, message: "bad".into() };
        assert!(!respawn_locally(&other, false));
    }

    #[test]
    fn blocks_to_prompt_text_text_only() {
        let blocks = vec![ContentBlock::Text { text: "hi".into() }];
        assert_eq!(blocks_to_prompt_text(&blocks), "hi");
    }
}
