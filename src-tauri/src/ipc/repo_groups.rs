//! Tauri commands for repo groups. Each one forwards to the daemon method of the
//! same name (`daemon::methods::registry::repo_groups`), which owns the cache the
//! next read answers from; the app process persists the list when the daemon's
//! `repo_groups_set` notification arrives.

use crate::state::AppState;
use serde_json::{json, Value};
use tauri::State;

async fn forward(state: &State<'_, AppState>, method: &str, params: Value) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.call(method, params).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_repo_groups(state: State<'_, AppState>) -> Result<Value, String> {
    forward(&state, "list_repo_groups", json!({})).await
}

#[tauri::command]
pub async fn create_repo_group(
    name: String,
    repos: Vec<String>,
    home_repo_id: Option<String>,
    defaults: Option<Value>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let mut params = json!({ "name": name, "repos": repos, "home_repo_id": home_repo_id });
    if let Some(d) = defaults {
        params["defaults"] = d;
    }
    forward(&state, "create_repo_group", params).await
}

#[tauri::command]
pub async fn update_repo_group(id: String, patch: Value, state: State<'_, AppState>) -> Result<Value, String> {
    forward(&state, "update_repo_group", json!({ "id": id, "patch": patch })).await
}

#[tauri::command]
pub async fn delete_repo_group(id: String, state: State<'_, AppState>) -> Result<Value, String> {
    forward(&state, "delete_repo_group", json!({ "id": id })).await
}
