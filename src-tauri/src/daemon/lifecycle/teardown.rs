use crate::daemon::broadcast;
use crate::daemon::session::{Session, SessionMap};
use crate::daemon::state::DaemonState;
use crate::types::chat::ChatEvent;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

use super::spawn::respawn_interactive;
use super::LifecycleError;

/// Clears a chat's freeze and, when the freeze cut a turn, tells it to carry on: the
/// menu's "Unfreeze chat" and a reopen's resume are this one body. The freeze is cleared
/// BEFORE the send, since the send may respawn and `spawn_session`'s frozen guard would
/// otherwise refuse its own respawn. The caller has already passed the put-away gate.
pub async fn unfreeze_and_continue(state: &Arc<DaemonState>, session_id: &str) {
    unfreeze(state, session_id, true).await;
}

/// The unfreeze ahead of a message Joe is sending: that message carries the chat on,
/// so a "continue" would only start a turn of its own in front of it. The mark is
/// taken all the same, or a later unfreeze would continue work long since moved on.
pub async fn unfreeze_for_send(state: &Arc<DaemonState>, session_id: &str) {
    unfreeze(state, session_id, false).await;
}

async fn unfreeze(state: &Arc<DaemonState>, session_id: &str, may_continue: bool) {
    state.registry.set_frozen(session_id, false);
    state.registry.set_auto_frozen(session_id, false);
    // Ends the idle-freeze record too, or a later usage-limit freeze would read as idle.
    crate::daemon::subchats::idle_freeze::forget(state, session_id);
    // A finished sub's only turn is a sibling's answer round (`subchats::asks`):
    // "continue" would restart the job it finished. The mark is taken either way.
    let finished = state.registry.get(session_id).is_some_and(|i| crate::daemon::repo_channel_wake::is_finished_sub(&i));
    if state.registry.take_frozen_needs_continue(session_id) && may_continue && !finished {
        if let Err(e) = send_message_with_respawn(state, session_id, "continue", false).await {
            log::warn!("unfreeze: auto-continue failed for {session_id}: {e}");
        }
    }
    // A queued sub, or one in the writer line, was passed over while it was paused.
    crate::daemon::subchats::held::resumed(state, session_id);
    crate::daemon::machines::publish_instances_changed(state);
    crate::sessions::persistence::save_snapshot_default(&state.registry);
}

/// `is_meta` marks the broadcast `UserMessage` as daemon-injected rather than
/// a real human turn (todo 272 chunk 3): the frontend already renders
/// `is_meta: true` turns as a system note (see `chat-event-handler.ts`), which
/// is exactly what a daemon-side Jarvis wake needs - Jarvis's own chat pane
/// should show "worker X finished" as a note, not a fake user bubble. Every
/// pre-existing caller passes `false`, keeping their behavior byte-identical;
/// `daemon::jarvis_wake::drain` is the only caller that passes `true`.
pub async fn send_message(session: &Arc<Session>, text: &str, is_meta: bool) -> Result<(), LifecycleError> {
    send_message_inner(session, text, is_meta, None).await
}

/// Same as `send_message`, but tags the message as relayed by another AI on
/// Joe's behalf (todo 682: a Jarvis dispatch) rather than typed by Joe.
/// Never `is_meta` - this IS real content. A dedicated fn, instead of
/// widening `send_message`'s params, keeps every other call site untouched.
pub async fn send_message_with_author(
    session: &Arc<Session>,
    text: &str,
    author_session_id: &str,
) -> Result<(), LifecycleError> {
    send_message_inner(session, text, false, Some(author_session_id)).await
}

/// Both flags at once (todo 743): a repo-channel peer wake is daemon-injected
/// (`is_meta: true`, excluded from titling/token counts) AND carries its
/// sender's stable id, so a message can be both - see `wire_text`'s compose
/// order below for why meta must lead.
pub async fn send_message_meta_with_author(
    session: &Arc<Session>,
    text: &str,
    author_session_id: &str,
) -> Result<(), LifecycleError> {
    send_message_inner(session, text, true, Some(author_session_id)).await
}

/// The text to append to the next message so the live child learns that Joe
/// flipped a per-chat mode toggle since it last heard (`told` is what it was
/// last told, seeded at spawn; `on_body`/`off_body` are the mode's prompt and
/// its retraction). `None` when nothing changed. Wrapped in the slash context
/// tags because the transcript, title and bubble code already strip exactly
/// that block (`slash::mentions::strip_block`, `SLASH_CONTEXT_RE`). `told` is
/// updated here, so a flip is delivered once, not on every message.
fn told_note(now: bool, told: &std::sync::atomic::AtomicBool, on_body: &str, off_body: &str) -> Option<String> {
    use crate::slash::mentions::{MENTION_BLOCK_CLOSE, MENTION_BLOCK_OPEN};
    use std::sync::atomic::Ordering;
    if told.swap(now, Ordering::SeqCst) == now {
        return None;
    }
    let body = if now { on_body } else { off_body };
    Some(format!("\n\n{MENTION_BLOCK_OPEN}\n{body}\n{MENTION_BLOCK_CLOSE}"))
}

/// `told_note` for a message about to go out. A message that opens with a
/// slash command gets no note and leaves `told` untouched: the CLI expands a
/// LEADING slash command itself, and trailing text could be handed to the skill
/// as its arguments, so the note waits for the next ordinary message.
fn told_note_for_message(
    text: &str,
    now: bool,
    told: &std::sync::atomic::AtomicBool,
    on_body: &str,
    off_body: &str,
) -> Option<String> {
    if text.trim_start().starts_with('/') {
        return None;
    }
    told_note(now, told, on_body, off_body)
}

/// [`told_note_for_message`] for "Use subchats".
fn subchats_note_for_message(
    text: &str,
    now: bool,
    told: &std::sync::atomic::AtomicBool,
) -> Option<String> {
    use crate::daemon::claude_config::{SUBCHATS_MAIN_OFF_NOTE, SUBCHATS_MAIN_PROMPT};
    told_note_for_message(text, now, told, SUBCHATS_MAIN_PROMPT, SUBCHATS_MAIN_OFF_NOTE)
}

/// Messages Joe typed while the chat could not take them (a compaction ran),
/// sent now as ONE turn: one stdin line, the texts in typing order. Each text is
/// echoed on its own, so every bubble the app drew when he sent it matches an
/// echo instead of a joined copy appearing beside them.
pub async fn send_typed_messages(session: &Arc<Session>, texts: &[String]) -> Result<(), LifecycleError> {
    let joined = texts.join("\n\n");
    crate::daemon::subchats::joe_unlock::on_joined(&session.session_id, texts, &joined);
    send_message_inner_echo(session, &joined, false, None, false).await?;
    for text in texts {
        echo_user_message(session, text, false, None);
    }
    Ok(())
}

async fn send_message_inner(
    session: &Arc<Session>,
    text: &str,
    is_meta: bool,
    author_session_id: Option<&str>,
) -> Result<(), LifecycleError> {
    send_message_inner_echo(session, text, is_meta, author_session_id, true).await
}

async fn send_message_inner_echo(
    session: &Arc<Session>,
    text: &str,
    is_meta: bool,
    author_session_id: Option<&str>,
    echo: bool,
) -> Result<(), LifecycleError> {
    // Remember the prompt: if this turn is rejected by a rate limit before
    // producing any output, the scheduled resume replays exactly this text.
    // Deliberately the CLEAN text, not `wire_text` below: a replay re-enters
    // `send_message`, which recomputes the sentinels, mention block and
    // subchats note itself, so storing the decorated text would double them.
    if let Ok(mut lp) = session.last_prompt.lock() {
        *lp = text.to_string();
    }
    // What `subchat send` copies to a sub word for word when this chat is a
    // main chat: only a message Joe typed counts, anything else clears it.
    crate::daemon::subchats::joe_message::note_sent(&session.session_id, text, is_meta, author_session_id);
    // Neither marker is something the CLI itself persists; embedding one in
    // the text is the only way it survives into its own transcript. Meta MUST
    // lead when both are present: `chat::parser`/`tokens::title` do a plain
    // `starts_with(DAEMON_META_SENTINEL)` on the first block (todo 743).
    let mut wire_text = String::new();
    if is_meta {
        wire_text.push_str(crate::types::chat::DAEMON_META_SENTINEL);
    }
    if let Some(author) = author_session_id {
        wire_text.push_str(crate::types::chat::DAEMON_AUTHOR_SENTINEL_PREFIX);
        wire_text.push_str(author);
        wire_text.push_str(crate::types::chat::DAEMON_AUTHOR_SENTINEL_SUFFIX);
    }
    // A slash command the user wrote mid-sentence is never expanded by the CLI,
    // so append its instructions-pointer block and let the model judge intent.
    // Appended, never prepended: `chat::parser`/`tokens::title` match sentinels
    // at the front, and the frontend strips the block from the bubble.
    if is_meta {
        wire_text.push_str(text);
    } else {
        wire_text.push_str(&crate::slash::mentions::augment(text, Some(&session.cwd)).await);
    }
    let cfg = crate::sessions::chat_config::get(&session.session_id).unwrap_or_default();
    let subchats_now = cfg.subchats_on;
    if let Some(note) = subchats_note_for_message(text, subchats_now, &session.subchats_told) {
        wire_text.push_str(&note);
        // A respawned child resumes a history that already holds this note, so
        // what it was last told has to outlive the process.
        crate::sessions::chat_config::set_subchats_told(&session.session_id, subchats_now);
    }
    let msg = serde_json::json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": wire_text
        }
    });
    let mut line = serde_json::to_vec(&msg).expect("serialize");
    line.push(b'\n');
    let mut stdin = session.stdin.lock().await;
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    if echo {
        echo_user_message(session, text, is_meta, author_session_id);
    }
    Ok(())
}

fn echo_user_message(session: &Session, text: &str, is_meta: bool, author_session_id: Option<&str>) {
    // Broadcast a marked user-message echo so the frontend can render the
    // user bubble regardless of which device sent it. The `remote_echo: true`
    // flag lets the frontend distinguish this synthesised event from the
    // `claude --resume` history-replay user lines (which carry remote_echo:
    // false and are dropped to avoid duplicating transcript history).
    // The existing `sigOf` / `isLiveDuplicate` dedup gate in the event-store
    // handles the case where the desktop's own optimistic pushSynthetic already
    // recorded the same content sig, so both paths render exactly one bubble.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    broadcast::publish(
        session,
        ChatEvent::UserMessage {
            content: vec![crate::types::chat::ContentBlock::Text { text: text.to_string() }],
            timestamp: now_ms,
            remote_echo: true,
            is_meta,
            author_session_id: author_session_id.map(|s| s.to_string()),
            // Only a person's own message is the one a phone sent.
            client_msg_id: (!is_meta && author_session_id.is_none())
                .then(crate::daemon::remote_send_dedupe::take_client_msg_id)
                .flatten(),
        },
    );
}

/// The stdin line [`send_bare_command`] writes: `text` as the whole content.
fn bare_command_line(text: &str) -> Vec<u8> {
    let msg = serde_json::json!({ "type": "user", "message": { "role": "user", "content": text } });
    let mut line = serde_json::to_vec(&msg).expect("serialize");
    line.push(b'\n');
    line
}

/// Writes a slash command the daemon itself issues (`/compact <focus>`) to the
/// child, exactly as given. The CLI only runs a command when the text STARTS
/// with `/`, so none of [`send_message`]'s decoration may apply: the meta
/// sentinel in front stops the CLI treating it as a command (spike S1, h2), and
/// a mention block or subchats note after it would become the command's
/// arguments. It is also not a message from Joe, so it leaves every record a
/// message updates alone: `joe_message` keeps Joe's real last message for
/// `subchat send`, `last_prompt` keeps the text a rate-limit replay resends,
/// and no `UserMessage` echo draws it as a Joe bubble. The caller owns the busy
/// flag, as every sender does.
pub async fn send_bare_command(session: &Arc<Session>, text: &str) -> Result<(), LifecycleError> {
    debug_assert!(text.starts_with('/'), "a bare command starts with a slash: {text}");
    let line = bare_command_line(text);
    let mut stdin = session.stdin.lock().await;
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    Ok(())
}

/// How long a send waits for the pump to reap a child that was stopped on purpose.
const REAP_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// The live child of `session_id`, read after any idle freeze in flight has finished
/// tearing it down. Reading the map first would hand back the dying child, and a
/// message written into it is lost; waiting first leaves either the child (the freeze
/// gave up) or none, which takes the respawn path that wakes the chat. Any other stop
/// the daemon asked for (a move into a main chat, a finish) is waited out the same
/// way, bounded: a child still mapped after that is handed back, so the write fails
/// out loud instead of a respawn whose map entry the old pump would then remove.
async fn live_child_after_freeze(state: &Arc<DaemonState>, session_id: &str) -> Option<Arc<Session>> {
    crate::daemon::subchats::idle_freeze::wait_while_freezing(session_id).await;
    let deadline = std::time::Instant::now() + REAP_WAIT;
    loop {
        let session = state.sessions.get(session_id).map(|s| s.clone())?;
        if !session.expected_exit.load(std::sync::atomic::Ordering::SeqCst) || std::time::Instant::now() >= deadline {
            return Some(session);
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// Send a message to `session_id`, respawning it first if the daemon no
/// longer holds it live in the `SessionMap`. The child normally lives across
/// turns, but one that died (crash, kill, freeze, daemon restart) leaves the
/// session absent from the map while the Registry still lists it as an open
/// Interactive chat (see `pump::exit`'s `is_interactive` branch).
///
/// The desktop app compensates for this client-side: `ipc/chat/run.rs`'s
/// `send_message_daemon` catches the `-32004` NotFound RPC error, calls
/// `start_session` with `resume_id` set, re-attaches its event bridge, then
/// retries the send. A remote (phone/browser) client has neither half of that
/// dance and no cached cwd/model/effort/account to respawn with, so this does
/// the equivalent respawn-then-retry entirely daemon-side, reading the
/// session's cwd/model/effort/account from the Registry (the daemon's own
/// canonical record) instead of trusting the caller.
///
/// A pending model/effort pick is applied first ([`super::refresh_stale_launch`]),
/// so a daemon-originated send (Jarvis, a wake, an account move) runs on the pick
/// the picker shows, exactly like a typed send.
///
/// Only respawns sessions the Registry still considers a live Interactive
/// chat (not `ended_at`-marked, not External/Automated) - anything else is a
/// genuine NotFound, same as before this existed.
///
/// `is_meta` rides straight through to `send_message` - see its doc for what
/// that flag means. Every caller of this function today passes `false`
/// except `daemon::jarvis_wake::drain`, the sole source of `true`.
pub async fn send_message_with_respawn(
    state: &Arc<DaemonState>,
    session_id: &str,
    text: &str,
    is_meta: bool,
) -> Result<(), LifecycleError> {
    super::spawn::refuse_if_put_away(state, session_id)?;
    super::refuse_if_api_credit_blocked(state, session_id)?;
    super::refresh_stale_launch(state, session_id).await;
    if let Some(session) = live_child_after_freeze(state, session_id).await {
        return send_message(&session, text, is_meta).await;
    }
    let session = respawn_interactive(state, session_id).await?;
    send_message(&session, text, is_meta).await
}

/// Same as `send_message_with_respawn`, but tags the message with
/// `author_session_id` - see `send_message_with_author`'s doc. The sole
/// caller is `jarvis_fleet::send_to_session`.
pub async fn send_message_with_respawn_and_author(
    state: &Arc<DaemonState>,
    session_id: &str,
    text: &str,
    author_session_id: &str,
) -> Result<(), LifecycleError> {
    super::spawn::refuse_if_put_away(state, session_id)?;
    super::refuse_if_api_credit_blocked(state, session_id)?;
    super::refresh_stale_launch(state, session_id).await;
    if let Some(session) = live_child_after_freeze(state, session_id).await {
        return send_message_with_author(&session, text, author_session_id).await;
    }
    let session = respawn_interactive(state, session_id).await?;
    send_message_with_author(&session, text, author_session_id).await
}

/// Same as `send_message_with_respawn_and_author`, but also `is_meta: true`
/// (see `send_message_meta_with_author`'s doc). The sole caller is
/// `repo_channel_wake::drain`.
pub async fn send_message_with_respawn_meta_and_author(
    state: &Arc<DaemonState>,
    session_id: &str,
    text: &str,
    author_session_id: &str,
) -> Result<(), LifecycleError> {
    super::spawn::refuse_if_put_away(state, session_id)?;
    super::refuse_if_api_credit_blocked(state, session_id)?;
    super::refresh_stale_launch(state, session_id).await;
    if let Some(session) = live_child_after_freeze(state, session_id).await {
        return send_message_meta_with_author(&session, text, author_session_id).await;
    }
    let session = respawn_interactive(state, session_id).await?;
    send_message_meta_with_author(&session, text, author_session_id).await
}

/// Force-kills `session_id`'s live child and waits for pump teardown,
/// without respawning - shared by `restart_session` and `freeze_session`.
pub async fn kill_and_wait_for_teardown(state: &Arc<DaemonState>, session_id: &str) {
    if let Some(session) = state.sessions.get(session_id).map(|s| s.clone()) {
        session.expected_exit.store(true, std::sync::atomic::Ordering::SeqCst);
        crate::util::kill::kill_tree(session.pid);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline && state.sessions.get(session_id).is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
}

pub async fn cancel_turn(map: &SessionMap, session_id: &str) -> Result<(), LifecycleError> {
    let session = map.get(session_id)
        .ok_or_else(|| LifecycleError::NotFound(session_id.to_string()))?
        .clone();
    // Interrupt only the in-flight turn, keeping the process alive. The claude
    // process is long-lived (one `claude -p --input-format=stream-json` per
    // session, turns fed via stdin), so killing it (the old behavior) ended the
    // whole session: the pump saw stdout EOF, marked it ProcessGone, the pane
    // tore down, and the next message had to --resume respawn (looked like a
    // closed chat). The stream-json control protocol stops the current turn
    // without that teardown; the trailing `result` line clears busy as usual.
    let request_id = format!("interrupt-{}", uuid::Uuid::new_v4());
    let msg = serde_json::json!({
        "type": "control_request",
        "request_id": request_id,
        "request": { "subtype": "interrupt" }
    });
    let mut line = serde_json::to_vec(&msg).expect("serialize");
    line.push(b'\n');
    // Noted before the stdin lock and the write: the pump reads claude's
    // `control_response` for this id concurrently, and one that arrives before the
    // note would find nothing to acknowledge. A write that fails withdraws its own flag, since no
    // interrupt reached the child and the next real result is not its answer; an
    // overlapping call's flag stays.
    let interrupt = session.note_interrupt_sent(&request_id);
    let mut stdin = session.stdin.lock().await;
    let written = match stdin.write_all(&line).await {
        Ok(()) => stdin.flush().await,
        Err(e) => Err(e),
    };
    if let Err(e) = written {
        session.withdraw_interrupt_sent(interrupt);
        return Err(e.into());
    }
    // The held-answer rescue (todo 926) reaches the daemon only through here, so
    // this line is what tells a rescued wedge apart from one that self-resolved.
    log::info!("daemon: cancel_turn sent an interrupt to session {session_id}");
    Ok(())
}

pub async fn end_session(map: &SessionMap, session_id: &str) -> Result<(), LifecycleError> {
    use tokio::io::AsyncWriteExt;
    // Before the map lookup: a chat whose child already died still holds the
    // secret on disk, and Joe closing it is what ends its lifetime.
    crate::daemon::secret_target::temporary_secrets().sweep_session(session_id);
    let session = map.get(session_id)
        .ok_or_else(|| LifecycleError::NotFound(session_id.to_string()))?
        .clone();
    // Intentional close only - crash/restart paths never reach end_session.
    crate::ask::store::drop_for_chat(session_id);
    // Close stdin to signal EOF for clean shutdown.
    {
        let mut stdin = session.stdin.lock().await;
        let _ = stdin.shutdown().await;
    }
    // Wait up to 3s for claude to exit on its own (pump removes from map on EOF).
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        if !map.contains_key(session_id) {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    // Force-kill if still present.
    session.expected_exit.store(true, std::sync::atomic::Ordering::SeqCst);
    crate::util::kill::kill_tree(session.pid);
    if let Some(ref p) = session.mcp_config_path {
        let _ = std::fs::remove_file(p);
    }
    if let Some(ref p) = session.hook_settings_path {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::Settings;

    // A running child's argv is fixed, so a mid-chat flip of "Use subchats"
    // only reaches it through this note.
    #[test]
    fn subchats_note_is_sent_once_per_flip_and_not_when_unchanged() {
        use std::sync::atomic::AtomicBool;
        let told = AtomicBool::new(false);
        assert_eq!(subchats_note_for_message("hi", false, &told), None, "off and told-off: nothing to say");

        let on = subchats_note_for_message("hi", true, &told).expect("flip to on is announced");
        assert!(on.contains(crate::daemon::claude_config::SUBCHATS_MAIN_PROMPT));
        assert!(on.contains(crate::slash::mentions::MENTION_BLOCK_OPEN), "wrapped so transcript stripping hides it");
        assert_eq!(subchats_note_for_message("again", true, &told), None, "already told: not repeated");

        let off = subchats_note_for_message("bye", false, &told).expect("flip to off is retracted");
        assert!(off.contains(crate::daemon::claude_config::SUBCHATS_MAIN_OFF_NOTE));
        assert_eq!(subchats_note_for_message("bye", false, &told), None);
    }

    #[test]
    fn leading_slash_message_gets_no_subchats_note_and_keeps_the_flip_pending() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let told = AtomicBool::new(false);
        assert_eq!(subchats_note_for_message("/commit v", true, &told), None);
        assert_eq!(subchats_note_for_message("  /close", true, &told), None, "leading whitespace still counts");
        assert!(!told.load(Ordering::SeqCst), "flip must not be consumed by a slash message");
        let next = subchats_note_for_message("carry on", true, &told).expect("note rides the next plain message");
        assert!(next.contains(crate::daemon::claude_config::SUBCHATS_MAIN_PROMPT));
        assert!(told.load(Ordering::SeqCst));
        assert!(
            subchats_note_for_message("run /close after", false, &AtomicBool::new(true)).is_some(),
            "a mid-sentence slash still gets the note"
        );
    }

    // The ON prompt lives in the resumed history; a respawn after the mode went
    // OFF must still retract it exactly once.
    #[test]
    fn respawn_after_subchats_on_then_off_still_retracts_exactly_once() {
        use std::sync::atomic::AtomicBool;
        let cfg = crate::sessions::chat_config::ChatConfig {
            subchats_on: false,
            subchats_told: true,
            ..Default::default()
        };
        let told = AtomicBool::new(cfg.subchats_told_at_spawn());
        let off = subchats_note_for_message("next", cfg.subchats_on, &told).expect("retraction sent");
        assert!(off.contains(crate::daemon::claude_config::SUBCHATS_MAIN_OFF_NOTE));
        assert_eq!(subchats_note_for_message("again", cfg.subchats_on, &told), None, "only once");
    }

    #[test]
    fn subchats_note_is_removed_by_the_slash_block_stripper() {
        let told = std::sync::atomic::AtomicBool::new(false);
        let wire = format!("do the thing{}", subchats_note_for_message("hi", true, &told).unwrap());
        assert_eq!(crate::slash::mentions::strip_block(&wire), "do the thing");
    }

    fn test_state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    // Real send_message requires a live ChildStdin. The behavior is covered
    // end-to-end in the Phase 2 integration test (#[ignore]'d). Here we
    // sanity-check the JSON shape we emit.
    #[test]
    fn user_message_json_shape_matches_stream_json_format() {
        let msg = serde_json::json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": "hi"
            }
        });
        let v: serde_json::Value = serde_json::from_value(msg).unwrap();
        assert_eq!(v["type"], "user");
        assert_eq!(v["message"]["role"], "user");
        assert_eq!(v["message"]["content"], "hi");
    }

    #[tokio::test]
    async fn cancel_turn_unknown_session_errors() {
        let map = new_session_map();
        let r = cancel_turn(&map, "nope").await;
        assert!(matches!(r, Err(LifecycleError::NotFound(_))));
    }

    /// `subchat send` copies Joe's latest message to a sub, so the send path
    /// must record exactly what he typed and nothing the daemon injected.
    #[cfg(windows)]
    #[tokio::test]
    async fn only_a_message_joe_typed_becomes_the_one_a_main_chat_passes_on() {
        use crate::daemon::session_test_support::spawn_fake_session;
        use crate::daemon::subchats::joe_message;
        let _data = crate::daemon::subchats::TempDataDir::new();
        crate::sessions::chat_config::set_subchats_on("joe-msg-s", true);
        let map = new_session_map();
        let mut child = spawn_fake_session(&map, "joe-msg-s").await;
        let session = map.get("joe-msg-s").unwrap().clone();

        let typed = "fix the footer\n<file:C:/pics/shot.png>";
        send_message(&session, typed, false).await.unwrap();
        assert_eq!(joe_message::latest("joe-msg-s").as_deref(), Some(typed));

        send_message(&session, "Sub finished.", true).await.unwrap();
        assert_eq!(joe_message::latest("joe-msg-s"), None, "a wake is not Joe typing");

        send_message(&session, typed, false).await.unwrap();
        send_message_with_author(&session, "from jarvis", "jarvis-1").await.unwrap();
        assert_eq!(joe_message::latest("joe-msg-s"), None, "an authored relay is not Joe typing");
        let _ = child.kill().await;
    }

    /// The daemon's `/compact` reaches the child as the bare command and leaves
    /// every per-message record alone: Joe's last message stays the one
    /// `subchat send` passes on, a rate-limit replay would resend Joe's text,
    /// not the command, and no echo draws it as Joe's bubble.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_bare_command_is_written_as_is_and_is_not_joes_message() {
        use crate::daemon::session_test_support::spawn_fake_session;
        use crate::daemon::subchats::joe_message;
        let _data = crate::daemon::subchats::TempDataDir::new();
        crate::sessions::chat_config::set_subchats_on("bare-s", true);
        let map = new_session_map();
        let mut child = spawn_fake_session(&map, "bare-s").await;
        let session = map.get("bare-s").unwrap().clone();
        session.subchats_told.store(false, std::sync::atomic::Ordering::SeqCst);
        let mut events = crate::daemon::broadcast::subscribe(&session);

        send_message(&session, "fix the footer", false).await.unwrap();
        while events.try_recv().is_ok() {}
        let command = "/compact Keep these word for word: \"fix the footer\"";
        send_bare_command(&session, command).await.unwrap();

        assert_eq!(joe_message::latest("bare-s").as_deref(), Some("fix the footer"), "the slot still holds Joe's message");
        assert_eq!(joe_message::recent("bare-s"), vec!["fix the footer"]);
        assert_eq!(session.last_prompt.lock().unwrap().as_str(), "fix the footer");
        assert!(events.try_recv().is_err(), "no echo of the command");
        let line: serde_json::Value = serde_json::from_slice(&bare_command_line(command)).unwrap();
        assert_eq!(line["message"]["content"], command, "no sentinel, no mention block, no subchats note");
        let _ = child.kill().await;
    }

    /// Only a person's own message is the one a phone sent: a daemon note written
    /// first inside the same send must not walk off with the id.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_daemon_note_leaves_the_phone_sends_id_for_the_persons_message() {
        use crate::daemon::session_test_support::spawn_fake_session;
        let _data = crate::daemon::subchats::TempDataDir::new();
        let map = new_session_map();
        let mut child = spawn_fake_session(&map, "echo-s").await;
        let session = map.get("echo-s").unwrap().clone();
        let mut events = crate::daemon::broadcast::subscribe(&session);

        crate::daemon::remote_send_dedupe::echoing(Some("m1".into()), async {
            send_message(&session, "Sub finished.", true).await.unwrap();
            send_message_with_author(&session, "from jarvis", "jarvis-1").await.unwrap();
            send_message(&session, "hello", false).await.unwrap();
        })
        .await;

        let ids: Vec<Option<String>> = std::iter::from_fn(|| events.try_recv().ok())
            .filter_map(|e| match e {
                ChatEvent::UserMessage { client_msg_id, .. } => Some(client_msg_id),
                _ => None,
            })
            .collect();
        assert_eq!(ids, vec![None, None, Some("m1".to_string())]);
        let _ = child.kill().await;
    }

    /// The pump reads this once claude acknowledges the interrupt, to tell an
    /// interrupted turn that never streamed from a `--resume` history replay.
    #[cfg(windows)]
    #[tokio::test]
    async fn cancel_turn_leaves_the_session_flagged_for_the_pump() {
        use crate::daemon::session_test_support::spawn_fake_session;
        let map = new_session_map();
        let mut child = spawn_fake_session(&map, "flag-s").await;
        let session = map.get("flag-s").unwrap().clone();
        assert_eq!(session.interrupts_pending(), 0, "nothing flagged before an interrupt");

        cancel_turn(&map, "flag-s").await.unwrap();

        assert_eq!(session.interrupts_pending(), 1, "cancel_turn must flag the session");
        assert!(!session.take_acked_interrupt(), "a written interrupt claude has not acknowledged answers no result");
        let _ = child.kill().await;
    }

    /// The pump reads claude's acknowledgement while this task may still be parked
    /// on the stdin lock or the write: a flag noted only afterwards could miss it.
    #[cfg(windows)]
    #[tokio::test]
    async fn cancel_turn_flags_the_session_before_the_interrupt_is_written() {
        use crate::daemon::session_test_support::spawn_fake_session;
        let map = new_session_map();
        let mut child = spawn_fake_session(&map, "order-s").await;
        let session = map.get("order-s").unwrap().clone();

        let held = session.stdin.lock().await;
        let task = {
            let map = map.clone();
            tokio::spawn(async move { cancel_turn(&map, "order-s").await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert_eq!(
            session.interrupts_pending(),
            1,
            "the flag must be set before the write, which is still blocked on the stdin lock"
        );

        drop(held);
        task.await.unwrap().unwrap();
        let _ = child.kill().await;
    }

    /// An interrupt that never reached the child must not leave a flag behind:
    /// the next real `result` line would be judged as the interrupt's answer.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_failed_interrupt_write_leaves_no_flag_behind() {
        use crate::daemon::session_test_support::spawn_fake_session;
        let map = new_session_map();
        let mut child = spawn_fake_session(&map, "dead-s").await;
        let session = map.get("dead-s").unwrap().clone();
        let _ = child.kill().await;
        let _ = child.wait().await;

        // The first write after the reader is gone may still land in the pipe
        // buffer, so keep going until one fails.
        let mut failed = false;
        let mut landed = 0;
        for _ in 0..50 {
            if cancel_turn(&map, "dead-s").await.is_err() {
                failed = true;
                break;
            }
            landed += 1;
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(failed, "writing to a dead child never failed");
        assert_eq!(session.interrupts_pending(), landed, "a failed write must not leave its own flag set");
    }

    #[tokio::test]
    async fn end_session_unknown_session_errors() {
        let map = new_session_map();
        let r = end_session(&map, "nope").await;
        assert!(matches!(r, Err(LifecycleError::NotFound(_))));
    }

    #[tokio::test]
    async fn end_session_sweeps_the_chats_temporary_secrets_even_with_no_live_child() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = std::fs::canonicalize(tmp.path()).unwrap();
        let file = cwd.join("secrets.env");
        std::fs::write(&file, "API_KEY=sk-abc
").unwrap();
        let sid = "teardown-test-temp-secret-3b7d";
        crate::daemon::secret_target::temporary_secrets().record(crate::daemon::secret_target::TempSecret {
            session_id: sid.into(),
            file: file.clone(),
            key: "API_KEY".into(),
            created_file: true,
            cwd,
        });

        let r = end_session(&new_session_map(), sid).await;

        assert!(matches!(r, Err(LifecycleError::NotFound(_))));
        assert!(!file.exists(), "closing the chat deletes its temporary secret");
    }

    // A live ChildStdin is required to reach end_session's happy path, so this
    // spawns a real throwaway process (Windows-only).
    #[cfg(windows)]
    #[tokio::test]
    async fn end_session_drops_the_closed_chats_ask_threads() {
        // The ask store lives under the data dir, which other tests repoint.
        let _data = crate::daemon::subchats::TempDataDir::new();
        let sid = "teardown-test-ask-drop-9f2c";
        let thread = crate::ask::store::AskThread::new("t1".into(), 1);
        crate::ask::store::save(sid, &[thread]).unwrap();
        assert!(!crate::ask::store::load(sid).is_empty());

        let mut child = tokio::process::Command::new("cmd")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn probe child");
        let stdin = child.stdin.take().expect("piped stdin");
        let pid = child.id().expect("pid");
        let session = Session::new(
            sid.to_string(), std::env::temp_dir(), "m".into(), "high".into(),
            pid, stdin, None, None, "acct".into(),
        );
        let map = new_session_map();
        map.insert(sid.to_string(), session);

        end_session(&map, sid).await.expect("end_session");

        assert!(crate::ask::store::load(sid).is_empty(), "ask threads must be dropped on intentional close");
        let _ = child.kill().await;
    }

    // send_message_with_respawn: the remote (phone/browser) send path's
    // daemon-side respawn. A live ChildStdin/process is needed to exercise
    // the "already live, just send" branch (covered by the ignored Phase 2
    // integration test, same as plain send_message above); these tests cover
    // the respawn-selection logic, which is exactly the part remote sends
    // were missing.

    #[tokio::test]
    async fn send_message_with_respawn_unknown_everywhere_errors_not_found() {
        let state = test_state();
        let r = send_message_with_respawn(&state, "ghost", "hi", false).await;
        assert!(matches!(r, Err(LifecycleError::NotFound(_))), "{r:?}");
    }

    #[tokio::test]
    async fn send_message_with_respawn_uses_registry_cwd_when_map_is_missing() {
        // The session isn't live in the SessionMap (its per-turn process already
        // exited - see spawn_session's is_interactive pump-exit branch) but the
        // Registry still tracks it as an open Interactive chat. The respawn path
        // must read cwd/model/effort from the Registry and actually attempt a
        // spawn - proven here by getting CwdMissing (not NotFound) back for a
        // bogus cwd, which only happens if spawn_session really ran with the
        // registry's recorded path.
        let state = test_state();
        state.registry.upsert_interactive(
            "sid-respawn-1",
            &std::path::PathBuf::from("Z:\\does\\not\\exist"),
            "proj-1",
            "2026-01-01T00:00:00Z",
        );
        let r = send_message_with_respawn(&state, "sid-respawn-1", "hi", false).await;
        assert!(matches!(r, Err(LifecycleError::CwdMissing(_))), "{r:?}");
    }

    /// During an idle freeze's teardown the child is still in the map. A message
    /// written into it dies with it, so the sender waits and then takes the no-child
    /// path, which respawns (here: reaches the missing cwd).
    #[cfg(windows)]
    #[tokio::test]
    async fn a_send_during_a_freeze_in_flight_goes_to_the_respawn_not_the_dying_child() {
        use crate::daemon::session_test_support::spawn_fake_session;
        let state = test_state();
        state.registry.upsert_interactive("sid-freezing", &std::path::PathBuf::from(r"Z:\does\not\exist"), "proj-1", "2026-01-01T00:00:00Z");
        // The fake child runs "m"/"high": a registry pick that differed would make the send
        // restart the child first (`refresh_stale_launch`) and hold it for that reason alone.
        state.registry.set_model_effort("sid-freezing", "m", "high");
        let mut child = spawn_fake_session(&state.sessions, "sid-freezing").await;
        let freezing = crate::daemon::subchats::idle_freeze::Freezing::begin("sid-freezing");
        let sender = {
            let state = state.clone();
            tokio::spawn(async move { send_message_with_respawn(&state, "sid-freezing", "hi", false).await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(!sender.is_finished(), "the send must not write into the child being torn down");
        // The teardown ends: the pump removes the child, the freeze drops its flag.
        state.sessions.remove("sid-freezing");
        drop(freezing);
        let r = sender.await.unwrap();
        // The fake child's "m" is no model the respawn accepts, so it stops at the config
        // check: either refusal shows the respawn path ran instead of a write into the child.
        assert!(
            matches!(r, Err(LifecycleError::InvalidConfig(..)) | Err(LifecycleError::CwdMissing(_))),
            "the no-child path ran: {r:?}"
        );
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn send_message_with_respawn_refuses_ended_session() {
        // A session the user genuinely closed (mark_ended) must not be
        // silently resurrected by an incoming remote message - NotFound, same
        // as an unknown session.
        let state = test_state();
        state.registry.upsert_interactive(
            "sid-respawn-2",
            &std::env::temp_dir(),
            "proj-1",
            "2026-01-01T00:00:00Z",
        );
        state.registry.mark_ended(
            "sid-respawn-2",
            crate::types::EndReason::Manual,
            "2026-01-01T00:00:01Z",
        );
        let r = send_message_with_respawn(&state, "sid-respawn-2", "hi", false).await;
        assert!(matches!(r, Err(LifecycleError::NotFound(_))), "{r:?}");
    }

    #[tokio::test]
    async fn send_message_with_respawn_refuses_non_interactive_kind() {
        // External/Automated sessions have no --resume respawn story; a
        // Registry hit that isn't Interactive must still be a NotFound.
        let state = test_state();
        state.registry.register(
            crate::sessions::registry::RegisterInput {
                session_id: "sid-respawn-3".into(),
                cwd: std::env::temp_dir(),
                pid: 1,
                kind: crate::sessions::kinds::InstanceKind::External,
                is_remote: false,
                transcript_path: None,
                started_at: "2026-01-01T00:00:00Z".into(),
            },
            &std::sync::Mutex::new(crate::types::Settings::default()),
            "2026-01-01T00:00:00Z",
        );
        let r = send_message_with_respawn(&state, "sid-respawn-3", "hi", false).await;
        assert!(matches!(r, Err(LifecycleError::NotFound(_))), "{r:?}");
    }
}
