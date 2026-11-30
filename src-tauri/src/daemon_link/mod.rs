//! App-side daemon link: the startup task that connects to the daemon, seeds
//! caches from its snapshot, and routes daemon notifications into Tauri events,
//! plus the reconnect loop. Extracted from `lib.rs` (ai_todo 76); pure move, no
//! behavior change.

mod handlers;

use tauri::Manager;

/// Spawned once at startup. Connect-or-spawn the daemon (via `ensure_daemon`),
/// push settings, subscribe for notifications, seed the instance cache from the
/// daemon snapshot, then pump notifications. On connection loss it respawns +
/// reconnects with capped backoff. The transport is a named pipe on Windows and
/// a Unix socket on macOS/Linux.
pub async fn run_app_subscription(app_handle: tauri::AppHandle) {
    spawn_pending_prompt_poll(app_handle.clone());
    let state = app_handle.state::<crate::state::AppState>();
    {
        // Reconnect loop: on connection loss, respawn the daemon
        // (via ensure_daemon) + reconnect with capped backoff, then
        // re-subscribe + re-seed caches.
        let mut backoff_ms: u64 = 500;
        loop {
            let client = match crate::daemon_client::ensure_daemon().await {
                Ok(c) => c,
                Err(e) => {
                    log::error!("daemon connect failed: {e}; retrying in {backoff_ms}ms");
                    tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(8000);
                    continue;
                }
            };
            backoff_ms = 500;
            let generation = client.generation;
            // Push initial settings BEFORE subscribing so the daemon's cache is
            // populated before any incoming hook traffic.
            let settings_snapshot = state.settings.lock().unwrap().clone();
            if let Err(e) = client.push_settings(&settings_snapshot).await {
                log::error!("push_settings failed: {e}");
            }
            let mut rx = match client.subscribe_global().await {
                Ok(rx) => rx,
                Err(e) => {
                    log::error!("subscribe_global failed: {e}; reconnecting");
                    tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                    continue;
                }
            };
            // Seed the cache from the daemon's current snapshot so
            // already-running sessions render immediately on connect,
            // instead of waiting for the next change event. The frontend's
            // `instances-changed` listener re-reads the cache.
            {
                use tauri::Emitter;
                if let Some(mut instances) = fetch_and_reseed_instances(&client, &state).await {
                    // Same filter as every later frame: a put-away chat is closed to the webview.
                    if let Some(arr) = instances.as_array_mut() {
                        crate::daemon::subchats::put_away::retain_visible_json(arr);
                    }
                    let _ = app_handle.emit("instances-changed", instances);
                }
                // Gaming mode is daemon-persisted and can already be on from
                // before this app process started (or across a daemon
                // restart) - seed the tray's cached flag from the daemon's
                // own state rather than defaulting to false until the next
                // toggle.
                if let Ok(v) = client.get_gaming_mode().await {
                    if let Some(on) = v.get("on").and_then(serde_json::Value::as_bool) {
                        *state.gaming_mode.lock().unwrap() = on;
                        crate::tray::rebuild_menu_and_render(&app_handle);
                    }
                }
            }
            {
                // Writes the slot itself (todo 1006) - keeps the lock.
                let mut slot = state.daemon_client.lock().await;
                *slot = Some(client);
            }
            { use tauri::Emitter; let _ = app_handle.emit("daemon-status-changed", serde_json::json!({"connected": true})); }
            while let Some(frame) = rx.recv().await {
                let method = frame.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let params = frame.get("params").cloned().unwrap_or(serde_json::Value::Null);
                handle_daemon_notification(&app_handle, &method, params).await;
            }
            log::warn!("daemon connection lost (generation {generation}); respawning + reconnecting");
            {
                use tauri::Emitter;
                // Writes the slot itself (todo 1006) - keeps the lock.
                *state.daemon_client.lock().await = None;
                let _ = app_handle.emit("daemon-status-changed", serde_json::json!({"connected": false}));
            }
        }
    }
}

/// Reliable delivery of question prompts. The lossy notifier broadcast can
/// silently drop a `question_request` frame under pipe backpressure, which left
/// AskUserQuestion turns hung with no card. So in addition to (now: instead of)
/// the broadcast, the app polls `list_pending_prompts` over the reliable RPC
/// channel and emits each open prompt's Tauri event exactly once. Spawned once;
/// reads the current daemon client from shared state each tick.
///
/// Adaptive interval, never skipping a poll (this is the must-deliver path):
/// stays at `MIN_POLL_INTERVAL` while a prompt is pending or any known session
/// is busy (cheap - reads the in-memory instance cache, no RPC), since either
/// can produce a prompt on the very next tick. Otherwise it steps up by
/// `BACKOFF_STEP` per consecutive empty poll, capped at `MAX_POLL_INTERVAL`
/// after `BACKOFF_STEPS_TO_MAX` empties in a row. Any poll that comes back
/// non-empty snaps straight back to `MIN_POLL_INTERVAL`.
fn spawn_pending_prompt_poll(app_handle: tauri::AppHandle) {
    use tauri::{Emitter, Manager};
    const MIN_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(500);
    const MAX_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(2000);
    const BACKOFF_STEP: std::time::Duration = std::time::Duration::from_millis(150);
    const BACKOFF_STEPS_TO_MAX: u32 = 10; // 500ms + 10*150ms = 2000ms

    tokio::spawn(async move {
        let state = app_handle.state::<crate::state::AppState>();
        let mut emitted: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
        let mut was_connected = false;
        let mut empty_streak: u32 = 0;
        let mut interval = MIN_POLL_INTERVAL;
        loop {
            tokio::time::sleep(interval).await;
            // Clone the client and drop the lock BEFORE the RPC await: this is the
            // global `daemon_client` mutex every command needs, so holding it across
            // `list_pending_prompts()` lets one wedged daemon response freeze every
            // other daemon-backed feature, the usage scheduler included.
            let client = state.daemon_client.lock().await.clone();
            let connected = client.is_some();
            let prompts = match client {
                Some(c) => c.list_pending_prompts().await.ok(),
                None => None,
            };
            // Reconnected after being offline: forget what we'd "emitted" so any
            // STILL-pending prompt re-surfaces (its card vanished when the app was
            // away). Without this the id stays in `emitted` and never re-shows -
            // the "my question card was gone when I came back" bug.
            if connected && !was_connected {
                emitted.clear();
            }
            was_connected = connected;
            let Some(prompts) = prompts else {
                // Not connected / RPC failed - not a confirmed-empty result,
                // so leave the backoff state alone and retry at the current
                // interval rather than treating this as "nothing pending".
                continue;
            };
            let arr = match prompts.as_array() {
                Some(a) => a.clone(),
                None => continue,
            };
            let mut present: std::collections::HashSet<String> = std::collections::HashSet::new();
            for p in &arr {
                let Some(id) = p.get("id").and_then(|v| v.as_str()) else { continue };
                present.insert(id.to_string());
                if emitted.contains_key(id) {
                    continue;
                }
                let event = p.get("event").and_then(|v| v.as_str()).unwrap_or("");
                if event.is_empty() {
                    continue;
                }
                if let Some(payload) = p.get("payload") {
                    let _ = app_handle.emit(event, payload.clone());
                    let durable = p.get("durable").and_then(|v| v.as_bool()).unwrap_or(false);
                    emitted.insert(id.to_string(), durable);
                }
            }
            // A prompt we'd shown is no longer pending (answered or timed out):
            // tell the UI to remove its card via the RELIABLE poll channel (the
            // lossy broadcast can't be trusted to deliver a removal).
            for (id, durable) in emitted.iter().filter(|(id, _)| !present.contains(*id)) {
                let _ = app_handle.emit("prompt-resolved", serde_json::json!({ "id": id, "durable": durable }));
            }
            emitted.retain(|id, _| present.contains(id));

            let any_busy = state.cached_instances.lock().unwrap().iter().any(|i| i.busy);
            if !arr.is_empty() || any_busy {
                empty_streak = 0;
                interval = MIN_POLL_INTERVAL;
            } else {
                empty_streak = (empty_streak + 1).min(BACKOFF_STEPS_TO_MAX);
                interval = (MIN_POLL_INTERVAL + BACKOFF_STEP * empty_streak).min(MAX_POLL_INTERVAL);
            }
        }
    });
}

/// Best-effort push of a fresh settings snapshot to the daemon's in-memory
/// cache (`daemon::settings_cache`), outside the handshake-time push in
/// `run_app_subscription` above. Without this, daemon-side reads (e.g.
/// `default_account_id` resolution in `daemon::lifecycle::spawn_session`) can
/// see a stale snapshot for the lifetime of an already-connected session,
/// despite `settings_cache`'s doc comment claiming "on every change". Call
/// this from every app-side chokepoint that persists a settings mutation the
/// daemon cares about (`save_settings`, `set_default_account`, character
/// assignment, and every project mutation in `ipc::projects`).
/// No-op (logged) if the daemon isn't connected yet - the next successful
/// handshake will push the latest snapshot anyway.
pub async fn push_settings_to_daemon(state: &crate::state::AppState, settings: &crate::types::Settings) {
    if let Some(client) = state.client().await {
        if let Err(e) = client.push_settings(settings).await {
            log::warn!("push_settings (post-save) failed: {e}");
        }
    }
}

/// Drop the daemon process's own `characters::cache`, which serves every remote
/// client's `list_characters` / `character_asset_url`. Paired with the app-side
/// `characters::cache::invalidate()` in `ipc::invalidate_characters_cache`.
/// No-op (logged) if the daemon isn't connected - its cache is empty anyway then.
pub async fn invalidate_daemon_characters_cache(state: &crate::state::AppState) {
    if let Some(client) = state.client().await {
        if let Err(e) = client.invalidate_characters_cache().await {
            log::warn!("invalidate_characters_cache (daemon) failed: {e}");
        }
    }
}

/// Overwrites `cached_instances` with `instances`. Single place for this assignment.
pub(crate) fn store_cached_instances(state: &crate::state::AppState, instances: Vec<crate::types::Instance>) {
    *state.cached_instances.lock().unwrap() = instances;
}

/// Fetches the current instance list from the daemon, parses it, stores it via
/// `store_cached_instances`, and returns the raw JSON for the caller to emit if
/// needed. Returns `None` if the RPC or parse fails.
pub(crate) async fn fetch_and_reseed_instances(
    client: &crate::daemon_client::PersistentClient,
    state: &crate::state::AppState,
) -> Option<serde_json::Value> {
    let raw = client.list_instances().await.ok()?;
    let parsed = serde_json::from_value::<Vec<crate::types::Instance>>(raw.clone()).ok()?;
    store_cached_instances(state, parsed);
    Some(raw)
}

/// Routes daemon-side notifications into app-side Tauri events + cache updates.
async fn handle_daemon_notification(app: &tauri::AppHandle, method: &str, params: serde_json::Value) {
    use tauri::{Emitter, Manager};
    match method {
        "instances_changed" => handlers::handle_instances_changed(app, params).await,
        // A widget host claimed or released our overlay surface; the tray menu
        // offers "Show overlay" only while nobody else is drawing it.
        "widget_host_changed" => {
            let hosted = params.get("hosted").and_then(serde_json::Value::as_bool).unwrap_or(false);
            let state = app.state::<crate::state::AppState>();
            *state.widget_hosted.lock().unwrap() = hosted;
            crate::tray::rebuild_menu_and_render(app);
        }
        // Gaming mode toggled (desktop-pipe only - never the phone/remote
        // transport). Payload is `GamingModeSummary` JSON - keep the tray's
        // cached flag current and rebuild its check item, then forward for
        // the Settings toggle to re-render from.
        "gaming_mode_changed" => {
            if let Some(on) = params.get("on").and_then(serde_json::Value::as_bool) {
                let state = app.state::<crate::state::AppState>();
                *state.gaming_mode.lock().unwrap() = on;
            }
            crate::tray::rebuild_menu_and_render(app);
            let _ = app.emit("gaming-mode-changed", params);
        }
        // The current mode changed (`daemon::modes`). The webview mutes its own OS
        // notification while `mute_conductor` is on; it reads the payload
        // (`{mode, flags, until, ...}`) from this re-emit.
        "mode_changed" => {
            let _ = app.emit("mode-changed", params);
        }
        // Scheduled messages / scheduled new-chats (`daemon::schedule::notify_changed`).
        // No app-side cache to seed (unlike instances/channels): the schedule view
        // and the missed-fire popup both re-read via `schedule_list` on this event
        // rather than trusting the payload shape, so this is a pure forward.
        "scheduled_items_changed" => {
            let _ = app.emit("scheduled-items-changed", params);
        }
        // A scheduled item just fired successfully. Carries { id, kind,
        // session_id, prompt } directly (unlike the list-shaped changed event),
        // so the app can pop a clickable "scheduled chat started" toast that
        // opens that chat. Pure forward.
        "scheduled_item_fired" => {
            let _ = app.emit("scheduled-item-fired", params);
        }
        // Held messages the PostToolBatch hook injected into a running turn
        // (`hooks_server::nudge`). Pure forward: the payload carries the ids and
        // blocks the UI needs to drop them from its own held set and render them
        // as sent. `sync_held_count` fires `instances_changed` alongside this, so
        // the sidebar count heals either way - this event is what puts the
        // message in the transcript, which nothing else can reconstruct.
        "held_messages_delivered" => {
            let _ = app.emit("held-messages-delivered", params);
        }
        // A draft message was written or edited (`methods::drafts_store`). Pure
        // forward: the Drafts panel and the inline draft cards re-read via
        // `list_message_drafts`. Without this arm the match dropped the event
        // outright, so the panel only ever refreshed on open and on window focus.
        "message_drafts_changed" => {
            let _ = app.emit("message-drafts-changed", params);
        }
        // A machine was paired or unpaired (`MachineHub::sync_links`), from
        // this side or the other one. Settings > Remote access re-reads its
        // Paired machines list and marks the new peer.
        "machines_changed" => {
            let _ = app.emit("machines-changed", params);
        }
        // "Your Todos" FAB list changed (`methods::user_todos::publish_changed`).
        // Pure forward: the panel also refetches on open and on window focus, so
        // this is just the fast live-update nudge (todo 952).
        "user_todos_changed" => {
            let _ = app.emit("user-todos-changed", params);
        }
        // Project dashboard config changed (`methods::project_dashboard`): a
        // card, group or hidden builtin. Pure forward; the dashboard refetches.
        "dashboard_changed" => {
            let _ = app.emit("dashboard-changed", params);
        }
        // Sidebar Hide/Unhide from another client (`methods::hidden_chats`).
        // Payload is the full `{sessions, projects}` lists, so the sidebar just
        // adopts them.
        "hidden_chats_changed" => {
            let _ = app.emit("hidden-chats-changed", params);
        }
        // In-app HTML preview push (daemon::preview via POST /hooks/preview).
        // Pure forward: the docked preview panel re-reads via `list_previews`
        // on open/focus, so this is just the fast live-update nudge. Payload
        // carries { snapshot: PreviewMeta }.
        "preview" => {
            let _ = app.emit("preview", params);
        }
        // A saved control value or page state of a preview (`set_preview_state`),
        // so the pop-out window and the docked panel follow each other. Payload
        // is { id, key, value }.
        "preview_state" => {
            let _ = app.emit("preview-state", params);
        }
        // An Answers-card thread's reply so far, as it streams
        // (`methods::answers`). Payload is { session_id, stream_id, text }; the
        // card shows it until the RPC's own result lands.
        "answers_thread_delta" => {
            let _ = app.emit("answers-thread-delta", params);
        }
        // A stalled-sub or stopped-sub card's "Open it" (`subchats::stall`). Pure
        // forward: the main chat's window opens the sub in place, and only the window
        // showing `display_session_id` acts on it.
        "subchat_open_requested" => {
            let _ = app.emit("subchat-open-requested", params);
        }
        // The set of "Use subchats" chats changed: a flip from another surface, or a
        // respawn successor taking the mode (`subchats::publish_mode_changed`). Pure
        // forward; every window re-reads `list_subchats_on`.
        "subchats_on_changed" => {
            let _ = app.emit("subchats-on-changed", params);
        }
        // "permission_request" and "question_request" are intentionally NOT handled
        // here. Both are delivered via the reliable `list_pending_prompts` poll (see
        // `spawn_pending_prompt_poll`) because the broadcast can silently drop frames
        // under pipe backpressure. Handling them here too would double-emit cards.
        "token_history_updated" => {
            if let Some(h) = params.get("history") {
                let _ = app.emit("token-history-updated", h);
            }
        }
        "skill_usage_changed" => { let _ = app.emit("skill-usage-changed", serde_json::json!({})); }
        // An API-credit account's Console figures or block flag changed
        // (`daemon::api_credit::store`). Pure forward; payload is
        // `{ account_id, status }` and the meter also reads
        // `get_api_credit_status` on open.
        "api_credit_status_changed" => {
            let _ = app.emit("api-credit-status-changed", params);
        }
        // An Endpoint account's provider figures changed (`daemon::provider_usage::store`).
        // Pure forward; payload is `{ account_id, usage }`, figures only. The Accounts
        // page also reads `get_provider_usage` on open.
        "provider_usage_changed" => {
            let _ = app.emit("provider-usage-changed", params);
        }
        // An autopilot pick was recorded or reviewed (`subchats::picks`). Pure
        // forward; payload is `{ session_id, unreviewed }`, the owning main chat
        // and a count, never a pick's text. The dashboard re-reads `picks_state`.
        "autopilot_picks_changed" => {
            let _ = app.emit("autopilot-picks-changed", params);
        }
        // A main chat's run plan changed or moved (`daemon::subchats::run::announce`,
        // pc-1804). Pure forward; payload is `{ session_id, run_id, status }`, ids and a
        // status word, never a step. No front end listens for `run-plan-changed` now.
        "run_plan_changed" => {
            let _ = app.emit("run-plan-changed", params);
        }
        // A sub drew a card in its main chat (`daemon::subchats::card_log`).
        // Pure forward; payload is `{ session_id, card }`. The open chat places the
        // card itself, and a chat opened later reads the stored log.
        "subchat_card" => {
            let _ = app.emit("subchat-card", params);
        }
        // A test run's live progress (`daemon::hooks_server::test_progress`, pc-1684). Pure
        // forward; payload is `{ session_id, runs }` and the dashboard's Test progress card
        // patches itself from it.
        "test_progress" => {
            let _ = app.emit("test-progress", params);
        }
        // System RAM crossed 90% (`daemon::ram_guard`). Pure forward; payload is
        // `{ used_pct, message }` and the window that owns app toasts shows it.
        "ram_warning" => {
            let _ = app.emit("ram-warning", params);
        }
        // Character turn sound: the daemon fires this, always through its notify
        // gate (`daemon::notify_gate`), when a chat finishes a turn (done /
        // plain-text question), surfaces a question card, or a Claude Code hook
        // from an outside session reports one. We
        // map it to the existing notification path so it resolves the session
        // character + slot and respects mute/meeting/per-slot gating.
        "turn_sound" => {
            let session_id = params.get("session_id").and_then(|v| v.as_str()).map(|s| s.to_string());
            let cwd = params.get("cwd").and_then(|v| v.as_str()).map(|s| s.to_string());
            let kind = match params.get("awaiting").and_then(|v| v.as_str()) {
                Some("done") => Some(crate::notifications::NotifKind::WorkFinished),
                Some("question") => Some(crate::notifications::NotifKind::QuestionAsked),
                _ => None,
            };
            if let Some(kind) = kind {
                let name = cwd.as_deref().and_then(crate::notifications::project_name_from_cwd);
                crate::notifications::fire(
                    app,
                    kind,
                    crate::notifications::NotifContext { name, percent: None, ..Default::default() },
                    session_id.as_deref(),
                    cwd.as_deref(),
                );
            }
        }
        // Live-refresh request from the remote/phone usage dials (via the
        // daemon's `request_live_usage_refresh` RPC) - unlike "refresh_requested"
        // above, this must NOT fire a WorkFinished notification popup; it's a
        // silent poll triggered by a user clicking a dial, not a Claude Code
        // hook event. `account_id` (optional) scopes the poll to one account
        // instead of refreshing every configured account.
        "usage_poll_requested" => {
            let app2 = app.clone();
            let account_id = params.get("account_id").and_then(|v| v.as_str()).map(|s| s.to_string());
            tokio::spawn(async move {
                let _ = crate::scheduler::poll_once_scoped(
                    &app2,
                    crate::scheduler::PollTrigger::Manual,
                    account_id.as_deref(),
                )
                .await;
            });
        }
        "refresh_requested" => {
            let app2 = app.clone();
            // The hook's sound arrives separately as `turn_sound`, through the
            // daemon's notify gate (`daemon::notify_gate`).
            tokio::spawn(async move {
                let _ = crate::scheduler::poll_once(&app2, crate::scheduler::PollTrigger::Hook).await;
            });
        }
        // Plays nothing: the question already rang when it was asked, and a
        // withdrawn or dropped card is not news. The card itself is removed
        // through the reliable `prompt-resolved` poll path.
        "question_expired" => {}
        "quit_requested" => {
            app.exit(0);
        }
        "project_created" => handlers::handle_project_created(app, params),
        "project_account_set" => handlers::handle_project_account_set(app, params),
        "project_main_chat_set" => handlers::handle_project_main_chat_set(app, params),
        "project_mcp_servers_set" => handlers::handle_project_mcp_servers_set(app, params),
        "repo_groups_set" => handlers::handle_repo_groups_set(app, params),
        "session_character_assigned" => handlers::handle_session_character_assigned(app, params),
        // Desktop-side character (re)assignment (`set_settings` diffing
        // `session_characters`) and catalogue invalidation
        // (`invalidate_characters_cache`). Pure forward: `sessions-wiring.ts`'s two
        // transport-seam listeners already carry these to the phone; this arm makes
        // the same refresh reach every Tauri window too, including the detached
        // Chats window, which previously kept serving stale icon data URLs until
        // reload (todo 947). The assignment half also still fires `settings-changed`
        // from `persist`, so a Tauri window's main sidebar now runs
        // loadSessionCharacters()+renderSidebar() twice per change - cheap, and
        // accepted rather than suppressed.
        "session_characters_changed" => { let _ = app.emit("session-characters-changed", params); }
        // Also from a character-file pull from a paired machine (`machines::asset_sync`):
        // this process keeps its own copy of the list, which the daemon cannot drop.
        "characters_changed" => {
            crate::characters::cache::invalidate();
            let _ = app.emit("characters-changed", params);
        }
        "jarvis_session_created" => handlers::handle_jarvis_session_created(app, params),
        "push_show_chat_name_set" => handlers::handle_push_show_chat_name_set(app, params),
        "chat_heads_order_set" => handlers::handle_chat_heads_order_set(app, params),
        "skill_scope_project_added" => handlers::handle_skill_scope_project_added(app, params),
        "settings_sync_incoming" => handlers::handle_settings_sync_incoming(app, params),
        other => {
            log::debug!("daemon notif ignored: {other}");
        }
    }
}
