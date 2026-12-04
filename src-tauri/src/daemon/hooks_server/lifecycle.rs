//! Lifecycle endpoints: `/hooks/session-start` + `/hooks/session-end`. These
//! populate / close registry entries and own the background enrichment that
//! resolves pid and session name.

use super::HookCtx;
use crate::sessions::kinds::InstanceKind;
use crate::sessions::registry::RegisterInput;
use axum::{extract::State as AxState, http::StatusCode, response::IntoResponse, Json};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Deserialize, Debug, Default)]
pub(super) struct SessionStartPayload {
    pub session_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub transcript_path: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub source: Option<String>,
    /// Present exactly when the hook fired inside a subagent (its compaction),
    /// which posts the parent chat's `session_id`.
    #[serde(default)]
    pub agent_id: Option<String>,
}

#[derive(Deserialize, Debug, Default)]
pub(super) struct SessionEndPayload {
    pub session_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Deserialize, Debug, Default)]
pub(super) struct CloseConfirmPayload {
    pub session_id: String,
}

/// What a sub is told when it calls `close_session`.
const SUB_CLOSE_REFUSAL: &str = "close_session does not apply to a sub: you do not close, you finish. Call finish_subchat when the job is done; the chat is then stopped and kept for follow-ups.";

/// `/sessions/close-confirm`: the `cc_conductor` `close_session` MCP tool
/// POSTs here to confirm the chat really is being torn down. Sets
/// the registry's one-shot `close_requested` flag; the session's stdout pump
/// consumes it at turn end to mark_ended + kill the process tree. This is the
/// deterministic replacement for parsing a `<cc-close:done>` text marker: a
/// tool call either lands or doesn't, with no prose to mangle.
pub(super) async fn on_close_confirm(
    AxState(ctx): AxState<Arc<HookCtx>>,
    Json(payload): Json<CloseConfirmPayload>,
) -> impl IntoResponse {
    log::info!(
        "hook /sessions/close-confirm: session={}",
        payload.session_id,
    );
    // todo 824 remaining 1: reachable only via the MCP `close_session` tool.
    super::mark_mcp_tool_used(&ctx, &payload.session_id);
    // Every chat is told by the global rules to end itself with `close_session`
    // when its job is done, so a sub reaches here by habit; only `finish_subchat`
    // ends one, and it keeps the row.
    if ctx.state.registry.get(&payload.session_id).is_some_and(|i| crate::daemon::subchats::is_sub(&i)) {
        return (StatusCode::OK, Json(json!({"ok": false, "error": SUB_CLOSE_REFUSAL})));
    }
    // The confirmation is what arms teardown. A chat with running subs is not
    // closed on the model's word: Joe is asked on a card, and the model is told
    // so, so it does not announce a close that has not happened.
    // A project's main chat is put away instead of closed (pc-1806): the same
    // "not closing, end your turn" answer, with a note that says why.
    match crate::daemon::subchats::closing::close_outcome(&ctx.state, &payload.session_id) {
        crate::daemon::subchats::closing::CloseOutcome::Proceed => {}
        crate::daemon::subchats::closing::CloseOutcome::Held => {
            return (StatusCode::OK, Json(json!({"ok": false, "error": crate::daemon::subchats::closing::HELD_NOTE})));
        }
        crate::daemon::subchats::closing::CloseOutcome::PutAway => {
            return (StatusCode::OK, Json(json!({"ok": false, "error": crate::daemon::subchats::put_away::NOTE})));
        }
    }
    ctx.state.registry.set_close_requested(&payload.session_id);
    (StatusCode::OK, Json(json!({"ok": true})))
}

pub(super) async fn on_session_start(
    AxState(ctx): AxState<Arc<HookCtx>>,
    Json(payload): Json<SessionStartPayload>,
) -> impl IntoResponse {
    log::info!(
        "hook /hooks/session-start: session={} cwd={} pid={:?} source={:?}",
        payload.session_id,
        payload.cwd.as_deref().unwrap_or("-"),
        payload.pid,
        payload.source,
    );

    let Some(cwd) = payload.cwd.clone() else {
        return (StatusCode::BAD_REQUEST, Json(json!({"error": "missing cwd"})));
    };
    let cwd_path = std::path::PathBuf::from(&cwd);

    // Ask sidecars are daemon-internal `claude -p` runs, not
    // chats. The global hook fires for them too, and registering one put a
    // ghost External row in the sidebar that died the instant the sidecar
    // exited, plus the app-data dir itself in the project list.
    if crate::sessions::internal::is_internal_sidecar_cwd(&cwd_path) {
        log::info!(
            "hook /hooks/session-start: ignoring internal sidecar session={}",
            payload.session_id,
        );
        return (StatusCode::NO_CONTENT, Json(json!({})));
    }

    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    // A session reaching the hook server was started outside this daemon, unless the
    // daemon holds its child: a chat whose row was lost (an ended row is not in the
    // snapshot) and then respawned would otherwise come back as a terminal session.
    let hosted = ctx.state.sessions.get(&payload.session_id).is_some();
    let (kind, is_remote) = (if hosted { InstanceKind::Interactive } else { InstanceKind::External }, false);

    let transcript_path_buf = payload.transcript_path.clone().map(std::path::PathBuf::from);
    // Read before `register`, which creates a new id's row.
    let known = ctx.state.registry.get(&payload.session_id).is_some();

    // Mutate daemon cache first so the cache contains the new project_id.
    let (project_id, created_new) = ctx.state.settings.upsert_project_for_cwd(&cwd_path, &now);

    // Take fresh snapshot AFTER the cache mutation; the shim mutex below will
    // already contain the new project so Registry's internal upsert finds it.
    let snapshot = ctx.state.settings.snapshot();
    let shim_mutex = std::sync::Mutex::new(snapshot);

    let input = RegisterInput {
        session_id: payload.session_id.clone(),
        cwd: cwd_path.clone(),
        pid: payload.pid.unwrap_or(0),
        kind,
        is_remote,
        transcript_path: transcript_path_buf.clone(),
        started_at: now.clone(),
    };
    let (_registered_project_id, _registered_created_new) =
        ctx.state.registry.register(input, &shim_mutex, &now);

    if created_new {
        ctx.state.notifier.publish(
            "project_created",
            json!({"project_id": project_id, "cwd": cwd, "now": now}),
        );
    }

    // Background enrichment: pid via session_files, name from transcript.
    // Not for a compaction of a row this daemon already has: its pid and name
    // were set at start, and the first prompt of an append-only transcript
    // would overwrite a title the chat got since.
    if !wants_enrichment(known, payload.source.as_deref()) {
        crate::daemon::machines::publish_instances_changed(&ctx.state);
        return session_start_reply(&ctx, &payload).await;
    }
    let state = ctx.state.clone();
    let sid = payload.session_id.clone();
    let payload_pid = payload.pid;
    let transcript_path_opt = transcript_path_buf;
    tokio::spawn(async move {
        let mut changed = false;
        if payload_pid.is_none() || payload_pid == Some(0) {
            if let Some(meta) = crate::hooks::session_files::resolve_session_meta(&sid).await {
                if state.registry.set_pid(&sid, meta.pid) { changed = true; }
            }
        }
        if let Some(path) = transcript_path_opt {
            if let Some(name) = poll_first_user_prompt(&path).await {
                // A sub's first prompt is its brief, and its name was given at spawn.
                if !crate::daemon::subchats::name_is_fixed(&state.registry, &sid) && state.registry.set_name(&sid, name) {
                    changed = true;
                }
            }
        }
        if changed {
            crate::daemon::machines::publish_instances_changed(&state);
        }
    });

    crate::daemon::machines::publish_instances_changed(&ctx.state);
    session_start_reply(&ctx, &payload).await
}

/// A known row's compaction needs no pid or name lookup; every other start does.
fn wants_enrichment(known: bool, source: Option<&str>) -> bool {
    !(known && source == Some("compact"))
}

/// 204 as always, except after a compaction of a main chat or a sub: the hook's
/// stdout is this body (`hooks/installer.rs` prints it), and `additionalContext`
/// puts that chat's state back into it. A subagent gets nothing: handed its
/// parent's brief it would take the parent's job as its own.
async fn session_start_reply(ctx: &Arc<HookCtx>, payload: &SessionStartPayload) -> (StatusCode, Json<serde_json::Value>) {
    if payload.agent_id.is_some() {
        return (StatusCode::NO_CONTENT, Json(json!({})));
    }
    match crate::daemon::subchats::compaction::session_start_answer(&ctx.state, &payload.session_id, payload.source.as_deref()).await {
        Some(body) => (StatusCode::OK, Json(body)),
        None => (StatusCode::NO_CONTENT, Json(json!({}))),
    }
}

/// Whether a `/hooks/session-end` should actually end the registry entry.
///
/// Interactive (Path C) sessions are daemon-owned: each user turn spawns a
/// short-lived `claude -p` process that fires SessionEnd when the turn
/// completes, so a hook SessionEnd is NOT a signal that the chat is over.
/// Their lifecycle is the chat IPC layer's (close-chat / app-quit), exactly
/// as the detector exempts Interactive from pid-based ending
/// (`sessions/detector.rs`). All other kinds (External / Automated) close on
/// SessionEnd as usual. Unknown sessions (`None`) fall through to a harmless
/// no-op `mark_ended`.
fn hook_session_end_should_close(kind: Option<InstanceKind>) -> bool {
    kind != Some(InstanceKind::Interactive)
}

pub(super) async fn on_session_end(
    AxState(ctx): AxState<Arc<HookCtx>>,
    Json(payload): Json<SessionEndPayload>,
) -> impl IntoResponse {
    log::info!(
        "hook /hooks/session-end: session={} reason={}",
        payload.session_id,
        payload.reason.as_deref().unwrap_or("-"),
    );
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    let kind = ctx.state.registry.get(&payload.session_id).map(|i| i.kind);
    if !hook_session_end_should_close(kind) {
        log::debug!(
            "ignoring SessionEnd for daemon-owned Interactive session {}",
            payload.session_id
        );
        return StatusCode::NO_CONTENT;
    }
    if ctx.state.registry.mark_ended(&payload.session_id, crate::types::EndReason::HookSessionEnd, &now) {
        crate::daemon::machines::publish_instances_changed(&ctx.state);
    }
    StatusCode::NO_CONTENT
}

async fn poll_first_user_prompt(path: &std::path::Path) -> Option<String> {
    let path = path.to_path_buf();
    for _ in 0..30 {
        let p = path.clone();
        let found = tokio::task::spawn_blocking(move || crate::tokens::first_user_prompt(&p, 60))
            .await.ok().flatten();
        if let Some(name) = found { return Some(name); }
        tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_end_hook_never_closes_interactive() {
        // Regression: per-turn `claude -p` fires SessionEnd on turn completion;
        // it must not close the daemon-owned Interactive session.
        assert!(!hook_session_end_should_close(Some(InstanceKind::Interactive)));
    }

    async fn close_confirm(ctx: &Arc<HookCtx>, session: &str) -> serde_json::Value {
        let payload = CloseConfirmPayload { session_id: session.to_string() };
        let resp = on_close_confirm(AxState(ctx.clone()), Json(payload)).await.into_response();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn close_ctx() -> Arc<HookCtx> {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        Arc::new(HookCtx {
            state: crate::daemon::state::DaemonState::new(
                new_session_map(),
                SettingsCache::new(crate::types::Settings::default()),
            ),
        })
    }

    #[tokio::test]
    async fn close_session_from_a_sub_is_refused_naming_finish_subchat_and_arms_nothing() {
        let ctx = close_ctx();
        for id in ["close-main", "close-sub"] {
            ctx.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        }
        ctx.state.registry.set_subchat_of("close-sub", Some("close-main".into()));
        let v = close_confirm(&ctx, "close-sub").await;
        assert_eq!(v["ok"], serde_json::json!(false));
        assert!(v["error"].as_str().unwrap().contains("finish_subchat"), "{v}");
        assert!(!ctx.state.registry.take_close_requested("close-sub"), "no teardown is armed for a sub");
        assert!(!ctx.state.registry.get("close-sub").unwrap().closing);
    }

    /// The gate-chat skill ends its prompt in `/close`, so a gate sub reaches this
    /// call by following its first message to the letter. The refusal has to name
    /// the way out, and the gate's own prompt says the same, so the two agree.
    #[tokio::test]
    async fn the_close_a_gate_prompt_ends_in_is_refused_naming_finish_subchat() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let ctx = close_ctx();
        for id in ["gclose-main", "gclose-gate"] {
            ctx.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        }
        ctx.state.registry.set_subchat_of("gclose-gate", Some("gclose-main".into()));
        let brief = crate::daemon::subchats::brief_for_test_gate("gclose-main");
        crate::sessions::chat_config::set_subchat("gclose-gate", Some(brief));
        assert!(crate::daemon::subchats::is_gate("gclose-gate"));
        let v = close_confirm(&ctx, "gclose-gate").await;
        assert_eq!(v["ok"], serde_json::json!(false));
        assert!(v["error"].as_str().unwrap().contains("finish_subchat"), "{v}");
        assert!(!ctx.state.registry.take_close_requested("gclose-gate"), "no teardown is armed for a gate");
        assert!(crate::daemon::claude_config::SUBCHAT_GATE_PROMPT.contains("finish_subchat"));
    }

    /// The `stage` key is gone from the payload; a body that still carries it
    /// (a daemon call from an older MCP process) must decode, and the call arms
    /// teardown like any other rather than marking the row Closing.
    #[tokio::test]
    async fn a_close_confirm_body_that_still_carries_stage_decodes_and_arms_teardown() {
        let payload: CloseConfirmPayload = serde_json::from_str(r#"{"session_id":"stage-old","stage":"started"}"#).unwrap();
        let ctx = close_ctx();
        ctx.state.registry.upsert_interactive("stage-old", std::path::Path::new("."), "proj", "2026-11-12T00:00:00Z");
        let resp = on_close_confirm(AxState(ctx.clone()), Json(payload)).await.into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(ctx.state.registry.take_close_requested("stage-old"));
        assert!(!ctx.state.registry.get("stage-old").unwrap().closing);
    }

    #[tokio::test]
    async fn close_session_from_an_ordinary_chat_and_from_a_main_chat_still_works() {
        let ctx = close_ctx();
        for id in ["close-plain", "close-main2", "close-sub2"] {
            ctx.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        }
        ctx.state.registry.set_subchat_of("close-sub2", Some("close-main2".into()));
        // A finished sub never holds its main chat's close.
        ctx.state.registry.set_subchat_finished("close-sub2", true);
        assert_eq!(close_confirm(&ctx, "close-plain").await["ok"], serde_json::json!(true));
        assert!(ctx.state.registry.take_close_requested("close-plain"));
        // The parent of a sub is not itself a sub.
        assert_eq!(close_confirm(&ctx, "close-main2").await["ok"], serde_json::json!(true));
        assert!(ctx.state.registry.take_close_requested("close-main2"));
        assert!(!ctx.state.registry.get("close-main2").unwrap().closing, "arming teardown does not mark the row closing");
    }

    /// pc-1806: the close of a project's main chat is a put-away, so the tool answers
    /// "not closing" with the put-away note and arms no teardown (which would end the row
    /// and run `settle_family`).
    #[tokio::test]
    async fn close_session_from_a_project_main_chat_puts_it_away_and_arms_no_teardown() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let mut s = crate::types::Settings::default();
        let (pid, _) = crate::settings::upsert_project_for_cwd(&mut s, std::path::Path::new(env!("CARGO_MANIFEST_DIR")), "2026-11-12T00:00:00Z");
        s.projects.iter_mut().find(|p| p.id == pid).unwrap().id = "proj".into();
        let ctx = Arc::new(HookCtx { state: crate::daemon::state::DaemonState::new(new_session_map(), SettingsCache::new(s)) });
        ctx.state.registry.upsert_interactive("pa-main", std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        crate::sessions::chat_config::set_subchats_on("pa-main", true);
        ctx.state.settings.set_project_main_chat("proj", Some("pa-main"));

        let v = close_confirm(&ctx, "pa-main").await;

        assert_eq!(v["ok"], serde_json::json!(false), "{v}");
        assert_eq!(v["error"].as_str(), Some(crate::daemon::subchats::put_away::NOTE));
        assert!(!ctx.state.registry.take_close_requested("pa-main"), "no teardown is armed");
        let mut hidden = false;
        for _ in 0..300 {
            hidden = crate::daemon::subchats::put_away::is_hidden_family("pa-main");
            if hidden {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(hidden, "the put-away is under way");
        assert!(ctx.state.registry.get("pa-main").unwrap().ended_at.is_none());
    }

    async fn session_start(ctx: &Arc<HookCtx>, session: &str, source: &str) -> (StatusCode, serde_json::Value) {
        let payload = SessionStartPayload {
            session_id: session.to_string(),
            cwd: Some(".".to_string()),
            transcript_path: None,
            pid: None,
            source: Some(source.to_string()),
            agent_id: None,
        };
        let resp = on_session_start(AxState(ctx.clone()), Json(payload)).await.into_response();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    /// Spike S1 (f3): the hook's `additionalContext` reaches the chat after a
    /// compaction, and this endpoint answered 204. Now a main chat's compaction
    /// gets its family state back, and the row it already had is left alone.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_main_chats_compaction_gets_the_family_state_back_and_keeps_its_row() {
        use crate::daemon::session_test_support::spawn_fake_session;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let ctx = close_ctx();
        let mut child = spawn_fake_session(&ctx.state.sessions, "ss-main").await;
        for id in ["ss-main", "ss-sub"] {
            ctx.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-12T00:00:00Z");
        }
        ctx.state.registry.set_name("ss-main", "Forever chat".into());
        ctx.state.registry.set_name("ss-sub", "footer-fix".into());
        ctx.state.registry.set_subchat_of("ss-sub", Some("ss-main".into()));
        crate::sessions::chat_config::set_subchats_on("ss-main", true);
        // Launched before the mode was on: the rules came as a mid-chat note.
        let _ = crate::daemon::subchats::compaction::note_child("ss-main", 1, false, false);
        let before = ctx.state.registry.get("ss-main").unwrap();

        let (status, body) = session_start(&ctx, "ss-main", "compact").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["hookSpecificOutput"]["hookEventName"], json!("SessionStart"));
        let text = body["hookSpecificOutput"]["additionalContext"].as_str().unwrap();
        assert!(text.contains("sub \"footer-fix\" (running)"), "{text}");
        assert!(text.contains("decisions"), "{text}");
        assert!(text.contains(crate::daemon::claude_config::SUBCHATS_MAIN_PROMPT), "the mid-chat note is sent again");
        let after = ctx.state.registry.get("ss-main").unwrap();
        assert_eq!((after.name, after.pid, after.kind), (before.name, before.pid, before.kind), "the row is untouched");

        assert_eq!(session_start(&ctx, "ss-main", "resume").await.0, StatusCode::NO_CONTENT, "only a compaction");
        assert_eq!(session_start(&ctx, "ss-sub", "compact").await.0, StatusCode::NO_CONTENT, "a sub is not a main chat");
        let _ = child.kill().await;
    }

    /// pc-1903: reviewers under a gate sub were told the gate's brief was theirs after they
    /// compacted. The body is the CLI's own shape: the parent's session id plus `agent_id`.
    #[tokio::test]
    async fn a_subagents_compaction_under_a_sub_gets_no_context_and_the_subs_own_still_does() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let ctx = close_ctx();
        for id in ["sa-main", "sa-sub"] {
            ctx.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-12T00:00:00Z");
        }
        ctx.state.registry.set_subchat_of("sa-sub", Some("sa-main".into()));
        crate::daemon::subchats::store_sub_brief("sa-sub", "sa-main");
        let post = |extra: &str| {
            let body = format!(r#"{{"session_id":"sa-sub","cwd":".","source":"compact"{extra}}}"#);
            let ctx = ctx.clone();
            async move {
                let resp = on_session_start(AxState(ctx), Json(serde_json::from_str(&body).unwrap())).await.into_response();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                (status, serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default())
            }
        };

        let (status, body) = post(r#","agent_id":"a1b2","agent_type":"general-purpose""#).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
        assert!(body["hookSpecificOutput"]["additionalContext"].is_null());

        let (status, body) = post("").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["hookSpecificOutput"]["additionalContext"].is_string(), "{body}");
    }

    #[test]
    fn a_compaction_of_a_known_row_skips_the_pid_and_name_lookup() {
        assert!(!wants_enrichment(true, Some("compact")));
        assert!(wants_enrichment(false, Some("compact")), "a row first seen here still gets its pid and name");
        assert!(wants_enrichment(true, Some("startup")));
        assert!(wants_enrichment(true, None));
    }

    #[test]
    fn session_end_hook_closes_other_kinds() {
        assert!(hook_session_end_should_close(Some(InstanceKind::External)));
        assert!(hook_session_end_should_close(Some(InstanceKind::Automated)));
        // Unknown session: harmless no-op mark_ended downstream.
        assert!(hook_session_end_should_close(None));
    }
}
