//! "Turn into main chat", as a client asks for it: `turn_main_preview` (what the dialog shows),
//! `turn_into_main` (the same folder, `subchats/turn_main.rs`) and `promote_to_project` (a move
//! into another folder, `subchats/promote.rs`).
//!
//! `promote_to_project` is desktop-pipe only, like the reopen RPCs: absent from
//! `remote_transport_table::TRANSPORT_TABLE`, so a phone or a paired machine cannot create a
//! project folder on this PC or end a chat here. The other two are rows there.

use super::super::rpc::{parse_params as parse, Router, RpcError};
use crate::daemon::state::DaemonState;
use crate::daemon::subchats::pending_main;
use crate::daemon::subchats::promote::{self, Outcome, PromoteError};
use crate::daemon::subchats::turn_main;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Deserialize)]
struct Chat {
    session_id: String,
}

#[derive(Deserialize)]
struct TurnMain {
    session_id: String,
    #[serde(default)]
    hand_off: bool,
}

#[derive(Deserialize)]
struct Promote {
    session_id: String,
    /// The folder the project lives in (absolute); created when missing.
    path: String,
    #[serde(default)]
    hand_off: bool,
}

pub fn register_promote(router: &mut Router, state: Arc<DaemonState>) {
    {
        let state = state.clone();
        router.register("turn_main_preview", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: Chat = parse(params)?;
                let preview = turn_main::preview(&state, &p.session_id).map_err(RpcError::invalid_params)?;
                let mut reply = serde_json::to_value(preview).map_err(|e| RpcError::internal(e.to_string()))?;
                // Where a new project's folder goes unless Joe picks another.
                reply["projects_root"] = json!(super::create_project::projects_root(&state));
                // Confirming now switches at once and finishes once the chat is free.
                reply["working"] = json!(match state.registry.get(&p.session_id) {
                    Some(inst) => pending_main::must_wait(&state, &inst).await,
                    None => false,
                });
                Ok(reply)
            }
        });
    }
    {
        let state = state.clone();
        router.register("turn_into_main", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: TurnMain = parse(params)?;
                let pending = turn_main::turn_into_main(&state, &p.session_id, p.hand_off, &crate::accounts::load_registry())
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "ok": true, "pending": pending }))
            }
        });
    }
    {
        let state = state.clone();
        router.register("promote_to_project", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: Promote = parse(params)?;
                let folder = std::path::Path::new(p.path.trim());
                let done = promote::promote_to_project(&state, &p.session_id, folder, p.hand_off)
                    .await
                    .map_err(|e| match e {
                        PromoteError::Refused(text) => RpcError::invalid_params(text),
                        PromoteError::Failed(text) => RpcError::internal(text),
                    })?;
                Ok(match done {
                    Outcome::Done(done) => {
                        let result: Value = serde_json::to_value(done).map_err(|e| RpcError::internal(e.to_string()))?;
                        json!({ "ok": true, "pending": false, "result": result })
                    }
                    Outcome::Waiting { project_path } => json!({ "ok": true, "pending": true, "project_path": project_path }),
                })
            }
        });
    }
}
