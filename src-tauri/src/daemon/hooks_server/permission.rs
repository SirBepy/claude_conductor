//! Blocking permission endpoint: `/permissions/request` blocks on a oneshot
//! until `respond_permission` answers or the prompt times out. The
//! fire-and-forget question paths (`/questions/request`, the builtin
//! AskUserQuestion hook) live in the sibling `question` module (todo 624).

use super::validated_json::ValidatedJson;
use super::HookCtx;
use crate::daemon::state::DaemonState;
use axum::{extract::State as AxState, http::StatusCode, response::IntoResponse, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

/// How long the daemon holds a permission/question prompt open waiting for the
/// user before giving up. The curl `--max-time` and the PreToolUse hook's
/// `timeout` field (both in `daemon::claude_config::write_hook_settings`) are set
/// to 3660s so they out-wait this by 60s - the daemon's response always lands
/// before the hook process is killed. Without this bound the `rx.await` blocks
/// until Claude Code's own PreToolUse ceiling (600s default) kills the hook,
/// silently truncating the intended window and dropping the answer.
pub(crate) const PROMPT_TIMEOUT: Duration = Duration::from_secs(3600);

/// Await the answer oneshot with an upper bound. `Some(val)` iff the user
/// responded; `None` if the wait elapsed OR the sender was dropped (daemon
/// restart / dismissal). Both map to the same "no answer" wire behavior, so
/// callers treat them identically. Shared with `secret.rs`, whose prompt
/// waits on the same kind of oneshot.
pub(super) async fn await_answer(rx: tokio::sync::oneshot::Receiver<Value>, timeout: Duration) -> Option<Value> {
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(val)) => Some(val),
        _ => None,
    }
}

#[derive(Deserialize)]
pub(super) struct PermRequestBody {
    id: String,
    tool_name: String,
    input: Value,
    #[serde(default)]
    session_id: Option<String>,
}

/// Mirrors the frontend's `isAutoAccept(sid) && extractQuestions(input) ===
/// null` gate (permission-modal/gating.ts + question-state.ts's
/// `extractQuestions`): fires for a session with the persisted auto-accept
/// flag on, UNLESS the payload is a well-formed AskUserQuestion-shaped tool
/// call (an MCP `ask_user_question` call routed through the ordinary
/// permission-prompt-tool path, which always needs a human). Checked
/// server-side, not just client-side, because a client's in-memory gate only
/// catches up to a freshly forked/spawned session's persisted setting AFTER
/// the RPC that created it resolves - a session that requests a tool
/// permission immediately upon resume (`move_session_to_account`, scheduled
/// new-chat, Jarvis workers) can race that and pop the modal anyway.
fn is_auto_accept_eligible(auto_accept: bool, input: &Value) -> bool {
    auto_accept && !super::question::is_question_shaped(input)
}

/// `person`'s `find` action only reads the vault (`methods::people::find_person`
/// never writes), so it stays frictionless even with auto-accept off, same as
/// before `person` was dropped from `PRETRUSTED_TOOLS`. `remember` writes to
/// the vault and always falls through to a real card: unlike the app-local
/// writers in `PRETRUSTED_TOOLS`, that text comes back on every future turn,
/// in every project, as a trusted fact.
pub(super) fn is_person_find(tool_name: &str, input: &Value) -> bool {
    tool_name == "mcp__cc_conductor__person" && input.get("action").and_then(|v| v.as_str()) == Some("find")
}

/// Serializes a second concurrent permission prompt for one session behind
/// the first (todo 978). Unlike questions, permission prompts have no
/// sibling-queue machinery anywhere - the daemon registered and published
/// every one unconditionally, with zero exclusion against another one for
/// the same session, and the frontend's permission modal only ever renders
/// a single record, so a second concurrent approval request could end up
/// silently unreachable. Whether Claude Code's CLI ever actually fires two
/// concurrent `approval_prompt` calls in one turn could not be settled from
/// this repo (todo 978's own finding); this guard makes the daemon safe
/// either way instead of resting on the unverified belief.
///
/// Polls rather than a notify/condvar: this only ever runs behind an
/// already-blocking HTTP call (the CLI hook's `curl`), so a few hundred ms
/// of extra latency on the rare genuinely-concurrent pair is free. Bounded
/// by `PROMPT_TIMEOUT` so a permanently-stuck first prompt (ghost, daemon
/// restart) can't wedge the second one forever - it gives up and denies,
/// the same shape as the ordinary `await_answer` timeout.
///
/// Returns `true` once the session has no open permission prompt (the slot
/// is free), `false` if the wait timed out.
async fn wait_for_permission_slot(state: &Arc<DaemonState>, session_id: &str) -> bool {
    let deadline = tokio::time::Instant::now() + PROMPT_TIMEOUT;
    while state.session_has_pending_permission(session_id).await {
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

pub(super) async fn on_permission_request(
    AxState(ctx): AxState<Arc<HookCtx>>,
    ValidatedJson(body): ValidatedJson<PermRequestBody>,
) -> impl IntoResponse {
    // todo 824 remaining 1: reachable only via the MCP `approval_prompt` tool
    // (see claude_config/args.rs's `--permission-prompt-tool` doc), so landing here
    // proves this session's MCP transport is up this turn.
    if let Some(sid) = body.session_id.as_deref() {
        super::mark_mcp_tool_used(&ctx, sid);
    }
    // Before the auto-accept shortcut: a sub inherits auto-accept, and "only a gate
    // sub pushes" would otherwise be a prompt rule nothing enforces.
    if let Some(refusal) = body.session_id.as_deref()
        .and_then(|sid| super::subchat_write_guard::push_refusal(&ctx.state, sid, &body.tool_name, &body.input))
    {
        log::info!("[perm-relay] refused a sub's push/merge id={} session={:?}", body.id, body.session_id);
        return (StatusCode::OK, Json(json!({"behavior": "deny", "message": refusal})));
    }
    let auto_accept = body.session_id.as_deref()
        .and_then(crate::sessions::chat_config::get)
        .map(|c| c.auto_accept)
        .unwrap_or(false);
    let sibling_start = body.session_id.as_deref()
        .is_some_and(|sid| crate::daemon::subchats::sibling_spawn::needs_no_card(&ctx.state, sid, &body.tool_name));
    if sibling_start || is_auto_accept_eligible(auto_accept, &body.input) || is_person_find(&body.tool_name, &body.input) {
        log::debug!(
            "[perm-relay] server-side auto-accept id={} tool={} session={:?}",
            body.id, body.tool_name, body.session_id
        );
        return (StatusCode::OK, Json(json!({"behavior": "allow", "updatedInput": body.input})));
    }
    let decision = ask_human(&ctx.state, &body.id, &body.tool_name, body.input, body.session_id.as_deref()).await;
    (StatusCode::OK, Json(decision))
}

/// Raises one permission card and blocks until a human answers it, returning
/// the `{"behavior": "allow"|"deny", ...}` decision. Shared by the CLI's
/// `approval_prompt` route above and by MCP handlers that gate one action of
/// an otherwise pre-trusted tool themselves (`schedule`'s new_chat target).
/// The auto-accept check is the caller's job: this always asks.
pub(super) async fn ask_human(
    state: &Arc<DaemonState>,
    id: &str,
    tool_name: &str,
    input: Value,
    session_id: Option<&str>,
) -> Value {
    if let Some(sid) = session_id {
        if !wait_for_permission_slot(state, sid).await {
            return json!({
                "behavior": "deny",
                "message": "a prior permission prompt for this session never resolved",
            });
        }
    }
    let mut payload = json!({
        "id": id,
        "tool_name": tool_name,
        "input": input,
        "session_id": session_id,
    });
    crate::daemon::subchats::stamp_prompt_routing(state, &mut payload, session_id);
    let (tx, rx) = tokio::sync::oneshot::channel::<Value>();
    state.pending.lock().await.insert(id.to_string(), tx);
    state.add_prompt(id, "permission-requested", payload.clone(), false).await;
    // Push the phone if Joe is away (ai_todo 119): Claude is now blocked on him.
    crate::daemon::notify_gate::push_blocked(state, session_id, id);
    // Wake Jarvis (todo 272 chunk 3) if this prompt belongs to one of its
    // workers - no-op for every other session.
    crate::daemon::jarvis_wake::wake_on_worker_blocked(state, session_id, id, Some(tool_name)).await;
    // Daemon-authoritative "needs input", same as the question path: without
    // it the only record of this prompt is a window-local JS Map, so any
    // surface that didn't receive the broadcast keeps rendering In Progress.
    super::question::set_question_awaiting(state, session_id, true).await;
    let subs = state.notifier.publish("permission_request", payload);
    log::info!(
        "[perm-relay] published permission_request id={} tool={} session={:?} -> {} subscriber(s)",
        id, tool_name, session_id, subs
    );
    let decision = match await_answer(rx, PROMPT_TIMEOUT).await {
        Some(val) => val,
        None => {
            state.pending.lock().await.remove(id);
            json!({"behavior": "deny", "message": "user did not respond in time"})
        }
    };
    // Answered or timed out - claude resumes the same turn, so the row goes
    // back to In Progress. The gated clear inside makes this safe against a
    // newer turn that already wrote a real end-of-turn status, AND against a
    // coincident AskUserQuestion card that is still genuinely open (todo 897)
    // - this plain tool-permission prompt resolving must not hide that.
    super::question::set_question_awaiting(state, session_id, false).await;
    state.remove_prompt(id).await;
    decision
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::types::Settings;
    use std::path::Path;

    #[test]
    fn is_auto_accept_eligible_requires_the_flag_and_a_non_question_payload() {
        let ordinary = json!({ "command": "ls" });
        let question = json!({ "questions": [ { "question": "Tabs or spaces?" } ] });
        assert!(is_auto_accept_eligible(true, &ordinary));
        assert!(!is_auto_accept_eligible(false, &ordinary), "flag off never auto-accepts");
        assert!(!is_auto_accept_eligible(true, &question), "question-shaped always needs a human");
    }

    /// `person`'s `find` is read-only and must bypass the card regardless
    /// of auto-accept; `remember` (and any other tool) must not.
    #[test]
    fn is_person_find_matches_only_the_person_find_call() {
        assert!(is_person_find("mcp__cc_conductor__person", &json!({"action": "find", "text": "Stevan"})));
        assert!(!is_person_find("mcp__cc_conductor__person", &json!({"action": "remember", "person": "Stevan"})));
        assert!(!is_person_find("mcp__cc_conductor__person", &json!({})));
        assert!(!is_person_find("Bash", &json!({"action": "find"})));
    }

    fn state_with_busy_session(sid: &str) -> Arc<DaemonState> {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session(sid, Path::new("/tmp/x"), &settings, "2026-08-18T00:00:00Z");
        state.registry.set_busy(sid, true);
        state
    }

    fn perm_body(sid: &str) -> PermRequestBody {
        PermRequestBody {
            id: "p1".to_string(),
            tool_name: "Bash".to_string(),
            input: json!({ "command": "rm -rf build" }),
            session_id: Some(sid.to_string()),
        }
    }

    /// Waits for the blocked handler to register its oneshot, so the assert
    /// below can't race the spawn.
    async fn await_pending(state: &Arc<DaemonState>, id: &str) {
        for _ in 0..200 {
            if state.pending.lock().await.contains_key(id) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("permission handler never registered its pending oneshot");
    }

    /// A blocking tool-permission prompt must be visible in the REGISTRY, not
    /// just in the window that received the broadcast - otherwise the phone
    /// and every other surface keep saying In Progress while claude is blocked.
    #[tokio::test]
    async fn permission_prompt_marks_input_needed_and_clears_on_answer() {
        let state = state_with_busy_session("s1");
        let ctx = Arc::new(HookCtx { state: state.clone() });

        let handle = tokio::spawn(async move {
            on_permission_request(AxState(ctx), ValidatedJson(perm_body("s1"))).await;
        });
        await_pending(&state, "p1").await;

        assert_eq!(
            state.registry.get("s1").unwrap().awaiting.as_deref(),
            Some("question"),
            "a blocked permission prompt is 'needs input', busy or not"
        );

        let tx = state.pending.lock().await.remove("p1").unwrap();
        tx.send(json!({"behavior": "allow"})).unwrap();
        handle.await.unwrap();

        assert!(
            state.registry.get("s1").unwrap().awaiting.is_none(),
            "answering hands the turn back to claude - the row returns to In Progress"
        );
        assert!(state.registry.get("s1").unwrap().busy, "the turn itself never stopped");
    }

    /// A sub's tool-permission card shows in its parent's window. The answer
    /// still resolves the sub's own oneshot, so `session_id` stays the asker.
    #[tokio::test]
    async fn a_subs_permission_prompt_displays_on_its_parent_and_a_normal_chats_on_itself() {
        let state = state_with_busy_session("sub");
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session("main", Path::new("/tmp/x"), &settings, "2026-08-18T00:00:00Z");
        state.registry.record_interactive_session("solo", Path::new("/tmp/x"), &settings, "2026-08-18T00:00:00Z");
        state.registry.set_subchat_of("sub", Some("main".into()));
        let ctx = Arc::new(HookCtx { state: state.clone() });

        let sub_ctx = ctx.clone();
        let sub = tokio::spawn(async move {
            on_permission_request(AxState(sub_ctx), ValidatedJson(perm_body("sub"))).await;
        });
        await_pending(&state, "p1").await;
        let mut solo_body = perm_body("solo");
        solo_body.id = "p2".into();
        let solo = tokio::spawn(async move {
            on_permission_request(AxState(ctx), ValidatedJson(solo_body)).await;
        });
        await_pending(&state, "p2").await;

        let prompts = state.list_prompts().await;
        let by_id = |id: &str| prompts.iter().find(|p| p["id"] == id).unwrap()["payload"].clone();
        assert_eq!(by_id("p1")["session_id"], "sub");
        assert_eq!(by_id("p1")["display_session_id"], "main");
        assert_eq!(by_id("p2")["display_session_id"], "solo", "a normal chat displays on itself");

        for id in ["p1", "p2"] {
            state.pending.lock().await.remove(id).unwrap().send(json!({"behavior": "allow"})).unwrap();
        }
        sub.await.unwrap();
        solo.await.unwrap();
    }

    /// The clear must not stomp a real end-of-turn status: a late-resuming
    /// handler landing after the next turn already reported would otherwise
    /// wipe it. `clear_awaiting_if_question` is what makes this safe.
    #[tokio::test]
    async fn answering_does_not_stomp_a_newer_turns_status() {
        let state = state_with_busy_session("s1");
        let ctx = Arc::new(HookCtx { state: state.clone() });

        let handle = tokio::spawn(async move {
            on_permission_request(AxState(ctx), ValidatedJson(perm_body("s1"))).await;
        });
        await_pending(&state, "p1").await;

        state.registry.set_awaiting("s1", Some("working".into()));
        let tx = state.pending.lock().await.remove("p1").unwrap();
        tx.send(json!({"behavior": "allow"})).unwrap();
        handle.await.unwrap();

        assert_eq!(state.registry.get("s1").unwrap().awaiting.as_deref(), Some("working"));
    }

    /// End-to-end: `person`'s `find` must reach the CLI's real
    /// `--permission-prompt-tool` route (not just the pure helper above) and
    /// come back allowed with no card raised, even though `person` was
    /// dropped from `PRETRUSTED_TOOLS` and this session has no auto-accept.
    #[tokio::test]
    async fn person_find_is_allowed_through_the_relay_with_no_card_and_auto_accept_off() {
        let state = state_with_busy_session("s1");
        let ctx = Arc::new(HookCtx { state: state.clone() });
        let body = PermRequestBody {
            id: "p1".to_string(),
            tool_name: "mcp__cc_conductor__person".to_string(),
            input: json!({"action": "find", "text": "Stevan"}),
            session_id: Some("s1".to_string()),
        };
        let resp = on_permission_request(AxState(ctx), ValidatedJson(body)).await.into_response();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["behavior"], "allow", "{v}");
        assert!(state.pending.lock().await.is_empty(), "find must never raise a card");
    }

    /// The write side of the same tool must NOT get the same free pass:
    /// `remember` with auto-accept off raises a real, answerable card, same
    /// as any other non-pretrusted tool.
    #[tokio::test]
    async fn person_remember_without_auto_accept_still_raises_a_card() {
        let state = state_with_busy_session("s1");
        let ctx = Arc::new(HookCtx { state: state.clone() });
        let task_ctx = ctx.clone();
        let body = PermRequestBody {
            id: "p1".to_string(),
            tool_name: "mcp__cc_conductor__person".to_string(),
            input: json!({"action": "remember", "person": "Stevan", "alias": "Stef"}),
            session_id: Some("s1".to_string()),
        };
        let handle = tokio::spawn(async move {
            on_permission_request(AxState(task_ctx), ValidatedJson(body)).await
        });
        await_pending(&state, "p1").await;
        let prompts = state.list_prompts().await;
        assert!(prompts.iter().any(|p| p["id"] == "p1"), "remember must show a permission card");
        let tx = state.pending.lock().await.remove("p1").unwrap();
        tx.send(json!({"behavior": "allow"})).unwrap();
        handle.await.unwrap();
    }

    async fn relay(state: &Arc<DaemonState>, sid: &str, command: &str) -> Value {
        let ctx = Arc::new(HookCtx { state: state.clone() });
        let body = PermRequestBody {
            id: format!("push-{sid}"),
            tool_name: "Bash".to_string(),
            input: json!({ "command": command }),
            session_id: Some(sid.to_string()),
        };
        let resp = on_permission_request(AxState(ctx), ValidatedJson(body)).await.into_response();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// "Only a gate sub pushes" is enforced here, ahead of auto-accept (which a sub
    /// inherits): a plain sub's push is denied with no card, a gate's and a plain
    /// chat's go through the ordinary auto-accept.
    #[tokio::test]
    async fn a_non_gate_subs_push_is_denied_with_auto_accept_on_and_a_gate_or_plain_chat_is_not() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        for sid in ["pr-main", "pr-sub", "pr-gate", "pr-plain"] {
            state.registry.record_interactive_session(sid, Path::new("/tmp/x"), &settings, "2026-11-12T00:00:00Z");
            crate::sessions::chat_config::set_auto_accept(sid, true);
        }
        for sub in ["pr-sub", "pr-gate"] {
            state.registry.set_subchat_of(sub, Some("pr-main".into()));
            crate::daemon::subchats::store_sub_brief(sub, "pr-main");
        }
        let mut gate = crate::sessions::chat_config::get("pr-gate").unwrap().subchat.unwrap();
        gate.gate = true;
        crate::sessions::chat_config::set_subchat("pr-gate", Some(gate));

        for cmd in ["git push origin master", "git -C /tmp/x push", "cd /tmp/x && gh pr merge 4"] {
            let v = relay(&state, "pr-sub", cmd).await;
            assert_eq!(v["behavior"], "deny", "{cmd}: {v}");
            assert!(v["message"].as_str().unwrap().contains("gate"), "{v}");
            assert_eq!(relay(&state, "pr-gate", cmd).await["behavior"], "allow", "a gate pushes: {cmd}");
            assert_eq!(relay(&state, "pr-plain", cmd).await["behavior"], "allow", "a plain chat is unaffected: {cmd}");
        }
        assert_eq!(relay(&state, "pr-sub", "git status").await["behavior"], "allow", "a harmless command is not refused");
        assert!(state.pending.lock().await.is_empty(), "a refusal raises no card");
    }

    /// An id the registry has never seen (hook tests, terminal-side sessions)
    /// must not create phantom state.
    #[tokio::test]
    async fn untracked_session_id_is_left_alone() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });

        let handle = tokio::spawn(async move {
            on_permission_request(AxState(ctx), ValidatedJson(perm_body("ghost"))).await;
        });
        await_pending(&state, "p1").await;

        assert!(state.registry.get("ghost").is_none());
        let tx = state.pending.lock().await.remove("p1").unwrap();
        tx.send(json!({"behavior": "allow"})).unwrap();
        handle.await.unwrap();
    }

    /// todo 978: a second concurrent permission prompt for the SAME session
    /// used to register and publish immediately, right alongside the first -
    /// zero mutual exclusion. It must now wait for the first to resolve
    /// before it ever registers, so it can't end up silently unreachable
    /// behind the frontend's single-record permission modal.
    #[tokio::test]
    async fn a_second_concurrent_permission_prompt_waits_then_surfaces_after_the_first_resolves() {
        let state = state_with_busy_session("s1");
        let ctx1 = Arc::new(HookCtx { state: state.clone() });
        let ctx2 = Arc::new(HookCtx { state: state.clone() });

        let handle1 = tokio::spawn(async move {
            on_permission_request(AxState(ctx1), ValidatedJson(perm_body("s1"))).await;
        });
        await_pending(&state, "p1").await;

        let body2 = PermRequestBody {
            id: "p2".to_string(),
            tool_name: "Bash".to_string(),
            input: json!({ "command": "echo hi" }),
            session_id: Some("s1".to_string()),
        };
        let handle2 = tokio::spawn(async move {
            on_permission_request(AxState(ctx2), ValidatedJson(body2)).await;
        });

        // p2 must still be waiting for the slot, not registered, while p1 is open.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        assert!(
            !state.pending.lock().await.contains_key("p2"),
            "a second concurrent prompt must wait for the first slot to free up, not register immediately"
        );

        // Resolve p1 - p2 must then surface (register + become answerable).
        let tx1 = state.pending.lock().await.remove("p1").unwrap();
        tx1.send(json!({"behavior": "allow"})).unwrap();
        handle1.await.unwrap();

        await_pending(&state, "p2").await;
        let tx2 = state.pending.lock().await.remove("p2").unwrap();
        tx2.send(json!({"behavior": "allow"})).unwrap();
        handle2.await.unwrap();
    }
}
