//! Repo-group RPCs (docs/architecture/project-groups.md): list, create, update and
//! delete a `RepoGroup`. Writes go to the daemon's settings cache for an instant
//! read, then `repo_groups_set` tells the app process to persist the same list
//! (the daemon never writes settings.json itself). Only `list_repo_groups` is on
//! `TRANSPORT_TABLE`: a group's defaults can list a stdio MCP server that runs on
//! this PC, so the writers stay on the desktop pipe.

use crate::daemon::rpc::{Router, RpcError};
use crate::daemon::state::DaemonState;
use crate::settings::repo_groups;
use crate::types::{GroupDefaults, RepoGroupPatch};
use serde_json::{json, Value};
use std::sync::Arc;

fn parse<T: serde::de::DeserializeOwned>(params: Option<Value>) -> Result<T, RpcError> {
    serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|e| RpcError::invalid_params(e.to_string()))
}

/// The registry's accounts, for the API-credit refusal on a group's default account.
fn load_accounts() -> Vec<crate::accounts::model::Account> {
    crate::settings::paths::accounts_file().map(|p| crate::accounts::store::load(&p)).unwrap_or_default()
}

fn publish(state: &DaemonState, groups: &[crate::types::RepoGroup]) {
    state.notifier.publish("repo_groups_set", json!({ "groups": groups }));
}

pub fn register_repo_groups(router: &mut Router, state: Arc<DaemonState>) {
    {
        let state = state.clone();
        router.register("list_repo_groups", move |_params, _ctx| {
            let state = state.clone();
            async move { Ok(json!(state.settings.snapshot().repo_groups)) }
        });
    }
    {
        let state = state.clone();
        router.register("create_repo_group", move |params, _ctx| {
            let state = state.clone();
            async move {
                #[derive(serde::Deserialize)]
                struct P {
                    name: String,
                    repos: Vec<String>,
                    #[serde(default)]
                    home_repo_id: Option<String>,
                    #[serde(default)]
                    defaults: GroupDefaults,
                }
                let p: P = parse(params)?;
                let accounts = load_accounts();
                let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
                let (group, groups) = state
                    .settings
                    .edit_repo_groups(|s| repo_groups::create(s, &p.name, p.repos, p.home_repo_id, p.defaults, &accounts, &now))
                    .map_err(RpcError::invalid_params)?;
                publish(&state, &groups);
                Ok(json!(group))
            }
        });
    }
    {
        let state = state.clone();
        router.register("update_repo_group", move |params, _ctx| {
            let state = state.clone();
            async move {
                #[derive(serde::Deserialize)]
                struct P {
                    id: String,
                    #[serde(default)]
                    patch: RepoGroupPatch,
                }
                let p: P = parse(params)?;
                let accounts = load_accounts();
                let (group, groups) = state
                    .settings
                    .edit_repo_groups(|s| {
                        // Heals an id the daemon's own project list lost since the group was
                        // stored, so a rename is not refused for a repo nobody can see.
                        repo_groups::prune_dangling(s);
                        repo_groups::update(s, &p.id, p.patch, &accounts)
                    })
                    .map_err(RpcError::invalid_params)?;
                publish(&state, &groups);
                Ok(json!(group))
            }
        });
    }
    {
        let state = state.clone();
        router.register("delete_repo_group", move |params, _ctx| {
            let state = state.clone();
            async move {
                #[derive(serde::Deserialize)]
                struct P {
                    id: String,
                }
                let p: P = parse(params)?;
                let ((), groups) = state
                    .settings
                    .edit_repo_groups(|s| {
                        if repo_groups::delete(s, &p.id) {
                            Ok(())
                        } else {
                            Err(format!("group_not_found: {}", p.id))
                        }
                    })
                    .map_err(RpcError::invalid_params)?;
                publish(&state, &groups);
                Ok(json!(true))
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::rpc::{ConnectionContext, Request, Transport};
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::{ProjectConfig, Settings};

    fn state_with(ids: &[&str]) -> Arc<DaemonState> {
        let mut s = Settings::default();
        for id in ids {
            let raw = format!(r#"{{"id":"{id}","path":"C:/x/{id}","name":"{id}","created_at":"2026-11-30T00:00:00Z"}}"#);
            s.projects.push(serde_json::from_str::<ProjectConfig>(&raw).unwrap());
        }
        DaemonState::new(new_session_map(), SettingsCache::new(s))
    }

    async fn call(router: &Router, method: &str, params: Value) -> crate::daemon::rpc::Response {
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        let ctx = ConnectionContext::new(tx);
        router
            .dispatch(Request { jsonrpc: "2.0".into(), id: json!(1), method: method.into(), params: Some(params) }, ctx)
            .await
    }

    fn router(state: &Arc<DaemonState>) -> Router {
        let mut r = Router::new();
        register_repo_groups(&mut r, state.clone());
        r
    }

    #[tokio::test]
    async fn create_list_update_delete_round_trip_and_each_write_tells_the_app_to_persist() {
        let state = state_with(&["app", "api"]);
        let r = router(&state);
        let mut rx = state.notifier.subscribe();

        let made = call(&r, "create_repo_group", json!({"name": "Zirtue", "repos": ["app", "api"]})).await;
        let id = made.result.as_ref().expect("created")["id"].as_str().unwrap().to_string();
        assert_eq!(made.result.as_ref().unwrap()["home_repo_id"], json!("app"));
        let listed = call(&r, "list_repo_groups", json!({})).await.result.unwrap();
        assert_eq!(listed[0]["name"], json!("Zirtue"));

        let renamed = call(&r, "update_repo_group", json!({"id": id, "patch": {"name": "Z"}})).await;
        assert_eq!(renamed.result.unwrap()["name"], json!("Z"));
        let gone = call(&r, "delete_repo_group", json!({"id": id})).await;
        assert_eq!(gone.result, Some(json!(true)));
        assert_eq!(call(&r, "list_repo_groups", json!({})).await.result, Some(json!([])));

        let mut frames = 0;
        while let Ok(frame) = rx.try_recv() {
            if frame["method"] == "repo_groups_set" {
                frames += 1;
            }
        }
        assert_eq!(frames, 3, "create, update and delete each publish the new list");
    }

    #[tokio::test]
    async fn a_repo_in_two_groups_is_refused_over_rpc_and_publishes_nothing() {
        let state = state_with(&["app", "api"]);
        let r = router(&state);
        call(&r, "create_repo_group", json!({"name": "A", "repos": ["app"]})).await;
        let mut rx = state.notifier.subscribe();
        let again = call(&r, "create_repo_group", json!({"name": "B", "repos": ["app", "api"]})).await;
        assert!(again.error.is_some_and(|e| e.message.contains("already in")));
        assert_eq!(state.settings.snapshot().repo_groups.len(), 1);
        assert!(rx.try_recv().is_err(), "a refused write tells nobody");
    }

    #[tokio::test]
    async fn a_rename_is_not_refused_for_a_repo_the_daemon_no_longer_has() {
        let state = state_with(&["app", "api"]);
        let r = router(&state);
        let made = call(&r, "create_repo_group", json!({"name": "Z", "repos": ["app", "api"]})).await;
        let id = made.result.unwrap()["id"].as_str().unwrap().to_string();
        let mut s = state.settings.snapshot();
        s.projects.retain(|p| p.id != "api");
        state.settings.replace(s);
        let renamed = call(&r, "update_repo_group", json!({"id": id, "patch": {"name": "Zirtue"}})).await;
        assert_eq!(renamed.result.as_ref().map(|g| g["name"].clone()), Some(json!("Zirtue")), "{:?}", renamed.error);
        assert_eq!(renamed.result.unwrap()["repos"], json!(["app"]));
    }

    #[tokio::test]
    async fn deleting_a_group_leaves_the_projects_in_place() {
        let state = state_with(&["app", "api"]);
        let r = router(&state);
        let made = call(&r, "create_repo_group", json!({"name": "Z", "repos": ["app", "api"]})).await;
        let id = made.result.unwrap()["id"].as_str().unwrap().to_string();
        call(&r, "delete_repo_group", json!({"id": id})).await;
        assert_eq!(state.settings.snapshot().projects.len(), 2);
        let missing = call(&r, "delete_repo_group", json!({"id": id})).await;
        assert!(missing.error.is_some_and(|e| e.message.contains("group_not_found")));
    }

    // Only the read is reachable by a phone or paired machine: a group's defaults can
    // list a stdio MCP server that runs on this PC.
    #[test]
    fn only_the_list_is_remotely_callable() {
        use crate::daemon::remote_handlers::allowed;
        assert!(allowed("list_repo_groups", &Transport::Phone));
        for m in ["create_repo_group", "update_repo_group", "delete_repo_group"] {
            assert!(!allowed(m, &Transport::Phone), "{m}");
            assert!(!allowed(m, &Transport::PeerMachine("x".into())), "{m}");
            assert!(allowed(m, &Transport::Local), "{m}");
        }
        assert!(!allowed("list_repo_groups", &Transport::PeerMachine("x".into())), "ids are this machine's own");
    }
}
