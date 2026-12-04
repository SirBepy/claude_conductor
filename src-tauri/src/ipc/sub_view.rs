//! Desktop IPC mirror for the dashboard's sub-view daemon RPCs (most in
//! `daemon/methods/sub_view.rs`), `start_queued_sub` and `drop_queued_sub` for a queued sub's
//! menu included. The phone shares all of them but `compact_now`; which also reach a paired
//! machine is in `daemon/remote_transport_table.rs`. Same thin-wrapper pattern as
//! `ipc/answers.rs`.

use crate::state::AppState;
use serde_json::{json, Value};
use tauri::State;

#[tauri::command]
pub async fn list_session_images(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("list_session_images", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_chat_questions(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("list_chat_questions", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn correct_card_answer(session_id: String, asker_id: String, answers: Value, previous: Value, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    let params = json!({"session_id": session_id, "asker_id": asker_id, "answers": answers, "previous": previous});
    client.call("correct_card_answer", params).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_done_history(session_id: String, limit: Option<usize>, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("list_done_history", json!({"session_id": session_id, "limit": limit})).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_sub_brief(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("get_sub_brief", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_sub_pinned(session_id: String, pinned: bool, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("set_sub_pinned", json!({"session_id": session_id, "pinned": pinned})).await.map_err(|e| e.to_string())
}

/// A queued sub's menu (Start now). The desktop and the phone: a paired machine
/// cannot reach the daemon method.
#[tauri::command]
pub async fn start_queued_sub(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("start_queued_sub", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

/// A queued sub's menu (Drop). Reachable like `start_queued_sub`.
#[tauri::command]
pub async fn drop_queued_sub(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("drop_queued_sub", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

/// The chat menu's "Compact now" for a main chat. Desktop only: the daemon method is
/// absent from the remote transport table.
#[tauri::command]
pub async fn compact_now(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("compact_now", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}
