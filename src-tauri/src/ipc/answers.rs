//! Desktop IPC mirror for the chat dashboard's Answers card RPCs
//! (`daemon/methods/answers.rs`), same thin-wrapper pattern as `ipc/step_comments.rs`,
//! plus the chat heads' viewed-mark commands (`chat_seen_mark`, `chat_seen_list`).

use crate::state::AppState;
use serde_json::{json, Value};
use tauri::State;

#[tauri::command]
pub async fn answers_state(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("answers_state", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn answers_mark(
    session_id: String,
    keys: Vec<String>,
    read: bool,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call("answers_mark", json!({"session_id": session_id, "keys": keys, "read": read}))
        .await
        .map_err(|e| e.to_string())
}

/// The Feed's dismiss and undo (`daemon/methods/answers.rs` `feed_mark`); answers with the chat's marks.
#[tauri::command]
pub async fn feed_mark(
    session_id: String,
    keys: Vec<String>,
    state: String,
    app_state: State<'_, AppState>,
) -> Result<Value, String> {
    let client = app_state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call("feed_mark", json!({"session_id": session_id, "keys": keys, "state": state}))
        .await
        .map_err(|e| e.to_string())
}

/// The Context fold of one Feed row (`feed_context`): the message that started its turn and the ones before.
#[tauri::command]
pub async fn feed_context(
    session_id: String,
    key: String,
    before: Option<usize>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call("feed_context", json!({"session_id": session_id, "key": key, "before": before.unwrap_or(0), "limit": limit.unwrap_or(2)}))
        .await
        .map_err(|e| e.to_string())
}

/// The Feed's "Recap & dismiss" (`daemon/methods/feed_recap.rs`): one model call over the rows
/// about to be dismissed. Dismisses nothing itself.
#[tauri::command]
pub async fn feed_recap(session_id: String, rows: Value, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("feed_recap", json!({"session_id": session_id, "rows": rows})).await.map_err(|e| e.to_string())
}

/// Stores a recap's cards and dismisses what they replaced, or takes both back (`undo`).
#[tauri::command]
pub async fn feed_recap_keep(session_id: String, cards: Value, keys: Vec<String>, undo: bool, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call("feed_recap_keep", json!({"session_id": session_id, "cards": cards, "keys": keys, "undo": undo}))
        .await
        .map_err(|e| e.to_string())
}

/// The chat heads' viewed mark (`daemon/methods/chat_seen.rs`): Joe has this chat on screen now.
/// Lives here because it is the same "what has Joe read" state the Answers card keeps.
#[tauri::command]
pub async fn chat_seen_mark(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("chat_seen_mark", json!({"session_id": session_id})).await.map_err(|e| e.to_string())
}

/// The viewed marks of `session_ids` (a chat never viewed is absent), for the chat heads.
#[tauri::command]
pub async fn chat_seen_list(session_ids: Vec<String>, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call("chat_seen_list", json!({"session_ids": session_ids})).await.map_err(|e| e.to_string())
}

/// Blocks for one cheap model call that writes the short question for an answer
/// whose `send_message` carried none (the daemon stores it once per answer).
#[tauri::command]
pub async fn answers_rewrite_question(
    session_id: String,
    key: String,
    joe: String,
    answer: String,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call("answers_rewrite_question", json!({"session_id": session_id, "key": key, "joe": joe, "answer": answer}))
        .await
        .map_err(|e| e.to_string())
}

/// Starts the thread's warm process while Joe types; returns at once.
#[tauri::command]
pub async fn answers_thread_prewarm(
    session_id: String,
    key: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call("answers_thread_prewarm", json!({"session_id": session_id, "key": key}))
        .await
        .map_err(|e| e.to_string())
}

/// Blocks for the Ask sidecar's whole run (seconds, not milliseconds); the
/// reply streams meanwhile as `answers-thread-delta` events for `stream_id`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn answers_thread_send(
    session_id: String,
    key: Option<String>,
    question: String,
    cwd: Option<String>,
    about_question: Option<String>,
    about_answer: Option<String>,
    stream_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .call(
            "answers_thread_send",
            json!({
                "session_id": session_id,
                "key": key,
                "question": question,
                "cwd": cwd,
                "about_question": about_question.unwrap_or_default(),
                "about_answer": about_answer.unwrap_or_default(),
                "stream_id": stream_id,
            }),
        )
        .await
        .map_err(|e| e.to_string())
}
