use super::registry::Registry;
use crate::types::{Instance, PlanStepSnapshot};

/// How often a sub's changing "last action" is worth a registry publish.
pub const ACTION_PUBLISH_EVERY: chrono::Duration = chrono::Duration::seconds(10);

impl Registry {
    /// Set the self-reported turn status. `None` clears it (e.g. when a new
    /// turn starts). No-op if session is unknown.
    pub fn set_awaiting(&self, session_id: &str, awaiting: Option<String>) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.awaiting = awaiting;
        }
    }

    /// Set `awaiting` only if `turn_gen` still matches `gen`. Mirrors
    /// `set_busy_false_if_gen`: a stale interrupted turn's late result line
    /// must not stamp its status onto a newer turn. Returns true if applied.
    pub fn set_awaiting_if_gen(&self, session_id: &str, awaiting: Option<String>, gen: u64) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            if i.turn_gen == gen {
                i.awaiting = awaiting;
                return true;
            }
        }
        false
    }

    /// Whether `turn_sound` should fire for a completed live turn, deduping
    /// repeated `question` in a row (todo 564): `done` always fires,
    /// `question` fires only if it differs from the last-notified state,
    /// anything else resets that state without firing. A hidden sub never
    /// plays a `done` voiceline: it finishes through its own card, and one
    /// sound per sub turn is the noise that over-spawning would multiply. Its
    /// `question` still fires, since that is how a question reaches Joe when the
    /// app is not in front of him.
    pub fn should_notify_turn_sound(&self, session_id: &str, awaiting: Option<&str>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let should_fire = match awaiting {
            Some("done") => i.subchat_of.is_none(),
            Some("question") => i.last_notified_awaiting.as_deref() != Some("question"),
            _ => false,
        };
        i.last_notified_awaiting = awaiting.map(str::to_string);
        should_fire
    }

    /// Clear `awaiting` only if it currently reads `"question"`. Used by the
    /// prompt-answer/expiry paths, which must not stomp a status some newer
    /// turn already wrote. Returns true if a clear actually happened.
    pub fn clear_awaiting_if_question(&self, session_id: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            if i.awaiting.as_deref() == Some("question") {
                i.awaiting = None;
                return true;
            }
        }
        false
    }

    /// Flip the daemon-authoritative "a close is waiting on running subs" flag. Returns
    /// true if the value actually changed (callers publish `instances_changed`
    /// only on real transitions). No-op false for unknown sessions.
    pub fn set_closing(&self, session_id: &str, closing: bool) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            if i.closing != closing {
                i.closing = closing;
                return true;
            }
        }
        false
    }

    /// Flip the frozen flag (Chat menu's Freeze/Unfreeze toggle). Returns true
    /// if the value actually changed, mirroring `set_closing`. No-op false for
    /// unknown sessions.
    pub fn set_frozen(&self, session_id: &str, frozen: bool) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            if i.frozen != frozen {
                i.frozen = frozen;
                return true;
            }
        }
        false
    }

    /// Flip `auto_frozen` - set alongside `set_frozen(true)` by
    /// `handle_rate_limit_rejection`, cleared alongside `set_frozen(false)` by
    /// both `unfreeze_session` and the rate-limit resume's own auto-unfreeze
    /// (`schedule_fire::fire_message`). No-op if session is unknown.
    pub fn set_auto_frozen(&self, session_id: &str, auto_frozen: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.auto_frozen = auto_frozen;
        }
    }

    /// Flip the idle-freeze marker (`Instance::idle_frozen`). `idle_freeze.rs` owns
    /// every write: it sets it with the freeze and clears it wherever the freeze clears.
    /// No-op if session is unknown.
    pub fn set_idle_frozen(&self, session_id: &str, idle_frozen: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.idle_frozen = idle_frozen.then_some(true);
        }
    }

    /// Record whether the session had a turn/prompt in flight at freeze time
    /// - set at freeze, consumed once at unfreeze via `take_frozen_needs_continue`.
    /// No-op if session is unknown.
    pub fn set_frozen_needs_continue(&self, session_id: &str, needs: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.frozen_needs_continue = needs;
        }
    }

    /// Read and clear `frozen_needs_continue` in one step, so a stale flag can
    /// never fire the auto-continue twice - same one-shot pattern as
    /// `take_close_requested`. Returns the pre-clear value; false for unknown
    /// sessions.
    pub fn take_frozen_needs_continue(&self, session_id: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let needs = i.frozen_needs_continue;
        i.frozen_needs_continue = false;
        needs
    }

    /// Set the autopilot-active flag. `true` = /autopilot running; `false` = finished.
    /// No-op if session is unknown.
    pub fn set_autopilot(&self, session_id: &str, active: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.autopilot = active;
        }
    }

    /// Set the Jarvis-singleton flag (todo 272). No-op if session is unknown.
    pub fn set_jarvis(&self, session_id: &str, jarvis: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.jarvis = jarvis;
        }
    }

    /// Set which Jarvis session (if any) spawned this session as a worker.
    /// `None` clears it. No-op if session is unknown.
    pub fn set_worker_of(&self, session_id: &str, worker_of: Option<String>) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.worker_of = worker_of;
        }
    }

    /// Mark this session as a hidden sub of the main chat `parent`. `None`
    /// clears it ("Move to sidebar"). Kept apart from `set_worker_of` so Jarvis's
    /// wake routing never sees a sub. No-op if session is unknown.
    pub fn set_subchat_of(&self, session_id: &str, parent: Option<String>) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.subchat_of = parent;
            // A pin is a sub's sidebar shortcut: a chat that leaves the role must
            // not come back pinned if it is moved under a main chat again.
            if i.subchat_of.is_none() {
                i.pinned_to_sidebar = false;
                i.subchat_moving = false;
            }
        }
    }

    /// Lists a chat under the main chat `parent` while its turn still runs; see
    /// `Instance::subchat_moving`. Both fields under one lock, so no reader sees a
    /// parent without the mark and applies sub rules to that turn.
    pub fn begin_subchat_move(&self, session_id: &str, parent: &str) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.subchat_of = Some(parent.to_string());
            i.subchat_moving = true;
        }
    }

    /// Ends a pending move. True for the one caller that did, so the move is
    /// completed once however many paths notice the turn is over.
    pub fn take_subchat_moving(&self, session_id: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        guard.get_mut(session_id).is_some_and(|i| std::mem::take(&mut i.subchat_moving))
    }

    /// See `Instance::turning_main`. No-op if session is unknown.
    pub fn set_turning_main(&self, session_id: &str, value: Option<crate::types::TurningMain>) {
        if let Some(i) = self.inner.lock().unwrap().get_mut(session_id) {
            i.turning_main = value;
        }
    }

    /// Flag a sub as finished (idle and hidden, still continuable). No-op if
    /// session is unknown.
    pub fn set_subchat_finished(&self, session_id: &str, finished: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.subchat_finished = finished;
            if finished {
                i.progress.stopped_unfinished = None;
            }
        }
    }

    /// Pins or unpins a sub's sidebar shortcut. Returns whether anything changed.
    pub fn set_pinned_to_sidebar(&self, session_id: &str, pinned: bool) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let changed = i.pinned_to_sidebar != pinned;
        i.pinned_to_sidebar = pinned;
        changed
    }

    /// Puts a main chat away (`Some(time)`) or reopens it (`None`). Returns whether
    /// anything changed, so the caller publishes only on a real transition.
    pub fn set_hidden_at(&self, session_id: &str, hidden_at: Option<String>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let changed = i.hidden_at != hidden_at;
        i.hidden_at = hidden_at;
        changed
    }

    /// Marks a sub the daemon holds without a child, with the words its row shows
    /// ("waiting for header"); `None` clears it. Returns whether anything changed.
    pub fn set_waiting_for(&self, session_id: &str, waiting_for: Option<String>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        if i.progress.waiting_for == waiting_for {
            return false;
        }
        if waiting_for.is_none() {
            // A place in line means nothing once the sub no longer waits.
            i.progress.queue_place = None;
            i.progress.queue_behind = None;
            i.progress.waits_on = None;
        }
        i.progress.waiting_for = waiting_for;
        true
    }

    /// Stamps the subs a queued sub waits for; an empty list takes them off.
    /// Returns whether anything changed.
    pub fn set_waits_on(&self, session_id: &str, ids: Vec<String>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let ids = (!ids.is_empty()).then_some(ids);
        if i.progress.waits_on == ids {
            return false;
        }
        i.progress.waits_on = ids;
        true
    }

    /// Marks what a running sub said it waits for, as (words, sibling id); `None`
    /// takes it off. Returns whether anything changed.
    pub fn set_declared_wait(&self, session_id: &str, wait: Option<(String, Option<String>)>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let (words, on) = match wait {
            Some((w, on)) => (Some(w), on),
            None => (None, None),
        };
        if i.progress.declared_wait == words && i.progress.declared_wait_on == on {
            return false;
        }
        i.progress.declared_wait = words;
        i.progress.declared_wait_on = on;
        true
    }

    /// Stamps a waiting sub's place in the writer queue (1 = next) and the sub
    /// holding the slot it waits behind. `None` takes both off (a hold that waits on
    /// an `after` target has no place). Returns whether anything changed.
    pub fn set_queue_place(&self, session_id: &str, place: Option<(u32, String)>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        let (place, behind) = match place {
            Some((p, b)) => (Some(p), Some(b)),
            None => (None, None),
        };
        if i.progress.queue_place == place && i.progress.queue_behind == behind {
            return false;
        }
        i.progress.queue_place = place;
        i.progress.queue_behind = behind;
        true
    }

    /// Records a sub's latest tool call in words. Returns whether the row is worth
    /// publishing now: the first action, or one at least [`ACTION_PUBLISH_EVERY`]
    /// after the last published one. Between those the row is current in the
    /// registry and rides the next publish, because a tool call lands every second or
    /// two and the hover card only needs seconds. Only a sub keeps one; any other
    /// chat is a no-op false.
    pub fn note_action(&self, session_id: &str, action: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        if i.subchat_of.is_none() {
            return false;
        }
        i.progress.last_action = Some(action.to_string());
        i.progress.last_action_at = Some(now.to_rfc3339());
        drop(guard);
        // The throttle's clock is the last PUBLISHED call, not the last call: under a
        // steady tool stream the latter would never let a publish through.
        let mut published = self.action_published.lock().unwrap();
        let publish = published.get(session_id).is_none_or(|t| now.signed_duration_since(*t) >= ACTION_PUBLISH_EVERY);
        if publish {
            published.insert(session_id.to_string(), now);
        }
        publish
    }

    /// Mirrors gaming mode's park onto the row. Returns whether it changed.
    pub fn set_parked(&self, session_id: &str, parked: bool) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        if i.progress.is_parked() == parked {
            return false;
        }
        i.progress.parked = parked.then_some(true);
        true
    }

    /// Record that this session took over from `predecessor` (the `respawn`
    /// MCP tool). Write-once at spawn time; nothing ever clears it, so the
    /// link survives the predecessor being marked ended a moment later.
    pub fn set_successor_of(&self, session_id: &str, predecessor: &str) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.successor_of = Some(predecessor.to_string());
        }
    }

    /// Path C helper: flip the `busy` flag on a session entry. Sidebar uses
    /// this to render running vs idle. No-op if session is unknown.
    /// When `busy=true`, also bumps `turn_gen` (stale-clear guard), stamps
    /// `last_event_at` so the busy-watchdog sees a fresh turn, and hands the
    /// new generation to the pump via `pending_turn_gen`.
    pub fn set_busy(&self, session_id: &str, busy: bool) {
        let mut opened: Option<u64> = None;
        {
            let mut guard = self.inner.lock().unwrap();
            if let Some(i) = guard.get_mut(session_id) {
                if i.busy != busy {
                    note_busy_flip(i, busy);
                }
                i.busy = busy;
                if busy {
                    // Every set_busy(true) opens a turn (the gen bump below), also
                    // one queued onto a turn that never went idle, where no flip
                    // fires `note_busy_flip`. A plan belongs to the turn that wrote it.
                    i.progress.plan = None;
                    i.turn_gen = i.turn_gen.wrapping_add(1);
                    i.last_event_at = Some(chrono::Utc::now().to_rfc3339());
                    opened = Some(i.turn_gen);
                }
            }
        }
        if let Some(gen) = opened {
            self.pending_turn_gen.lock().unwrap().insert(session_id.to_string(), gen);
        }
    }

    /// Consume the generation of the turn this session most recently opened;
    /// `None` once taken, so only a turn's first stdout frame ever captures.
    /// The pump calls this instead of reading `turn_gen` off the clock, where
    /// a trailing line or the spawn banner read as a new turn (todo 525).
    pub fn take_pending_turn_gen(&self, session_id: &str) -> Option<u64> {
        self.pending_turn_gen.lock().unwrap().remove(session_id)
    }

    /// A real turn is running, whoever started it. Must NOT bump `turn_gen` -
    /// the pump captured that gen already and guards its turn-end clear with
    /// it. Returns true if anything changed. See `pump::turn_boundary`.
    pub fn mark_turn_live(&self, session_id: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        // A finished sub whose child is answering a new turn is running again,
        // however the turn was started (a continue, the generic `send_message`, a
        // schedule, a late card answer). Clearing it here, where the pump sees the
        // turn go live, covers every path at once and never fires for a send that
        // failed before the child spoke; otherwise the sub runs flagged finished
        // and the stuck sweep, the cap and the nudge all skip it.
        let was_finished = std::mem::take(&mut i.subchat_finished);
        let changed = !i.busy || i.awaiting.is_some() || was_finished;
        if !i.busy {
            note_busy_flip(i, true);
        }
        i.busy = true;
        i.awaiting = None;
        i.last_event_at = Some(chrono::Utc::now().to_rfc3339());
        changed
    }

    /// Stamp `last_event_at` to now - the busy-watchdog's only liveness
    /// signal. Called from every event-flow site, not just turn start.
    pub fn touch_activity(&self, session_id: &str) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.last_event_at = Some(chrono::Utc::now().to_rfc3339());
        }
    }

    /// Bumps `channel_epoch` for `session_id`. Called from
    /// `daemon::lifecycle::spawn_session`, the one chokepoint every
    /// spawn/respawn/restart path shares.
    pub fn bump_channel_epoch(&self, session_id: &str) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            i.channel_epoch = i.channel_epoch.wrapping_add(1);
        }
    }

    /// Read the current `turn_gen` for a session. Used by the pump to snapshot
    /// the generation at turn-start so it can guard the turn-end `set_busy(false)`
    /// call. Returns 0 for unknown sessions.
    pub fn current_turn_gen(&self, session_id: &str) -> u64 {
        self.inner
            .lock()
            .unwrap()
            .get(session_id)
            .map(|i| i.turn_gen)
            .unwrap_or(0)
    }

    /// Set `busy=false` only if `turn_gen` still matches `gen`. A mismatch means
    /// a newer turn has started since the pump captured the generation; the stale
    /// result line should not clear the new turn's `busy=true`.
    /// Returns true if busy was actually cleared.
    pub fn set_busy_false_if_gen(&self, session_id: &str, gen: u64) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            if i.turn_gen == gen {
                if i.busy {
                    note_busy_flip(i, false);
                }
                i.busy = false;
                return true;
            }
            // `gen == 0` means the pump never captured a generation, which today
            // only happens when a turn emitted no AssistantDelta: the row then
            // stays "In progress" forever. Logged separately from a genuine
            // newer-turn mismatch, which is the guard working as intended.
            if i.busy {
                log::warn!(
                    "registry: busy NOT cleared for {session_id}: pump gen {gen} != registry gen {} ({})",
                    i.turn_gen,
                    if gen == 0 { "uncaptured, turn emitted no text delta" } else { "newer turn started" }
                );
            }
        }
        false
    }

    /// Set both model and effort on a session entry. Returns true if the
    /// entry was found.
    pub fn set_model_effort(&self, session_id: &str, model: &str, effort: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        i.model = model.to_string();
        i.effort = effort.to_string();
        true
    }

    /// Set only the effort on a session entry. Returns true if the entry
    /// was found.
    pub fn set_effort(&self, session_id: &str, effort: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        i.effort = effort.to_string();
        true
    }

    /// Set only the model on a session entry. Returns true if the entry
    /// was found.
    pub fn set_model(&self, session_id: &str, model: &str) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        i.model = model.to_string();
        true
    }

    /// Cross-surface draft sync's cheap half: how many messages are queued
    /// for this session. Rides `instances_changed` like the flags above;
    /// full content lives in `DaemonState::draft_store`. Returns true only
    /// if the value actually changed (unknown session: false).
    pub fn set_held_count(&self, session_id: &str, count: u32) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if let Some(i) = guard.get_mut(session_id) {
            if i.held_count != count {
                i.held_count = count;
                return true;
            }
        }
        false
    }

    /// Store the plan a chat just wrote with `write_plan` so the sidebar ring
    /// and hover card can read it off `Instance.progress`. Returns true only
    /// if the stored plan actually changed (the caller publishes
    /// `instances_changed` on true; a re-sent identical plan stays quiet).
    pub fn set_plan(&self, session_id: &str, plan: Option<Vec<PlanStepSnapshot>>) -> bool {
        let mut guard = self.inner.lock().unwrap();
        let Some(i) = guard.get_mut(session_id) else { return false };
        if i.progress.plan == plan {
            return false;
        }
        i.progress.plan = plan;
        true
    }
}

/// A busy/idle flip restarts the row's timer, and opening a turn drops the
/// previous turn's plan: a plan belongs to the turn that wrote it, so a chat
/// that does not call `write_plan` again must not keep showing the last one.
fn note_busy_flip(i: &mut Instance, now_busy: bool) {
    i.progress.state_since = Some(chrono::Utc::now().to_rfc3339());
    if now_busy {
        i.progress.plan = None;
        i.progress.stopped_unfinished = None;
        // A wait on something outside the app ends with the turn that thing opens;
        // a wait on a sibling lasts until `subchats::waits` ends it.
        if i.progress.declared_wait_on.is_none() {
            i.progress.declared_wait = None;
        }
    } else {
        // A queued sub's turn "ends" without having run, and a finished or ended one
        // stopped on purpose; neither is a sub that stopped short.
        i.progress.stopped_unfinished = (crate::daemon::subchats::is_sub(i)
            && !i.subchat_finished
            && i.progress.waiting_for.is_none()
            && i.progress.declared_wait.is_none()
            && i.ended_at.is_none())
        .then_some(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Settings;
    use std::path::Path;
    use std::sync::Mutex;

    fn fresh_settings() -> Mutex<Settings> {
        Mutex::new(Settings::default())
    }

    #[test]
    fn leaving_the_sub_role_drops_the_sidebar_pin_and_a_new_parent_keeps_it() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-11-11T00:00:00Z");
        registry.set_subchat_of("s", Some("main-a".into()));
        assert!(registry.set_pinned_to_sidebar("s", true));
        // A respawn moves the family under the successor: the shortcut stays.
        registry.set_subchat_of("s", Some("main-b".into()));
        assert!(registry.get("s").unwrap().pinned_to_sidebar);
        registry.set_subchat_of("s", None);
        assert!(!registry.get("s").unwrap().pinned_to_sidebar);
        registry.set_subchat_of("s", Some("main-a".into()));
        assert!(!registry.get("s").unwrap().pinned_to_sidebar, "moved back under a main chat, it is not pinned again");
    }

    #[test]
    fn set_awaiting_updates_and_clears() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &settings, "2026-01-01T00:00:00Z");
        assert!(registry.get("s1").unwrap().awaiting.is_none());
        registry.set_awaiting("s1", Some("question".into()));
        assert_eq!(registry.get("s1").unwrap().awaiting.as_deref(), Some("question"));
        registry.set_awaiting("s1", None);
        assert!(registry.get("s1").unwrap().awaiting.is_none());
    }

    #[test]
    fn set_busy_toggles_flag() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session(
            "sess-abc",
            Path::new("/tmp/x"),
            &settings,
            "2026-05-08T04:30:00Z",
        );
        registry.set_busy("sess-abc", true);
        assert_eq!(registry.get("sess-abc").unwrap().busy, true);
        registry.set_busy("sess-abc", false);
        assert_eq!(registry.get("sess-abc").unwrap().busy, false);
    }

    #[test]
    fn set_busy_unknown_session_is_noop() {
        let registry = Registry::new();
        registry.set_busy("missing", true);
        assert!(registry.get("missing").is_none());
    }

    /// Pins the latch documented in todo 475: `pump_turn_gen` starts at 0 and is
    /// only assigned from the AssistantDelta arm, so a turn emitting no text
    /// clears with gen 0, never matches, and the row stays "In progress".
    #[test]
    fn set_busy_false_with_uncaptured_gen_zero_never_clears() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-06-23T00:00:00Z");
        registry.set_busy("s", true);
        assert_eq!(registry.get("s").unwrap().turn_gen, 1);
        assert!(!registry.set_busy_false_if_gen("s", 0));
        assert!(registry.get("s").unwrap().busy, "busy latches on when the pump never captured a gen");
        // The captured-gen path still clears, so the guard itself is sound.
        assert!(registry.set_busy_false_if_gen("s", 1));
        assert!(!registry.get("s").unwrap().busy);
    }

    #[test]
    fn pending_turn_gen_is_handed_over_exactly_once() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-26T00:00:00Z");
        assert!(registry.take_pending_turn_gen("s").is_none(), "no turn opened yet");

        registry.set_busy("s", true);
        assert_eq!(registry.take_pending_turn_gen("s"), Some(1));
        assert!(registry.take_pending_turn_gen("s").is_none(), "a second take must find it consumed");

        registry.set_busy("s", false);
        assert!(registry.take_pending_turn_gen("s").is_none(), "clearing busy opens no turn");
        registry.set_busy("s", true);
        assert_eq!(registry.take_pending_turn_gen("s"), Some(2));
    }

    #[test]
    fn mark_turn_live_hands_over_nothing() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-26T00:00:00Z");
        registry.mark_turn_live("s");
        assert!(
            registry.take_pending_turn_gen("s").is_none(),
            "no gen bump means no new generation to hand over"
        );
    }

    #[test]
    fn set_busy_true_bumps_turn_gen() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-06-23T00:00:00Z");
        assert_eq!(registry.get("s").unwrap().turn_gen, 0);
        registry.set_busy("s", true);
        assert_eq!(registry.get("s").unwrap().turn_gen, 1);
        // false must NOT bump gen
        registry.set_busy("s", false);
        assert_eq!(registry.get("s").unwrap().turn_gen, 1);
        registry.set_busy("s", true);
        assert_eq!(registry.get("s").unwrap().turn_gen, 2);
    }

    #[test]
    fn set_busy_false_if_gen_clears_on_match() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-06-23T00:00:00Z");
        registry.set_busy("s", true); // gen -> 1
        let gen = registry.current_turn_gen("s");
        assert_eq!(gen, 1);
        let cleared = registry.set_busy_false_if_gen("s", gen);
        assert!(cleared);
        assert_eq!(registry.get("s").unwrap().busy, false);
    }

    #[test]
    fn set_busy_false_if_gen_noop_on_stale_gen() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-06-23T00:00:00Z");
        registry.set_busy("s", true); // gen -> 1 (pump captures this)
        let pump_gen = registry.current_turn_gen("s");
        // New message arrives before pump's TurnUsage: gen -> 2
        registry.set_busy("s", true);
        // Pump tries to clear with stale gen=1 — must be a no-op
        let cleared = registry.set_busy_false_if_gen("s", pump_gen);
        assert!(!cleared);
        assert_eq!(registry.get("s").unwrap().busy, true, "new turn's busy must survive");
        assert_eq!(registry.get("s").unwrap().turn_gen, 2);
    }

    /// todo 525 root cause 1: pins the fix - the bump must happen before
    /// anything (the pump) can observe `turn_gen`, or the clear never matches.
    #[test]
    fn send_message_ordering_bump_before_write_lets_own_result_clear() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-13T00:00:00Z");

        // OLD (buggy) order: observed before the handler's bump.
        let observed_gen_old_order = registry.current_turn_gen("s"); // 0, stale
        registry.set_busy("s", true); // handler bumps AFTER - too late
        assert!(
            !registry.set_busy_false_if_gen("s", observed_gen_old_order),
            "the bug: a pre-bump observation can never match the post-bump gen"
        );
        assert!(registry.get("s").unwrap().busy, "busy latches on under the old ordering");

        // Fixed order: bump happens first.
        registry.set_busy("s", false);
        registry.set_busy("s", true); // handler bumps BEFORE the write
        let observed_gen_new_order = registry.current_turn_gen("s");
        assert!(
            registry.set_busy_false_if_gen("s", observed_gen_new_order),
            "the fix: a post-bump observation always matches"
        );
        assert!(!registry.get("s").unwrap().busy);
    }

    #[test]
    fn set_awaiting_if_gen_applies_on_match() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-07-11T00:00:00Z");
        registry.set_busy("s", true); // gen -> 1
        let gen = registry.current_turn_gen("s");
        assert!(registry.set_awaiting_if_gen("s", Some("done".into()), gen));
        assert_eq!(registry.get("s").unwrap().awaiting.as_deref(), Some("done"));
    }

    /// The exact "Input needed while busy" race: turn 1 is cancelled, a new
    /// turn starts (awaiting cleared, busy=true, gen bumped), then turn 1's
    /// late result line tries to write awaiting="question". The stale write
    /// must be rejected so the new turn keeps rendering In Progress.
    #[test]
    fn set_awaiting_if_gen_rejects_stale_interrupted_turn() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-07-11T00:00:00Z");
        registry.set_busy("s", true); // turn 1, gen -> 1
        let stale_gen = registry.current_turn_gen("s");
        // Cancel + new send: awaiting cleared, busy re-set (gen -> 2).
        registry.set_busy("s", false);
        registry.set_awaiting("s", None);
        registry.set_busy("s", true);
        // Turn 1's late result arrives with its captured gen.
        let applied = registry.set_awaiting_if_gen("s", Some("question".into()), stale_gen);
        assert!(!applied, "stale turn must not stamp awaiting onto the new turn");
        let i = registry.get("s").unwrap();
        assert!(i.awaiting.is_none(), "new turn's cleared awaiting must survive");
        assert!(i.busy);
    }

    #[test]
    fn mark_turn_live_sets_busy_clears_awaiting_and_keeps_the_gen() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-18T00:00:00Z");
        registry.set_awaiting("s", Some("question".into()));
        let gen_before = registry.current_turn_gen("s");

        assert!(registry.mark_turn_live("s"));
        let i = registry.get("s").unwrap();
        assert!(i.busy);
        assert!(i.awaiting.is_none(), "the previous turn's status must not survive a new turn");
        assert_eq!(i.turn_gen, gen_before, "bumping here would invalidate the pump's captured gen");
        assert!(i.last_event_at.is_some(), "the watchdog needs a fresh liveness stamp");
    }

    #[test]
    fn mark_turn_live_reports_no_change_when_already_busy_and_clear() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-18T00:00:00Z");
        registry.set_busy("s", true);
        registry.set_awaiting("s", None);
        assert!(!registry.mark_turn_live("s"), "no state change means no instances_changed publish");
    }

    #[test]
    fn mark_turn_live_unknown_session_is_noop() {
        let registry = Registry::new();
        assert!(!registry.mark_turn_live("ghost"));
        assert!(registry.get("ghost").is_none());
    }

    /// The generic `send_message` RPC (a Skip line, a late card answer), a
    /// schedule fire and a wake all open a turn without `continue_sub`, which is
    /// the only caller that cleared the flag. The pump's `mark_turn_live` is where
    /// every one of them lands.
    #[test]
    fn a_finished_sub_whose_child_answers_a_generic_send_is_running_again() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("sub", Path::new("/tmp/x"), &settings, "2026-11-05T00:00:00Z");
        registry.set_subchat_of("sub", Some("main".into()));
        registry.set_subchat_finished("sub", true);
        // What core.rs's `send_message` does before the write: awaiting cleared, busy set.
        registry.set_awaiting("sub", None);
        registry.set_busy("sub", true);
        assert!(registry.get("sub").unwrap().subchat_finished, "nothing has answered yet, so the send could still fail");
        // The respawned child's first live stream event.
        assert!(registry.mark_turn_live("sub"), "a flag change is a change to publish");
        let row = registry.get("sub").unwrap();
        assert!(!row.subchat_finished, "running again, so the stuck sweep, the cap and the nudge all see it");
        assert!(row.busy);
    }

    #[test]
    fn a_send_that_fails_before_the_child_speaks_leaves_a_finished_sub_finished() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("sub", Path::new("/tmp/x"), &settings, "2026-11-05T00:00:00Z");
        registry.set_subchat_of("sub", Some("main".into()));
        registry.set_subchat_finished("sub", true);
        registry.set_busy("sub", true);
        registry.set_busy("sub", false); // the RPC's failure path
        assert!(registry.get("sub").unwrap().subchat_finished);
    }

    fn sub_row(registry: &Registry, id: &str) {
        registry.upsert_interactive(id, Path::new("/tmp/x"), "proj", "2026-11-12T00:00:00Z");
        registry.set_subchat_of(id, Some("main".into()));
    }

    #[test]
    fn a_sub_whose_turn_ended_without_finishing_is_stopped_until_it_runs_finishes_or_ends() {
        let registry = Registry::new();
        sub_row(&registry, "sub");
        assert!(!registry.get("sub").unwrap().progress.is_stopped(), "it has not run a turn yet");

        registry.set_busy("sub", true);
        assert!(!registry.get("sub").unwrap().progress.is_stopped(), "working");
        registry.set_busy("sub", false);
        assert!(registry.get("sub").unwrap().progress.is_stopped(), "the turn ended and it never finished");

        registry.set_busy("sub", true);
        assert!(!registry.get("sub").unwrap().progress.is_stopped(), "running again");
        registry.set_busy("sub", false);
        registry.set_subchat_finished("sub", true);
        assert!(!registry.get("sub").unwrap().progress.is_stopped(), "finishing after the turn ended clears it");

        sub_row(&registry, "sub2");
        registry.set_busy("sub2", true);
        registry.set_subchat_finished("sub2", true);
        registry.set_busy("sub2", false);
        assert!(!registry.get("sub2").unwrap().progress.is_stopped(), "finishing before the turn ended never sets it");

        sub_row(&registry, "sub3");
        registry.set_busy("sub3", true);
        registry.set_busy("sub3", false);
        registry.mark_ended("sub3", crate::types::EndReason::Manual, "2026-11-12T01:00:00Z");
        assert!(!registry.get("sub3").unwrap().progress.is_stopped(), "an ended sub is not stopped short");
    }

    #[test]
    fn a_plain_chat_and_a_queued_sub_never_read_as_stopped() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("plain", Path::new("/tmp/x"), &settings, "2026-11-12T00:00:00Z");
        registry.set_busy("plain", true);
        registry.set_busy("plain", false);
        assert!(!registry.get("plain").unwrap().progress.is_stopped(), "only a sub can stop short of finishing");

        sub_row(&registry, "queued");
        registry.set_waiting_for("queued", Some("waiting for header".into()));
        registry.set_busy("queued", true);
        registry.set_busy("queued", false);
        assert!(!registry.get("queued").unwrap().progress.is_stopped(), "waiting in line is not stopping");
    }

    #[test]
    fn a_place_in_line_lives_exactly_as_long_as_the_wait() {
        let registry = Registry::new();
        sub_row(&registry, "q");
        registry.set_waiting_for("q", Some("waiting for the writer before it".into()));
        assert!(registry.set_queue_place("q", Some((2, "Header".into()))));
        assert!(!registry.set_queue_place("q", Some((2, "Header".into()))), "same place, nothing to publish");
        let p = registry.get("q").unwrap().progress;
        assert_eq!((p.queue_place, p.queue_behind.as_deref()), (Some(2), Some("Header")));

        assert!(registry.set_queue_place("q", Some((1, "Header".into()))), "moving up is a change");
        registry.set_waiting_for("q", None);
        let p = registry.get("q").unwrap().progress;
        assert_eq!((p.queue_place, p.queue_behind), (None, None), "no longer waiting, so no place");

        registry.set_waiting_for("q", Some("waiting for header".into()));
        registry.set_queue_place("q", Some((1, "x".into())));
        registry.mark_ended("q", crate::types::EndReason::Manual, "2026-11-12T01:00:00Z");
        assert_eq!(registry.get("q").unwrap().progress.queue_place, None, "an ended sub holds no place");
    }

    #[test]
    fn a_subs_last_action_is_kept_after_the_turn_and_published_at_most_every_ten_seconds() {
        let registry = Registry::new();
        sub_row(&registry, "sub");
        let t0 = chrono::DateTime::parse_from_rfc3339("2026-11-12T10:00:00Z").unwrap().with_timezone(&chrono::Utc);
        let at = |s: i64| t0 + chrono::Duration::seconds(s);

        assert!(registry.note_action("sub", "Reading a.rs", at(0)), "the first action publishes");
        assert!(!registry.note_action("sub", "Editing b.rs", at(3)), "inside the window: stored, not published");
        let p = registry.get("sub").unwrap().progress;
        assert_eq!(p.last_action.as_deref(), Some("Editing b.rs"), "the row is current even when not published");
        assert_eq!(p.last_action_at.as_deref(), Some(at(3).to_rfc3339().as_str()), "with the time of the call itself");
        assert!(!registry.note_action("sub", "Editing c.rs", at(9)));
        assert!(registry.note_action("sub", "Editing d.rs", at(10)), "ten seconds after the last PUBLISHED one");

        registry.set_busy("sub", true);
        registry.set_busy("sub", false);
        assert_eq!(registry.get("sub").unwrap().progress.last_action.as_deref(), Some("Editing d.rs"), "a stopped sub still shows where it stopped");
    }

    #[test]
    fn only_a_sub_keeps_a_last_action() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("plain", Path::new("/tmp/x"), &settings, "2026-11-12T00:00:00Z");
        assert!(!registry.note_action("plain", "Editing x", chrono::Utc::now()));
        assert!(registry.get("plain").unwrap().progress.last_action.is_none());
        assert!(!registry.note_action("ghost", "Editing x", chrono::Utc::now()));
    }

    #[test]
    fn the_park_flag_follows_gaming_mode_and_reports_real_changes_only() {
        let registry = Registry::new();
        sub_row(&registry, "sub");
        assert!(registry.set_parked("sub", true));
        assert!(!registry.set_parked("sub", true));
        assert!(registry.get("sub").unwrap().progress.is_parked());
        assert!(registry.set_parked("sub", false));
        assert!(!registry.set_parked("ghost", true));
    }

    #[test]
    fn should_notify_turn_sound_suppresses_repeated_question() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-09T00:00:00Z");
        assert!(registry.should_notify_turn_sound("s", Some("question")), "first question must fire");
        assert!(!registry.should_notify_turn_sound("s", Some("question")), "repeat question must not fire");
        assert!(!registry.should_notify_turn_sound("s", Some("question")), "third in a row still suppressed");
    }

    #[test]
    fn should_notify_turn_sound_done_always_fires() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-09T00:00:00Z");
        assert!(registry.should_notify_turn_sound("s", Some("done")));
        assert!(registry.should_notify_turn_sound("s", Some("done")), "done fires every time, no dedup");
    }

    #[test]
    fn a_hidden_sub_plays_no_done_sound_but_still_announces_a_question() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-11-05T00:00:00Z");
        registry.set_subchat_of("s", Some("main".into()));
        assert!(!registry.should_notify_turn_sound("s", Some("done")));
        assert!(registry.should_notify_turn_sound("s", Some("question")));
    }

    #[test]
    fn should_notify_turn_sound_refires_after_intervening_state() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-09T00:00:00Z");
        assert!(registry.should_notify_turn_sound("s", Some("question")));
        // A background task resumed it and it went "working" in between -
        // not itself a firing state, but must reset the dedup key.
        assert!(!registry.should_notify_turn_sound("s", Some("working")));
        assert!(registry.should_notify_turn_sound("s", Some("question")), "re-asking after an intervening state must notify again");
    }

    #[test]
    fn should_notify_turn_sound_unknown_session_is_noop() {
        let registry = Registry::new();
        assert!(!registry.should_notify_turn_sound("ghost", Some("question")));
    }

    #[test]
    fn set_awaiting_if_gen_unknown_session_is_noop() {
        let registry = Registry::new();
        assert!(!registry.set_awaiting_if_gen("ghost", Some("done".into()), 0));
    }

    #[test]
    fn current_turn_gen_returns_zero_for_unknown() {
        let registry = Registry::new();
        assert_eq!(registry.current_turn_gen("ghost"), 0);
    }

    #[test]
    fn set_frozen_toggles_and_reports_change() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-01T00:00:00Z");
        assert!(!registry.get("s").unwrap().frozen);
        assert!(registry.set_frozen("s", true), "flipping false->true must report a change");
        assert!(registry.get("s").unwrap().frozen);
        assert!(!registry.set_frozen("s", true), "already true - no change");
        assert!(registry.set_frozen("s", false), "flipping true->false must report a change");
        assert!(!registry.get("s").unwrap().frozen);
    }

    #[test]
    fn set_frozen_unknown_session_is_noop() {
        let registry = Registry::new();
        assert!(!registry.set_frozen("ghost", true));
    }

    #[test]
    fn set_auto_frozen_is_independent_of_frozen() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-11T00:00:00Z");
        assert!(!registry.get("s").unwrap().auto_frozen);
        registry.set_frozen("s", true);
        registry.set_auto_frozen("s", true);
        assert!(registry.get("s").unwrap().auto_frozen);
        // Clearing `frozen` alone (e.g. a manual unfreeze) must not implicitly
        // clear `auto_frozen` - callers own that pairing explicitly.
        registry.set_frozen("s", false);
        assert!(registry.get("s").unwrap().auto_frozen, "set_frozen must not touch auto_frozen");
        registry.set_auto_frozen("s", false);
        assert!(!registry.get("s").unwrap().auto_frozen);
    }

    #[test]
    fn frozen_needs_continue_is_consumed_once() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-01T00:00:00Z");
        registry.set_frozen_needs_continue("s", true);
        assert!(registry.take_frozen_needs_continue("s"), "first take must return the set value");
        assert!(!registry.take_frozen_needs_continue("s"), "a second take must find it already cleared");
    }

    #[test]
    fn set_held_count_toggles_and_reports_change() {
        let registry = Registry::new();
        let settings = fresh_settings();
        registry.record_interactive_session("s", Path::new("/tmp/x"), &settings, "2026-08-13T00:00:00Z");
        assert_eq!(registry.get("s").unwrap().held_count, 0);
        assert!(registry.set_held_count("s", 2), "0->2 must report a change");
        assert_eq!(registry.get("s").unwrap().held_count, 2);
        assert!(!registry.set_held_count("s", 2), "same value - no change");
        assert!(registry.set_held_count("s", 0), "2->0 must report a change");
    }

    #[test]
    fn set_held_count_unknown_session_is_noop() {
        let registry = Registry::new();
        assert!(!registry.set_held_count("ghost", 1));
    }

    // --- Sidebar progress ---------------------------------------------------

    fn plan(steps: &[(&str, &str)]) -> Option<Vec<PlanStepSnapshot>> {
        Some(steps.iter().map(|(t, s)| PlanStepSnapshot { text: (*t).into(), status: (*s).into() }).collect())
    }

    #[test]
    fn set_plan_reports_a_change_only_when_the_plan_differs() {
        let registry = Registry::new();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &fresh_settings(), "2026-01-01T00:00:00Z");

        assert!(registry.set_plan("s1", plan(&[("a", "active")])));
        assert!(!registry.set_plan("s1", plan(&[("a", "active")])), "an identical re-send must not republish");
        assert!(registry.set_plan("s1", plan(&[("a", "done")])));
        assert!(!registry.set_plan("nope", plan(&[("a", "done")])), "unknown session");
    }

    #[test]
    fn opening_a_turn_drops_the_last_turns_plan_and_stamps_the_time() {
        let registry = Registry::new();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &fresh_settings(), "2026-01-01T00:00:00Z");
        registry.set_plan("s1", plan(&[("a", "done")]));
        assert!(registry.get("s1").unwrap().progress.state_since.is_none());

        registry.set_busy("s1", true);

        let i = registry.get("s1").unwrap();
        assert!(i.progress.plan.is_none(), "a plan belongs to the turn that wrote it");
        assert!(i.progress.state_since.is_some());
    }

    #[test]
    fn the_timer_restarts_on_a_real_flip_not_on_a_repeated_set() {
        let registry = Registry::new();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &fresh_settings(), "2026-01-01T00:00:00Z");
        registry.set_busy("s1", true);
        let first = registry.get("s1").unwrap().progress.state_since;

        // Another set_busy(true) while already busy bumps the generation but is
        // not a new state, so "turn 4m" must not reset to zero.
        registry.set_busy("s1", true);
        assert_eq!(registry.get("s1").unwrap().progress.state_since, first);

        std::thread::sleep(std::time::Duration::from_millis(5));
        registry.set_busy("s1", false);
        assert_ne!(registry.get("s1").unwrap().progress.state_since, first, "going idle restarts the timer");
    }

    /// A message queued onto a turn that never goes idle opens a new turn
    /// (`turn_gen` bumps) without a busy flip, so the old flip-only clear left
    /// the previous plan's ring and hover steps on the row.
    #[test]
    fn a_new_turn_that_never_went_idle_drops_the_previous_plan() {
        let registry = Registry::new();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &fresh_settings(), "2026-01-01T00:00:00Z");
        registry.set_busy("s1", true);
        registry.set_plan("s1", plan(&[("a", "done"), ("b", "active")]));
        let since = registry.get("s1").unwrap().progress.state_since;

        registry.set_busy("s1", true);

        let i = registry.get("s1").unwrap();
        assert!(i.progress.plan.is_none(), "the second turn has written no plan of its own yet");
        assert_eq!(i.progress.state_since, since, "still the same busy stretch, so the timer keeps running");
        assert!(registry.set_plan("s1", plan(&[("c", "active")])), "the new turn can write its own plan");
    }

    #[test]
    fn a_plan_written_mid_turn_survives_the_turn_ending() {
        let registry = Registry::new();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &fresh_settings(), "2026-01-01T00:00:00Z");
        registry.set_busy("s1", true);
        registry.set_plan("s1", plan(&[("a", "done"), ("b", "pending")]));

        registry.set_busy("s1", false);

        let kept = registry.get("s1").unwrap().progress.plan.unwrap();
        assert_eq!(kept.len(), 2, "the hover card shows where a finished chat got to");
    }

    #[test]
    fn mark_turn_live_also_flips_the_timer_and_clears_the_plan() {
        let registry = Registry::new();
        registry.record_interactive_session("s1", Path::new("/tmp/x"), &fresh_settings(), "2026-01-01T00:00:00Z");
        registry.set_plan("s1", plan(&[("a", "done")]));

        assert!(registry.mark_turn_live("s1"));

        let i = registry.get("s1").unwrap();
        assert!(i.progress.plan.is_none());
        assert!(i.progress.state_since.is_some());
    }
}
