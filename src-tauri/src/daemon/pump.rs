//! The stdout-pump task for a session's long-lived `claude` subprocess:
//! parses stdout, coalesces streamed text deltas, updates registry/notifier
//! state as turns complete, and runs pump-exit cleanup once stdout hits EOF.
//! Split out of `daemon/lifecycle.rs` (ai_todo 294) - `spawn_session` still
//! owns spawning the child and handing this task the stdout/child handles
//! for the rest of the session's natural lifetime.

use crate::chat::parser::ParserContext;
use crate::daemon::broadcast;
use crate::daemon::session::{Session, SessionMap};
use crate::daemon::state::DaemonState;
use crate::types::chat::ChatEvent;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub(crate) mod close;
mod exit;
mod last_action;
mod turn_boundary;
use close::finalize_close;
use exit::run_pump_exit;
use turn_boundary::{interrupt_ack, TurnAction, TurnBoundary};

/// Flush the pump's held delta buffer (ai_todo 186): fold it into the
/// session's shared `StreamingText` accumulator (which assigns the emit
/// `seq` and lets attach paths resync a mid-turn client), and broadcast the
/// O(delta) wire event carrying only the new characters. No-op when
/// nothing is pending.
fn flush_pending_delta(
    session: &Session,
    pending: &mut Option<(u64, String, i64)>,
) {
    let Some((block, chunk, ts)) = pending.take() else { return };
    let seq = {
        let mut s = session.streaming.lock().unwrap();
        s.apply_chunk(block, &chunk)
    };
    broadcast::publish(session, ChatEvent::AssistantDelta {
        text: chunk,
        block,
        seq,
        snapshot: false,
        timestamp: ts,
    });
}

/// The gen a fresh pump assumes before any turn hands it one. A respawned
/// child can start its turn without a `set_busy` bump (`mark_turn_live` on
/// its first live line, after the previous pump already took the pending
/// gen), so starting from 0 left that turn's end unable to clear `busy`
/// until the 20-minute watchdog did. The registry's current gen is the turn
/// in flight; a real `set_busy` still overrides it on the first line.
fn initial_pump_turn_gen(registry: &crate::sessions::registry::Registry, session_id: &str) -> u64 {
    registry.current_turn_gen(session_id)
}

/// The stdout-pump task for one session's `claude` subprocess: reads and
/// parses stdout line by line, coalesces streamed text deltas (see the
/// `pending_delta`/`flush_deadline` comment below) into the broadcast
/// channel, updates registry/notifier state as turns complete, and - once
/// stdout hits EOF or a read error - hands off to `exit::run_pump_exit`.
/// Extracted out of `spawn_session` (ai_todo 197): `child` and `stdout` are
/// the two handles `spawn_session` pulled off the spawned process before
/// handing this task ownership of the rest of the session's natural
/// lifetime.
/// `resumed` = spawned with `--resume`, so claude replays transcript lines
/// before the live turn starts. See `turn_boundary::TurnBoundary::new`.
pub(crate) async fn run_stdout_pump(
    child: tokio::process::Child,
    stdout: tokio::process::ChildStdout,
    pump_session: Arc<Session>,
    map_for_pump: SessionMap,
    state_for_pump: Arc<DaemonState>,
    resumed: bool,
) {
    let mut ctx = ParserContext::new_live();
    let mut buf_reader = BufReader::new(stdout);
    let mut line_buf = Vec::new();
    // Owns the turn-sound gate and, since chat 20176, the `busy` flag.
    let mut turn = TurnBoundary::new(resumed);
    // Generation of the turn being watched, HANDED over by whoever opened it
    // (`Registry::set_busy(true)` stamps it, this consumes it once). Inferring
    // it from stdout timing latched `busy` on for a whole session (todo 525).
    let mut pump_turn_gen = initial_pump_turn_gen(&state_for_pump.registry, &pump_session.session_id);
    let mut pump_turn_gen_captured = false;
    // Delta coalescing (ai_todo 186, evolving the earlier O(n^2) frequency
    // fix): the parser now emits O(delta) `AssistantDelta` chunks instead of
    // full-text snapshots, so per-chunk cost is flat end-to-end (the old
    // shape re-cloned and re-serialized the WHOLE accumulated text across
    // daemon->app IPC, app->webview emit, AND the remote websocket per emit).
    // At most one chunk buffer is held here; newer chunks for the same block
    // are CONCATENATED into it (deltas compose, unlike the old idempotent
    // snapshots which replaced each other). It flushes on whichever comes
    // first: the ~100ms timer below, the next non-delta event (flushed
    // BEFORE that event so relative order is exact), or the stream ending.
    // (block ordinal, buffered chunk text, timestamp)
    let mut pending_delta: Option<(u64, String, i64)> = None;
    let mut flush_deadline: Option<tokio::time::Instant> = None;
    const SNAPSHOT_FLUSH_WINDOW: std::time::Duration = std::time::Duration::from_millis(100);
    // Raw concatenation of every AssistantDelta this turn (todo 291), scanned
    // for a `<cc-preview:..>` sentinel at turn end and cleared there; unlike
    // `pending_delta`/`StreamingText` this spans ALL text blocks in the turn.
    let mut turn_text = String::new();
    // Set when this turn was rejected for a usage limit. The CLI still ends a
    // rejected turn with a `result` line, which must not read as a completed
    // turn and lift the block the rejection just recorded.
    let mut turn_rate_limited = false;
    loop {
        tokio::select! {
            result = buf_reader.read_until(b'\n', &mut line_buf) => {
                match result {
                    Ok(0) => {
                        flush_pending_delta(&pump_session, &mut pending_delta);
                        break;
                    }
                    Ok(_) => {
                        // Watchdog signal: any stdout line at all counts as activity.
                        state_for_pump.registry.touch_activity(&pump_session.session_id);
                        // The compaction manager's view of the context: each
                        // assistant line's usage and a compaction's boundary.
                        crate::daemon::subchats::compaction::note_line(&pump_session.session_id, &line_buf);
                        if !pump_turn_gen_captured {
                            // Trailing and spawn-banner lines find nothing pending.
                            if let Some(gen) = state_for_pump
                                .registry
                                .take_pending_turn_gen(&pump_session.session_id)
                            {
                                pump_turn_gen_captured = true;
                                pump_turn_gen = gen;
                                log::info!(
                                    "daemon: session {} pump_turn_gen captured = {pump_turn_gen}",
                                    pump_session.session_id
                                );
                            }
                        }
                        // claude -p shows an interactive workspace-trust prompt when
                        // the cwd hasn't been trusted before. With stdin piped the
                        // process blocks indefinitely waiting for keyboard input.
                        // Detect the prompt and auto-accept by selecting option 1.
                        if !line_buf.starts_with(b"{") {
                            if let Ok(s) = std::str::from_utf8(&line_buf) {
                                if s.contains("Enter to confirm") {
                                    let mut stdin_guard = pump_session.stdin.lock().await;
                                    let _ = stdin_guard.write_all(b"1\n").await;
                                    let _ = stdin_guard.flush().await;
                                }
                            }
                        }
                        // Raw stdout, off unless RUST_LOG turns this module to trace:
                        // the only way to see which stream-json lines claude actually
                        // sent when a turn's reply never finalizes (todo 719).
                        if log::log_enabled!(log::Level::Trace) {
                            let raw = String::from_utf8_lossy(&line_buf);
                            let raw = raw.trim_end();
                            // 2000: a `result` line's own `result` text sits past
                            // 600 chars of usage/cost fields, and that field is the
                            // one that decides whether a turn finalizes.
                            let cut = raw.char_indices().nth(2000).map(|(i, _)| i).unwrap_or(raw.len());
                            log::trace!("daemon stdout[{}]: {}", pump_session.session_id, &raw[..cut]);
                        }
                        // Before the feed and before any `result` line is judged: claude
                        // writes the interrupt's answer ahead of the `result` it causes.
                        if let Some((request_id, ok)) = interrupt_ack(&line_buf) {
                            pump_session.settle_interrupt(&request_id, ok);
                        }
                        let feed_events = ctx.feed(&line_buf);
                        // Drained on EVERY line, never from behind `turn.is_live()`. The flag is
                        // re-set by every `stream_event` of the running turn, so short-circuiting
                        // past the take leaves it latched at turn end: the next line the child
                        // writes - a trailing frame, a control line - then reads as a fresh turn
                        // and pins `busy` on with nothing running and no result line coming.
                        let stream_event_seen = ctx.take_stream_event_seen();
                        // A line on an idle child, after its turn's result and before
                        // the next turn streams. Logged at info so the live install
                        // captures it without trace's per-token volume, which would
                        // roll daemon.log within hours. A 300-char prefix: claude puts
                        // `type`/`subtype` first, so it names the frame without logging
                        // a whole system-init tool list.
                        if turn.is_idle_after_a_turn() && !stream_event_seen {
                            let raw = String::from_utf8_lossy(&line_buf);
                            let raw = raw.trim_end();
                            let cut = raw.char_indices().nth(300).map(|(i, _)| i).unwrap_or(raw.len());
                            log::info!("daemon: idle stdout[{}]: {}", pump_session.session_id, &raw[..cut]);
                        }
                        // `--resume` history replay never emits `stream_event` lines, so this
                        // is the earliest live-exclusive signal, firing even for tool-only turns.
                        if !turn.is_live() && stream_event_seen
                            && turn.on_stream_event() == TurnAction::TurnStarted
                        {
                            let dirty = state_for_pump.registry.mark_turn_live(&pump_session.session_id);
                            crate::sessions::chat_state::set_busy(&pump_session.session_id, true);
                            // The chat is working again, whoever started the turn (a
                            // send or a wake), so what it next waits on is news.
                            state_for_pump.notify_gate.turn_started(&pump_session.session_id);
                            if dirty {
                                crate::daemon::machines::publish_instances_changed(&state_for_pump);
                            }
                        }
                        for ev in feed_events {
                            // Suppress SessionStarted: claude re-emits a system/init
                            // line at the start of EVERY turn. The app shows the
                            // session via its own synthetic SessionStarted handoff,
                            // so forwarding these spams "Session started" each turn.
                            if matches!(ev, ChatEvent::SessionStarted { .. }) {
                                continue;
                            }
                            let ev = match ev {
                                ChatEvent::AssistantDelta { text, block, timestamp, .. } => {
                                    turn_text.push_str(&text);
                                    match pending_delta {
                                        Some((pb, ref mut buf, _)) if pb == block => buf.push_str(&text),
                                        _ => {
                                            // A different block is still buffered:
                                            // flush it first so order stays exact.
                                            flush_pending_delta(&pump_session, &mut pending_delta);
                                            pending_delta = Some((block, text, timestamp));
                                        }
                                    }
                                    if flush_deadline.is_none() {
                                        flush_deadline = Some(tokio::time::Instant::now() + SNAPSHOT_FLUSH_WINDOW);
                                    }
                                    continue;
                                }
                                other => other,
                            };
                            // Any other event type (tool_use, tool_result, finalized
                            // AssistantMessage, TurnUsage, Notification, ...): flush a
                            // held delta FIRST so subscribers see it before this
                            // one, preserving the parser's original event order exactly.
                            if pending_delta.is_some() {
                                flush_deadline = None;
                                flush_pending_delta(&pump_session, &mut pending_delta);
                            }
                            // A `result` line parses to TurnUsage and marks the turn
                            // complete: update awaiting status, clear busy, and
                            // broadcast the registry change.
                            let (turn_done_awaiting, turn_autopilot_changed) =
                                if let ChatEvent::TurnUsage { ref awaiting, ref autopilot_changed, .. } = ev {
                                    (Some(awaiting.clone()), *autopilot_changed)
                                } else {
                                    (None, None)
                                };
                            // The account ran out of quota mid-turn. Mark it
                            // blocked and queue the resume before the event
                            // is published, so the webview's first sight of
                            // the rejection already has the state behind it.
                            if let ChatEvent::Notification { ref kind, ref body } = ev {
                                if kind == "rate_limit"
                                    && crate::daemon::rate_limit::handle_rate_limit_rejection(
                                        &state_for_pump,
                                        &pump_session,
                                        body,
                                        turn.is_live(),
                                        pump_turn_gen,
                                    )
                                {
                                    turn_rate_limited = true;
                                }
                            }
                            if log::log_enabled!(log::Level::Debug) {
                                let variant = serde_json::to_value(&ev)
                                    .ok()
                                    .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_string))
                                    .unwrap_or_else(|| "?".into());
                                log::debug!("daemon publish: {variant} for {}", pump_session.session_id);
                            }
                            pump_session.note_tool_event(&ev);
                            last_action::note(&state_for_pump, &pump_session.session_id, turn.is_live(), &ev);
                            broadcast::publish(&pump_session, ev);
                            if let Some(awaiting) = turn_done_awaiting {
                                // Turn over: drop the shared stream accumulator so a
                                // client attaching between turns doesn't get a stale
                                // resync snapshot of the finished turn's text.
                                pump_session.streaming.lock().unwrap().clear();
                                // Preview-push sentinel (todo 291): re-emitting the
                                // same slug iterates the panel entry in place.
                                if let Some((slug, html)) = crate::chat::parser::extract_cc_preview_push(&turn_text) {
                                    let title = crate::chat::parser::preview_title_from_slug(&slug);
                                    if let Err(e) = crate::daemon::preview::push_and_notify(
                                        &state_for_pump,
                                        title,
                                        Some(slug),
                                        html,
                                        "chat".to_string(),
                                        Some(pump_session.session_id.clone()),
                                    ) {
                                        log::warn!(
                                            "daemon: session {} chat preview push rejected: {e}",
                                            pump_session.session_id
                                        );
                                    }
                                }
                                turn_text.clear();
                                // Only an interrupt claude has acknowledged counts: a
                                // `result` read before the ack is a replayed line of a
                                // resumed child, even when Stop was already clicked, and
                                // leaves the unacknowledged entry for the ack still to
                                // come. An acknowledged one is consumed by this line.
                                let interrupted = pump_session.take_acked_interrupt();
                                let action = if interrupted {
                                    turn.on_interrupted_result_line()
                                } else {
                                    turn.on_result_line()
                                };
                                let live_turn = action == TurnAction::TurnEnded;
                                // Taken on every result line.
                                let turn_was_rejected = std::mem::take(&mut turn_rate_limited);
                                // Keeps `pump_turn_gen`: a replayed result line must
                                // not strand the live turn it sits inside without one.
                                pump_turn_gen_captured = false;
                                // report_turn_status (todo 435) is authoritative for a live
                                // turn; a replayed history line keeps the legacy marker scan.
                                let taken_report = if live_turn {
                                    state_for_pump
                                        .registry
                                        .take_reported_status_if_gen(&pump_session.session_id, pump_turn_gen)
                                } else {
                                    None
                                };
                                // todo 675 part 2: wire the registry-carried target out. A
                                // generic Notification, not a new ChatEvent variant
                                // (types/chat.rs is owned elsewhere) - published while
                                // activeTurnChipKey still points at THIS turn.
                                if let Some(target) = taken_report.as_ref().and_then(|r| r.waiting_on.as_ref()) {
                                    log::info!(
                                        "daemon: session {} waiting on: {target}",
                                        pump_session.session_id
                                    );
                                    broadcast::publish(&pump_session, ChatEvent::Notification {
                                        kind: "waiting_on".to_string(),
                                        body: target.to_string(),
                                    });
                                }
                                let awaiting = if live_turn {
                                    taken_report.map(|r| r.status).or(awaiting)
                                } else {
                                    awaiting
                                };
                                // The end of the daemon's own `/compact`: its result line
                                // reports no status (no Stop hook, no report_turn_status),
                                // so the chat keeps the one it had and nothing rings. The
                                // compaction was idle time, not a new "done".
                                let compaction_end = if live_turn {
                                    crate::daemon::subchats::compaction::take_finished(
                                        &pump_session.session_id,
                                        pump_session.pid,
                                    )
                                } else {
                                    None
                                };
                                let awaiting =
                                    crate::daemon::subchats::compaction::status_after_turn(compaction_end.as_ref(), awaiting);
                                // Character "work finished" / "asking" sound. The in-app chat's
                                // turn completion is NOT covered by the global Stop/Notification
                                // hooks (those only drive skill-usage + external sessions), so
                                // fire the sound here off the same `result` line that sets
                                // awaiting. The app maps this to `notifications::fire`, which
                                // resolves the session character + slot + mute/meeting gating.
                                // Guard on live_turn so replayed history result lines
                                // (emitted by claude on --resume before the live turn starts)
                                // don't each trigger their own sound. should_notify_turn_sound
                                // also dedupes repeated `question` in a row, and
                                // the notify gate drops a `question` already rung for this
                                // turn's question card.
                                if live_turn {
                                    state_for_pump.notify_gate.turn_ending(&pump_session.session_id);
                                }
                                if live_turn && !compaction_end.as_ref().is_some_and(|e| e.was_compaction) && state_for_pump.registry.should_notify_turn_sound(
                                    &pump_session.session_id,
                                    awaiting.as_deref(),
                                ) {
                                    let kind = if awaiting.as_deref() == Some("done") { "done" } else { "question" };
                                    crate::daemon::notify_gate::sound(
                                        &state_for_pump,
                                        &pump_session.session_id,
                                        kind,
                                        crate::daemon::notify_gate::turn_of(&state_for_pump, &pump_session.session_id),
                                        serde_json::json!({
                                            "session_id": pump_session.session_id,
                                            "cwd": pump_session.cwd.to_string_lossy(),
                                            "awaiting": awaiting.as_deref(),
                                        }),
                                    );
                                }
                                // A turn ran to completion on this account, so
                                // whatever window we had recorded is over.
                                // Hygiene only: every consumer already treats
                                // a past `resets_at` as unblocked. A rejected
                                // turn's result line ran nothing, so it keeps
                                // the block: the banner's "Continue on <other>"
                                // and the schedule's requeue both read it.
                                if live_turn && !turn_was_rejected {
                                    state_for_pump
                                        .registry
                                        .clear_rate_limit_for_account(&pump_session.account_id);
                                }
                                // Only a LIVE turn's result may update the self-reported
                                // status, and only if no newer turn started meanwhile
                                // (gen guard, mirroring set_busy_false_if_gen). Without
                                // both gates, a replayed history result line on --resume
                                // or a cancelled turn's late result stamps a stale
                                // "question"/"waiting" over the current turn's state -
                                // the "Input needed while busy" bug.
                                if live_turn {
                                    // The Stop hook fired just before this line, so the verdict
                                    // is fresh. Self-correcting: the finishing task re-invokes
                                    // the session and its own Stop refreshes it.
                                    let activity = state_for_pump
                                        .registry
                                        .turn_activity(&pump_session.session_id);
                                    let reported = awaiting.clone();
                                    let awaiting = activity.correct(awaiting);
                                    if reported != awaiting {
                                        log::info!(
                                            "daemon: session {} status corrected: reported={:?} activity={activity:?} -> {:?}",
                                            pump_session.session_id,
                                            reported.as_deref(),
                                            awaiting.as_deref(),
                                        );
                                    }
                                    let awaiting = state_for_pump
                                        .settled_awaiting_for(&pump_session.session_id, awaiting)
                                        .await;
                                    state_for_pump.registry.set_awaiting_if_gen(
                                        &pump_session.session_id,
                                        awaiting.clone(),
                                        pump_turn_gen,
                                    );
                                    // Jarvis wake (todo 272 chunk 3): a worker of Jarvis's
                                    // fleet just hit a terminal state - tell Jarvis so it can
                                    // check in instead of polling `fleet_status`. The decision
                                    // (worker? wake-worthy state?) and line formatting live in
                                    // `jarvis_wake::worker_terminal_wake` so they're unit-
                                    // testable without a live ChildStdin.
                                    if let Some(inst) = state_for_pump.registry.get(&pump_session.session_id) {
                                        let display_name = inst.name.clone().unwrap_or_else(|| pump_session.session_id.clone());
                                        if let Some((jarvis_id, line)) = crate::daemon::jarvis_wake::worker_terminal_wake(
                                            inst.worker_of.as_deref(),
                                            &pump_session.session_id,
                                            &display_name,
                                            awaiting.as_deref(),
                                        ) {
                                            crate::daemon::jarvis_wake::enqueue(&state_for_pump, &jarvis_id, line);
                                            // Dispatched detached (not awaited): this task
                                            // itself lives inside `spawn_session`'s spawn of
                                            // `run_stdout_pump`, and `drain` can loop back into
                                            // `spawn_session` on a respawn - see
                                            // `jarvis_wake::spawn_drain`'s doc for the Send-
                                            // cycle this avoids.
                                            crate::daemon::jarvis_wake::spawn_drain(&state_for_pump, &jarvis_id);
                                        }
                                    }
                                }
                                log::info!(
                                    "daemon: session {} turn end: pump_turn_gen={pump_turn_gen} registry_turn_gen={} action={action:?} interrupted={interrupted}",
                                    pump_session.session_id,
                                    state_for_pump.registry.current_turn_gen(&pump_session.session_id)
                                );
                                // Ahead of the busy clear, so a message of Joe's written
                                // right after it cannot be closed by this turn's end.
                                if live_turn {
                                    crate::daemon::subchats::joe_unlock::end_turn(&pump_session.session_id);
                                }
                                // A replay's result line shares the live turn's gen, so the gen
                                // guard alone cannot reject it. Latches for the watchdog if a
                                // turn ever dies without a result line.
                                if live_turn
                                    && state_for_pump.registry.set_busy_false_if_gen(&pump_session.session_id, pump_turn_gen)
                                {
                                    crate::sessions::chat_state::set_busy(&pump_session.session_id, false);
                                }
                                if live_turn {
                                    crate::daemon::methods::spawn_chat::release_turn_slot(&pump_session.session_id);
                                    use crate::daemon::subchats::compaction;
                                    compaction::note_live_turn_end(&pump_session.session_id, pump_session.pid);
                                    // What Joe typed during a compaction goes out now as
                                    // his next turn; any other turn end may start one.
                                    match compaction_end {
                                        Some(end) => {
                                            compaction::deliver_held(&state_for_pump, &pump_session.session_id, end.held);
                                            // The end of a save-step turn starts the compaction it was for.
                                            compaction::after_save(&state_for_pump, &pump_session.session_id);
                                        }
                                        None => {
                                            compaction::after_turn(&state_for_pump, &pump_session.session_id);
                                            crate::daemon::subchats::context_nudge::after_turn(
                                                &state_for_pump,
                                                &pump_session.session_id,
                                            );
                                        }
                                    }
                                }
                                // Drain-on-jarvis-idle (todo 272 chunk 3): this session IS
                                // Jarvis and it just went idle - flush anything that queued
                                // up while it was mid-turn. No-op (via the busy/ended guards
                                // inside `drain`) for every non-Jarvis session and for a
                                // stale/replayed result line that didn't actually clear busy.
                                if state_for_pump.registry.get(&pump_session.session_id).map(|i| i.jarvis).unwrap_or(false) {
                                    crate::daemon::jarvis_wake::spawn_drain(&state_for_pump, &pump_session.session_id);
                                }
                                // Drain-on-idle for the repo coordination channel: ANY
                                // session (not just Jarvis) can be woken by a peer's
                                // `post_message`, so every session that just went idle
                                // gets its queue flushed too - a no-op via `drain`'s own
                                // busy/ended/empty-queue guards when there's nothing to
                                // deliver.
                                crate::daemon::repo_channel_wake::spawn_drain(&state_for_pump, &pump_session.session_id);
                                // A turn on an API-credit account just spent credit: re-read
                                // the Console so the next turn's gate sees it. No-op for
                                // every other account.
                                if live_turn {
                                    crate::daemon::api_credit::nudge_after_turn(&state_for_pump, &pump_session.account_id);
                                    // Same for a provider account: its balance or key cap moved.
                                    crate::daemon::provider_usage::nudge_after_turn(&state_for_pump, &pump_session.account_id);
                                }
                                if let Some(active) = turn_autopilot_changed {
                                    state_for_pump.registry.set_autopilot(&pump_session.session_id, active);
                                }
                                // Close teardown, daemon-authoritative: the
                                // `close_session` MCP tool sets `close_requested` on the
                                // registry before this result line. That explicit signal
                                // confirms the close, so
                                // tear the session down here (mark_ended + kill). Ordering
                                // is safe: the tool call is a tool_use the model awaits, so
                                // it always lands before the turn's final result line.
                                let close_confirmed =
                                    state_for_pump.registry.take_close_requested(&pump_session.session_id);
                                if close_confirmed {
                                    finalize_close(&state_for_pump, &pump_session);
                                }
                                // A sub's turn is over: commit a `finish_subchat` it called
                                // (stop the process, keep the row) or send the daemon's one
                                // nudge. A no-op for every chat that is not a sub, and for a
                                // replayed history line.
                                if live_turn {
                                    crate::daemon::subchats::turn_end::on_turn_end(
                                        &state_for_pump,
                                        &pump_session,
                                        pump_turn_gen,
                                    )
                                    .await;
                                }
                                // Persist at turn end so a daemon restart keeps each
                                // backgrounded chat's last status instead of wiping it
                                // to "Done" (and so a marker-confirmed close sticks).
                                if live_turn || close_confirmed {
                                    crate::sessions::persistence::save_snapshot_default(&state_for_pump.registry);
                                }
                                crate::daemon::machines::publish_instances_changed(&state_for_pump);
                            }
                        }
                        line_buf.clear();
                    }
                    Err(e) => {
                        flush_pending_delta(&pump_session, &mut pending_delta);
                        log::warn!(
                            "daemon: session {} stdout read failed: {}",
                            pump_session.session_id,
                            e
                        );
                        break;
                    }
                }
            }
            // NOTE: in `tokio::select!` a disabled branch (guard = false) still
            // has its future EXPRESSION evaluated (only the polling is skipped),
            // so `flush_deadline.unwrap()` here would panic on every iteration
            // where `flush_deadline` is None (the common case) and, with
            // `panic = "abort"`, take the whole daemon down. Fall back to a
            // throwaway `now` when None; the guard still prevents this branch
            // from ever firing unless a real deadline is set.
            _ = tokio::time::sleep_until(flush_deadline.unwrap_or_else(tokio::time::Instant::now)), if flush_deadline.is_some() => {
                flush_pending_delta(&pump_session, &mut pending_delta);
                flush_deadline = None;
            }
        }
    }
    run_pump_exit(
        child,
        pump_session,
        map_for_pump,
        state_for_pump,
        pump_turn_gen,
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 5th recurrence of "stuck In progress" (todos 475, 525, 621; observed
    /// 2026-09-24 on four idle sessions at once, each pinned busy with no turn
    /// in its transcript). `saw_stream_event` is re-set by every `stream_event`
    /// of the running turn and is cleared only by `take_stream_event_seen`, so
    /// the take has to run on every line: from behind a `!turn.is_live()` guard
    /// it never runs mid-turn, and the flag is still set once the turn ends. The
    /// next line the child writes while idle - the trailing frame
    /// `trailing_line_after_result_does_not_pin_the_ended_turns_gen` covers -
    /// then reads as a fresh turn, and `mark_turn_live` pins `busy` on with
    /// nothing running and no result line coming to clear it. Mirrors the guard
    /// in `run_stdout_pump`, take first.
    #[test]
    fn a_trailing_idle_line_after_turn_end_does_not_start_a_phantom_turn() {
        let mut ctx = ParserContext::new_live();
        let mut turn = TurnBoundary::new(false);
        let mut starts = 0;
        for line in [
            r#"{"type":"stream_event","event":{"type":"message_start","message":{}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_stop"}}"#,
            r#"{"type":"result","subtype":"success","is_error":false,"result":"done","timestamp":1}"#,
            r#"{"type":"system","subtype":"trailing_idle_frame"}"#,
        ] {
            ctx.feed(format!("{line}\n").as_bytes());
            let stream_event_seen = ctx.take_stream_event_seen();
            if !turn.is_live() && stream_event_seen && turn.on_stream_event() == TurnAction::TurnStarted {
                starts += 1;
            }
            if line.contains(r#""type":"result""#) {
                assert_eq!(turn.on_result_line(), TurnAction::TurnEnded);
            }
        }
        assert_eq!(starts, 1, "only the real turn starts one; the trailing idle line must not");
        assert!(!turn.is_live(), "the session is idle after its result line");
    }

    /// A tool-only turn never emits `AssistantDelta`; without capturing `pump_turn_gen`
    /// on the first `stream_event` line instead, busy would latch on forever.
    #[test]
    fn tool_only_turn_captures_gen_and_clears_busy_at_turn_end() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-01T00:00:00Z");
        registry.set_busy("s", true);

        let mut ctx = ParserContext::new_live();
        let mut saw_stream_turn = false;
        let mut pump_turn_gen: u64 = 0;
        for line in [
            r#"{"type":"stream_event","event":{"type":"message_start","message":{}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_9","name":"Bash","input":{}}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_stop"}}"#,
        ] {
            ctx.feed(format!("{line}\n").as_bytes());
            if let Some(gen) = registry.take_pending_turn_gen("s") {
                pump_turn_gen = gen;
            }
            if !saw_stream_turn && ctx.take_stream_event_seen() {
                saw_stream_turn = true;
            }
        }
        assert!(saw_stream_turn, "tool-only turn must still be recognised as live");
        assert!(registry.set_busy_false_if_gen("s", pump_turn_gen), "busy must clear at turn end");
        assert!(!registry.get("s").unwrap().busy);
    }

    /// todo 525 root cause 2: a turn that errors out before ever emitting a
    /// `stream_event` (an immediate CLI-side rejection) must still capture
    /// the CURRENT gen, not silently keep whatever the PRIOR turn left
    /// behind, or its own result line can never clear busy.
    #[test]
    fn eventless_turn_captures_current_gen_and_clears_busy_at_turn_end() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-13T00:00:00Z");
        registry.set_busy("s", true); // handler's pre-write bump -> turn_gen 1

        let mut ctx = ParserContext::new_live();
        let mut saw_stream_turn = false;
        let mut pump_turn_gen: u64 = 0;
        let mut pump_turn_gen_captured = false;
        // No stream_event at all - straight to a rejection result line.
        let line = r#"{"type":"result","subtype":"success","is_error":true,"result":"error","timestamp":1}"#;
        ctx.feed(format!("{line}\n").as_bytes());
        if !pump_turn_gen_captured {
            if let Some(gen) = registry.take_pending_turn_gen("s") {
                pump_turn_gen_captured = true;
                pump_turn_gen = gen;
            }
        }
        if !saw_stream_turn && ctx.take_stream_event_seen() {
            saw_stream_turn = true;
        }
        assert!(pump_turn_gen_captured, "gen must be captured on the turn's first line");
        assert!(!saw_stream_turn, "this turn never emitted a stream_event");
        assert!(
            registry.set_busy_false_if_gen("s", pump_turn_gen),
            "the fix: gen captured on the turn's first line, not its first stream_event"
        );
        assert!(!registry.get("s").unwrap().busy);
    }

    /// 4th recurrence of "stuck In progress" (todos 475, 525, 621). A turn's
    /// TRAILING stdout line lands after its result line but before the next
    /// send_message bumps the gen, so capture-on-any-line pinned the ended
    /// turn's gen across the next turn and its clear was rejected as stale.
    #[test]
    fn trailing_line_after_result_does_not_pin_the_ended_turns_gen() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-19T00:00:00Z");

        let mut pump_turn_gen: u64 = 0;
        let mut pump_turn_gen_captured = false;
        fn on_line(registry: &Registry, gen_out: &mut u64, captured: &mut bool) {
            if !*captured {
                if let Some(gen) = registry.take_pending_turn_gen("s") {
                    *captured = true;
                    *gen_out = gen;
                }
            }
        }

        registry.set_busy("s", true); // send_message's pre-write bump -> gen 1
        on_line(&registry, &mut pump_turn_gen, &mut pump_turn_gen_captured);
        assert_eq!(pump_turn_gen, 1, "turn A captures its own gen");

        // Turn A's result line.
        pump_turn_gen_captured = false;
        assert!(registry.set_busy_false_if_gen("s", pump_turn_gen), "turn A clears its own busy");

        // The trailing line. Under the old timing rule this re-captured gen 1.
        on_line(&registry, &mut pump_turn_gen, &mut pump_turn_gen_captured);
        assert!(!pump_turn_gen_captured, "a trailing line of the ended turn must not capture");

        registry.set_busy("s", true); // next send_message -> gen 2
        on_line(&registry, &mut pump_turn_gen, &mut pump_turn_gen_captured);
        assert_eq!(pump_turn_gen, 2, "turn B must capture the NEW gen, not turn A's");

        // Turn B's result line: this is the clear that used to be rejected.
        assert!(
            registry.set_busy_false_if_gen("s", pump_turn_gen),
            "turn B's busy must clear - the latch that left rows stuck In progress"
        );
        assert!(!registry.get("s").unwrap().busy);
    }

    /// A turn started WITHOUT a gen bump (`mark_turn_live`, the wake paths)
    /// stamps nothing, so the pump keeps the gen it holds - which still matches.
    #[test]
    fn turn_started_without_a_gen_bump_still_clears_busy() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-19T00:00:00Z");

        registry.set_busy("s", true); // gen 1
        let mut pump_turn_gen = registry.take_pending_turn_gen("s").expect("turn A hands its gen over");

        registry.mark_turn_live("s");
        if let Some(gen) = registry.take_pending_turn_gen("s") {
            pump_turn_gen = gen;
        }
        assert_eq!(pump_turn_gen, 1, "a no-bump wake hands over nothing, so gen 1 is retained");
        assert!(registry.set_busy_false_if_gen("s", pump_turn_gen), "no-bump turn must still clear");
    }

    /// The same no-bump turn on a RESPAWNED child: the dead pump took the
    /// pending gen with it, so the new pump must start from the registry's.
    /// Seen 2026-10-23: a fresh spawn died after 4s, its `--resume` respawn
    /// ran an ask-only turn, and busy stayed latched until the watchdog.
    #[test]
    fn a_respawned_pump_clears_busy_for_a_turn_it_was_never_handed() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-19T00:00:00Z");

        registry.set_busy("s", true); // gen 1
        let dead_pump_gen = registry.take_pending_turn_gen("s").expect("first pump takes gen 1");
        assert!(registry.set_busy_false_if_gen("s", dead_pump_gen), "its EOF clears busy");

        let mut pump_turn_gen = super::initial_pump_turn_gen(&registry, "s");
        registry.mark_turn_live("s"); // the respawned child's live turn
        if let Some(gen) = registry.take_pending_turn_gen("s") {
            pump_turn_gen = gen;
        }
        assert!(registry.set_busy_false_if_gen("s", pump_turn_gen), "the respawned turn's end must clear busy");
    }

    /// Todo 885: `remote_handlers::send_message` (the phone's send path) used
    /// to write into the child's stdin without ever bumping `busy`/`turn_gen`
    /// first, so `refuse_if_busy`'s guard read a flag nothing on that path
    /// set - a second phone send arriving before the pump's own
    /// `mark_turn_live` fired off the first live stdout line slipped through,
    /// the same race todo 873 closed for the desktop RPC. The fix mirrors
    /// `core.rs`'s `send_message`: `set_awaiting(None)` + `set_busy(true)`
    /// before the write. This pins that, once fixed, a phone-shaped turn
    /// behaves exactly like a desktop turn - busy is true (and a second send
    /// refused) the instant the handler returns, well before any stdout line
    /// exists, and still clears normally at turn end.
    #[test]
    fn phone_send_pre_bump_closes_the_race_and_clears_at_turn_end() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-09-10T00:00:00Z");

        // remote_handlers::send_message's pre-write bump.
        registry.set_awaiting("s", None);
        registry.set_busy("s", true);

        // The race window todo 873/885 closes: a second send arriving here,
        // before the child has emitted a single byte, must already see busy.
        assert!(registry.get("s").unwrap().busy, "busy must be true before the stdin write, not after the first stream_event");

        let mut ctx = ParserContext::new_live();
        let mut saw_stream_turn = false;
        let mut pump_turn_gen: u64 = 0;
        for line in [
            r#"{"type":"stream_event","event":{"type":"message_start","message":{}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_stop"}}"#,
        ] {
            ctx.feed(format!("{line}\n").as_bytes());
            if let Some(gen) = registry.take_pending_turn_gen("s") {
                pump_turn_gen = gen;
            }
            if !saw_stream_turn && ctx.take_stream_event_seen() {
                saw_stream_turn = true;
            }
        }
        assert!(saw_stream_turn, "the turn must still be recognised as live");
        assert!(registry.set_busy_false_if_gen("s", pump_turn_gen), "the turn's result line must still clear busy");
        assert!(!registry.get("s").unwrap().busy);
    }

    /// The observed failure (daemon.log 2026-08-26, session b20747fe): the CLI's
    /// spawn banner reached the pump while `turn_gen` was still 0, so every later
    /// turn captured one generation behind and `busy` never cleared again.
    #[test]
    fn spawn_banner_before_the_first_message_does_not_skew_every_later_turn() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-26T10:34:39Z");

        // 10:34:39 - spawn banner, before any message exists.
        assert!(registry.take_pending_turn_gen("s").is_none(), "the banner must capture nothing");

        registry.set_busy("s", true); // 10:38:46 - first send_message
        let turn_one = registry.take_pending_turn_gen("s").expect("turn 1 hands its gen over");
        assert_eq!(turn_one, 1);
        assert!(registry.set_busy_false_if_gen("s", turn_one), "turn 1 must clear its own busy");

        assert!(registry.take_pending_turn_gen("s").is_none(), "a trailing line must capture nothing");
        registry.set_busy("s", true); // 10:43:09 - second send_message
        let turn_two = registry.take_pending_turn_gen("s").expect("turn 2 hands its gen over");
        assert_eq!(turn_two, 2, "turn 2 must not inherit turn 1's generation");
        assert!(registry.set_busy_false_if_gen("s", turn_two), "turn 2 must clear its own busy");
        assert!(!registry.get("s").unwrap().busy);
    }

    /// todo 873: `cancel_turn` no longer force-clears busy - only the
    /// interrupted turn's own (possibly late) result line does. A stale
    /// gen-3 completion after gen 4 opens must not clear gen 4's busy, and
    /// gen 4's own completion must still clear it (session 0097d169 stuck 20m18s).
    #[test]
    fn stale_cancelled_turn_completion_does_not_strand_the_next_gens_busy() {
        use crate::sessions::registry::Registry;
        use crate::types::Settings;

        let registry = Registry::new();
        let settings = std::sync::Mutex::new(Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-09-03T15:44:43Z");

        // Turn 3 starts and goes live (a permission prompt opens mid-turn).
        registry.set_busy("s", true);
        let mut turn = TurnBoundary::new(false);
        let turn_three = registry.take_pending_turn_gen("s").expect("turn 3 hands its gen over");
        assert_eq!(turn.on_stream_event(), TurnAction::TurnStarted);
        registry.mark_turn_live("s");

        // Cancel arrives: interrupt is sent, but busy is NOT force-cleared -
        // only turn 3's own result line (below) may clear it.
        assert!(registry.get("s").unwrap().busy, "cancel must not clear busy up front");

        // Turn 3's own (possibly delayed) result line finally lands.
        assert_eq!(turn.on_result_line(), TurnAction::TurnEnded);
        assert!(registry.set_busy_false_if_gen("s", turn_three), "turn 3 clears its own busy");
        assert!(!registry.get("s").unwrap().busy);

        // Only now does the queued send_message open gen 4.
        registry.set_busy("s", true);
        let turn_four = registry.take_pending_turn_gen("s").expect("turn 4 hands its gen over");
        assert_eq!(turn_four, turn_three + 1);
        assert_eq!(turn.on_stream_event(), TurnAction::TurnStarted);
        registry.mark_turn_live("s");

        // A stale duplicate of turn 3's completion arrives late: rejected by
        // the gen guard, gen 4 stays busy.
        assert!(
            !registry.set_busy_false_if_gen("s", turn_three),
            "a stale gen-3 completion must not clear gen 4's busy"
        );
        assert!(registry.get("s").unwrap().busy, "gen 4 must still read busy after the stale clear is rejected");

        // Turn 4's own completion must still clear it - the exact case that
        // silently never happened for session 0097d169.
        assert_eq!(turn.on_result_line(), TurnAction::TurnEnded);
        assert!(
            registry.set_busy_false_if_gen("s", turn_four),
            "gen 4's own busy must not be left silently uncleared"
        );
        assert!(!registry.get("s").unwrap().busy);
    }

    /// The case the post-`fa56550a` design actually rests on: the interrupt is
    /// cooperative, so a child may simply never emit the result line that ends
    /// the turn. Busy then stays latched (the 20m watchdog is the only bound),
    /// and the next send must refuse rather than bump the gen into a live child.
    #[test]
    fn a_child_that_ignores_the_interrupt_keeps_busy_and_refuses_the_next_send() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        use crate::daemon::state::DaemonState;
        use crate::types::Settings;

        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-09-03T15:44:43Z");

        state.registry.set_busy("s", true);
        let mut turn = TurnBoundary::new(false);
        let turn_one = state.registry.take_pending_turn_gen("s").expect("turn 1 hands its gen over");
        assert_eq!(turn.on_stream_event(), TurnAction::TurnStarted);
        state.registry.mark_turn_live("s");

        // cancel_turn wrote its interrupt and cleared nothing; no result line follows.
        assert!(state.registry.get("s").unwrap().busy, "an ignored interrupt must leave the turn live");

        let err = crate::daemon::lifecycle::refuse_if_busy(&state, "s")
            .expect_err("a still-live turn must refuse the next send");
        assert!(err.to_string().starts_with("SESSION_BUSY:"), "frontends re-stage on this prefix: {err}");
        assert_eq!(
            state.registry.current_turn_gen("s"),
            turn_one,
            "a refused send must leave the gen alone - bumping it is what stranded the result line"
        );

        // Whenever the child does come back, its own result line still ends the turn.
        assert_eq!(turn.on_result_line(), TurnAction::TurnEnded);
        assert!(state.registry.set_busy_false_if_gen("s", turn_one), "the late result line must still clear busy");
        assert!(!state.registry.get("s").unwrap().busy);
    }

    /// 2026-11-13: the CLI ends a usage-limit rejection with a `result` line,
    /// which the pump took for "a turn completed on this account" and used to
    /// lift the block the rejection had recorded a moment before. Every chat on
    /// the exhausted account then read as unblocked, so the global banner and
    /// its "Continue on <other account>" button never showed.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_rejected_turns_result_line_keeps_the_account_blocked() {
        use crate::daemon::session::{new_session_map, Session};
        use crate::daemon::settings_cache::SettingsCache;
        use crate::types::Settings;

        let _guard = crate::util::env_lock();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("CC_DATA_DIR", dir.path());

        let sid = "pump-rl-keep";
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session(sid, std::path::Path::new("/tmp/x"), &settings, "2026-11-13T00:00:00Z");
        state.registry.set_account(sid, "acct");
        state.registry.set_busy(sid, true);

        let resets_at = chrono::Utc::now().timestamp() + 3600;
        let lines = format!(
            "{}\n{}\n",
            serde_json::json!({"type": "rate_limit_event", "rate_limit_info": {
                "status": "rejected", "rateLimitType": "seven_day", "resetsAt": resets_at}}),
            r#"{"type":"result","subtype":"success","is_error":true,"result":"You've hit your limit","timestamp":1,"usage":{"input_tokens":0,"output_tokens":0}}"#,
        );
        let line_file = dir.path().join("rejected-turn.jsonl");
        std::fs::write(&line_file, lines).unwrap();
        let mut child = tokio::process::Command::new("cmd")
            .args(["/C", "type"])
            .arg(&line_file)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn probe child");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let pid = child.id().expect("pid");
        let session = Session::new(sid.into(), std::env::temp_dir(), "m".into(), "high".into(), pid, stdin, None, None, "acct".into());
        session.expected_exit.store(true, std::sync::atomic::Ordering::SeqCst);

        let pump = tokio::spawn(run_stdout_pump(child, stdout, session, state.sessions.clone(), state.clone(), false));
        let _ = tokio::time::timeout(std::time::Duration::from_secs(20), pump).await;

        let inst = state.registry.get(sid).unwrap();
        std::env::remove_var("CC_DATA_DIR");
        assert_eq!(
            inst.rate_limited_resets_at,
            Some(resets_at),
            "the rejected turn's own result line lifted the account's block"
        );
        assert!(inst.frozen && inst.auto_frozen, "the rejection auto-freezes the chat");
    }

    /// A turn whose prompt starts with `/close --now` used to mark the row Closing
    /// the moment its first live line arrived. Nothing reads the prompt now: only
    /// the `close_session` tool arms a close, and a held close sets Closing itself.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_close_now_prompt_does_not_mark_the_row_closing() {
        use crate::daemon::session::{new_session_map, Session};
        use crate::daemon::settings_cache::SettingsCache;
        use crate::types::Settings;

        // `chat_state` lives under the data dir: the tempdir keeps this test off
        // the real one, and the lock keeps another test's `CC_DATA_DIR` out.
        let _guard = crate::util::env_lock();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("CC_DATA_DIR", dir.path());
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session("pump-close-now", std::path::Path::new("/tmp/x"), &settings, "2026-11-12T00:00:00Z");
        state.registry.set_busy("pump-close-now", true);

        let line_file = std::env::temp_dir().join(format!("pump-close-now-{}.jsonl", std::process::id()));
        std::fs::write(&line_file, "{\"type\":\"stream_event\",\"event\":{\"type\":\"message_start\",\"message\":{}}}\n").unwrap();
        let mut child = tokio::process::Command::new("cmd")
            .args(["/C", "type"])
            .arg(&line_file)
            .args(["&", "ping", "-n", "30", "127.0.0.1"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn probe child");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let pid = child.id().expect("pid");
        let session = Session::new("pump-close-now".into(), std::env::temp_dir(), "m".into(), "high".into(), pid, stdin, None, None, "acct".into());
        *session.last_prompt.lock().unwrap() = "/close --now".to_string();

        let pump = tokio::spawn(run_stdout_pump(child, stdout, session, state.sessions.clone(), state.clone(), false));
        let mut live = false;
        for _ in 0..100 {
            if crate::sessions::chat_state::get("pump-close-now").is_some_and(|c| c.busy) {
                live = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let closing = state.registry.get("pump-close-now").unwrap().closing;
        crate::util::kill::kill_tree(pid);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), pump).await;
        let _ = std::fs::remove_file(&line_file);
        std::env::remove_var("CC_DATA_DIR");
        assert!(live, "the probe's first live line must start the turn");
        assert!(!closing, "a /close --now prompt must not mark the row Closing");
    }

    /// Stop on a resumed child, before its first `stream_event`: claude replays one
    /// history `result`, then acknowledges the interrupt, then ends the live turn with
    /// its own `result`. Pins the wiring: the pump reads the ack off stdout and settles
    /// the flag `cancel_turn` set, so the result after the ack clears busy (without the
    /// settle, a resumed child's eventless result reads as a replay and busy stays
    /// latched). The child outlives its lines so the pump's own exit handling cannot be
    /// what clears busy.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_resumed_childs_result_after_the_interrupt_ack_ends_the_turn() {
        use crate::daemon::session::{new_session_map, Session};
        use crate::daemon::settings_cache::SettingsCache;
        use crate::types::Settings;

        let _guard = crate::util::env_lock();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("CC_DATA_DIR", dir.path());
        let sid = "pump-interrupt-ack";
        let state = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let settings = std::sync::Mutex::new(Settings::default());
        state.registry.record_interactive_session(sid, std::path::Path::new("/tmp/x"), &settings, "2026-11-18T00:00:00Z");
        state.registry.set_busy(sid, true);

        let result = r#"{"type":"result","subtype":"success","is_error":false,"result":"x","timestamp":1,"usage":{"input_tokens":0,"output_tokens":0}}"#;
        let ack = r#"{"type":"control_response","response":{"subtype":"success","request_id":"interrupt-t1","response":{"still_queued":[]}}}"#;
        let line_file = dir.path().join("interrupt-ack.jsonl");
        std::fs::write(&line_file, format!("{result}\n{ack}\n{result}\n")).unwrap();
        let mut child = tokio::process::Command::new("cmd")
            .args(["/C", "type"])
            .arg(&line_file)
            .args(["&", "ping", "-n", "30", "127.0.0.1"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn probe child");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let pid = child.id().expect("pid");
        let session = Session::new(sid.into(), std::env::temp_dir(), "m".into(), "high".into(), pid, stdin, None, None, "acct".into());
        session.note_interrupt_sent("interrupt-t1");

        let pump = tokio::spawn(run_stdout_pump(child, stdout, session, state.sessions.clone(), state.clone(), true));
        let mut cleared = false;
        for _ in 0..100 {
            if !state.registry.get(sid).unwrap().busy {
                cleared = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        crate::util::kill::kill_tree(pid);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), pump).await;
        std::env::remove_var("CC_DATA_DIR");
        assert!(cleared, "the result after the interrupt's ack must end the turn");
    }
}
