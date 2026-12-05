//! The reopen of a put-away main chat (pc-1806 step 6), as the app asks for it:
//! `reopen_main_chat` (the user starts a chat in the project, or uses the dashboard's
//! "Open main chat"), `put_away_paused` (what "Continue the plan?" draws),
//! `resume_paused` (the answer) and `list_put_away` (the rows the phone's doors search;
//! the desktop reads them from its own cache). The work is in `subchats/put_away/reopen.rs`.
//!
//! For a person at the PC or at a paired phone, never a paired machine (the `P` rows in
//! `remote_transport_table::TRANSPORT_TABLE`). Unattended starters keep a family paused: a
//! plain send to a put-away chat is refused with `PUT_AWAY:` until a reopen.

use super::super::rpc::{parse_params as parse, RpcError, Router};
use crate::daemon::state::DaemonState;
use crate::daemon::subchats::put_away;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Deserialize)]
struct Chat {
    session_id: String,
}

#[derive(Deserialize)]
struct Answer {
    session_id: String,
    /// The paused subs the answer ends ("No, stop these"); empty for "Yes".
    #[serde(default)]
    end: Vec<String>,
}

pub fn register_put_away(router: &mut Router, state: Arc<DaemonState>) {
    {
        let state = state.clone();
        router.register("list_put_away", move |_params, _ctx| {
            let state = state.clone();
            async move { Ok(json!(put_away::family_of(&crate::daemon::machines::all_instances(&state)))) }
        });
    }
    {
        let state = state.clone();
        router.register("reopen_main_chat", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: Chat = parse(params)?;
                let view = put_away::reopen_main(&state, &p.session_id).await.map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "ok": true, "state": view }))
            }
        });
    }
    {
        let state = state.clone();
        router.register("put_away_paused", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: Chat = parse(params)?;
                Ok(put_away::settle(&state, &p.session_id))
            }
        });
    }
    {
        let state = state.clone();
        router.register("resume_paused", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: Answer = parse(params)?;
                let (ended, resuming) =
                    put_away::resume_family(&state, &p.session_id, &p.end).map_err(RpcError::invalid_params)?;
                Ok(json!({ "ok": true, "ended": ended, "resuming": resuming }))
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::rpc::{ConnectionContext, Request};
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::Settings;
    use serde_json::Value;

    async fn call(router: &Router, method: &str, params: Value) -> Value {
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        let req = Request { jsonrpc: "2.0".into(), id: json!(0), method: method.into(), params: Some(params) };
        let resp = router.dispatch(req, ConnectionContext::new(tx)).await;
        assert!(resp.error.is_none(), "{method}: {:?}", resp.error);
        resp.result.unwrap_or(Value::Null)
    }

    /// The phone has no instance cache of its own: it reads the put-away rows from the daemon,
    /// and a reopen takes them out of that read.
    #[tokio::test]
    async fn the_put_away_rows_are_listed_until_a_reopen() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let cwd = std::path::Path::new(".");
        state.registry.upsert_interactive("pl-main", cwd, "proj", "2026-12-05T00:00:00Z");
        state.registry.upsert_interactive("pl-other", cwd, "proj", "2026-12-05T00:00:00Z");
        put_away::put_away(&state, "pl-main", Vec::new(), "2026-12-05T01:00:00Z").unwrap();
        let mut router = Router::new();
        register_put_away(&mut router, state.clone());

        let listed = call(&router, "list_put_away", Value::Null).await;
        let ids: Vec<&str> = listed.as_array().unwrap().iter().filter_map(|r| r["session_id"].as_str()).collect();
        assert_eq!(ids, vec!["pl-main"]);

        call(&router, "reopen_main_chat", json!({ "session_id": "pl-main" })).await;
        assert_eq!(call(&router, "list_put_away", Value::Null).await, json!([]));
    }
}
