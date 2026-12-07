//! `/messages/send` route: the `cc_conductor` `send_message` MCP tool POSTs
//! here. The transcript already carries the message via Claude's own
//! stream-json output; this route validates AND records the send (Stop-hook
//! enforcement, mirroring `report_turn_status`).

mod validate;

use super::validated_json::ValidatedJson;
use super::HookCtx;
use axum::{extract::State as AxState, http::StatusCode, response::IntoResponse, Json};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;
use crate::daemon::subchats::card_log::{self, AnswerCard, AnswerUpdate, BlockerCard, CardDetail};
use validate::{validate_details, validate_send};
pub(super) use validate::{validate_report, ReportFields};

/// `update_message`'s text cap (`send_message` caps per kind, see `text_cap`).
/// Deliberately NOT `repo_channel::MAX_TEXT_LEN` (2000) - that cap keeps a peer
/// wake line short inside another session's context; a report meant for Joe has
/// no such constraint. Sharing it is what produced the 3x-duplicate bug.
const MAX_MESSAGE_LEN: usize = 8000;

/// Sanity bound only. `resolveMessageOrdinal` in chat-event-handler.ts does the
/// real windowing (anything sent since Joe's second-most-recent message).
const MAX_ORDINAL: u64 = 64;

// Serialize: a send carrying `unsure_how_to_show` is logged with its whole input.
#[derive(Deserialize, Serialize, Default)]
pub(super) struct SendMessageBody {
    session_id: String,
    // `message` alias: the sibling UpdateMessageBody below has its OWN unrelated
    // `message: u64` field (an ordinal), and this route's tool is literally named
    // `send_message` - both nudge a caller toward guessing `message` here too.
    // Documented 8x across 2026-08-09 through 2026-10-19 in
    // project_report_turn_status_relay_decode_error.md, the last time landing a
    // "Failed to send" marker mid-transcript in a chat Joe was reading. Accepting
    // the alias is cheaper than relying on every caller recalling the right name.
    #[serde(alias = "message")]
    text: String,
    #[serde(default)]
    details: Option<Vec<Detail>>,
    // Every kind field is optional at decode time: a chat spawned before `kind`
    // existed sends none, and must learn the field from a clean `ok:false`
    // listing the kinds, not from a body-decode error. The frontend reads these
    // from the tool_use input in the transcript; the route only validates them.
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    verdict: Option<String>,
    #[serde(default)]
    tone: Option<String>,
    #[serde(default)]
    points: Option<Vec<String>>,
    #[serde(default)]
    done: Option<Vec<String>>,
    #[serde(default)]
    not_done: Option<Vec<String>>,
    #[serde(default)]
    waiting_on: Option<Vec<String>>,
    #[serde(default)]
    your_move: Option<Vec<String>>,
    #[serde(default)]
    was: Option<String>,
    #[serde(default)]
    copy: Option<String>,
    // answer only: Claude's clear rewrite of what Joe asked. The chat
    // dashboard's Answers card shows it in place of Joe's own wording.
    #[serde(default)]
    question: Option<String>,
    // Any kind: the verdicts of earlier answers that Joe's latest message shows
    // he read, as the chat judged it. The Answers card marks those read, since
    // only the chat reading his reply can tell (docs/chat-dashboard-design.md).
    #[serde(default)]
    read_answers: Option<Vec<String>>,
    // Tables and charts. Loose Values so one malformed visual is an `ok:false`
    // naming the fix, never a body-decode error (see `visuals.rs`).
    #[serde(default)]
    visuals: Option<Vec<serde_json::Value>>,
    // Any kind: why the chat was not sure how to show this data (which kind,
    // visual or card fits). The message is still sent; the reason goes to the
    // shown-badly log (`shown_badly.rs`) next to Joe's own flags.
    #[serde(default)]
    unsure_how_to_show: Option<String>,
    // Not validated here (the chat reads the chips off the transcript); kept as a
    // loose Value only so an unsure send's log row carries them like Joe's flag does.
    #[serde(default)]
    next_actions: Option<serde_json::Value>,
    // artifact only, optional: the slug of a preview Joe can open from the Feed
    // row. Loose Value so a wrong type is ignored, never a decode error
    // (`usable_preview_slug`).
    #[serde(default)]
    preview: Option<serde_json::Value>,
}

#[derive(Deserialize)]
pub(super) struct UpdateMessageBody {
    session_id: String,
    message: u64,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    retract: bool,
    #[serde(default)]
    details: Option<Vec<Detail>>,
    #[serde(default)]
    visuals: Option<Vec<serde_json::Value>>,
}

/// One click-to-open detail. The daemon does not store it: the frontend reads
/// `details` from the tool_use input in the transcript, so this only validates.
#[derive(Deserialize, Serialize)]
pub(super) struct Detail {
    id: String,
    // Read by the frontend from the transcript, not here.
    #[allow(dead_code)]
    label: String,
    body_md: String,
}

/// An `ok:false` reply carrying the fix; shared by every validation failure.
/// Also writes the rejection to the rejected-sends log, since the chat no
/// longer draws a pill for it.
fn rejection(route: &str, session_id: &str, kind: Option<&str>, err: String) -> (StatusCode, Json<serde_json::Value>) {
    super::rejected_sends::record(route, session_id, kind, &err);
    (StatusCode::OK, Json(json!({"ok": false, "error": err})))
}

fn card_details(details: &[Detail]) -> Vec<CardDetail> {
    details
        .iter()
        .map(|d| CardDetail { id: d.id.clone(), label: d.label.clone(), body_md: d.body_md.clone() })
        .collect()
}

/// A sub's `blocker`, `answer` and `rating` also show in its main chat's window;
/// every other kind (a report, a plan, progress) stays in the sub, which nobody
/// reads. Nothing here wakes the main agent or enters its transcript: it is a
/// card-log append the chat renders itself.
///
/// `Some` names what the sub should be told when a card of a sub on another machine could
/// not be queued for its home, where it would have been drawn.
fn draw_sub_card(ctx: &HookCtx, body: &SendMessageBody) -> Option<&'static str> {
    let text = body.text.trim().to_string();
    let verdict = body.verdict.as_deref().unwrap_or("").trim().to_string();
    let points = body.points.clone().unwrap_or_default();
    // Every send takes a slot, drawn or not: `update_message` counts all of the
    // sub's own messages, so a report in between moves an answer's ordinal.
    let mut lost = None;
    let drawn = match body.kind.as_deref() {
        Some("blocker") => {
            if card_log::send_blocker(&ctx.state, &body.session_id, BlockerCard { text, verdict, tone: body.tone.clone(), points }).is_err() {
                lost = Some(CARD_LOST_NOTE);
            }
            None
        }
        Some(kind @ ("answer" | "rating")) => {
            let sent = card_log::send_answer(
                &ctx.state,
                &body.session_id,
                AnswerCard {
                    kind: kind.into(),
                    text,
                    verdict,
                    tone: body.tone.clone(),
                    points,
                    details: card_details(body.details.as_deref().unwrap_or_default()),
                    visuals: body.visuals.clone().unwrap_or_default(),
                    question: body.question.clone(),
                    ..AnswerCard::default()
                },
            );
            match sent {
                Ok(id) => id,
                Err(_) => {
                    lost = Some(CARD_LOST_NOTE);
                    None
                }
            }
        }
        _ => None,
    };
    card_log::note_send(&ctx.state, &body.session_id, drawn);
    if lost.is_some() {
        super::rejected_sends::record("/messages/send", &body.session_id, body.kind.as_deref(), CARD_LOST_NOTE);
    }
    lost
}

/// What a sub on another machine is told when its card never reached its main chat's machine.
const CARD_LOST_NOTE: &str = "Your message was sent, but the card for it could not be passed on to your main chat's machine, so Joe will not see it there. Send it again.";

/// What a sub on another machine is told when its revision never reached its main chat's machine.
const REVISION_LOST_NOTE: &str = "Your revision was accepted, but it could not be passed on to your main chat's machine, so Joe will still see the earlier card there. Send the revision again as a new message; a retracted message no longer counts in your numbering, so it cannot be named a second time.";

/// A sub's `update_message` on a message of this turn that drew a card rewrites that card (on
/// its home's log for a visiting sub). `Some` names what the sub should be told when the
/// revision of a card on another machine could not be queued for its home.
fn update_sub_card(ctx: &HookCtx, body: &UpdateMessageBody) -> Option<&'static str> {
    card_log::send_answer_update(
        &ctx.state,
        &body.session_id,
        AnswerUpdate {
            text: body.text.as_deref().map(|t| t.trim().to_string()).filter(|t| !t.is_empty() && !body.retract),
            details: body.details.as_deref().map(card_details),
            visuals: body.visuals.clone(),
            retract: body.retract,
            ordinal: body.message,
        },
    )
    .err()
    .map(|_| REVISION_LOST_NOTE)
}

/// A send the chat flagged with `unsure_how_to_show` goes to the shown-badly
/// log, as the input it was sent with. Only a send that passed is logged, so a
/// rejected try and its corrected resend count once.
fn log_unsure(ctx: &HookCtx, body: &SendMessageBody) {
    let Some(reason) = body.unsure_how_to_show.as_deref() else { return };
    let mut input = serde_json::to_value(body).unwrap_or_default();
    if let Some(map) = input.as_object_mut() {
        map.retain(|k, v| !v.is_null() && k != "session_id" && k != "unsure_how_to_show");
    }
    super::shown_badly::record(&ctx.state, super::shown_badly::Source::Claude, &body.session_id, None, input, reason);
}

pub(super) async fn on_send_message(
    AxState(ctx): AxState<Arc<HookCtx>>,
    ValidatedJson(body): ValidatedJson<SendMessageBody>,
) -> impl IntoResponse {
    // todo 824 remaining 1: reachable only via the MCP `send_message` tool -
    // mark even a validation-rejected call, since arrival alone is the proof.
    super::mark_mcp_tool_used(&ctx, &body.session_id);
    let kind = body.kind.as_deref();
    let gen = ctx.state.registry.current_turn_gen(&body.session_id);
    // The chat keeps a rejected send as a failed row that still takes an ordinal
    // (`resolveOrdinalIn`), so a sub's rejected send takes a slot here too.
    let refuse = |err: String| {
        ctx.state.registry.mark_send_refused(&body.session_id, gen);
        card_log::note_send(&ctx.state, &body.session_id, None);
        rejection("/messages/send", &body.session_id, kind, err)
    };
    if let Err(e) = validate_send(&body) {
        return refuse(e);
    }
    if let Some(Err(e)) = body.details.as_deref().map(validate_details) {
        return refuse(e);
    }
    if kind == Some("answer") && !ctx.state.registry.try_claim_answer(&body.session_id, gen) {
        return refuse("this turn already sent an answer, and a turn replies to one message from Joe. If this is progress, put it in write_plan (the checklist) and send nothing. If it is finished work, send kind report. Otherwise fold it into one answer with update_message.".into());
    }
    // An ack is never drawn, so it is not the turn's reply: it only counts
    // when the turn handed work to a sub (`stop.rs` decides that at Stop).
    if kind == Some("ack") {
        ctx.state.registry.mark_ack_sent(&body.session_id, gen);
    } else {
        ctx.state.registry.mark_message_sent(&body.session_id, gen);
    }
    let card_lost = draw_sub_card(&ctx, &body);
    log_unsure(&ctx, &body);
    log::debug!("session {} sent a message", body.session_id);
    let mut reply = json!({"ok": true, "message": 1});
    // The send went out; only the Feed's preview row is lost, so say so rather than reject.
    if body.preview.as_ref().is_some_and(|p| !p.is_null()) && validate::usable_preview_slug(&body).is_none() {
        reply["preview_ignored"] = json!("preview is only for artifact and must be a slug (a-z, 0-9, - _ .; at most 80 chars): the message was sent without the preview link");
    }
    if let Some(note) = card_lost {
        reply["card_lost"] = json!(note);
    }
    (StatusCode::OK, Json(reply))
}

pub(super) async fn on_update_message(
    AxState(ctx): AxState<Arc<HookCtx>>,
    ValidatedJson(body): ValidatedJson<UpdateMessageBody>,
) -> impl IntoResponse {
    // todo 824 remaining 1: reachable only via the MCP `update_message` tool.
    super::mark_mcp_tool_used(&ctx, &body.session_id);
    if body.message < 1 || body.message > MAX_ORDINAL {
        return rejection("/messages/update", &body.session_id, None, "message must be 1 or greater".into());
    }
    if !body.retract {
        let trimmed = body.text.as_deref().unwrap_or("").trim().to_string();
        if trimmed.is_empty() {
            return rejection("/messages/update", &body.session_id, None, "text is required unless retract is true".into());
        }
        if trimmed.chars().count() > MAX_MESSAGE_LEN {
            return rejection("/messages/update", &body.session_id, None, format!("text exceeds {MAX_MESSAGE_LEN} chars"));
        }
        // The daemon stores no kind, except on a sub's card in its main chat's log: there the
        // revision is held to the cap its kind had when it was sent.
        if let Some(kind) = card_log::update_target_kind(&ctx.state, &body.session_id, body.message) {
            let cap = validate::text_cap(&kind);
            let n = trimmed.chars().count();
            if n > cap {
                return rejection("/messages/update", &body.session_id, Some(&kind), format!("text is {n} chars, over {kind}'s {cap}: move detail into details"));
            }
        }
    }
    if let Some(Err(e)) = body.details.as_deref().map(validate_details) {
        return rejection("/messages/update", &body.session_id, None, e);
    }
    if let Some(Err(e)) = body.visuals.as_deref().map(super::visuals::validate_visuals) {
        return rejection("/messages/update", &body.session_id, None, e);
    }
    // A revision counts as this turn having spoken, so a correction-only turn
    // doesn't trip the Stop-hook's "said nothing" enforcement.
    let gen = ctx.state.registry.current_turn_gen(&body.session_id);
    ctx.state.registry.mark_message_sent(&body.session_id, gen);
    let mut reply = json!({"ok": true});
    if let Some(note) = update_sub_card(&ctx, &body) {
        super::rejected_sends::record("/messages/update", &body.session_id, None, note);
        reply["card_lost"] = json!(note);
    }
    (StatusCode::OK, Json(reply))
}

#[cfg(test)]
mod tests {
    use super::validate::{text_cap, KINDS};
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::types::Settings;

    fn ctx() -> Arc<HookCtx> {
        Arc::new(HookCtx {
            state: DaemonState::new(new_session_map(), SettingsCache::new(Settings::default())),
        })
    }

    async fn body_json(resp: axum::response::Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn send_message_body_accepts_the_documented_text_field() {
        let body: SendMessageBody =
            serde_json::from_str(r#"{"session_id":"s1","text":"hi"}"#).unwrap();
        assert_eq!(body.text, "hi");
    }

    #[test]
    fn send_message_body_also_accepts_the_commonly_guessed_message_field() {
        let body: SendMessageBody =
            serde_json::from_str(r#"{"session_id":"s1","message":"hi"}"#).unwrap();
        assert_eq!(body.text, "hi");
    }

    fn detail(id: &str, body: &str) -> serde_json::Value {
        json!({"id": id, "label": "L", "body_md": body})
    }

    async fn send_with(details: Vec<serde_json::Value>) -> serde_json::Value {
        send_json(json!({
            "session_id": "s", "text": "hi", "kind": "answer", "verdict": "Yes", "details": details
        }))
        .await
    }

    /// Decodes `v` the way the route does, so a field the struct does not know
    /// about would fail here rather than slip through.
    fn body_of(v: serde_json::Value) -> SendMessageBody {
        serde_json::from_value(v).unwrap()
    }

    async fn send_json(v: serde_json::Value) -> serde_json::Value {
        body_json(on_send_message(AxState(ctx()), ValidatedJson(body_of(v))).await.into_response()).await
    }

    /// A report body that passes; each test overrides one field.
    fn report(extra: serde_json::Value) -> serde_json::Value {
        let mut v = json!({"session_id": "s", "kind": "report", "verdict": "Built, not pushed", "text": "Built it."});
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        v
    }

    fn error_of(v: &serde_json::Value) -> String {
        assert_eq!(v["ok"], json!(false), "expected a rejection, got {v}");
        v["error"].as_str().unwrap().to_string()
    }

    fn kinded(kind: &str, verdict: Option<&str>, text: &str) -> SendMessageBody {
        SendMessageBody {
            session_id: "s".into(),
            text: text.into(),
            kind: Some(kind.into()),
            verdict: verdict.map(Into::into),
            ..Default::default()
        }
    }

    /// A sub's blocker reaches its main chat's card log through the real route,
    /// and a progress message from the same sub does not.
    #[tokio::test]
    async fn a_sub_blocker_is_drawn_in_the_main_chat_and_another_kind_is_not() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let c = ctx();
        for id in ["blk-main", "blk-sub"] {
            c.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        }
        c.state.registry.set_subchat_of("blk-sub", Some("blk-main".into()));
        let send = |v: serde_json::Value| {
            let c = c.clone();
            async move { body_json(on_send_message(AxState(c), ValidatedJson(body_of(v))).await.into_response()).await }
        };
        let ok = send(json!({"session_id": "blk-sub", "kind": "blocker", "verdict": "Blocked", "text": "No design file"})).await;
        assert_eq!(ok["ok"], json!(true), "{ok}");
        let ok = send(json!({"session_id": "blk-sub", "kind": "report", "verdict": "Built, not pushed", "text": "Built it."})).await;
        assert_eq!(ok["ok"], json!(true), "{ok}");
        let cards = crate::daemon::subchats::card_log::read("blk-main");
        assert_eq!(cards.len(), 1, "only the blocker is drawn: {cards:?}");
        assert_eq!((cards[0].kind.as_str(), cards[0].text.as_str()), ("blocker", "No design file"));
        // A chat that is not a sub draws nothing anywhere.
        let ok = send(json!({"session_id": "blk-main", "kind": "blocker", "verdict": "Blocked", "text": "mine"})).await;
        assert_eq!(ok["ok"], json!(true));
        assert_eq!(crate::daemon::subchats::card_log::read("blk-main").len(), 1);
        assert!(crate::daemon::subchats::card_log::read("blk-sub").is_empty());
    }

    /// A visiting sub's card that cannot be queued for its home is said so in the reply (the
    /// sub can send it again) and is recorded; one that fits is queued with no such note.
    #[tokio::test]
    async fn a_visiting_subs_card_that_is_lost_says_so_in_the_reply() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let c = ctx();
        c.state.registry.upsert_interactive("lost-sub", std::path::Path::new("."), "proj", "2026-11-18T00:00:00Z");
        c.state.registry.set_subchat_of("lost-sub", Some("lost-main".into()));
        crate::daemon::subchats::store_visiting_brief("lost-sub", "lost-main", "lost-pc");
        let send = |v: serde_json::Value| {
            let c = c.clone();
            async move { body_json(on_send_message(AxState(c), ValidatedJson(body_of(v))).await.into_response()).await }
        };
        let fits = send(json!({"session_id": "lost-sub", "kind": "blocker", "verdict": "Stuck", "text": "need a key"})).await;
        assert_eq!(fits["ok"], json!(true), "{fits}");
        assert!(fits.get("card_lost").is_none(), "{fits}");
        // A folder where the outbox file belongs: the next card cannot be queued.
        let outbox = crate::settings::paths::data_dir().unwrap().join("subchats").join(format!("outbox{}.json", crate::daemon::instance::instance_suffix()));
        std::fs::remove_file(&outbox).unwrap();
        std::fs::create_dir(&outbox).unwrap();
        let lost = send(json!({"session_id": "lost-sub", "kind": "answer", "verdict": "Yes", "text": "t"})).await;
        assert_eq!(lost["ok"], json!(true), "{lost}");
        assert_eq!(lost["card_lost"], json!(CARD_LOST_NOTE), "{lost}");
    }

    /// A sub's answer reaches its main chat in full (text, points, details, its
    /// question), under the sub's name; the sub's turn-end update rewrites that card;
    /// a main chat's own answer draws no card of its own.
    #[tokio::test]
    async fn a_sub_answer_is_drawn_in_the_main_chat_with_its_details_and_an_update_rewrites_it() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let c = ctx();
        for id in ["sa-main", "sa-sub"] {
            c.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-05T00:00:00Z");
        }
        c.state.registry.set_subchat_of("sa-sub", Some("sa-main".into()));
        c.state.registry.set_name("sa-sub", "release-q".into());
        let send = |v: serde_json::Value| {
            let c = c.clone();
            async move { body_json(on_send_message(AxState(c), ValidatedJson(body_of(v))).await.into_response()).await }
        };
        let ok = send(json!({
            "session_id": "sa-sub", "kind": "answer", "verdict": "It is the Gboard swipe", "text": "See [the trace](#d:trace).",
            "points": ["one", "two"], "question": "Why does swipe fail?",
            "details": [detail("trace", "the whole trace")],
        }))
        .await;
        assert_eq!(ok["ok"], json!(true), "{ok}");
        let cards = crate::daemon::subchats::card_log::read("sa-main");
        assert_eq!(cards.len(), 1, "{cards:?}");
        let card = &cards[0];
        assert_eq!((card.kind.as_str(), card.sub_name.as_deref()), ("answer", Some("release-q")));
        assert_eq!((card.verdict.as_str(), card.text.as_str()), ("It is the Gboard swipe", "See [the trace](#d:trace)."));
        assert_eq!(card.points, vec!["one", "two"]);
        assert_eq!(card.question.as_deref(), Some("Why does swipe fail?"));
        assert_eq!((card.details[0].id.as_str(), card.details[0].body_md.as_str()), ("trace", "the whole trace"), "the full answer is kept, not only the 200 char finish text");

        // A report sent after it takes ordinal 1, so the answer is now message 2.
        let ok = send(json!({"session_id": "sa-sub", "kind": "report", "verdict": "Built, not pushed", "text": "Built it."})).await;
        assert_eq!(ok["ok"], json!(true), "{ok}");
        let update = |v: serde_json::Value| {
            let c = c.clone();
            async move {
                let upd: UpdateMessageBody = serde_json::from_value(v).unwrap();
                on_update_message(AxState(c), ValidatedJson(upd)).await;
            }
        };
        // A second answer in the turn is refused, but the chat keeps it as a failed row that
        // still takes an ordinal: the answer is now message 3.
        let refused = send(json!({"session_id": "sa-sub", "kind": "answer", "verdict": "Again", "text": "twice"})).await;
        assert_eq!(refused["ok"], json!(false), "{refused}");
        // An update of the report (message 2), the refused row (1) or a message that does not exist leaves the answer card alone.
        update(json!({"session_id": "sa-sub", "message": 2, "text": "Not the answer."})).await;
        update(json!({"session_id": "sa-sub", "message": 1, "text": "Not the answer either."})).await;
        update(json!({"session_id": "sa-sub", "message": 9, "retract": true})).await;
        let cards = crate::daemon::subchats::card_log::read("sa-main");
        assert_eq!((cards[0].text.as_str(), cards[0].retracted), ("See [the trace](#d:trace).", false));
        // The answer is message 3; its update rewrites the same card.
        update(json!({"session_id": "sa-sub", "message": 3, "text": "Revised.", "details": [detail("trace", "a better trace")]})).await;
        let cards = crate::daemon::subchats::card_log::read("sa-main");
        assert_eq!(cards.len(), 1, "rewritten, not doubled");
        assert_eq!((cards[0].text.as_str(), cards[0].details[0].body_md.as_str()), ("Revised.", "a better trace"));
        // Retracting the report, then the refused row, leaves the answer untouched and stops counting
        // both, so the answer is message 1.
        update(json!({"session_id": "sa-sub", "message": 2, "retract": true})).await;
        update(json!({"session_id": "sa-sub", "message": 1, "retract": true})).await;
        assert!(!crate::daemon::subchats::card_log::read("sa-main")[0].retracted);
        update(json!({"session_id": "sa-sub", "message": 1, "retract": true})).await;
        assert!(crate::daemon::subchats::card_log::read("sa-main")[0].retracted);

        // A main chat's own answer is already in its own transcript.
        let ok = send(json!({"session_id": "sa-main", "kind": "answer", "verdict": "Yes", "text": "mine"})).await;
        assert_eq!(ok["ok"], json!(true), "{ok}");
        assert_eq!(crate::daemon::subchats::card_log::read("sa-main").len(), 1);
    }

    /// A turn replies to one message from Joe: a second `answer` is progress
    /// narration under the wrong label, so it is refused with the fix named. Other
    /// kinds are unaffected, and the turn's end frees the slot for the next one.
    #[tokio::test]
    async fn a_second_answer_in_one_turn_is_refused_but_other_kinds_and_the_next_turn_pass() {
        let c = ctx();
        c.state.registry.upsert_interactive("ans", std::path::Path::new("."), "proj", "2026-11-08T00:00:00Z");
        let send = |kind: &str| {
            let c = c.clone();
            let v = json!({"session_id": "ans", "kind": kind, "verdict": "Yes", "text": "now testing"});
            async move { body_json(on_send_message(AxState(c), ValidatedJson(body_of(v))).await.into_response()).await }
        };
        assert_eq!(send("answer").await["ok"], json!(true));
        let e = error_of(&send("answer").await);
        assert!(e.contains("write_plan") && e.contains("report"), "{e}");
        assert_eq!(send("report").await["ok"], json!(true), "another kind still passes");
        let gen = c.state.registry.current_turn_gen("ans");
        c.state.registry.take_reported_status_if_gen("ans", gen);
        assert_eq!(send("answer").await["ok"], json!(true), "the next turn gets its own answer");
    }

    #[tokio::test]
    async fn valid_details_are_accepted_on_send_and_update() {
        let v = send_with(vec![detail("a-1", "body"), detail("b", "")]).await;
        assert_eq!(v, json!({"ok": true, "message": 1}));
        let upd: UpdateMessageBody = serde_json::from_value(
            json!({"session_id": "s", "message": 1, "text": "x", "details": [detail("a", "b")]}),
        )
        .unwrap();
        let resp = on_update_message(AxState(ctx()), ValidatedJson(upd)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(true));
    }

    #[tokio::test]
    async fn bad_details_are_rejected() {
        for bad in ["Bad", "has space", "", &"a".repeat(33)] {
            assert_eq!(send_with(vec![detail(bad, "b")]).await["ok"], json!(false), "id {bad:?}");
        }
        let dup = send_with(vec![detail("a", "1"), detail("a", "2")]).await;
        assert!(dup["error"].as_str().unwrap().contains("twice"));
        let seven: Vec<_> = (0..7).map(|i| detail(&format!("d{i}"), "b")).collect();
        assert_eq!(send_with(seven).await["ok"], json!(false));
        let big = send_with(vec![detail("a", &"x".repeat(4097))]).await;
        assert_eq!(big["ok"], json!(false));
        assert_eq!(send_with(vec![detail("a", &"x".repeat(4096))]).await["ok"], json!(true));
    }

    #[tokio::test]
    async fn bad_details_on_update_do_not_record_message_sent() {
        let c = ctx();
        let upd: UpdateMessageBody = serde_json::from_value(
            json!({"session_id": "s", "message": 1, "text": "x", "details": [detail("Bad", "b")]}),
        )
        .unwrap();
        on_update_message(AxState(c.clone()), ValidatedJson(upd)).await;
        assert!(c.state.registry.peek_message_sent_gen("s").is_none());
    }

    #[tokio::test]
    async fn valid_text_route_returns_ok() {
        let body = kinded("report", Some("Built"), "Finished the build.");
        let resp = on_send_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body_json(resp).await, json!({"ok": true, "message": 1}));
    }

    #[tokio::test]
    async fn text_caps_are_per_kind_and_the_error_names_the_fix() {
        // (kind, cap, verdict): ack 80, report 200, answer 400, everything else 300.
        let cases = [
            ("ack", 80, None), ("report", 200, Some("v")), ("answer", 400, Some("v")),
            ("plan", 300, None), ("blocker", 300, Some("v")), ("do_this", 300, Some("v")),
            ("rating", 300, Some("v")), ("correction", 300, Some("v")), ("call", 300, Some("v")),
            ("handoff", 300, None), ("artifact", 300, None), ("discovery", 300, Some("v")),
        ];
        for (kind, cap, verdict) in cases {
            let at_cap = kinded(kind, verdict, &"x".repeat(cap));
            assert!(validate_send(&at_cap).is_ok(), "{kind} at {cap}");
            let over = validate_send(&kinded(kind, verdict, &"x".repeat(cap + 1))).unwrap_err();
            assert!(over.contains(&format!("text is {} chars, over {kind}'s {cap}", cap + 1)), "{over}");
            assert!(over.contains("details"), "{over}");
        }
    }

    #[tokio::test]
    async fn send_rejects_text_far_over_any_cap() {
        let v = send_json(report(json!({"text": "x".repeat(4000)}))).await;
        assert!(error_of(&v).contains("text is 4000 chars, over report's 200"));
    }

    #[tokio::test]
    async fn a_kindless_send_is_rejected_with_a_message_listing_the_kinds() {
        // A chat spawned before `kind` existed sends only text; it must decode
        // and then learn the field from the error.
        let v = send_json(json!({"session_id": "s", "text": "Finished the build."})).await;
        let e = error_of(&v);
        for k in KINDS {
            assert!(e.contains(k), "{e} should list {k}");
        }
        assert!(e.contains("kind is required"));
    }

    #[tokio::test]
    async fn an_unknown_kind_is_rejected_with_a_message_listing_the_kinds() {
        let e = error_of(&send_json(report(json!({"kind": "status"}))).await);
        assert!(e.contains("\"status\" is not a kind"), "{e}");
        assert!(e.contains("do_this") && e.contains("ack"), "{e}");
    }

    #[tokio::test]
    async fn a_rejected_send_still_counts_as_arriving_but_not_as_sent() {
        let c = ctx();
        let body = body_of(json!({"session_id": "s", "text": "no kind"}));
        let resp = on_send_message(AxState(c.clone()), ValidatedJson(body)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(false));
        assert!(c.state.registry.peek_message_sent_gen("s").is_none());
        assert_eq!(c.state.registry.peek_mcp_tool_used_gen("s"), Some(0), "arrival alone is the MCP proof");
    }

    /// Status lines against results that only look similar. A `call` is a decision
    /// whose verdict is naturally a gerund ("Adding a column, not a table"), so it
    /// is never checked.
    #[test]
    fn a_status_line_is_refused_as_a_result_kind_but_a_result_and_a_plan_pass() {
        for kind in ["answer", "report", "discovery"] {
            for verdict in ["Committing the removal", "Button removed, committing next", "Now committing", "Next: pushing"] {
                let e = validate_send(&kinded(kind, Some(verdict), "Done with the first part.")).unwrap_err();
                assert!(e.contains("progress update") && e.contains("write_plan"), "{kind} {verdict}: {e}");
            }
            for text in ["Claude is now fixing the test.", "Claude Is committing and pushing those two files.", "Claude is now pushing it."] {
                let e = validate_send(&kinded(kind, Some("Yes"), text)).unwrap_err();
                assert!(e.contains("progress update"), "{kind} {text}: {e}");
            }
            for verdict in [
                "Removed and committed", "Nothing to commit", "Missing field", "Committed, not pushed", "Stuck on auth",
                "Working tree clean", "Building on Windows fails", "Testing gap found", "Reading the log shows X",
            ] {
                assert!(validate_send(&kinded(kind, Some(verdict), "It is done.")).is_ok(), "{kind} {verdict}");
            }
            assert!(validate_send(&kinded(kind, Some("Yes"), "Claude is waiting on your answer.")).is_ok(), "{kind}");
            assert!(validate_send(&kinded(kind, Some("Yes"), "Claude is running the tests, 3 of 5 done.")).is_ok(), "{kind}: running is not on the list");
        }
        for verdict in ["Adding a column, not a table", "Committing the removal", "Fixing it in the daemon"] {
            assert!(validate_send(&kinded("call", Some(verdict), "It is a decision.")).is_ok(), "call {verdict}");
        }
        assert!(validate_send(&kinded("plan", None, "Claude is now refreshing the status.")).is_ok(), "a plan may say what is next");
    }

    #[tokio::test]
    async fn verdict_is_required_for_the_eight_kinds_that_carry_one() {
        for kind in ["report", "answer", "blocker", "do_this", "rating", "correction", "call", "discovery"] {
            let e = validate_send(&kinded(kind, None, "text")).unwrap_err();
            assert!(e.contains(&format!("{kind} needs a verdict")), "{e}");
            let blank = validate_send(&kinded(kind, Some("   "), "text")).unwrap_err();
            assert!(blank.contains("needs a verdict"), "{blank}");
            assert!(validate_send(&kinded(kind, Some("Yes"), "text")).is_ok(), "{kind}");
        }
    }

    #[tokio::test]
    async fn verdict_is_rejected_for_the_four_kinds_that_test_as_filler() {
        for kind in ["plan", "handoff", "artifact", "ack"] {
            let e = validate_send(&kinded(kind, Some("Plan ready"), "text")).unwrap_err();
            assert!(e.contains(&format!("{kind} takes no verdict")), "{e}");
            assert!(validate_send(&kinded(kind, None, "text")).is_ok(), "{kind}");
        }
    }

    #[tokio::test]
    async fn verdict_over_forty_chars_is_rejected() {
        assert!(validate_send(&kinded("report", Some(&"v".repeat(40)), "t")).is_ok());
        let e = validate_send(&kinded("report", Some(&"v".repeat(41)), "t")).unwrap_err();
        assert!(e.contains("verdict is 41 chars, over 40"), "{e}");
    }

    #[tokio::test]
    async fn tone_must_be_good_bad_or_neutral() {
        for t in ["good", "bad", "neutral"] {
            assert_eq!(send_json(report(json!({"tone": t}))).await["ok"], json!(true), "{t}");
        }
        let e = error_of(&send_json(report(json!({"tone": "angry"}))).await);
        assert!(e.contains("tone \"angry\""), "{e}");
    }

    #[tokio::test]
    async fn points_are_capped_in_count_and_length_and_banned_on_ack() {
        let six: Vec<_> = (0..6).map(|_| "p").collect();
        assert_eq!(send_json(report(json!({"points": six}))).await["ok"], json!(true));
        let seven: Vec<_> = (0..7).map(|_| "p").collect();
        assert!(error_of(&send_json(report(json!({"points": seven}))).await).contains("points has 7 items, over 6"));
        assert_eq!(send_json(report(json!({"points": ["x".repeat(200)]}))).await["ok"], json!(true));
        assert!(error_of(&send_json(report(json!({"points": ["x".repeat(201)]}))).await).contains("201 chars, over 200"));

        let ack = json!({"session_id": "s", "kind": "ack", "text": "ok", "points": ["p"]});
        assert!(error_of(&send_json(ack).await).contains("ack takes no points"));
    }

    #[tokio::test]
    async fn report_rows_are_capped_and_rejected_on_other_kinds() {
        for name in ["done", "not_done", "waiting_on", "your_move"] {
            let eight: Vec<_> = (0..8).map(|_| "r").collect();
            assert_eq!(send_json(report(json!({ name: eight }))).await["ok"], json!(true), "{name}");
            let nine: Vec<_> = (0..9).map(|_| "r").collect();
            let e = error_of(&send_json(report(json!({ name: nine }))).await);
            assert!(e.contains(&format!("{name} has 9 items, over 8")), "{e}");
            assert_eq!(send_json(report(json!({ name: ["x".repeat(120)] }))).await["ok"], json!(true));
            let long = error_of(&send_json(report(json!({ name: ["x".repeat(121)] }))).await);
            assert!(long.contains("121 chars, over 120"), "{long}");

            let answer = json!({"session_id": "s", "kind": "answer", "verdict": "Yes", "text": "t", name: ["r"]});
            let e = error_of(&send_json(answer).await);
            let only = if name == "waiting_on" { "report or blocker" } else { "report" };
            assert!(e.contains(&format!("{name} is only for {only}, not answer")), "{e}");
        }
    }

    /// `waiting_on` names what a blocker waits on when it is not Joe; the other
    /// report rows stay report-only.
    #[tokio::test]
    async fn a_blocker_may_carry_waiting_on_and_no_other_report_row() {
        let blocker = |extra: serde_json::Value| {
            let mut b = json!({"session_id": "s", "kind": "blocker", "verdict": "Waits on Gate 2", "text": "t"});
            b.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            b
        };
        assert_eq!(send_json(blocker(json!({"waiting_on": ["Gate 2"]}))).await["ok"], json!(true));
        let nine: Vec<_> = (0..9).map(|_| "r").collect();
        assert!(error_of(&send_json(blocker(json!({"waiting_on": nine}))).await).contains("waiting_on has 9 items, over 8"));
        let e = error_of(&send_json(blocker(json!({"your_move": ["x"]}))).await);
        assert!(e.contains("your_move is only for report, not blocker"), "{e}");
    }

    #[tokio::test]
    async fn was_is_correction_only_and_capped_at_100() {
        let correction = |was: String| json!({
            "session_id": "s", "kind": "correction", "verdict": "Wrong earlier", "text": "t", "was": was
        });
        assert_eq!(send_json(correction("x".repeat(100))).await["ok"], json!(true));
        assert!(error_of(&send_json(correction("x".repeat(101))).await).contains("was is 101 chars, over 100"));
        assert!(error_of(&send_json(report(json!({"was": "old"}))).await).contains("was is only for correction, not report"));
    }

    #[tokio::test]
    async fn copy_is_do_this_only_and_capped_at_4000() {
        let do_this = |copy: String| json!({
            "session_id": "s", "kind": "do_this", "verdict": "Run this", "text": "t", "copy": copy
        });
        assert_eq!(send_json(do_this("x".repeat(4000))).await["ok"], json!(true));
        assert!(error_of(&send_json(do_this("x".repeat(4001))).await).contains("copy is 4001 chars, over 4000"));
        assert!(error_of(&send_json(report(json!({"copy": "cmd"}))).await).contains("copy is only for do_this, not report"));
    }

    #[tokio::test]
    async fn question_is_answer_only_non_empty_and_capped_at_200() {
        let answer = |q: serde_json::Value| json!({
            "session_id": "s", "kind": "answer", "verdict": "Yes", "text": "t", "question": q
        });
        assert_eq!(send_json(answer(json!("Does the token need write access?"))).await["ok"], json!(true));
        assert_eq!(send_json(answer(json!("x".repeat(200)))).await["ok"], json!(true));
        assert!(error_of(&send_json(answer(json!("x".repeat(201)))).await).contains("question is 201 chars, over 200"));
        assert!(error_of(&send_json(answer(json!("   "))).await).contains("question is empty"));
        assert!(error_of(&send_json(report(json!({"question": "q?"}))).await).contains("question is only for answer, not report"));
        // Optional: an answer without one still passes, and the dashboard falls back to Joe's message.
        let bare = json!({"session_id": "s", "kind": "answer", "verdict": "Yes", "text": "t"});
        assert_eq!(send_json(bare).await["ok"], json!(true));
    }

    #[tokio::test]
    async fn read_answers_takes_any_kind_up_to_eight_verdict_sized_items() {
        let with = |kind: &str, read: serde_json::Value| {
            let mut b = json!({"session_id": "s", "kind": kind, "text": "t", "read_answers": read});
            if kind != "ack" {
                b["verdict"] = json!("Yes");
            }
            b
        };
        // Any kind: the first message after Joe's carries it, whatever it is.
        for kind in ["ack", "report", "answer", "plan"] {
            let mut b = with(kind, json!(["Read-only is enough"]));
            if kind == "plan" {
                b.as_object_mut().unwrap().remove("verdict");
            }
            assert_eq!(send_json(b).await["ok"], json!(true), "{kind}");
        }
        assert_eq!(send_json(with("ack", json!(["x".repeat(40)]))).await["ok"], json!(true));
        let long = error_of(&send_json(with("ack", json!(["x".repeat(41)]))).await);
        assert!(long.contains("read_answers item is 41 chars, over 40"), "{long}");
        assert!(error_of(&send_json(with("ack", json!(["  "]))).await).contains("read_answers has an empty item"));
        let nine: Vec<String> = (0..9).map(|i| format!("v{i}")).collect();
        assert!(error_of(&send_json(with("ack", json!(nine))).await).contains("read_answers has 9 items, over 8"));
    }

    #[tokio::test]
    async fn a_full_report_with_every_optional_field_is_accepted() {
        let v = report(json!({
            "tone": "good", "points": ["a"], "done": ["d"], "not_done": ["n"],
            "waiting_on": ["w"], "your_move": ["m"], "next_actions": ["/commit"],
            "details": [detail("x", "b")],
        }));
        assert_eq!(send_json(v).await, json!({"ok": true, "message": 1}));
    }

    #[tokio::test]
    async fn retract_needs_no_text() {
        let body = UpdateMessageBody {
            session_id: "s".into(), message: 1, text: None, retract: true, details: None, visuals: None,
        };
        let resp = on_update_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(true));
    }

    #[tokio::test]
    async fn edit_without_text_is_rejected() {
        let body = UpdateMessageBody {
            session_id: "s".into(), message: 1, text: None, retract: false, details: None, visuals: None,
        };
        let resp = on_update_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        let v = body_json(resp).await;
        assert_eq!(v["ok"], json!(false));
        assert!(v["error"].as_str().unwrap().contains("text is required"));
    }

    #[tokio::test]
    async fn zero_ordinal_is_rejected() {
        let body = UpdateMessageBody {
            session_id: "s".into(), message: 0, text: Some("x".into()), retract: false, details: None, visuals: None,
        };
        let resp = on_update_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(false));
    }

    #[tokio::test]
    async fn update_records_message_sent_so_a_correction_only_turn_counts() {
        let c = ctx();
        let body = UpdateMessageBody {
            session_id: "s".into(), message: 1, text: Some("fixed".into()), retract: false, details: None, visuals: None,
        };
        on_update_message(AxState(c.clone()), ValidatedJson(body)).await;
        assert_eq!(c.state.registry.peek_message_sent_gen("s"), Some(0));
    }

    #[tokio::test]
    async fn valid_text_route_records_message_sent_for_current_gen() {
        let c = ctx();
        let body = kinded("report", Some("Built"), "Finished the build.");
        on_send_message(AxState(c.clone()), ValidatedJson(body)).await;
        assert_eq!(c.state.registry.peek_message_sent_gen("s"), Some(0));
    }

    #[tokio::test]
    async fn an_ack_is_recorded_apart_and_does_not_count_as_the_reply() {
        let c = ctx();
        let mut body = kinded("ack", None, "Checking");
        body.session_id = "ack-only".into();
        on_send_message(AxState(c.clone()), ValidatedJson(body)).await;
        assert!(c.state.registry.peek_message_sent_gen("ack-only").is_none(), "an ack is never drawn");
        assert!(c.state.registry.ack_sent_in_turn("ack-only", 0));
        assert!(!c.state.registry.ack_sent_in_turn("ack-only", 1), "a later turn starts with no ack");
    }

    #[tokio::test]
    async fn a_padded_ack_kind_is_refused_and_counts_as_no_ack() {
        let c = ctx();
        let mut body = kinded(" ack", None, "Checking");
        body.session_id = "ack-padded".into();
        let resp = on_send_message(AxState(c.clone()), ValidatedJson(body)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(false));
        assert!(c.state.registry.peek_message_sent_gen("ack-padded").is_none());
        assert!(!c.state.registry.ack_sent_in_turn("ack-padded", 0), "a refused kind records no ack");
        assert!(c.state.registry.send_refused_in_turn("ack-padded", 0), "the Stop hook reads the refusal");
        assert!(!c.state.registry.send_refused_in_turn("ack-padded", 1));
    }

    #[tokio::test]
    async fn an_ack_then_a_handoff_counts_as_the_reply() {
        let c = ctx();
        let mut ack = kinded("ack", None, "Checking");
        ack.session_id = "ack-hand".into();
        on_send_message(AxState(c.clone()), ValidatedJson(ack)).await;
        let mut hand = kinded("handoff", None, "A sub checks the drafts");
        hand.session_id = "ack-hand".into();
        on_send_message(AxState(c.clone()), ValidatedJson(hand)).await;
        assert_eq!(c.state.registry.peek_message_sent_gen("ack-hand"), Some(0));
    }

    #[tokio::test]
    async fn empty_text_route_returns_ok_false_with_error() {
        let body = kinded("report", Some("Built"), "   ");
        let resp = on_send_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        let v = body_json(resp).await;
        assert_eq!(v["ok"], json!(false));
        assert!(v["error"].as_str().unwrap().contains("empty"));
    }

    #[tokio::test]
    async fn empty_text_route_does_not_record_message_sent() {
        let c = ctx();
        let body = kinded("report", Some("Built"), "   ");
        on_send_message(AxState(c.clone()), ValidatedJson(body)).await;
        assert!(c.state.registry.peek_message_sent_gen("s").is_none());
    }

    #[tokio::test]
    async fn overlong_update_text_returns_ok_false_with_error() {
        let body = UpdateMessageBody {
            session_id: "s".into(), message: 1, text: Some("x".repeat(MAX_MESSAGE_LEN + 1)), retract: false, details: None, visuals: None,
        };
        let resp = on_update_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        let v = body_json(resp).await;
        assert_eq!(v["ok"], json!(false));
        assert!(v["error"].as_str().unwrap().contains("8000"));
    }

    // The daemon stores no kind outside a sub's cards, so a revision of a main chat's
    // message cannot look up its target's cap: update_message accepts up to
    // MAX_MESSAGE_LEN there, and the tool description tells the model to keep a
    // revised card as short as the original. A sub's card has its kind in the card
    // log and is held to it (the test after this one).
    #[tokio::test]
    async fn update_text_is_not_held_to_the_per_kind_card_caps() {
        let report_cap = text_cap("report");
        let long = "x".repeat(MAX_MESSAGE_LEN);
        assert!(long.chars().count() > report_cap);
        let body = UpdateMessageBody {
            session_id: "s".into(), message: 1, text: Some(long), retract: false, details: None, visuals: None,
        };
        let resp = on_update_message(AxState(ctx()), ValidatedJson(body)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(true));
    }

    /// A sub's revision is held to the cap its card's kind had: the card log is the one place
    /// the daemon knows what a message was, and an over-cap revision would put a card in the
    /// main chat that `send_message` itself would have refused.
    #[tokio::test]
    async fn a_sub_card_revision_is_held_to_its_kinds_cap() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let c = ctx();
        for id in ["uc-main", "uc-sub"] {
            c.state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-11-18T00:00:00Z");
        }
        c.state.registry.set_subchat_of("uc-sub", Some("uc-main".into()));
        let sent = on_send_message(
            AxState(c.clone()),
            ValidatedJson(body_of(json!({"session_id": "uc-sub", "kind": "answer", "verdict": "Chosen", "text": "Use notes", "question": "Which name?"}))),
        )
        .await
        .into_response();
        assert_eq!(body_json(sent).await["ok"], json!(true));
        let update = |text: String| {
            let c = c.clone();
            async move {
                let upd: UpdateMessageBody = serde_json::from_value(json!({"session_id": "uc-sub", "message": 1, "text": text})).unwrap();
                body_json(on_update_message(AxState(c), ValidatedJson(upd)).await.into_response()).await
            }
        };
        let over = update("x".repeat(text_cap("answer") + 1)).await;
        assert_eq!(over["ok"], json!(false), "{over}");
        assert!(over["error"].as_str().unwrap().contains("over answer's 400"), "{over}");
        assert_eq!(crate::daemon::subchats::card_log::read("uc-main")[0].text, "Use notes", "a refused revision leaves the card alone");
        let at_cap = "y".repeat(text_cap("answer"));
        assert_eq!(update(at_cap.clone()).await["ok"], json!(true));
        assert_eq!(crate::daemon::subchats::card_log::read("uc-main")[0].text, at_cap);
    }

    /// The chat reads `kind` raw off the tool_use input, so a kind the daemon trimmed into
    /// validity would pass here and draw as a plain message there.
    #[test]
    fn a_kind_with_stray_whitespace_is_not_a_kind() {
        for bad in [" report", "report ", "report\n"] {
            let e = validate_send(&kinded(bad, Some("Built"), "Finished.")).unwrap_err();
            assert!(e.contains("is not a kind"), "{bad:?}: {e}");
        }
        assert!(validate_send(&kinded("report", Some("Built"), "Finished.")).is_ok());
    }

    // The schema file declares the same 12 kinds for the tool's `enum`. Neither
    // module can import the other's constant (`mcp::tool_schemas_coordination`
    // and `hooks_server::messages` are both private to their parents), so read the
    // schema source and compare: a kind added to one list only fails here instead
    // of the schema offering a kind this route rejects.
    #[test]
    fn schema_kind_enum_matches_the_route_kind_list() {
        const SCHEMA_SRC: &str = include_str!("../../../mcp/tool_schemas_coordination.rs");
        let from = SCHEMA_SRC
            .find("const SEND_MESSAGE_KINDS")
            .expect("schema file declares SEND_MESSAGE_KINDS");
        let block = &SCHEMA_SRC[from..];
        let list = &block[block.find("= [").unwrap()..block.find("];").unwrap()];
        let schema_kinds: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(schema_kinds, KINDS);
    }

    fn visuals_send(kind: &str, visuals: serde_json::Value) -> serde_json::Value {
        json!({"session_id": "s", "text": "hi", "kind": kind, "verdict": "Yes", "visuals": visuals})
    }

    #[tokio::test]
    async fn a_valid_visual_is_accepted_and_does_not_count_against_the_text_cap() {
        let table = json!({"type": "table", "columns": ["a", "b"], "rows": [["x", 1]]});
        assert_eq!(send_json(visuals_send("answer", json!([table]))).await["ok"], json!(true));
        // The text stays within its cap, the figures ride in the visual.
        let rows: Vec<_> = (0..40).map(|i| json!([format!("row {i}"), i])).collect();
        let big = json!({"type": "table", "columns": ["a", "b"], "rows": rows});
        assert_eq!(send_json(visuals_send("answer", json!([big]))).await["ok"], json!(true));
    }

    #[tokio::test]
    async fn a_malformed_visual_is_an_ok_false_naming_the_fix_never_a_decode_error() {
        let bad = json!([{"type": "bar", "data": [{"label": "a", "value": "3"}]}]);
        let v = send_json(visuals_send("answer", bad)).await;
        assert_eq!(v["ok"], json!(false));
        assert!(v["error"].as_str().unwrap().contains("visuals[0].data[0].value"), "{v}");
        // Not even an object: still a clean refusal, not a 4xx decode failure.
        let v = send_json(visuals_send("answer", json!(["table"]))).await;
        assert_eq!(v["ok"], json!(false));
    }

    #[tokio::test]
    async fn an_ack_takes_no_visuals() {
        let bar = json!([{"type": "bar", "data": [{"label": "a", "value": 1}]}]);
        let v = send_json(json!({"session_id": "s", "text": "ok", "kind": "ack", "visuals": bar})).await;
        assert!(v["error"].as_str().unwrap().contains("ack takes no visuals"), "{v}");
    }

    #[tokio::test]
    async fn update_message_validates_visuals_and_a_bad_one_does_not_record_a_send() {
        let c = ctx();
        let bad: UpdateMessageBody = serde_json::from_value(
            json!({"session_id": "s", "message": 1, "text": "x", "visuals": [{"type": "pie"}]}),
        )
        .unwrap();
        let resp = on_update_message(AxState(c.clone()), ValidatedJson(bad)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(false));
        assert!(c.state.registry.peek_message_sent_gen("s").is_none());

        let good: UpdateMessageBody = serde_json::from_value(
            json!({"session_id": "s", "message": 1, "text": "x", "visuals": [{"type": "donut", "data": [{"label": "a", "value": 1}, {"label": "b", "value": 2}]}]}),
        )
        .unwrap();
        let resp = on_update_message(AxState(c), ValidatedJson(good)).await.into_response();
        assert_eq!(body_json(resp).await["ok"], json!(true));
    }

    /// A send the chat marks `unsure_how_to_show` still goes out, and lands in the
    /// shown-badly log once with its input and reason; a rejected try is not logged.
    #[tokio::test]
    async fn an_unsure_send_is_sent_and_logged_once_with_its_input() {
        let dir = tempfile::tempdir().unwrap();
        let _capture = super::super::shown_badly::capture_in(dir.path());
        let reason = "two blockers, one waits on a gate: not sure a blocker card fits";
        let bad = send_json(json!({"session_id": "s", "kind": "blocker", "text": "x", "unsure_how_to_show": reason})).await;
        assert!(error_of(&bad).contains("verdict"), "{bad}");
        assert!(super::super::shown_badly::read_records(dir.path()).is_empty(), "a rejected try is not logged");

        let ok = send_json(json!({"session_id": "s", "kind": "blocker", "verdict": "Waiting on Gate 2", "text": "x", "points": ["p"], "next_actions": ["/commit"], "unsure_how_to_show": reason})).await;
        assert_eq!(ok, json!({"ok": true, "message": 1}));
        let rows = super::super::shown_badly::read_records(dir.path());
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!((r["source"].as_str(), r["kind"].as_str(), r["note"].as_str()), (Some("claude"), Some("blocker"), Some(reason)));
        assert_eq!(r["message"]["verdict"], "Waiting on Gate 2");
        assert_eq!(r["message"]["points"], json!(["p"]));
        assert_eq!(r["message"]["next_actions"], json!(["/commit"]));
        let input = r["message"].as_object().unwrap();
        assert!(!input.contains_key("unsure_how_to_show") && !input.contains_key("session_id"), "{input:?}");
        assert!(!input.values().any(serde_json::Value::is_null), "unset fields are left out: {input:?}");
    }

    /// An artifact's `preview` slug is read when usable; a missing, malformed or
    /// wrong-kind one never rejects the send, it only draws no preview link.
    #[tokio::test]
    async fn an_artifact_preview_slug_is_read_and_a_bad_one_never_rejects() {
        let art = |extra: serde_json::Value| {
            let mut b = json!({"session_id": "s", "kind": "artifact", "text": "The board is up"});
            b.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            b
        };
        let body = |v: serde_json::Value| serde_json::from_value::<SendMessageBody>(v).unwrap();
        assert_eq!(validate::usable_preview_slug(&body(art(json!({"preview": " dashboard-feed-design "})))), Some("dashboard-feed-design"));
        for bad in [json!({}), json!({"preview": null}), json!({"preview": ""}), json!({"preview": 7}), json!({"preview": "Has Space"}), json!({"preview": "x".repeat(81)})] {
            assert_eq!(validate::usable_preview_slug(&body(art(bad.clone()))), None, "{bad}");
        }
        let report = body(json!({"session_id": "s", "kind": "report", "verdict": "v", "text": "t", "preview": "a-slug"}));
        assert_eq!(validate::usable_preview_slug(&report), None, "preview is artifact only");

        let ok = send_json(art(json!({"preview": "dashboard-feed-design"}))).await;
        assert_eq!(ok, json!({"ok": true, "message": 1}));
        assert_eq!(send_json(art(json!({}))).await, json!({"ok": true, "message": 1}), "no slug behaves as before");
        for bad in [json!({"preview": "Has Space"}), json!({"preview": 7})] {
            let r = send_json(art(bad)).await;
            assert_eq!(r["ok"], json!(true), "{r}");
            assert!(r["preview_ignored"].as_str().unwrap().contains("slug"), "{r}");
        }
    }

    #[tokio::test]
    async fn a_send_without_the_field_logs_nothing_and_a_bad_reason_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let _capture = super::super::shown_badly::capture_in(dir.path());
        assert_eq!(send_json(report(json!({}))).await["ok"], json!(true));
        assert!(super::super::shown_badly::read_records(dir.path()).is_empty());
        let e = error_of(&send_json(report(json!({"unsure_how_to_show": "x".repeat(201)}))).await);
        assert!(e.contains("unsure_how_to_show is 201 chars"), "{e}");
        let e = error_of(&send_json(report(json!({"unsure_how_to_show": "  "}))).await);
        assert!(e.contains("unsure_how_to_show is empty"), "{e}");
    }

    #[test]
    fn schema_visual_types_match_the_validator() {
        const SCHEMA_SRC: &str = include_str!("../../../mcp/tool_schemas_coordination.rs");
        for t in super::super::visuals::TYPE_NAMES {
            assert!(SCHEMA_SRC.contains(&format!("\"{t}\"")), "schema enum lacks visual type {t}");
        }
    }
}
