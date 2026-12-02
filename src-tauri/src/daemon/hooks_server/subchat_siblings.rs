//! `/subchats/siblings`: the sub-only `siblings` MCP tool. The route only hands
//! the call to `daemon::subchats::siblings`; every refusal is an `ok:false`
//! naming the fix. `ask` and `which_chat` hold the request open until the other
//! side answers or the daemon's own timeout, well inside the MCP relay's.

use super::rejected_sends;
use super::validated_json::ValidatedJson;
use super::HookCtx;
use axum::{extract::State as AxState, http::StatusCode, response::IntoResponse, Json};
use serde_json::Value;
use std::sync::Arc;

pub(super) async fn on_siblings(
    AxState(ctx): AxState<Arc<HookCtx>>,
    ValidatedJson(body): ValidatedJson<Value>,
) -> impl IntoResponse {
    let Some(session_id) = body["session_id"].as_str().map(str::to_string) else {
        return rejected_sends::reply("/subchats/siblings", "", "session_id is missing");
    };
    // The call arriving at all proves the MCP transport is up this turn.
    super::mark_mcp_tool_used(&ctx, &session_id);
    let out = crate::daemon::subchats::siblings::run(&ctx.state, &session_id, &body).await;
    (StatusCode::OK, Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::types::Settings;
    use serde_json::json;

    fn ctx() -> Arc<HookCtx> {
        Arc::new(HookCtx { state: DaemonState::new(new_session_map(), SettingsCache::new(Settings::default())) })
    }

    async fn call(ctx: &Arc<HookCtx>, body: Value) -> Value {
        let resp = on_siblings(AxState(ctx.clone()), ValidatedJson(body)).await.into_response();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn the_route_lists_a_subs_siblings_and_refuses_everyone_else() {
        let _d = crate::daemon::subchats::TempDataDir::new();
        let c = ctx();
        assert_eq!(call(&c, json!({"action": "list"})).await["ok"], json!(false), "no session id");
        for id in ["sr-main", "sr-a", "sr-b"] {
            c.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-12-02T00:00:00Z");
        }
        c.state.registry.set_subchat_of("sr-a", Some("sr-main".into()));
        c.state.registry.set_subchat_of("sr-b", Some("sr-main".into()));
        let main = call(&c, json!({"session_id": "sr-main", "action": "list"})).await;
        assert_eq!(main["ok"], json!(false), "the main chat has the subchat tool, not this one");
        let v = call(&c, json!({"session_id": "sr-a", "action": "list", "sub": null, "text": null})).await;
        assert_eq!(v["ok"], json!(true), "{v}");
        assert_eq!(v["subs"].as_array().unwrap().len(), 1);
        let odd = call(&c, json!({"session_id": "sr-a", "action": "shout"})).await;
        assert!(odd["error"].as_str().unwrap().contains("which_chat"), "{odd}");
    }
}
