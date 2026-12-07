//! Fire-and-forget question endpoints: `/questions/request` (MCP
//! `ask_user_question`) and the builtin `AskUserQuestion` PreToolUse hook.
//! Both post a durable card and never block on an ANSWER - split from
//! `permission.rs` (todo 624), which blocks on a oneshot while this one never
//! does. `on_question_request` alone also awaits a render confirmation (todo 735).

use super::decision::deny_decision;
use super::validated_json::ValidatedJson;
use super::HookCtx;
use crate::daemon::preview::PreviewMeta;
use crate::daemon::state::DaemonState;
use axum::{extract::State as AxState, http::StatusCode, response::IntoResponse, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

/// Stamp the durable "waiting on the user" state for a question prompt and
/// tell every window about it. Both halves matter: the registry write is what
/// survives a chat reopen, and the `instances_changed` publish is what flips
/// the sidebar NOW - the question set/clear paths used to skip the publish
/// (uniquely among all awaiting writers), leaving rows on a stale status until
/// the 15s poll or an unrelated event happened by.
/// Shared with `permission.rs`: a blocking tool-permission prompt is just as
/// much "waiting on the user" as a question card, and used to write nothing
/// here at all - leaving the phone and every non-receiving window showing
/// In Progress while claude sat blocked.
///
/// Returns whether the registry was actually written. On the `asking` side a
/// `false` means the card surfaces nowhere, which is what the Stop hook's
/// undelivered-question block keys off (todo 818).
pub(super) async fn set_question_awaiting(state: &Arc<DaemonState>, session_id: Option<&str>, asking: bool) -> bool {
    let Some(sid) = session_id else { return false };
    let changed = if asking {
        // Publish only for sessions the registry actually tracks - hook tests
        // (and terminal-side sessions) pass ids the registry has never seen.
        if state.registry.get(sid).is_none() {
            return false;
        }
        state.registry.set_awaiting(sid, Some("question".into()));
        true
    } else {
        // Only clear a "question" value, and only if no OTHER question prompt
        // is still open for this session (todo 897): a newer turn's real
        // end-of-turn status (done/working/waiting) must not be stomped by a
        // late-resuming prompt handler, and a SIBLING prompt still open must
        // not read as "settled" just because this one resolved first.
        state.clear_question_awaiting_if_no_others_pending(sid).await
    };
    if changed {
        crate::daemon::machines::publish_instances_changed(&state);
    }
    changed
}

#[derive(Deserialize, Default)]
pub(super) struct QuestRequestBody {
    id: String,
    questions: Value,
    #[serde(default)]
    session_id: Option<String>,
    /// Set by a sub that is ending a job on Joe's judgement. See
    /// `subchats::stamp`.
    #[serde(default)]
    final_stamp: bool,
    #[serde(default)]
    reviewer_tool_use_id: Option<String>,
    /// The asker's response to Joe, drawn as the card's first slide:
    /// `{text, preview?}`, already checked by `mcp/server/question_args.rs`.
    #[serde(default)]
    reply: Option<Value>,
}

/// True if `input` is a well-formed AskUserQuestion-shaped tool call (used by
/// `permission::is_auto_accept_eligible` to exempt questions from server-side
/// auto-accept - a question always needs a human, even with auto-accept on).
pub(super) fn is_question_shaped(input: &Value) -> bool {
    let Some(questions) = input.as_object().and_then(|o| o.get("questions")).and_then(|v| v.as_array()) else {
        return false;
    };
    !questions.is_empty()
        && questions.iter().all(|q| {
            q.as_object().and_then(|o| o.get("question")).and_then(|v| v.as_str()).is_some()
        })
}

/// Parameterized fire-and-forget note/deny-reason text: the MCP path names
/// itself "this tool", the builtin path names "AskUserQuestion" - otherwise
/// byte-identical. One function instead of two hardcoded consts (todo 622;
/// `861b4a06` drifted the old copies apart).
fn fire_and_forget_note(tool_label: &str) -> String {
    format!(
        "Your question has been shown to the user in the app and the card is now \
waiting for their answer. Do NOT call {tool_label} again and do NOT keep working \
on this task - end your turn now with at most a brief acknowledgement. The \
user will reply in a separate follow-up message when they're ready, and that \
reply resumes the work in a fresh turn. If they send something unrelated \
instead, deal with that, but the card stays open on their screen until they \
answer or skip it, so do not ask the same question again."
    )
}

/// The slug of the preview a question is most likely about: the newest one the
/// asking chat filed, or, for a sub, the newest of those and its main chat's
/// shared mockup (a part a sub writes into it refreshes the entry's
/// `created_at`, so "newest" already means "updated since the last card"). A
/// sub's dedicated page is filed under the sub's id and its mockup under the
/// main chat's, and the card shows in the main chat's window, whose preview list
/// holds both (`methods/preview.rs::in_family`). Another chat's page, and a
/// terminal push with no session, are never picked.
fn pick_related_preview(all: &[PreviewMeta], asker: &str, main: Option<&str>) -> Option<String> {
    all.iter()
        .filter(|m| {
            !m.slug.is_empty()
                && match m.session_id.as_deref() {
                    Some(owner) if owner == asker => true,
                    Some(owner) => m.shared && main == Some(owner),
                    None => false,
                }
        })
        .max_by(|a, b| a.created_at.cmp(&b.created_at))
        .map(|m| m.slug.clone())
}

/// Adds `preview_slug` to a question payload when [`pick_related_preview`] finds a
/// page. Stamped once, when the card is posted: re-reading the preview store on
/// every `list_pending_prompts` poll would parse every stored page each time, and
/// a card keeps pointing at the page that was current when it was asked. A
/// missing preview adds nothing and never blocks the card.
fn stamp_related_preview(state: &DaemonState, payload: &mut Value, session_id: Option<&str>) {
    let Some(sid) = session_id else { return };
    let main = state.registry.get(sid).and_then(|i| i.subchat_of);
    stamp_related_preview_from(&crate::daemon::preview::list(), main.as_deref(), payload, sid);
}

fn stamp_related_preview_from(all: &[PreviewMeta], main: Option<&str>, payload: &mut Value, sid: &str) {
    let Some(map) = payload.as_object_mut() else { return };
    map.remove("preview_slug");
    if let Some(slug) = pick_related_preview(all, sid, main) {
        map.insert("preview_slug".into(), json!(slug));
    }
}

/// Shared six-step "post a durable question card" sequence (todo 622): record
/// the durable prompt, push the blocked-notify + jarvis wake, mark the session
/// awaiting, publish both broadcast frames. Returns the `question_request`
/// publish's subscriber count for the MCP caller's own log line.
async fn post_fire_and_forget_question(
    ctx: &Arc<HookCtx>,
    id: &str,
    mut payload: Value,
    session_id: Option<&str>,
    wake_label: &str,
) -> usize {
    // `seq` lets the frontend tell a genuinely newer question apart from a
    // stale/ghost one when it lists multiple pending prompts for the same
    // session - see `DaemonState::prompt_seq`'s doc.
    if let Value::Object(map) = &mut payload {
        map.insert("seq".to_string(), json!(ctx.state.next_prompt_seq()));
    }
    crate::daemon::subchats::stamp_prompt_routing(&ctx.state, &mut payload, session_id);
    stamp_related_preview(&ctx.state, &mut payload, session_id);
    // Checked BEFORE add_prompt below records THIS card, so it reflects an
    // OLDER question left open, not this one. Without this, an unanswered
    // question just sits silently while the model moves on to a new one; when
    // the model eventually circles back to it, it resurfaces with no hint
    // that it isn't new, and reads as a duplicate (confirmed live in a real
    // transcript: two near-identical "should I push?" asks 42 minutes apart,
    // with an unrelated reply from the user in between).
    let has_older_pending = match session_id {
        Some(sid) => ctx.state.session_has_pending_question(sid).await,
        None => false,
    };
    if has_older_pending {
        if let Value::Object(map) = &mut payload {
            map.insert("has_older_pending".to_string(), json!(true));
        }
    }
    ctx.state.add_prompt(id, "question-requested", payload.clone(), true).await;
    crate::daemon::notify_gate::push_blocked(&ctx.state, session_id, id);
    crate::daemon::jarvis_wake::wake_on_worker_blocked(&ctx.state, session_id, id, Some(wake_label)).await;
    let surfaced = set_question_awaiting(&ctx.state, session_id, true).await;
    if let Some(sid) = session_id {
        let gen = ctx.state.registry.current_turn_gen(sid);
        ctx.state.registry.mark_question_posted(sid, gen, surfaced);
    }
    let subs = ctx.state.notifier.publish("question_request", payload);
    // A question with no session has no chat to dedupe on; it is its own key.
    let key = session_id.map_or_else(|| format!("prompt:{id}"), str::to_string);
    let gen = session_id.and_then(|sid| crate::daemon::notify_gate::turn_of(&ctx.state, sid));
    crate::daemon::notify_gate::sound(
        &ctx.state,
        &key,
        "question",
        gen,
        json!({ "session_id": session_id, "awaiting": "question" }),
    );
    subs
}

const UNCONFIRMED_NOTE: &str = "Could not confirm any client actually received this question within the \
timeout window - it may not have reached the user at all. Do not wait any longer on this call. \
Re-send the same question as a plain-text message via send_message right now instead.";

/// Well above the normal poll+emit+render round trip (well under 2s, todo
/// 735's feasibility trace), but short enough that "no client attached" - a
/// normal state - fails fast instead of hanging the calling agent.
const RENDER_CONFIRM_TIMEOUT: Duration = Duration::from_secs(8);

/// `true` once a client commits (shown or parked), `false` on timeout -
/// tearing down the waiter either way. Split out so tests can pass a short timeout.
async fn await_render_confirmation(
    state: &Arc<DaemonState>,
    id: &str,
    confirm_rx: oneshot::Receiver<()>,
    timeout: Duration,
) -> bool {
    tokio::select! {
        res = confirm_rx => res.is_ok(),
        _ = tokio::time::sleep(timeout) => {
            state.cancel_render_confirm(id).await;
            false
        }
    }
}

/// No pending answer oneshot, no blocking wait on the USER. It DOES briefly
/// wait on a render-confirmation signal before acking (todo 735), so a caller
/// can no longer get `acknowledged: true` for a card nobody ever saw or parked.
pub(super) async fn on_question_request(
    AxState(ctx): AxState<Arc<HookCtx>>,
    ValidatedJson(body): ValidatedJson<QuestRequestBody>,
) -> impl IntoResponse {
    // todo 824 remaining 1: only the MCP `ask_user_question` tool posts here -
    // the builtin AskUserQuestion PreToolUse hook curls `on_ask_question_hook`
    // instead - so landing here proves the MCP transport is up this turn.
    if let Some(sid) = body.session_id.as_deref() {
        super::mark_mcp_tool_used(&ctx, sid);
    }
    let mut payload = json!({
        "id": body.id,
        "questions": body.questions,
        "session_id": body.session_id,
    });
    if body.final_stamp {
        // Refused before anything is posted or registered: a non-sub's stamp
        // would show facts for a chat that has no brief to check them against.
        match crate::daemon::subchats::stamp::final_stamp_payload(
            &ctx.state,
            body.session_id.as_deref().unwrap_or(""),
            body.reviewer_tool_use_id.as_deref(),
        )
        .await
        {
            Ok(stamp) => payload["final_stamp"] = stamp,
            Err(note) => return (StatusCode::OK, Json(json!({ "acknowledged": false, "note": note }))),
        }
    }
    if let Some(reply) = &body.reply {
        payload["reply"] = reply.clone();
        // A chat's own reply is read back from its transcript. A sub's transcript is
        // not the window Joe reads, so its main chat gets a copy in the card log,
        // drawn before the post so a card skipped at once finds it to release.
        if let Some(sid) = body.session_id.as_deref().filter(|s| crate::daemon::subchats::is_sub_session(&ctx.state, s)) {
            crate::daemon::subchats::card_log::on_reply(&ctx.state, sid, &body.id, reply);
        }
    }
    // Registered BEFORE the post so a confirmation that races in fast (a
    // client already polling) can never land before there's a waiter to hit.
    let confirm_rx = ctx.state.register_render_confirm(&body.id).await;
    let subs =
        post_fire_and_forget_question(&ctx, &body.id, payload, body.session_id.as_deref(), "question").await;
    log::info!(
        "[perm-relay] published question_request id={} session={:?} -> {} subscriber(s)",
        body.id, body.session_id, subs
    );
    // A writing sub that waits on Joe with its own work committed lets the writer
    // slot go. Detached: it reads git and may start the next sub.
    if let Some(sid) = body.session_id.clone().filter(|s| crate::daemon::subchats::is_sub_session(&ctx.state, s)) {
        let state = ctx.state.clone();
        tokio::spawn(async move { crate::daemon::subchats::writers::on_waiting_on_joe(&state, &sid).await });
    }
    if !await_render_confirmation(&ctx.state, &body.id, confirm_rx, RENDER_CONFIRM_TIMEOUT).await {
        log::warn!(
            "[perm-relay] question {} not confirmed shown/parked within {:?}; acknowledging false",
            body.id, RENDER_CONFIRM_TIMEOUT
        );
        // A sub's chat has no sidebar row, so the generic "re-send via
        // send_message" advice would send its question to a chat nobody reads.
        let is_sub = body
            .session_id
            .as_deref()
            .is_some_and(|s| crate::daemon::subchats::is_sub_session(&ctx.state, s));
        let note = if is_sub { crate::daemon::subchats::UNCONFIRMED_NOTE } else { UNCONFIRMED_NOTE };
        return (StatusCode::OK, Json(json!({ "acknowledged": false, "note": note })));
    }
    (StatusCode::OK, Json(json!({ "acknowledged": true, "note": fire_and_forget_note("this tool") })))
}

/// PreToolUse-hook endpoint for the builtin `AskUserQuestion` tool. The in-app
/// `claude -p` session gets a per-session PreToolUse hook (see
/// `daemon::claude_config::write_hook_settings`) whose command `curl`s the raw
/// hook payload here. We surface the questions through the same relay the MCP
/// `ask_user_question` tool uses (`question_request` -> the chat's question
/// card -> `respond_question`) and return a PreToolUse `deny` whose reason
/// carries feedback. `claude` reads the reason and continues. This is the
/// channel that replaced the dead permission relay: current `claude` no
/// longer routes `AskUserQuestion` through `--permission-prompt-tool`, but a
/// `PreToolUse` hook still fires for it.
///
/// The response body IS the hook's stdout, so it must be exactly the
/// `hookSpecificOutput` decision claude expects - nothing else.
pub(super) async fn on_ask_question_hook(
    AxState(ctx): AxState<Arc<HookCtx>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    (StatusCode::OK, Json(ask_question_decision(&ctx, body).await))
}

/// Attempts on/after this one post the degraded card instead of redirecting.
/// Two nudges is the budget: a model that ignores both isn't going to comply,
/// and a hung turn (no ask channel at all) is worse than a thin card.
const BUILTIN_ASK_FALLBACK_THRESHOLD: u32 = 3;

const ASK_REDIRECT_REASON: &str =
    "The built-in AskUserQuestion tool is disabled in this app: its schema \
carries no domain/badges fields and it caps at 4 questions, so a call through \
it would render a degraded card. Call the mcp__cc_conductor__ask_user_question \
tool right now, in this same turn, with the identical question(s) you just \
asked - do not end the turn first and do not call AskUserQuestion again.";

/// Attempts 1 and 2 redirect the model to the MCP tool without posting a card;
/// only the 3rd posts the degraded durable card, flagged `degraded_builtin`
/// for the frontend badge. Split from the axum handler to stay unit-testable.
pub(super) async fn ask_question_decision(ctx: &Arc<HookCtx>, body: Value) -> Value {
    let questions = body
        .get("tool_input")
        .and_then(|t| t.get("questions"))
        .cloned()
        .unwrap_or(Value::Null);
    if !questions.is_array() {
        return deny_decision("No questions found in the AskUserQuestion call.");
    }
    let session_id = body
        .get("session_id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    // No session_id to key the counter on (hook-test / terminal-side calls) -
    // fall straight to posting the card, same as the pre-counter behaviour.
    let attempt = session_id
        .as_deref()
        .map(|sid| ctx.state.registry.record_builtin_ask_attempt(sid));
    if attempt.map(|n| n < BUILTIN_ASK_FALLBACK_THRESHOLD).unwrap_or(false) {
        return deny_decision(ASK_REDIRECT_REASON);
    }

    let id = uuid::Uuid::new_v4().to_string();
    let payload = json!({
        "id": id, "questions": questions, "session_id": session_id.clone(), "degraded_builtin": true,
    });
    post_fire_and_forget_question(ctx, &id, payload, session_id.as_deref(), "AskUserQuestion").await;
    deny_decision(&fire_and_forget_note("AskUserQuestion"))
}

#[cfg(test)]
mod tests {
    // An unrelated reply leaves the durable card open (Joe, 2026-10-29), so the
    // note must not tell the model the question is gone.
    #[test]
    fn the_ask_note_says_the_card_stays_open_after_an_unrelated_reply() {
        let note = super::fire_and_forget_note("this tool");
        assert!(!note.contains("dropped"));
        assert!(note.contains("stays open"));
    }

    use super::{
        ask_question_decision, await_render_confirmation, is_question_shaped, on_question_request,
        AxState, QuestRequestBody, ValidatedJson, HookCtx,
    };
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::types::Settings;
    use axum::response::IntoResponse;
    use serde_json::json;
    use std::sync::Arc;
    use std::time::Duration;

    fn meta(slug: &str, owner: Option<&str>, at: &str, shared: bool) -> crate::daemon::preview::PreviewMeta {
        crate::daemon::preview::PreviewMeta {
            id: format!("id-{slug}"),
            slug: slug.into(),
            title: slug.into(),
            source: "chat".into(),
            session_id: owner.map(str::to_string),
            version: 1,
            created_at: at.into(),
            published: None,
            versions: Vec::new(),
            shared,
        }
    }

    #[test]
    fn a_question_links_the_newest_preview_its_own_chat_filed_and_never_another_chats() {
        let all = vec![
            meta("old", Some("a"), "2026-11-30T10:00:00.000Z", false),
            meta("new", Some("a"), "2026-11-30T11:00:00.000Z", false),
            meta("theirs", Some("b"), "2026-11-30T12:00:00.000Z", false),
            meta("terminal", None, "2026-11-30T13:00:00.000Z", false),
        ];
        assert_eq!(super::pick_related_preview(&all, "a", None).as_deref(), Some("new"));
        assert_eq!(super::pick_related_preview(&all, "c", None), None, "no page of its own, no link");
    }

    #[test]
    fn a_subs_question_links_the_newer_of_its_own_page_and_its_main_chats_shared_mockup() {
        let all = vec![
            meta("sub-page", Some("sub"), "2026-11-30T10:00:00.000Z", false),
            meta("mockup", Some("main"), "2026-11-30T11:00:00.000Z", true),
            // Not shared: the main chat's own plain page is not the sub's to link.
            meta("main-plain", Some("main"), "2026-11-30T12:00:00.000Z", false),
        ];
        assert_eq!(super::pick_related_preview(&all, "sub", Some("main")).as_deref(), Some("mockup"));
        let after = vec![meta("sub-page", Some("sub"), "2026-11-30T14:00:00.000Z", false), all[1].clone()];
        assert_eq!(super::pick_related_preview(&after, "sub", Some("main")).as_deref(), Some("sub-page"));
        assert_eq!(super::pick_related_preview(&all, "sub", None).as_deref(), Some("sub-page"), "a chat with no main has no mockup to borrow");
    }

    #[test]
    fn the_preview_slug_is_stamped_only_when_a_page_matches_and_a_stale_one_is_dropped() {
        let mut payload = json!({"id": "q1", "session_id": "a", "preview_slug": "stale"});
        super::stamp_related_preview_from(&[], None, &mut payload, "a");
        assert!(payload.get("preview_slug").is_none(), "nothing to link: the card carries no slug");
        let all = vec![meta("deck", Some("a"), "2026-11-30T10:00:00.000Z", false)];
        super::stamp_related_preview_from(&all, None, &mut payload, "a");
        assert_eq!(payload["preview_slug"], "deck");
        assert_eq!(payload["session_id"], "a", "the answer target never moves");
    }

    #[test]
    fn is_question_shaped_detects_well_formed_ask_user_question_payload() {
        let input = json!({ "questions": [ { "question": "Tabs or spaces?", "options": [] } ] });
        assert!(is_question_shaped(&input));
    }

    #[test]
    fn is_question_shaped_false_for_ordinary_tool_input() {
        assert!(!is_question_shaped(&json!({ "command": "ls" })));
        assert!(!is_question_shaped(&json!({})));
        assert!(!is_question_shaped(&json!(null)));
    }

    #[test]
    fn is_question_shaped_false_for_empty_or_malformed_questions_array() {
        assert!(!is_question_shaped(&json!({ "questions": [] })));
        assert!(!is_question_shaped(&json!({ "questions": [ { "no_question_field": true } ] })));
        assert!(!is_question_shaped(&json!({ "questions": "not-an-array" })));
    }

    fn ask_body(session_id: &str) -> serde_json::Value {
        json!({
            "session_id": session_id,
            "tool_input": { "questions": [
                { "question": "Tabs or spaces?", "options": [ {"label": "Tabs"}, {"label": "Spaces"} ] }
            ] }
        })
    }

    /// Fire-and-forget: the hook posts the card and returns IMMEDIATELY without
    /// inserting a pending oneshot or waiting. It publishes `question_request`,
    /// records a DURABLE prompt (so the turn-end EOF can't wipe the card), marks
    /// the session "Input Needed", and hands back the terse "card shown, stop"
    /// deny reason - never the answer (that arrives later as a normal message).
    #[tokio::test]
    async fn ask_question_posts_card_and_returns_immediately() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        state.registry.record_builtin_ask_attempt("s1");
        state.registry.record_builtin_ask_attempt("s1");

        let mut rx = state.notifier.subscribe();
        let decision = ask_question_decision(&ctx, ask_body("s1")).await;

        let hso = &decision["hookSpecificOutput"];
        assert_eq!(hso["hookEventName"], "PreToolUse");
        assert_eq!(hso["permissionDecision"], "deny");
        let reason = hso["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("card is now"), "3rd attempt must hand back the posted-card reason");

        assert!(state.pending.lock().await.is_empty(), "fire-and-forget must not insert a oneshot");

        let prompts = state.list_prompts().await;
        assert_eq!(prompts.len(), 1, "one recorded prompt");
        assert_eq!(prompts[0]["event"], "question-requested");
        assert_eq!(prompts[0]["durable"], true, "the fire-and-forget prompt must be durable");
        assert_eq!(prompts[0]["payload"]["degraded_builtin"], true);
        let id = prompts[0]["id"].as_str().unwrap().to_string();

        let frame = rx.recv().await.expect("question_request published");
        assert_eq!(frame["method"], "question_request");
        assert_eq!(frame["params"]["session_id"], "s1");
        assert_eq!(frame["params"]["id"].as_str().unwrap(), id);
    }

    /// Piece 1: the 1st and 2nd builtin attempt in a session must NOT post any
    /// prompt - just a deny redirecting the model to the MCP tool.
    #[tokio::test]
    async fn first_two_builtin_attempts_redirect_without_posting_a_card() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });

        for attempt in 1..=2 {
            let decision = ask_question_decision(&ctx, ask_body("s1")).await;
            let hso = &decision["hookSpecificOutput"];
            assert_eq!(hso["permissionDecision"], "deny");
            let reason = hso["permissionDecisionReason"].as_str().unwrap();
            assert!(
                reason.contains("mcp__cc_conductor__ask_user_question"),
                "attempt {attempt} must redirect to the MCP tool"
            );
            assert!(state.list_prompts().await.is_empty(), "attempt {attempt} must not post a card");
        }
    }

    /// Piece 1: the 3rd attempt falls back to posting the durable card, carrying
    /// the `degraded_builtin` cross-builder flag the frontend badges on.
    #[tokio::test]
    async fn third_builtin_attempt_posts_degraded_card() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });

        for _ in 1..=2 {
            ask_question_decision(&ctx, ask_body("s1")).await;
        }
        let decision = ask_question_decision(&ctx, ask_body("s1")).await;
        let reason = decision["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("card is now"), "3rd attempt must post and hand back the posted-card reason");

        let prompts = state.list_prompts().await;
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0]["payload"]["degraded_builtin"], true);
    }

    /// A session's first open question must not carry `has_older_pending`; a
    /// SECOND one asked while the first is still unanswered must. This is the
    /// signal the frontend badges so an old unanswered question, left open
    /// while the model moves on and later circles back to it, doesn't read as
    /// a duplicate of whatever was just answered.
    #[tokio::test]
    async fn second_open_question_for_a_session_is_stamped_has_older_pending() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        state.registry.record_builtin_ask_attempt("s1");
        state.registry.record_builtin_ask_attempt("s1");

        ask_question_decision(&ctx, ask_body("s1")).await;
        ask_question_decision(&ctx, ask_body("s1")).await;

        let prompts = state.list_prompts().await;
        assert_eq!(prompts.len(), 2);
        assert_eq!(
            prompts[0]["payload"]["has_older_pending"], serde_json::Value::Null,
            "the session's first open question must not carry the flag"
        );
        assert_eq!(
            prompts[1]["payload"]["has_older_pending"], true,
            "asked while the first is still open, this one must carry it"
        );
    }

    /// Once the first question resolves, a later ask for the same session has
    /// no sibling open - must not carry the flag just because an earlier one
    /// existed and was already answered.
    #[tokio::test]
    async fn a_question_asked_after_the_prior_one_resolved_is_not_stamped() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        state.registry.record_builtin_ask_attempt("s1");
        state.registry.record_builtin_ask_attempt("s1");

        ask_question_decision(&ctx, ask_body("s1")).await;
        let first_id = state.list_prompts().await[0]["id"].as_str().unwrap().to_string();
        state.remove_prompt(&first_id).await;

        ask_question_decision(&ctx, ask_body("s1")).await;

        let prompts = state.list_prompts().await;
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0]["payload"]["has_older_pending"], serde_json::Value::Null);
    }

    fn register(state: &Arc<DaemonState>, id: &str) {
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session(id, std::path::Path::new("/tmp/x"), &settings, "2026-11-05T00:00:00Z");
    }

    /// A sub's question card shows in its parent's window while the answer
    /// target stays the sub; a normal chat's card shows on itself and carries
    /// no sub labels.
    #[tokio::test]
    async fn a_subs_question_displays_on_its_parent_and_a_normal_chats_on_itself() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        for id in ["main", "sub", "solo"] {
            register(&state, id);
        }
        state.registry.set_subchat_of("sub", Some("main".into()));
        state.registry.set_name("sub", "Fix login test".to_string());
        for id in ["sub", "solo"] {
            state.registry.record_builtin_ask_attempt(id);
            state.registry.record_builtin_ask_attempt(id);
            ask_question_decision(&ctx, ask_body(id)).await;
        }

        let prompts = state.list_prompts().await;
        let payload_of = |sid: &str| prompts.iter().find(|p| p["payload"]["session_id"] == sid).unwrap()["payload"].clone();
        let sub = payload_of("sub");
        assert_eq!(sub["display_session_id"], "main");
        assert_eq!(sub["sub_name"], "Fix login test");
        let solo = payload_of("solo");
        assert_eq!(solo["display_session_id"], "solo");
        assert!(solo.get("sub_name").is_none() && solo.get("sub_task").is_none());
    }

    /// The live frame the app and phone receive carries the same routing as
    /// the stored prompt, not only the listing.
    #[tokio::test]
    async fn the_published_question_frame_carries_the_display_chat() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        register(&state, "main");
        register(&state, "sub");
        state.registry.set_subchat_of("sub", Some("main".into()));
        state.registry.record_builtin_ask_attempt("sub");
        state.registry.record_builtin_ask_attempt("sub");
        let mut rx = state.notifier.subscribe();
        ask_question_decision(&ctx, ask_body("sub")).await;
        // A tracked session also publishes instances_changed first; skip to the card frame.
        let frame = loop {
            let f = rx.recv().await.expect("question_request published");
            if f["method"] == "question_request" {
                break f;
            }
        };
        assert_eq!(frame["params"]["display_session_id"], "main");
    }

    /// An unconfirmed sub question must not tell the sub to re-send through
    /// send_message: its chat is hidden, so Joe would never read it.
    #[tokio::test(start_paused = true)]
    async fn an_unconfirmed_sub_question_is_not_told_to_resend_via_send_message() {
        use axum::response::IntoResponse;
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        register(&state, "main");
        register(&state, "sub");
        register(&state, "solo");
        state.registry.set_subchat_of("sub", Some("main".into()));
        let mut notes = Vec::new();
        for (id, sid) in [("q-sub", "sub"), ("q-solo", "solo")] {
            let body = QuestRequestBody {
                id: id.to_string(),
                questions: json!([{ "question": "Tabs or spaces?" }]),
                session_id: Some(sid.to_string()),
                ..Default::default()
            };
            let resp = on_question_request(AxState(ctx.clone()), ValidatedJson(body)).await.into_response();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["acknowledged"], false);
            notes.push(v["note"].as_str().unwrap().to_string());
        }
        assert!(notes[0].contains("Do not re-send it with send_message"), "sub: {}", notes[0]);
        assert!(notes[1].contains("Re-send the same question as a plain-text message"), "normal chat keeps today's note");
    }

    /// Piece 1: two sessions must not share an attempt budget.
    #[tokio::test]
    async fn attempt_counter_is_per_session_id() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });

        ask_question_decision(&ctx, ask_body("s1")).await;
        ask_question_decision(&ctx, ask_body("s1")).await;
        // s1 is now primed for its 3rd (fallback) attempt; s2 must still be on
        // its 1st and redirect, not inherit s1's count.
        let decision = ask_question_decision(&ctx, ask_body("s2")).await;
        let reason = decision["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("mcp__cc_conductor__ask_user_question"), "s2 must start at attempt 1");
        assert!(state.list_prompts().await.is_empty(), "s2's 1st attempt must not post a card");
    }

    /// A durable AskUserQuestion prompt must SURVIVE the asking turn's EOF: the
    /// pump loop calls `expire_prompts_for_session` when the child closes, and
    /// that must not wipe a fire-and-forget card the user hasn't answered yet.
    #[tokio::test]
    async fn durable_question_survives_turn_end_expiry() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        state.registry.record_builtin_ask_attempt("s1");
        state.registry.record_builtin_ask_attempt("s1");
        ask_question_decision(&ctx, ask_body("s1")).await;
        assert_eq!(state.list_prompts().await.len(), 1);

        // The child EOFs at turn end -> expiry runs. The durable card stays.
        let expired = state.expire_prompts_for_session("s1").await;
        assert_eq!(expired, 0, "durable question must be skipped by turn-end expiry");
        assert_eq!(state.list_prompts().await.len(), 1, "card still open for the user to answer");
    }

    /// `expire_prompts_for_session` is also the reset point for the builtin
    /// attempt counter (a fresh `claude -p` child per turn), so a new turn
    /// gets a fresh redirect budget instead of inheriting the old turn's count.
    #[tokio::test]
    async fn expiry_resets_the_builtin_attempt_counter() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        ask_question_decision(&ctx, ask_body("s1")).await;
        ask_question_decision(&ctx, ask_body("s1")).await;

        state.expire_prompts_for_session("s1").await;

        let decision = ask_question_decision(&ctx, ask_body("s1")).await;
        let reason = decision["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("mcp__cc_conductor__ask_user_question"), "counter must have reset to attempt 1");
    }

    /// No pending answer oneshot is ever inserted - simulates the "shown"
    /// frontend branch confirming almost immediately, well inside the timeout.
    #[tokio::test]
    async fn question_request_acks_true_once_shown_branch_confirms() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });
        let mut rx = state.notifier.subscribe();

        let body = QuestRequestBody {
            id: "q1".to_string(),
            questions: json!([{ "question": "Tabs or spaces?" }]),
            session_id: Some("s1".to_string()),
            ..Default::default()
        };
        let confirmer_state = state.clone();
        let confirmer = tokio::spawn(async move {
            // A tiny head start lets on_question_request register its waiter
            // first - mirrors the real ordering (register happens before the
            // frontend can possibly have mounted anything).
            tokio::time::sleep(Duration::from_millis(10)).await;
            confirmer_state.confirm_question_rendered("q1").await;
        });
        let resp = on_question_request(AxState(ctx), ValidatedJson(body)).await.into_response();
        confirmer.await.unwrap();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let decision: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(decision["acknowledged"], true);

        assert!(state.pending.lock().await.is_empty(), "fire-and-forget must not insert a oneshot");
        let prompts = state.list_prompts().await;
        assert_eq!(prompts.len(), 1, "one recorded prompt");
        assert_eq!(prompts[0]["event"], "question-requested");
        assert_eq!(prompts[0]["durable"], true, "must be durable so turn-end can't wipe it");

        let frame = rx.recv().await.expect("question_request published");
        assert_eq!(frame["method"], "question_request");
        assert_eq!(frame["params"]["session_id"], "s1");
    }

    /// The daemon can't tell a "shown" confirmation from a "parked" one - both
    /// branches call the exact same RPC, and a backgrounded park is just as
    /// genuine a delivery as mounting the card DOM (todo 735 requires both).
    #[tokio::test]
    async fn question_request_acks_true_once_parked_branch_confirms() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state: state.clone() });

        let body = QuestRequestBody {
            id: "q2".to_string(),
            questions: json!([{ "question": "Tabs or spaces?" }]),
            session_id: Some("s1".to_string()),
            ..Default::default()
        };
        let confirmer_state = state.clone();
        let confirmer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            // Stands in for index.ts's parked branch (storePendingPrompt +
            // rerenderSidebar) calling the same RPC as the render path.
            confirmer_state.confirm_question_rendered("q2").await;
        });
        let resp = on_question_request(AxState(ctx), ValidatedJson(body)).await.into_response();
        confirmer.await.unwrap();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let decision: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(decision["acknowledged"], true, "a parked prompt is a genuine delivery, not a drop");
    }

    /// Timeout path: nobody ever confirms (no client attached - a normal
    /// state). Drives the helper directly with a short timeout instead of
    /// waiting out the real (multi-second) production ceiling.
    #[tokio::test]
    async fn await_render_confirmation_reports_false_and_cleans_up_on_timeout() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let confirm_rx = state.register_render_confirm("q3").await;

        let rendered = await_render_confirmation(&state, "q3", confirm_rx, Duration::from_millis(30)).await;

        assert!(!rendered, "no confirmation ever arrives -> must report false, not hang or silently succeed");
        assert!(
            state.render_confirm.lock().await.get("q3").is_none(),
            "a timed-out waiter must be torn down, not leaked"
        );
    }

    #[tokio::test]
    async fn ask_question_with_no_questions_denies_without_blocking() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let ctx = Arc::new(HookCtx { state });
        let decision = ask_question_decision(&ctx, json!({ "tool_input": {} })).await;
        assert_eq!(decision["hookSpecificOutput"]["permissionDecision"], "deny");
    }

    /// `final_stamp` from a chat that is not a sub is refused before anything is
    /// posted: no card, no pending prompt, no awaiting state.
    #[tokio::test]
    async fn final_stamp_from_a_non_sub_is_refused_and_posts_nothing() {
        let ctx = Arc::new(HookCtx {
            state: DaemonState::new(new_session_map(), SettingsCache::new(Settings::default())),
        });
        ctx.state.registry.upsert_interactive("plain", std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        let body = QuestRequestBody {
            id: "q-stamp".to_string(),
            questions: json!([{ "question": "Good?" }]),
            session_id: Some("plain".to_string()),
            final_stamp: true,
            ..Default::default()
        };
        let resp = on_question_request(AxState(ctx.clone()), ValidatedJson(body)).await.into_response();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["acknowledged"], json!(false));
        assert!(v["note"].as_str().unwrap().contains("only for a sub"), "{v}");
        assert!(ctx.state.list_prompts().await.is_empty(), "nothing was posted");
        assert_ne!(ctx.state.registry.get("plain").unwrap().awaiting.as_deref(), Some("question"));
    }
}
