//! The chat dashboard's Answers card (docs/chat-dashboard-design.md, "Answers
//! card"): which answers Joe has read, and the threads behind them. A thread is
//! an Ask thread (`methods/ask.rs`), so a follow-up runs the read-only Ask
//! sidecar and needs no spawn path of its own.
//!
//! `feed_mark` and `feed_context` serve the Feed zone that replaces the card
//! (docs/chat-dashboard-feed-spec.md).
//!
//! `answers_state`, `feed_mark` and `feed_context` are `PM` rows in
//! `remote_transport_table::TRANSPORT_TABLE`, for the phone's dashboard and for
//! a chat mirrored from a paired peer, whose state stays on its host. The mark
//! and the rewrite/thread methods have no row.

use super::super::rpc::{parse_params as parse, Router, RpcError, Transport};
use super::super::state::DaemonState;
use crate::daemon::machines::is_local_session;
use crate::ask::answer_state::{self, AnswerState, FeedContext, FeedMark, FeedMessage};
use crate::types::now_epoch_ms as now_ms;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::future::Future;
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// What the sidecar is told when Joe starts a question with the card's +: the
/// card shows a rewritten question and a verdict like every other answer, and
/// this reply is the only place they can come from. The webview parses the two
/// lines (`answers-thread.ts`) and falls back to Joe's words when they are missing.
pub(crate) const NEW_QUESTION_CONTEXT: &str = "Joe asks this from the chat dashboard's Answers card. \
Begin your reply with exactly two lines, then a blank line, then the answer:\n\
QUESTION: <his question rewritten as one clear question>\n\
VERDICT: <the answer in at most 40 characters, as a person would say it out loud>";

/// The first prompt of a thread Joe opened with a question card's Ask: the card
/// (its question and options, as the webview's `question-ask.ts` writes them) is
/// what he asks about, and the reply still opens with the two lines the card
/// parses, since it lands in Answers like a + question.
pub(crate) fn card_question_context(card: &str) -> String {
    format!(
        "Joe has a question card from his chat waiting for his answer, and asks about it before \
answering. The card:\n{}\n\n{NEW_QUESTION_CONTEXT}",
        card.trim()
    )
}

/// The first prompt of a follow-up thread on an answer the chat gave.
pub(crate) fn follow_up_context(question: &str, answer: &str) -> String {
    let mut out = String::from("Joe is following up on an answer his chat gave him.");
    if !question.trim().is_empty() {
        out.push_str(&format!("\nHis question was: {}", question.trim()));
    }
    if !answer.trim().is_empty() {
        out.push_str(&format!("\nThe answer was:\n{}", answer.trim()));
    }
    out.push_str("\nHis follow-up:");
    out
}

use crate::daemon::subchats::QUESTION_MAX;
/// What the rewrite call is given of each side. A pasted log in Joe's message
/// or a long answer would only make the call slower; the question is in the
/// first part of both.
const JOE_MAX: usize = 4000;
const ANSWER_MAX: usize = 2000;

fn clip_chars(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

/// The prompt for the one-shot call that turns Joe's whole message into the one
/// short question the answer replies to. Joe's message often holds several
/// requests; only the part the answer addresses is the question.
pub(crate) fn rewrite_prompt(joe: &str, answer: &str) -> String {
    format!(
        "A developer sent his Claude Code chat the message below. Claude's reply follows it. The \
message may hold several requests or points; the reply answers only one question in it.\n\n\
Write that one question as a single clear sentence, in the developer's voice, at most {QUESTION_MAX} \
characters, ending with a question mark. Reply with the question alone: no quotes, no label, no \
preamble, no second line. Never use the em dash character. Do not use any tool.\n\n\
<message>\n{}\n</message>\n\n<reply>\n{}\n</reply>",
        clip_chars(joe, JOE_MAX),
        clip_chars(answer, ANSWER_MAX)
    )
}

/// The model's reply as a stored question: the first line that reads as a question
/// (after a label and wrapping quotes are removed), capped at `QUESTION_MAX`. A
/// refusal or a preamble line is skipped, and a reply with no such line is `None`,
/// so prose is never stored as an answer's question for good.
pub(crate) fn clean_question(raw: &str) -> Option<String> {
    raw.lines().map(str::trim).filter(|l| !l.is_empty()).find_map(|line| {
        let line = line.trim_start_matches(|c: char| c == '*' || c == '>' || c == '-' || c.is_whitespace());
        let line = match line.get(..9) {
            Some(head) if head.eq_ignore_ascii_case("question:") => &line[9..],
            _ => line,
        };
        let line = line.replace('\u{2014}', "-");
        let line = line.trim().trim_matches(|c: char| matches!(c, '"' | '\'' | '*' | '`' | '\u{201c}' | '\u{201d}'));
        line.ends_with('?').then(|| clip_chars(line, QUESTION_MAX))
    })
}

/// Answers whose rewrite is running now ("<chat>/<key>"), so two windows on the
/// same chat, or a reload, never start a second call for one answer.
static IN_FLIGHT: Mutex<Option<HashSet<String>>> = Mutex::new(None);

struct FlightGuard(String);

impl FlightGuard {
    fn enter(id: String) -> Option<Self> {
        let mut g = IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner());
        if g.get_or_insert_with(HashSet::new).insert(id.clone()) {
            Some(Self(id))
        } else {
            None
        }
    }
}

impl Drop for FlightGuard {
    fn drop(&mut self) {
        if let Some(set) = IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            set.remove(&self.0);
        }
    }
}

/// Writes the short question for one answer once, into the chat's answer state
/// at `path`. `run` is the model call (injected so tests use a fake). An answer
/// that already has one, or whose rewrite is already running, makes no call.
/// A failed or empty call stores nothing, so a later load tries again.
pub(crate) async fn rewrite_question<F, Fut>(
    path: &Path,
    flight_id: String,
    key: &str,
    joe: &str,
    answer: &str,
    run: F,
) -> Result<AnswerState, String>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<String, String>>,
{
    let current = answer_state::load_from(path);
    if current.rewrites.contains_key(key) || joe.trim().is_empty() {
        return Ok(current);
    }
    let Some(_guard) = FlightGuard::enter(flight_id) else { return Ok(current) };
    // A call that finished between the check above and taking the guard has stored one already.
    let current = answer_state::load_from(path);
    if current.rewrites.contains_key(key) {
        return Ok(current);
    }
    let reply = run(rewrite_prompt(joe, answer)).await?;
    let question = clean_question(&reply).ok_or_else(|| "the model returned no question".to_string())?;
    answer_state::update_at(path, |s| s.set_rewrite(key, &question)).map_err(|e| format!("{e:#}"))
}

/// Most keys one `feed_mark` call takes. The one-time upload of the old
/// localStorage set is the biggest caller; a set past this is not Joe's.
const FEED_MARK_MAX_KEYS: usize = 5000;
/// A row key is a tool_use id or a card id, tens of characters.
const FEED_KEY_MAX: usize = 200;
/// How many messages one `feed_context` page holds at most.
const FEED_PAGE_MAX: usize = 50;
/// What one message of the fold carries: a pasted log in Joe's message would
/// only make the fold slower to draw.
const FEED_TEXT_MAX: usize = 8000;
/// The tool name a chat's own `send_message` calls carry in its transcript.
const SEND_MESSAGE_TOOL: &str = "mcp__cc_conductor__send_message";
/// The calls that hand a question to a sub: a sub's finish row has no message of its own in
/// this transcript, so its fold reads from the call that started the sub (or passed it a follow-up).
const SPAWN_CHAT_TOOL: &str = "mcp__cc_conductor__spawn_chat";
const SUBCHAT_TOOL: &str = "mcp__cc_conductor__subchat";

pub(super) fn text_of_user(content: &Value) -> String {
    let parts: Vec<&str> = match content {
        Value::String(s) => vec![s.as_str()],
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            // The CLI adds these beside Joe's words; they are not his.
            .filter(|t| !t.trim_start().starts_with("<system-reminder>"))
            .collect(),
        _ => Vec::new(),
    };
    parts.join("\n").trim().chars().take(FEED_TEXT_MAX).collect()
}

/// Joe's words or a `send_message` text, in transcript order, up to and
/// including the message whose `send_message` tool_use id is `key`, or up to (not
/// including) the `spawn_chat` / `subchat` call with that id; `None` when no such
/// message or call exists. The flag says the last entry is the row's own message
/// (a send), which a call is not. A line is only parsed when it can matter.
fn thread_up_to<R: BufRead>(reader: R, key: &str) -> Option<(Vec<FeedMessage>, bool)> {
    let mut out: Vec<FeedMessage> = Vec::new();
    for line in reader.lines().map_while(Result::ok) {
        if !(line.contains("\"user\"") || line.contains("send_message") || (!key.is_empty() && line.contains(key))) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
        // A subagent's lines are not the chat's own.
        if v["isSidechain"] == true || !v["parent_tool_use_id"].is_null() {
            continue;
        }
        let at_ms = v["timestamp"].as_str().and_then(crate::project_dashboard::snapshot_parts::parse_ms).unwrap_or(0);
        match v["type"].as_str() {
            Some("user") if crate::tokens::title::is_real_user_turn(&v) => {
                let text = text_of_user(&v["message"]["content"]);
                // An answer to a question card and an interrupt marker continue a turn, they do not start one.
                if text.is_empty() || text.starts_with("<auq-answer") || text.starts_with("[Request interrupted by user]") {
                    continue;
                }
                out.push(FeedMessage { role: "user".into(), text, at_ms, brief: false });
            }
            Some("assistant") => {
                for b in v["message"]["content"].as_array().into_iter().flatten() {
                    if b["type"] != "tool_use" {
                        continue;
                    }
                    if (b["name"] == SPAWN_CHAT_TOOL || b["name"] == SUBCHAT_TOOL) && b["id"] == key {
                        return Some((out, false));
                    }
                    if b["name"] != SEND_MESSAGE_TOOL {
                        continue;
                    }
                    let Some(text) = b["input"]["text"].as_str().map(str::trim).filter(|t| !t.is_empty()) else { continue };
                    out.push(FeedMessage { role: "claude".into(), text: text.chars().take(FEED_TEXT_MAX).collect(), at_ms, brief: false });
                    if b["id"] == key {
                        return Some((out, true));
                    }
                }
            }
            _ => {}
        }
    }
    None
}

/// The Feed's Context fold for the row `key`: Joe's message that started its
/// turn, and a page of what came before it (`before` messages already shown,
/// then `limit` more, oldest first). `is_sub` marks the transcript's first
/// message as the sub's brief. A key the transcript does not hold gives an empty fold.
pub(crate) fn feed_context_from<R: BufRead>(reader: R, key: &str, before: usize, limit: usize, is_sub: bool) -> FeedContext {
    let Some((mut thread, own)) = thread_up_to(reader, key) else { return FeedContext::default() };
    if is_sub {
        if let Some(first) = thread.first_mut().filter(|m| m.role == "user") {
            first.brief = true;
        }
    }
    if own {
        thread.pop(); // the row's own message
    }
    // The fold is Joe's side of the conversation: what Claude sent is a row of its own in the Feed.
    thread.retain(|m| m.role == "user");
    let Some(started) = thread.iter().rposition(|m| m.role == "user") else { return FeedContext::default() };
    let earlier_all = &thread[..started];
    let end = earlier_all.len().saturating_sub(before);
    let start = end.saturating_sub(limit.clamp(1, FEED_PAGE_MAX));
    FeedContext { started_by: Some(thread[started].clone()), earlier: earlier_all[start..end].to_vec(), has_more: start > 0 }
}

/// A Feed row of a sub's own card reads its Context under `card:<card id>` instead of a tool_use
/// id: the card was stamped with the message of Joe's it answers when it was stored
/// (`subchats::joe_log`), so no transcript has to hold a call that tied the two together.
const CARD_KEY_PREFIX: &str = "card:";

/// The Context fold of a card stamped with `answered`, from `all` (what Joe said to that sub,
/// oldest first): the stamped message, and a page of the ones before it (`before` already shown,
/// then `limit` more, oldest first).
pub(crate) fn feed_context_from_record(
    all: &[crate::daemon::subchats::joe_log::JoeEntry],
    answered: &crate::daemon::subchats::joe_log::JoeEntry,
    before: usize,
    limit: usize,
) -> FeedContext {
    // The stamp is a copy: it names the message by time and words, and the record may have
    // dropped it since (only the newest entries are read back), in which case the older ones
    // are the entries before its time.
    let at = all.iter().position(|e| e.at == answered.at && e.text == answered.text).unwrap_or_else(|| all.iter().take_while(|e| e.at < answered.at).count());
    let msg = |e: &crate::daemon::subchats::joe_log::JoeEntry| FeedMessage { role: "user".into(), text: e.text.chars().take(FEED_TEXT_MAX).collect(), at_ms: e.at, brief: false };
    let end = at.saturating_sub(before);
    let start = end.saturating_sub(limit.clamp(1, FEED_PAGE_MAX));
    FeedContext { started_by: Some(msg(answered)), earlier: all[start..end].iter().map(msg).collect(), has_more: start > 0 }
}

/// The fold of the card `card_id` of main chat `session_id`: empty when the card is unknown or
/// carries no message of Joe's (a sub that never had one shows its task line instead).
fn card_context(session_id: &str, card_id: &str, before: usize, limit: usize) -> FeedContext {
    use crate::daemon::subchats::{card_log, joe_log};
    let Some(card) = card_log::read(session_id).into_iter().find(|c| c.id == card_id) else { return FeedContext::default() };
    let (Some(answered), Some(sub_id)) = (card.joe.as_ref(), card.sub_id.as_deref()) else { return FeedContext::default() };
    feed_context_from_record(&joe_log::read(sub_id), answered, before, limit)
}

pub(super) fn is_plain_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The chat's transcript, found by session id (see `sub_view::transcript_of`, which this mirrors
/// for a chat that runs here).
pub(super) fn transcript_of(state: &DaemonState, session_id: &str) -> Option<PathBuf> {
    if let Some(inst) = state.registry.get(session_id) {
        if let Some(p) = inst.transcript_path.as_deref().filter(|p| p.exists()) {
            return Some(p.to_path_buf());
        }
        if let Some(p) = crate::tokens::transcript_for_session(&inst.cwd, session_id) {
            return Some(p);
        }
    }
    crate::ipc::drain::resolve_session_from_history(session_id).map(|(_, path)| path)
}

fn state_json(s: &AnswerState) -> Result<Value, RpcError> {
    serde_json::to_value(s).map_err(|e| RpcError::internal(e.to_string()))
}

/// A paired machine reads and marks only the answer state of chats this daemon
/// hosts: it has no say over an id that is not ours.
pub(super) fn peer_names_a_foreign_chat(state: &DaemonState, transport: &Transport, session_id: &str) -> bool {
    matches!(transport, Transport::PeerMachine(_)) && !is_local_session(state, session_id)
}

pub fn register_answers(router: &mut Router, state: Arc<DaemonState>) {
    let st = state.clone();
    router.register("answers_state", move |params, ctx| {
        let st = st.clone();
        async move {
            #[derive(Deserialize)]
            struct P {
                session_id: String,
            }
            let p: P = parse(params)?;
            if peer_names_a_foreign_chat(&st, &ctx.transport, &p.session_id) {
                return state_json(&AnswerState::default());
            }
            state_json(&answer_state::load(&p.session_id))
        }
    });

    router.register("answers_mark", move |params, _ctx| async move {
        #[derive(Deserialize)]
        struct P {
            session_id: String,
            keys: Vec<String>,
            #[serde(default = "yes")]
            read: bool,
        }
        fn yes() -> bool {
            true
        }
        let p: P = parse(params)?;
        let s = answer_state::update(&p.session_id, |s| s.mark(&p.keys, p.read, now_ms()))
            .map_err(|e| RpcError::internal(format!("{e:#}")))?;
        state_json(&s)
    });

    // The Feed's dismiss and undo (and the one-time upload of the old localStorage
    // set), kept per chat so a dismissed row stays dismissed across a reload, an app
    // update and a second window. Answers with the whole state, like `answers_mark`.
    let st = state.clone();
    router.register("feed_mark", move |params, ctx| {
        let st = st.clone();
        async move {
            #[derive(Deserialize)]
            struct P {
                session_id: String,
                keys: Vec<String>,
                state: FeedMark,
            }
            let p: P = parse(params)?;
            if p.keys.len() > FEED_MARK_MAX_KEYS {
                return Err(RpcError::invalid_params(format!("at most {FEED_MARK_MAX_KEYS} keys per call")));
            }
            // Refused, never answered with an empty state: the caller takes a
            // successful mark as stored and drops its own copy of the keys.
            if peer_names_a_foreign_chat(&st, &ctx.transport, &p.session_id) {
                return Err(RpcError::invalid_params("not a chat of this machine"));
            }
            let keys: Vec<String> = p.keys.into_iter().filter(|k| k.trim().len() <= FEED_KEY_MAX).collect();
            let s = answer_state::update(&p.session_id, |s| s.feed_mark(&keys, p.state, now_ms()))
                .map_err(|e| RpcError::internal(format!("{e:#}")))?;
            state_json(&s)
        }
    });

    // Read-only: the user message that started a Feed row's turn and the messages before
    // it, from the chat's transcript. Nothing is stored.
    {
        let state = state.clone();
        router.register("feed_context", move |params, _ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                    key: String,
                    #[serde(default)]
                    before: usize,
                    #[serde(default = "two")]
                    limit: usize,
                }
                fn two() -> usize {
                    2
                }
                let p: P = parse(params)?;
                // The history lookup joins the id into a path, so only a plain id may reach it.
                if !is_plain_id(&p.session_id) {
                    return Err(RpcError::invalid_params("bad session id"));
                }
                let is_sub = state.registry.get(&p.session_id).is_some_and(|i| super::super::subchats::is_sub(&i));
                // File IO over a transcript that can run to megabytes.
                let ctx = tokio::task::spawn_blocking(move || {
                    if let Some(card_id) = p.key.strip_prefix(CARD_KEY_PREFIX) {
                        return card_context(&p.session_id, card_id, p.before, p.limit);
                    }
                    let Some(path) = transcript_of(&state, &p.session_id) else { return FeedContext::default() };
                    let Ok(file) = std::fs::File::open(path) else { return FeedContext::default() };
                    feed_context_from(std::io::BufReader::with_capacity(256 * 1024, file), &p.key, p.before, p.limit, is_sub)
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(ctx).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // Blocks for one cheap model call. The card asks once per answer that has no
    // `question` of its own; the result is stored beside the read marks.
    router.register("answers_rewrite_question", move |params, _ctx| async move {
        #[derive(Deserialize)]
        struct P {
            session_id: String,
            key: String,
            joe: String,
            #[serde(default)]
            answer: String,
        }
        let p: P = parse(params)?;
        let path = answer_state::file_for(&p.session_id).map_err(|e| RpcError::internal(format!("{e:#}")))?;
        let state = rewrite_question(
            &path,
            format!("{}/{}", p.session_id, p.key),
            &p.key,
            &p.joe,
            &p.answer,
            |prompt| async move {
                let session = uuid::Uuid::new_v4().to_string();
                // Never resumed, so it leaves no session for History to list.
                crate::ask::sidecar::run_readonly("Answer question", &prompt, None, &session, None, false)
                    .await
                    .map(|a| a.text)
                    .map_err(|e| format!("{e:#}"))
            },
        )
        .await
        .map_err(RpcError::internal)?;
        state_json(&state)
    });

    // Opening a thread: its warm process starts while Joe types (Joe, 2026-11-11:
    // "a pretty big chance im gonna be asking the thread something if i clicked
    // on the thread button"). `key` names an answer whose thread may already have
    // a session to resume; none means a new question, which gets the spare.
    router.register("answers_thread_prewarm", move |params, _ctx| async move {
        #[derive(Deserialize)]
        struct P {
            session_id: String,
            #[serde(default)]
            key: Option<String>,
        }
        let p: P = parse(params)?;
        let key = p.key.as_deref().map(str::trim).filter(|k| !k.is_empty());
        let thread = key
            .and_then(|k| answer_state::load(&p.session_id).thread_of(k))
            .and_then(|id| crate::ask::store::load(&p.session_id).into_iter().find(|t| t.id == id));
        let (tid, resume) = match &thread {
            Some(t) => (Some(t.id.as_str()), t.sidecar_session_id.as_deref()),
            None => (None, None),
        };
        crate::ask::warm::prewarm(tid, resume).await.map_err(|e| RpcError::internal(format!("{e:#}")))?;
        Ok(json!({ "ok": true }))
    });

    // Blocks for the sidecar's whole run, streaming the reply as
    // `answers_thread_delta` {session_id, stream_id, text} with the text so far
    // (an empty text means a retry started over). `key` names the answer the
    // thread follows up on; no `key` starts a + question, whose thread then
    // stands for its own answer, and `about_question` on such a question is the
    // question card it was asked from.
    let notifier = state.notifier.clone();
    router.register("answers_thread_send", move |params, _ctx| {
        let notifier = notifier.clone();
        async move {
        #[derive(Deserialize)]
        struct P {
            session_id: String,
            #[serde(default)]
            key: Option<String>,
            question: String,
            #[serde(default)]
            cwd: Option<String>,
            #[serde(default)]
            about_question: String,
            #[serde(default)]
            about_answer: String,
            #[serde(default)]
            stream_id: Option<String>,
        }
        let p: P = parse(params)?;
        let key = p.key.as_deref().map(str::trim).filter(|k| !k.is_empty());
        let mut on_delta = delta_publisher(notifier, p.session_id.clone(), p.stream_id.clone());
        // A link to a thread missing from the store (its file lost or unreadable)
        // starts a fresh thread instead of failing every later follow-up with
        // "no Ask thread".
        let existing = key
            .and_then(|k| answer_state::load(&p.session_id).thread_of(k))
            .filter(|id| crate::ask::store::load(&p.session_id).iter().any(|t| &t.id == id));
        let context = match key {
            Some(_) => follow_up_context(&p.about_question, &p.about_answer),
            None if !p.about_question.trim().is_empty() => card_question_context(&p.about_question),
            None => NEW_QUESTION_CONTEXT.to_string(),
        };
        let thread = super::ask::ask_send_with(
            &p.session_id,
            existing.as_deref(),
            &p.question,
            p.cwd.as_deref(),
            Some(&context),
            &mut on_delta,
        )
        .await
        .map_err(RpcError::internal)?;
        let state = answer_state::update(&p.session_id, |s| match key {
            Some(k) => s.link_thread(k, &thread.id),
            None => s.add_question(&thread.id, now_ms()),
        })
        .map_err(|e| RpcError::internal(format!("{e:#}")))?;
        Ok(json!({ "thread": thread, "state": state }))
        }
    });
}

/// How often a streaming reply is pushed to the window: often enough to read as
/// live, rarely enough that a fast reply is not hundreds of events.
const DELTA_EVERY: std::time::Duration = std::time::Duration::from_millis(60);

/// Publishes the reply so far for `stream_id`, at most every `DELTA_EVERY`; an
/// empty text (a retry starting over) always goes out. No `stream_id`, nothing
/// is published: the caller does not listen.
fn delta_publisher(
    notifier: crate::daemon::notifier::Notifier,
    session_id: String,
    stream_id: Option<String>,
) -> impl FnMut(&str) + Send {
    let mut last: Option<std::time::Instant> = None;
    move |text: &str| {
        let Some(stream_id) = &stream_id else { return };
        let now = std::time::Instant::now();
        if !text.is_empty() && last.is_some_and(|t| now.duration_since(t) < DELTA_EVERY) {
            return;
        }
        last = Some(now);
        notifier.publish(
            "answers_thread_delta",
            json!({ "session_id": session_id, "stream_id": stream_id, "text": text }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_streaming_reply_is_published_throttled_and_a_restart_always_goes_out() {
        let n = crate::daemon::notifier::Notifier::new();
        let mut rx = n.subscribe();
        let mut publish = delta_publisher(n.clone(), "chat".into(), Some("s1".into()));
        publish("a");
        publish("ab");
        publish("");
        let first = rx.recv().await.unwrap();
        assert_eq!(first["method"], "answers_thread_delta");
        assert_eq!(first["params"], json!({"session_id": "chat", "stream_id": "s1", "text": "a"}));
        assert_eq!(rx.recv().await.unwrap()["params"]["text"], "", "the throttled 'ab' is skipped, the restart is not");
        assert!(rx.try_recv().is_err());

        let mut silent = delta_publisher(n.clone(), "chat".into(), None);
        silent("x");
        assert!(rx.try_recv().is_err(), "no stream id, no events");
    }

    #[test]
    fn follow_up_context_names_the_question_and_the_answer() {
        let c = follow_up_context("Does the token need write access?", "No, read-only is enough");
        assert!(c.contains("His question was: Does the token need write access?"));
        assert!(c.contains("The answer was:\nNo, read-only is enough"));
        assert!(c.ends_with("His follow-up:"));
        assert!(!follow_up_context("", "").contains("question was"));
    }

    #[test]
    fn card_question_context_carries_the_card_and_the_two_lines() {
        let c = card_question_context("  Where should the key live?\n\n- **Key modal**: in .env  ");
        assert!(c.contains("The card:\nWhere should the key live?\n\n- **Key modal**: in .env\n"));
        assert!(c.contains("\nQUESTION: ") && c.contains("\nVERDICT: "));
    }

    #[test]
    fn the_rewrite_prompt_carries_both_sides_and_stays_bounded() {
        let p = rewrite_prompt("fix the build and why is the card blank?", "Because the host is hidden");
        assert!(p.contains("fix the build and why is the card blank?"));
        assert!(p.contains("Because the host is hidden"));
        let big = rewrite_prompt(&"x".repeat(50_000), &"y".repeat(50_000));
        assert!(big.len() < JOE_MAX + ANSWER_MAX + 1500);
    }

    #[test]
    fn a_model_reply_becomes_one_short_clean_question() {
        assert_eq!(clean_question("\"Why is the card blank?\"\n\nExtra").as_deref(), Some("Why is the card blank?"));
        assert_eq!(clean_question("Question: Why is it blank - really?").as_deref(), Some("Why is it blank - really?"));
        assert_eq!(clean_question("Why is it blank \u{2014} really?").as_deref(), Some("Why is it blank - really?"));
        assert_eq!(clean_question("\n  \n").as_deref(), None);
        // A preamble or a refusal is skipped; prose with no question stores nothing.
        assert_eq!(clean_question("Here is the question:\nWhy is it blank?").as_deref(), Some("Why is it blank?"));
        assert_eq!(clean_question("I cannot tell what he asked.").as_deref(), None);
        assert_eq!(clean_question(&format!("{}?", "q".repeat(500))).unwrap().chars().count(), QUESTION_MAX);
    }

    fn block_on<T>(f: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(f)
    }

    #[test]
    fn a_rewrite_is_made_once_per_answer_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.answers.json");
        let calls = std::cell::Cell::new(0);
        let fake = |reply: &'static str| {
            let calls = &calls;
            move |_prompt: String| async move {
                calls.set(calls.get() + 1);
                Ok::<_, String>(reply.to_string())
            }
        };
        let s = block_on(rewrite_question(&path, "c/a1".into(), "a1", "a long message", "an answer", fake("Why?"))).unwrap();
        assert_eq!(s.rewrites.get("a1").map(String::as_str), Some("Why?"));
        // The stored one is read back, with no second call.
        let s = block_on(rewrite_question(&path, "c/a1".into(), "a1", "a long message", "an answer", fake("Other?"))).unwrap();
        assert_eq!(s.rewrites.get("a1").map(String::as_str), Some("Why?"));
        assert_eq!(calls.get(), 1);
        assert_eq!(answer_state::load_from(&path).rewrites.len(), 1);
    }

    #[test]
    fn a_failed_or_empty_call_stores_nothing_and_a_later_load_retries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.answers.json");
        let err = block_on(rewrite_question(&path, "c/b".into(), "b", "msg", "ans", |_| async { Err::<String, _>("boom".into()) }));
        assert_eq!(err.unwrap_err(), "boom");
        let empty = block_on(rewrite_question(&path, "c/b".into(), "b", "msg", "ans", |_| async { Ok::<_, String>("  \n".into()) }));
        assert!(empty.is_err());
        assert!(answer_state::load_from(&path).rewrites.is_empty());
        let ok = block_on(rewrite_question(&path, "c/b".into(), "b", "msg", "ans", |_| async { Ok::<_, String>("Q?".into()) })).unwrap();
        assert_eq!(ok.rewrites.get("b").map(String::as_str), Some("Q?"));
    }

    #[test]
    fn a_blank_message_makes_no_call() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.answers.json");
        let s = block_on(rewrite_question(&path, "c/blank".into(), "blank", "  \n", "ans", |_| async {
            panic!("a call was made for a blank message")
        }))
        .unwrap();
        assert!(s.rewrites.is_empty());
    }

    #[test]
    fn a_rewrite_already_running_starts_no_second_call() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.answers.json");
        let _held = FlightGuard::enter("c/busy".into()).unwrap();
        let s = block_on(rewrite_question(&path, "c/busy".into(), "busy", "msg", "ans", |_| async {
            panic!("a second call started")
        }))
        .unwrap();
        assert!(s.rewrites.is_empty());
    }

    fn user_line(text: &str, at: &str) -> String {
        json!({"type":"user","timestamp":at,"message":{"role":"user","content":text}}).to_string()
    }

    fn send_line(id: &str, text: &str) -> String {
        json!({"type":"assistant","timestamp":"2026-11-29T10:00:00Z","message":{"role":"assistant","content":[
            {"type":"tool_use","id":id,"name":SEND_MESSAGE_TOOL,"input":{"kind":"report","text":text}}]}})
        .to_string()
    }

    fn transcript(lines: &[String]) -> std::io::Cursor<Vec<u8>> {
        std::io::Cursor::new(lines.join("\n").into_bytes())
    }

    fn sample() -> Vec<String> {
        vec![
            user_line("the brief", "2026-11-29T09:00:00Z"),
            send_line("t1", "first send"),
            user_line("second ask", "2026-11-29T09:10:00Z"),
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":"ok"}]}}).to_string(),
            user_line("<auq-answer id=\"q\"/>User answered", "2026-11-29T09:11:00Z"),
            json!({"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[
                {"type":"tool_use","id":"side","name":SEND_MESSAGE_TOOL,"input":{"text":"a subagent"}}]}})
            .to_string(),
            send_line("t2", "earlier in the turn"),
            send_line("t3", "the row"),
            user_line("after the row", "2026-11-29T09:20:00Z"),
        ]
    }

    #[test]
    fn the_context_of_a_row_is_the_user_message_that_started_its_turn() {
        let c = feed_context_from(transcript(&sample()), "t3", 0, 10, false);
        let started = c.started_by.expect("a turn start");
        assert_eq!((started.role.as_str(), started.text.as_str()), ("user", "second ask"));
        assert_eq!(started.at_ms, 1_795_943_400_000);
        let earlier: Vec<_> = c.earlier.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(earlier, ["the brief"], "only Joe's own messages: Claude's sends are rows of their own, and tool results, answers and subagents are no messages");
        assert!(!c.has_more);
        assert!(c.earlier.iter().all(|m| !m.brief), "a plain chat has no brief");
    }

    #[test]
    fn show_earlier_steps_back_two_at_a_time_and_ends_at_the_brief_of_a_sub() {
        let lines = vec![
            user_line("brief", "2026-11-29T08:00:00Z"),
            send_line("a", "one"),
            user_line("m1", "2026-11-29T08:10:00Z"),
            send_line("b", "two"),
            user_line("m2", "2026-11-29T08:20:00Z"),
            user_line("m3", "2026-11-29T08:30:00Z"),
            user_line("m4", "2026-11-29T08:40:00Z"),
            send_line("row", "the row"),
        ];
        let first = feed_context_from(transcript(&lines), "row", 0, 2, true);
        assert_eq!(first.started_by.as_ref().unwrap().text, "m4");
        assert_eq!(first.earlier.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["m2", "m3"], "Claude's sends 'one' and 'two' are no part of the fold");
        assert!(first.has_more);
        let second = feed_context_from(transcript(&lines), "row", 2, 2, true);
        assert_eq!(second.earlier.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["brief", "m1"]);
        assert!(!second.has_more);
        assert!(second.earlier[0].brief && !second.earlier[1].brief, "only the first message of a sub is its brief");
        let past = feed_context_from(transcript(&lines), "row", 20, 2, true);
        assert!(past.earlier.is_empty() && !past.has_more);
    }

    #[test]
    fn an_interrupt_marker_and_a_path_like_session_id_never_reach_the_fold() {
        let lines = vec![
            user_line("real ask", "2026-11-29T09:00:00Z"),
            user_line("[Request interrupted by user]", "2026-11-29T09:01:00Z"),
            send_line("row", "the row"),
        ];
        let c = feed_context_from(transcript(&lines), "row", 0, 2, false);
        assert_eq!(c.started_by.unwrap().text, "real ask", "an interrupt does not start a turn");
        assert!(is_plain_id("3f2a-9b_c") && !is_plain_id("") && !is_plain_id("..\\x") && !is_plain_id("a/b") && !is_plain_id("a.b"));
    }

    #[test]
    fn a_sub_row_reads_its_fold_from_the_call_that_handed_the_sub_its_question() {
        let call = |id: &str, name: &str| {
            json!({"type":"assistant","timestamp":"2026-11-29T09:30:00Z","message":{"role":"assistant","content":[
                {"type":"tool_use","id":id,"name":name,"input":{"question":"why?"}}]}})
            .to_string()
        };
        let lines = vec![
            user_line("older ask", "2026-11-29T09:00:00Z"),
            send_line("t1", "an earlier send"),
            user_line("Joe's real question", "2026-11-29T09:10:00Z"),
            send_line("t2", "a hand-off line"),
            call("spawn1", SPAWN_CHAT_TOOL),
            send_line("t3", "a later send"),
        ];
        let c = feed_context_from(transcript(&lines), "spawn1", 0, 10, false);
        assert_eq!(c.started_by.expect("Joe's message before the spawn").text, "Joe's real question");
        let earlier: Vec<_> = c.earlier.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(earlier, ["older ask"], "the call is no message, so nothing is popped off the thread; Claude's sends are not in the fold");
        let follow = feed_context_from(transcript(&[lines[..3].to_vec(), vec![call("send1", SUBCHAT_TOOL)]].concat()), "send1", 0, 10, false);
        assert_eq!(follow.started_by.unwrap().text, "Joe's real question", "a subchat send is a hand-off too");
        assert_eq!(feed_context_from(transcript(&lines), "spawn1x", 0, 2, false), FeedContext::default());
    }

    #[test]
    fn a_key_the_transcript_does_not_hold_gives_an_empty_fold() {
        assert_eq!(feed_context_from(transcript(&sample()), "nope", 0, 2, false), FeedContext::default());
        let no_user = vec![send_line("only", "alone")];
        assert!(feed_context_from(transcript(&no_user), "only", 0, 2, false).started_by.is_none());
    }

    fn joe_entry(at: i64, text: &str) -> crate::daemon::subchats::joe_log::JoeEntry {
        crate::daemon::subchats::joe_log::JoeEntry { at, text: text.into(), source: "typed".into() }
    }

    #[test]
    fn a_stamped_cards_fold_is_its_message_and_two_before_it_each_step() {
        let all: Vec<_> = ["m1", "m2", "m3", "m4", "m5"].iter().enumerate().map(|(i, t)| joe_entry(1000 * (i as i64 + 1), t)).collect();
        let first = feed_context_from_record(&all, &all[3], 0, 2);
        assert_eq!(first.started_by.as_ref().map(|m| (m.text.as_str(), m.at_ms, m.role.as_str())), Some(("m4", 4000, "user")));
        assert_eq!(first.earlier.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["m2", "m3"]);
        assert!(first.has_more);
        let second = feed_context_from_record(&all, &all[3], 2, 2);
        assert_eq!(second.earlier.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["m1"]);
        assert!(!second.has_more);
        // The stamped message fell out of what is read back: the ones before its time are the earlier ones.
        let gone = feed_context_from_record(&all, &joe_entry(3500, "dropped"), 0, 5);
        assert_eq!(gone.earlier.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["m1", "m2", "m3"]);
        assert_eq!(gone.started_by.unwrap().text, "dropped");
    }

    /// The Feed row of a sub's card asks for `card:<id>`: Joe's message comes from the record the daemon
    /// kept, with no `spawn_chat` call in the main chat's transcript to find (the red case before the record).
    #[tokio::test]
    async fn feed_context_of_a_card_key_reads_the_sub_record_and_an_unstamped_card_is_empty() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::subchats::{card_log::CardEntry, joe_log};
        let _data = crate::daemon::subchats::TempDataDir::new();
        let root = crate::settings::paths::data_dir().unwrap();
        joe_log::record_in(&root, "fc-sub", "can you edit all files?", joe_log::SOURCE_TYPED, 1_000);
        joe_log::record_in(&root, "fc-sub", "and the header", joe_log::SOURCE_TYPED, 2_000);
        let stamped = CardEntry {
            id: "fc-card".into(), ts: 3_000, parent_id: "fc-main".into(), kind: "answer".into(), sub_id: Some("fc-sub".into()),
            joe: Some(joe_entry(2_000, "and the header")), ..CardEntry::default()
        };
        let task_only = CardEntry { id: "fc-task".into(), parent_id: "fc-main".into(), kind: "answer".into(), sub_id: Some("fc-sub".into()), started_for: Some("Fix the footer".into()), ..CardEntry::default() };
        let lines: Vec<String> = [&stamped, &task_only].iter().map(|c| serde_json::to_string(c).unwrap()).collect();
        let log = root.join("subchats").join("fc-main.cards.jsonl");
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        std::fs::write(&log, lines.join("\n")).unwrap();

        let st = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        let mut router = Router::new();
        register_answers(&mut router, st);
        let ask = |key: &str| json!({"session_id": "fc-main", "key": key, "before": 0, "limit": 2});
        let r = rpc(&router, "feed_context", ask("card:fc-card")).await;
        assert!(r.error.is_none(), "{:?}", r.error);
        let c: FeedContext = serde_json::from_value(r.result.unwrap()).unwrap();
        assert_eq!(c.started_by.unwrap().text, "and the header");
        assert_eq!(c.earlier.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["can you edit all files?"]);
        for key in ["card:fc-task", "card:nope"] {
            let r = rpc(&router, "feed_context", ask(key)).await;
            let c: FeedContext = serde_json::from_value(r.result.unwrap()).unwrap();
            assert_eq!(c, FeedContext::default(), "{key}: no message of Joe's to show");
        }
    }

    async fn rpc(router: &Router, method: &str, params: Value) -> crate::daemon::rpc::Response {
        use crate::daemon::rpc::{ConnectionContext, Request};
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        router.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1), method: method.into(), params: Some(params) }, ConnectionContext::new(tx)).await
    }

    #[tokio::test]
    async fn feed_mark_dismisses_restores_and_keeps_it_across_a_reload() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        let mut router = Router::new();
        register_answers(&mut router, st);

        let r = rpc(&router, "feed_mark", json!({"session_id": "feed-rt", "keys": ["a", "b"], "state": "dismissed"})).await;
        assert!(r.error.is_none(), "{:?}", r.error);
        let s = r.result.unwrap();
        assert!(s["dismissed"]["a"].is_number() && s["dismissed"]["b"].is_number());

        let r = rpc(&router, "feed_mark", json!({"session_id": "feed-rt", "keys": ["a"], "state": "restored"})).await;
        let s = r.result.unwrap();
        assert!(s["dismissed"]["a"].is_null() && s["restored"]["a"].is_number());

        let reloaded = rpc(&router, "answers_state", json!({"session_id": "feed-rt"})).await.result.unwrap();
        assert!(reloaded["dismissed"]["b"].is_number() && reloaded["restored"]["a"].is_number());

        let bad = rpc(&router, "feed_mark", json!({"session_id": "feed-rt", "keys": ["a"], "state": "gone"})).await;
        assert!(bad.error.is_some(), "an unknown state is refused");
        let many: Vec<String> = (0..=FEED_MARK_MAX_KEYS).map(|i| i.to_string()).collect();
        let big = rpc(&router, "feed_mark", json!({"session_id": "feed-rt", "keys": many, "state": "dismissed"})).await;
        assert!(big.error.is_some(), "an oversized key list is refused");
    }

    #[test]
    fn the_feed_rpcs_reach_a_phone_and_a_peer_but_the_ask_thread_ones_do_not() {
        use crate::daemon::remote_transport_table::allowed;
        let peer = Transport::PeerMachine("m".into());
        for m in ["answers_state", "feed_mark", "feed_context"] {
            assert!(allowed(m, &Transport::Phone) && allowed(m, &peer), "{m}");
        }
        for m in ["answers_mark", "answers_rewrite_question", "answers_thread_prewarm", "answers_thread_send"] {
            assert!(!allowed(m, &Transport::Phone) && !allowed(m, &peer), "{m}: desktop pipe only");
        }
    }

    #[tokio::test]
    async fn a_peer_reads_and_marks_only_the_chats_hosted_here() {
        use crate::daemon::rpc::{ConnectionContext, Request};
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        st.registry.upsert_interactive("feed-here", Path::new("."), "proj", "2026-12-04T00:00:00Z");
        let mut router = Router::new();
        register_answers(&mut router, st);
        let peer = |method: &str, params: Value| {
            let (tx, _rx) = tokio::sync::mpsc::channel(16);
            let mut ctx = ConnectionContext::new(tx);
            ctx.transport = Transport::PeerMachine("m".into());
            router.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1), method: method.into(), params: Some(params) }, ctx)
        };
        // A chat that is not ours: the mark is refused and writes nothing, and what
        // Joe's own pipe stored is not read back.
        rpc(&router, "feed_mark", json!({"session_id": "feed-gone", "keys": ["mine"], "state": "dismissed"})).await;
        let r = peer("feed_mark", json!({"session_id": "feed-gone", "keys": ["theirs"], "state": "dismissed"})).await;
        assert!(r.result.is_none() && r.error.is_some());
        let s = peer("answers_state", json!({"session_id": "feed-gone"})).await.result.unwrap();
        assert!(s["dismissed"]["mine"].is_null());
        let stored = rpc(&router, "answers_state", json!({"session_id": "feed-gone"})).await.result.unwrap();
        assert!(stored["dismissed"]["mine"].is_number() && stored["dismissed"]["theirs"].is_null());
        // A chat hosted here is marked and read by the peer.
        peer("feed_mark", json!({"session_id": "feed-here", "keys": ["a"], "state": "dismissed"})).await;
        let s = peer("answers_state", json!({"session_id": "feed-here"})).await.result.unwrap();
        assert!(s["dismissed"]["a"].is_number());
    }

    #[test]
    fn new_question_context_asks_for_the_two_lines_the_card_parses() {
        assert!(NEW_QUESTION_CONTEXT.contains("\nQUESTION: "));
        assert!(NEW_QUESTION_CONTEXT.contains("\nVERDICT: "));
    }
}
