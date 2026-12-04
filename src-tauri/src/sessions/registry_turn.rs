use super::registry::Registry;

/// What the CLI's own Stop payload says the session is still doing, used to
/// correct a turn that self-reported `done` or `working`. Derived in
/// `daemon::hooks_server::activity` from `background_tasks` + `session_crons`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnActivity {
    /// No verdict, so it may never contradict a self-report. Not `Idle`.
    Unknown,
    Idle,
    /// Local compute still running - a build, a subagent fan-out.
    Working,
    /// Parked on a poller alive on THIS machine. Sleeping kills the poll, so
    /// it reads as `waiting` in the UI but still holds the machine awake.
    WaitingOnProcess,
    /// Parked on a daemon-owned scheduled wake. Nothing local to lose.
    WaitingOnSchedule,
}

impl TurnActivity {
    /// True when a process on this machine dies if the machine sleeps - the
    /// question `/sleep-when-done` actually needs answered, which the
    /// `awaiting` string alone cannot ("waiting" covers both kinds).
    pub fn holds_local_process(self) -> bool {
        matches!(self, TurnActivity::Working | TurnActivity::WaitingOnProcess)
    }

    /// Correct a self-report against what the CLI actually still has live.
    /// `working` is the one report corrected DOWNWARD, and only against an
    /// explicit `Idle`. Accepted gap: a `working` that really means "a peer
    /// will wake me" also reads `Idle` here and gets cleared; that case owes
    /// `waiting` per the tool schema, and no queue check catches it either.
    pub fn correct(self, reported: Option<String>) -> Option<String> {
        // Must precede the gate below; `working` never reaches the match.
        if self == TurnActivity::Idle && reported.as_deref() == Some("working") {
            return None;
        }
        if !matches!(reported.as_deref(), None | Some("done")) {
            return reported;
        }
        match self {
            TurnActivity::Working => Some("working".to_string()),
            TurnActivity::WaitingOnProcess | TurnActivity::WaitingOnSchedule => {
                Some("waiting".to_string())
            }
            TurnActivity::Idle | TurnActivity::Unknown => reported,
        }
    }
}

/// See `Registry::question_posted`.
#[derive(Clone, Copy, Debug)]
pub struct QuestionPost {
    pub turn_gen: u64,
    pub surfaced: bool,
}

/// See `Registry::reported_status`.
#[derive(Clone, Debug)]
pub struct ReportedStatus {
    pub turn_gen: u64,
    pub status: String,
    pub title: Option<String>,
    /// Client-declared waiting target (todo 675): `{label, kind, href}`.
    /// Already passed through `mcp::server::waiting_target::sanitize` at MCP
    /// ingest before it ever reaches here, so `href` is either a validated
    /// http(s) URL / in-tree local path or `null` - never a raw client value.
    pub waiting_on: Option<serde_json::Value>,
}

impl Registry {
    /// Record that the chat confirmed teardown for this session (the
    /// `close_session` MCP tool fired). The pump consumes it at turn end.
    pub fn set_close_requested(&self, session_id: &str) {
        self.close_requested.lock().unwrap().insert(session_id.to_string());
    }

    /// Read the close-confirmed flag without consuming it, for the Stop hook's
    /// early teardown: the pump still needs to see the flag at the result line
    /// or EOF, or it would read the kill as a close that never confirmed.
    pub fn peek_close_requested(&self, session_id: &str) -> bool {
        self.close_requested.lock().unwrap().contains(session_id)
    }

    /// Consume the close-confirmed flag: returns true once, then clears it, so
    /// a stale flag can never re-tear-down a resumed session on a later turn.
    pub fn take_close_requested(&self, session_id: &str) -> bool {
        self.close_requested.lock().unwrap().remove(session_id)
    }

    /// Record this turn's self-reported status, stamped with the CURRENT
    /// `turn_gen` so a later consumer can spot a stale report.
    pub fn set_reported_status(
        &self,
        session_id: &str,
        turn_gen: u64,
        status: String,
        title: Option<String>,
        waiting_on: Option<serde_json::Value>,
    ) {
        self.reported_status
            .lock()
            .unwrap()
            .insert(session_id.to_string(), ReportedStatus { turn_gen, status, title, waiting_on });
    }

    /// Peek without consuming - the Stop hook fires before the pump's
    /// result-line handler, which is the one that `take`s it.
    pub fn peek_reported_status(&self, session_id: &str) -> Option<ReportedStatus> {
        self.reported_status.lock().unwrap().get(session_id).cloned()
    }

    /// Consume: always removes the entry, but only returns it on a gen
    /// match - mirrors `set_awaiting_if_gen`'s stale-turn guard.
    pub fn take_reported_status_if_gen(&self, session_id: &str, gen: u64) -> Option<ReportedStatus> {
        // Runs after the Stop hook has read them, so this is also where the
        // per-turn side maps self-clean instead of growing per session forever.
        // An entry a NEWER turn already wrote stays: a card the next turn posted
        // before this turn's result line was consumed is that turn's to read.
        let ended = |g: u64| g <= gen;
        self.message_sent_gen.lock().unwrap().retain(|id, g| id != session_id || !ended(*g));
        self.answer_sent_gen.lock().unwrap().retain(|id, g| id != session_id || !ended(*g));
        self.question_posted.lock().unwrap().retain(|id, p| id != session_id || !ended(p.turn_gen));
        let entry = self.reported_status.lock().unwrap().remove(session_id)?;
        if entry.turn_gen == gen {
            Some(entry)
        } else {
            // Mirrors `set_busy_false_if_gen`'s warning (registry_flags.rs:196-200):
            // a newer turn bumped turn_gen before this turn's result line was consumed.
            log::warn!(
                "registry: reported_status DISCARDED for {session_id}: pump gen {gen} != entry gen {} (newer turn started)",
                entry.turn_gen
            );
            None
        }
    }

    /// Record that `send_message` succeeded for this session during
    /// `turn_gen`. Mirrors `set_reported_status`'s gen-stamped storage.
    pub fn mark_message_sent(&self, session_id: &str, turn_gen: u64) {
        self.message_sent_gen.lock().unwrap().insert(session_id.to_string(), turn_gen);
    }

    pub fn peek_message_sent_gen(&self, session_id: &str) -> Option<u64> {
        self.message_sent_gen.lock().unwrap().get(session_id).copied()
    }

    /// Record that an `ack` was sent for this session during `turn_gen`.
    pub fn mark_ack_sent(&self, session_id: &str, turn_gen: u64) {
        self.ack_sent_gen.lock().unwrap().insert(session_id.to_string(), turn_gen);
    }

    /// Whether `session_id` sent an `ack` during turn `turn_gen`.
    pub fn ack_sent_in_turn(&self, session_id: &str, turn_gen: u64) -> bool {
        self.ack_sent_gen.lock().unwrap().get(session_id) == Some(&turn_gen)
    }

    /// Record that a `send_message` was refused for this session during `turn_gen`.
    pub fn mark_send_refused(&self, session_id: &str, turn_gen: u64) {
        self.send_refused_gen.lock().unwrap().insert(session_id.to_string(), turn_gen);
    }

    /// Whether `session_id` had a `send_message` refused during turn `turn_gen`.
    pub fn send_refused_in_turn(&self, session_id: &str, turn_gen: u64) -> bool {
        self.send_refused_gen.lock().unwrap().get(session_id) == Some(&turn_gen)
    }

    /// Claim this turn's one `answer`. False when `turn_gen` already used it.
    /// One lock for check and set, so two concurrent sends cannot both win.
    pub fn try_claim_answer(&self, session_id: &str, turn_gen: u64) -> bool {
        let mut map = self.answer_sent_gen.lock().unwrap();
        if map.get(session_id) == Some(&turn_gen) {
            return false;
        }
        map.insert(session_id.to_string(), turn_gen);
        true
    }

    /// Record that a `cc_conductor` MCP tool call landed at the daemon during
    /// `turn_gen` (todo 824 remaining 1) - any tool, not just
    /// report_turn_status/send_message, since the point is transport liveness.
    pub fn mark_mcp_tool_used(&self, session_id: &str, turn_gen: u64) {
        self.mcp_tool_used_gen.lock().unwrap().insert(session_id.to_string(), turn_gen);
    }

    pub fn peek_mcp_tool_used_gen(&self, session_id: &str) -> Option<u64> {
        self.mcp_tool_used_gen.lock().unwrap().get(session_id).copied()
    }

    /// Record the outcome of an `ask_user_question` post for this turn.
    /// `surfaced` is whether the session was actually flipped to "awaiting a
    /// question" - false means no window, sidebar row or phone will ever show
    /// the card, so nobody can answer it.
    pub fn mark_question_posted(&self, session_id: &str, turn_gen: u64, surfaced: bool) {
        self.question_posted
            .lock()
            .unwrap()
            .insert(session_id.to_string(), QuestionPost { turn_gen, surfaced });
    }

    /// True when this turn posted a question that never surfaced anywhere.
    /// A post from an earlier turn is ignored: it either got answered or is
    /// still legitimately open.
    pub fn question_undelivered_this_turn(&self, session_id: &str, turn_gen: u64) -> bool {
        self.question_posted
            .lock()
            .unwrap()
            .get(session_id)
            .map(|p| p.turn_gen == turn_gen && !p.surfaced)
            .unwrap_or(false)
    }

    /// True when an `ask_user_question` card was posted this turn, surfaced or
    /// not (the unsurfaced case is blocked separately by
    /// `question_undelivered_this_turn`). The Stop hook uses it to tell a real
    /// card from a model that merely reported `question` and asked in plain
    /// text, which the chat never renders.
    pub fn question_posted_this_turn(&self, session_id: &str, turn_gen: u64) -> bool {
        self.question_posted
            .lock()
            .unwrap()
            .get(session_id)
            .map(|p| p.turn_gen == turn_gen)
            .unwrap_or(false)
    }

    /// Record what the Stop hook says this session is still doing. Stores
    /// `Idle` explicitly so an absent entry can mean `Unknown`; `mark_ended`
    /// owns eviction. Also mirrors the sleep-safety half onto `Instance` -
    /// `when_done` only ever sees `Instance`, never this side map.
    pub fn set_turn_activity(&self, session_id: &str, activity: TurnActivity) {
        {
            let mut guard = self.turn_activity.lock().unwrap();
            guard.insert(session_id.to_string(), activity);
        }
        let mut inner = self.inner.lock().unwrap();
        if let Some(i) = inner.get_mut(session_id) {
            i.local_task_running = activity.holds_local_process();
        }
    }

    /// Activity from the session's most recent Stop hook; `Unknown` if it
    /// never reported, so a missing hook cannot contradict a self-report.
    pub fn turn_activity(&self, session_id: &str) -> TurnActivity {
        self.turn_activity.lock().unwrap().get(session_id).copied().unwrap_or(TurnActivity::Unknown)
    }

    /// Record that `turn_gen` was opened by a daemon wake, not a user message.
    /// Pass the gen AFTER `set_busy(session_id, true)`, which bumps it.
    pub fn set_turn_opened_by_wake(&self, session_id: &str, turn_gen: u64) {
        self.turn_opened_by_wake.lock().unwrap().insert(session_id.to_string(), turn_gen);
    }

    /// Marks a session busy for a wake-triggered turn (jarvis/repo-channel/
    /// schedule) and stamps the wake flag to the gen `set_busy` lands on.
    /// LOAD-BEARING ORDER: `set_busy` must run first - it's what bumps
    /// `turn_gen`, so reading the gen before it would key the flag stale.
    pub fn set_busy_from_wake(&self, session_id: &str) {
        self.set_busy(session_id, true);
        let gen = self.current_turn_gen(session_id);
        self.set_turn_opened_by_wake(session_id, gen);
    }

    /// Gen-checked peek, no `take`: a stale entry is harmless since a later
    /// turn's gen won't match it.
    pub fn is_turn_opened_by_wake(&self, session_id: &str, gen: u64) -> bool {
        self.turn_opened_by_wake.lock().unwrap().get(session_id).copied() == Some(gen)
    }

    /// Record one more builtin `AskUserQuestion` PreToolUse attempt for this
    /// session and return the new count. See `Registry::builtin_ask_attempts`.
    pub fn record_builtin_ask_attempt(&self, session_id: &str) -> u32 {
        let mut guard = self.builtin_ask_attempts.lock().unwrap();
        let count = guard.entry(session_id.to_string()).or_insert(0);
        *count += 1;
        *count
    }

    /// Clear the builtin-ask attempt budget, e.g. on turn-end expiry.
    pub fn reset_builtin_ask_attempts(&self, session_id: &str) {
        self.builtin_ask_attempts.lock().unwrap().remove(session_id);
    }

    /// Drop every per-session turn-state side map for `session_id`. The one
    /// choke point for the leak the audit found: `mark_ended` is already the
    /// single mutation every end path funnels through (SessionEnd hook,
    /// detector process-gone reconcile, force-end, `/close`, pump EOF for a
    /// non-Interactive kind) - it just wasn't clearing all nine maps, so five
    /// of them (`close_requested`, `reported_status`, `message_sent_gen`,
    /// `question_posted`, `turn_opened_by_wake`, `mcp_tool_used_gen`) leaked
    /// forever whenever a session ended before its normal per-turn consumer
    /// (`take_reported_status_if_gen`, `take_close_requested`) ever ran.
    /// Only ever called from `mark_ended`, which itself only fires once, on
    /// the None -> Some `end_reason` transition - so this can never touch a
    /// live session's gen-stamped state mid-turn.
    pub(super) fn clear_all_turn_state(&self, session_id: &str) {
        self.turn_activity.lock().unwrap().remove(session_id);
        self.close_requested.lock().unwrap().remove(session_id);
        self.reported_status.lock().unwrap().remove(session_id);
        self.message_sent_gen.lock().unwrap().remove(session_id);
        self.answer_sent_gen.lock().unwrap().remove(session_id);
        self.ack_sent_gen.lock().unwrap().remove(session_id);
        self.send_refused_gen.lock().unwrap().remove(session_id);
        self.question_posted.lock().unwrap().remove(session_id);
        self.turn_opened_by_wake.lock().unwrap().remove(session_id);
        self.builtin_ask_attempts.lock().unwrap().remove(session_id);
        self.pending_turn_gen.lock().unwrap().remove(session_id);
        self.mcp_tool_used_gen.lock().unwrap().remove(session_id);
        self.action_published.lock().unwrap().remove(session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn corrected(activity: TurnActivity, reported: Option<&str>) -> Option<String> {
        activity.correct(reported.map(str::to_string))
    }

    #[test]
    fn a_done_report_is_corrected_to_what_the_cli_still_has_live() {
        assert_eq!(corrected(TurnActivity::Working, Some("done")).as_deref(), Some("working"));
        assert_eq!(corrected(TurnActivity::WaitingOnProcess, Some("done")).as_deref(), Some("waiting"));
    }

    /// The defect this fixes: a chat parked on `gh run watch` used to be forced
    /// to "working" by the old count-only override.
    #[test]
    fn a_missing_report_is_corrected_too() {
        assert_eq!(corrected(TurnActivity::WaitingOnSchedule, None).as_deref(), Some("waiting"));
        assert_eq!(corrected(TurnActivity::Working, None).as_deref(), Some("working"));
    }

    #[test]
    fn a_deliberate_report_is_never_overridden() {
        for reported in ["question", "waiting", "working"] {
            assert_eq!(
                corrected(TurnActivity::Working, Some(reported)).as_deref(),
                Some(reported),
                "{reported} is the model's call"
            );
        }
    }

    #[test]
    fn an_idle_cli_clears_a_contradicted_working_report() {
        assert_eq!(corrected(TurnActivity::Idle, Some("working")), None);
    }

    #[test]
    fn an_idle_cli_leaves_the_other_deliberate_reports_alone() {
        for reported in ["question", "waiting"] {
            assert_eq!(
                corrected(TurnActivity::Idle, Some(reported)).as_deref(),
                Some(reported),
                "{reported} is not contradicted by an empty task list"
            );
        }
    }

    #[test]
    fn an_unknown_cli_verdict_never_corrects_anything() {
        assert_eq!(corrected(TurnActivity::Unknown, Some("working")).as_deref(), Some("working"));
        assert_eq!(corrected(TurnActivity::Unknown, Some("done")).as_deref(), Some("done"));
        assert_eq!(corrected(TurnActivity::Unknown, None), None);
    }

    #[test]
    fn idle_activity_leaves_the_report_alone() {
        assert_eq!(corrected(TurnActivity::Idle, Some("done")).as_deref(), Some("done"));
        assert_eq!(corrected(TurnActivity::Idle, None), None);
    }

    /// Only the two kinds that leave a process alive on this machine hold it
    /// awake - a scheduled wake does not.
    #[test]
    fn holds_local_process_separates_the_two_waiting_kinds() {
        assert!(TurnActivity::Working.holds_local_process());
        assert!(TurnActivity::WaitingOnProcess.holds_local_process());
        assert!(!TurnActivity::WaitingOnSchedule.holds_local_process());
        assert!(!TurnActivity::Idle.holds_local_process());
        assert!(!TurnActivity::Unknown.holds_local_process());
    }

    #[test]
    fn both_waiting_kinds_still_read_as_waiting_in_the_ui() {
        assert_eq!(corrected(TurnActivity::WaitingOnSchedule, Some("done")).as_deref(), Some("waiting"));
        assert_eq!(corrected(TurnActivity::WaitingOnProcess, Some("done")).as_deref(), Some("waiting"));
    }

    #[test]
    fn set_turn_activity_mirrors_sleep_safety_onto_the_instance() {
        let registry = Registry::new();
        let settings = std::sync::Mutex::new(crate::types::Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-08-18T00:00:00Z");

        registry.set_turn_activity("s", TurnActivity::WaitingOnProcess);
        assert!(registry.get("s").unwrap().local_task_running, "a live poller holds the machine awake");

        registry.set_turn_activity("s", TurnActivity::WaitingOnSchedule);
        assert!(!registry.get("s").unwrap().local_task_running, "a scheduled wake does not");

        registry.set_turn_activity("s", TurnActivity::Idle);
        assert!(!registry.get("s").unwrap().local_task_running);
    }

    #[test]
    fn turn_activity_roundtrip_and_never_reported_is_unknown() {
        let registry = Registry::new();
        assert_eq!(registry.turn_activity("s"), TurnActivity::Unknown);
        registry.set_turn_activity("s", TurnActivity::Working);
        assert_eq!(registry.turn_activity("s"), TurnActivity::Working);
        registry.set_turn_activity("s", TurnActivity::WaitingOnProcess);
        assert_eq!(registry.turn_activity("s"), TurnActivity::WaitingOnProcess);
        registry.set_turn_activity("s", TurnActivity::Idle);
        assert_eq!(registry.turn_activity("s"), TurnActivity::Idle);
    }

    /// The map's only eviction path now that `Idle` no longer removes.
    #[test]
    fn mark_ended_evicts_the_turn_activity_entry() {
        let registry = Registry::new();
        let settings = std::sync::Mutex::new(crate::types::Settings::default());
        registry.record_interactive_session("s", std::path::Path::new("/tmp/x"), &settings, "2026-09-04T00:00:00Z");
        registry.set_turn_activity("s", TurnActivity::Working);
        assert_eq!(registry.turn_activity("s"), TurnActivity::Working);
        registry.mark_ended("s", crate::types::EndReason::Manual, "2026-09-04T00:01:00Z");
        assert_eq!(registry.turn_activity("s"), TurnActivity::Unknown, "the entry must not outlive the session");
    }

    #[test]
    fn reported_status_peek_then_take_roundtrip() {
        let registry = Registry::new();
        registry.set_reported_status("s", 1, "done".into(), Some("Fix login bug".into()), None);
        let peeked = registry.peek_reported_status("s").unwrap();
        assert_eq!(peeked.status, "done");
        assert_eq!(peeked.title.as_deref(), Some("Fix login bug"));
        let taken = registry.take_reported_status_if_gen("s", 1).unwrap();
        assert_eq!(taken.status, "done");
        assert!(registry.peek_reported_status("s").is_none(), "take must consume the entry");
    }

    /// todo 818: only an unsurfaced post from THIS turn blocks the Stop hook.
    #[test]
    fn question_undelivered_only_fires_for_an_unsurfaced_post_this_turn() {
        let registry = Registry::new();
        assert!(!registry.question_undelivered_this_turn("s", 1), "no post at all");
        registry.mark_question_posted("s", 1, true);
        assert!(!registry.question_undelivered_this_turn("s", 1), "surfaced post is fine");
        registry.mark_question_posted("s", 1, false);
        assert!(registry.question_undelivered_this_turn("s", 1));
        assert!(!registry.question_undelivered_this_turn("s", 2), "stale gen must not block");
    }

    #[test]
    fn question_posted_this_turn_counts_any_post_from_this_turn_only() {
        let registry = Registry::new();
        assert!(!registry.question_posted_this_turn("s", 1), "no post at all");
        registry.mark_question_posted("s", 1, true);
        assert!(registry.question_posted_this_turn("s", 1), "surfaced post counts");
        registry.mark_question_posted("s", 1, false);
        assert!(registry.question_posted_this_turn("s", 1), "unsurfaced post still counts");
        assert!(!registry.question_posted_this_turn("s", 2), "an earlier turn's card is not this turn's");
        registry.take_reported_status_if_gen("s", 1);
        assert!(!registry.question_posted_this_turn("s", 1), "must not outlive its turn");
    }

    /// The pump consumes a turn's side maps at its result line, which can land after the
    /// next turn already posted its card; that card must still count for the next turn.
    #[test]
    fn a_newer_turns_entries_survive_the_older_turns_consume() {
        let registry = Registry::new();
        registry.mark_question_posted("s", 2, false);
        registry.mark_message_sent("s", 2);
        assert!(registry.try_claim_answer("s", 2));
        registry.take_reported_status_if_gen("s", 1);
        assert!(registry.question_undelivered_this_turn("s", 2), "turn 2's card is not turn 1's to clear");
        assert_eq!(registry.peek_message_sent_gen("s"), Some(2));
        assert!(!registry.try_claim_answer("s", 2), "turn 2 already claimed its answer");
        // The turn that owns them clears them.
        registry.take_reported_status_if_gen("s", 2);
        assert!(!registry.question_posted_this_turn("s", 2));
        assert_eq!(registry.peek_message_sent_gen("s"), None);
        assert!(registry.try_claim_answer("s", 2));
    }

    #[test]
    fn question_post_is_consumed_with_the_turn() {
        let registry = Registry::new();
        registry.set_reported_status("s", 1, "question".into(), None, None);
        registry.mark_question_posted("s", 1, false);
        registry.take_reported_status_if_gen("s", 1);
        assert!(!registry.question_undelivered_this_turn("s", 1), "must not outlive its turn");
    }

    #[test]
    fn reported_status_take_rejects_stale_gen_but_still_consumes() {
        let registry = Registry::new();
        registry.set_reported_status("s", 1, "done".into(), None, None);
        assert!(registry.take_reported_status_if_gen("s", 2).is_none(), "stale gen must not apply");
        assert!(registry.peek_reported_status("s").is_none(), "must consume even on mismatch");
    }

    /// todo 675: a guard-sanitized waiting target round-trips through the
    /// same peek/take path as status/title, byte-identical.
    #[test]
    fn reported_status_carries_a_waiting_on_target_through_roundtrip() {
        let registry = Registry::new();
        let target = serde_json::json!({"label": "release CI", "kind": "ci", "href": "https://x/actions/runs/1"});
        registry.set_reported_status("s", 1, "waiting".into(), None, Some(target.clone()));
        assert_eq!(registry.peek_reported_status("s").unwrap().waiting_on, Some(target.clone()));
        assert_eq!(registry.take_reported_status_if_gen("s", 1).unwrap().waiting_on, Some(target));
    }

    #[test]
    fn reported_status_without_a_waiting_on_target_stays_none() {
        let registry = Registry::new();
        registry.set_reported_status("s", 1, "done".into(), None, None);
        assert_eq!(registry.peek_reported_status("s").unwrap().waiting_on, None);
    }

    #[test]
    fn reported_status_unknown_session_peek_and_take_are_none() {
        let registry = Registry::new();
        assert!(registry.peek_reported_status("ghost").is_none());
        assert!(registry.take_reported_status_if_gen("ghost", 0).is_none());
    }

    #[test]
    fn message_sent_gen_peek_roundtrip() {
        let registry = Registry::new();
        assert!(registry.peek_message_sent_gen("s").is_none());
        registry.mark_message_sent("s", 1);
        assert_eq!(registry.peek_message_sent_gen("s"), Some(1));
        registry.mark_message_sent("s", 2);
        assert_eq!(registry.peek_message_sent_gen("s"), Some(2));
    }

    #[test]
    fn mcp_tool_used_gen_peek_roundtrip() {
        let registry = Registry::new();
        assert!(registry.peek_mcp_tool_used_gen("s").is_none());
        registry.mark_mcp_tool_used("s", 1);
        assert_eq!(registry.peek_mcp_tool_used_gen("s"), Some(1));
        registry.mark_mcp_tool_used("s", 2);
        assert_eq!(registry.peek_mcp_tool_used_gen("s"), Some(2));
    }

    #[test]
    fn mcp_tool_used_gen_stale_mark_does_not_read_as_used_for_a_later_gen() {
        let registry = Registry::new();
        registry.mark_mcp_tool_used("s", 1);
        assert_ne!(registry.peek_mcp_tool_used_gen("s"), Some(2), "a gen-1 mark must not match gen 2");
    }

    #[test]
    fn turn_opened_by_wake_matches_only_the_stamped_gen() {
        let registry = Registry::new();
        assert!(!registry.is_turn_opened_by_wake("s", 1), "unknown session never matches");
        registry.set_turn_opened_by_wake("s", 1);
        assert!(registry.is_turn_opened_by_wake("s", 1));
        assert!(!registry.is_turn_opened_by_wake("s", 2), "a later user turn's gen must not match a stale wake stamp");
    }

    #[test]
    fn builtin_ask_attempt_counts_up_and_resets() {
        let registry = Registry::new();
        assert_eq!(registry.record_builtin_ask_attempt("s"), 1);
        assert_eq!(registry.record_builtin_ask_attempt("s"), 2);
        registry.reset_builtin_ask_attempts("s");
        assert_eq!(registry.record_builtin_ask_attempt("s"), 1, "reset must restart the count");
    }

    #[test]
    fn builtin_ask_attempt_counter_is_per_session() {
        let registry = Registry::new();
        registry.record_builtin_ask_attempt("s1");
        registry.record_builtin_ask_attempt("s1");
        assert_eq!(registry.record_builtin_ask_attempt("s2"), 1, "s2 must not inherit s1's count");
    }

    /// The leak the audit found: an abnormal end (here, `mark_ended` called
    /// directly - the same call `detector::reconcile`'s process-gone sweep and
    /// a force-end make, with no per-turn consumer ever having run first) used
    /// to leave `close_requested`, `reported_status`, `message_sent_gen`,
    /// `question_posted`, `turn_opened_by_wake` and `mcp_tool_used_gen`
    /// populated forever. `turn_activity`, `builtin_ask_attempts` and
    /// `pending_turn_gen` were already covered - this asserts all nine.
    #[test]
    fn mark_ended_clears_every_turn_state_side_map_even_mid_turn() {
        let registry = Registry::new();
        let settings = std::sync::Mutex::new(crate::types::Settings::default());
        let session_id = uuid::Uuid::new_v4().to_string();
        registry.record_interactive_session(
            &session_id, std::path::Path::new("/tmp/x"), &settings, "2026-09-28T00:00:00Z",
        );

        // Populate every side map as if a turn were live and never finished.
        registry.set_busy(&session_id, true); // stamps pending_turn_gen
        registry.set_turn_activity(&session_id, TurnActivity::Working);
        registry.set_close_requested(&session_id);
        registry.set_reported_status(&session_id, 1, "working".into(), None, None);
        registry.mark_message_sent(&session_id, 1);
        registry.mark_ack_sent(&session_id, 1);
        registry.mark_question_posted(&session_id, 1, false);
        registry.set_turn_opened_by_wake(&session_id, 1);
        registry.record_builtin_ask_attempt(&session_id);
        registry.mark_mcp_tool_used(&session_id, 1);

        // Sanity: everything actually landed before the abnormal end.
        assert_eq!(registry.turn_activity(&session_id), TurnActivity::Working);
        assert!(registry.take_close_requested(&session_id), "close_requested must be set before end");
        registry.set_close_requested(&session_id); // put it back, take_close_requested consumed it
        assert!(registry.peek_reported_status(&session_id).is_some());
        assert_eq!(registry.peek_message_sent_gen(&session_id), Some(1));
        assert!(registry.ack_sent_in_turn(&session_id, 1));
        assert!(registry.question_undelivered_this_turn(&session_id, 1));
        assert!(registry.is_turn_opened_by_wake(&session_id, 1));
        assert_eq!(registry.peek_mcp_tool_used_gen(&session_id), Some(1));

        // The abnormal end: no Stop hook, no `take_reported_status_if_gen`,
        // no `expire_prompts_for_session` - just the registry noticing the
        // session is gone, exactly what `detector::reconcile` does.
        registry.mark_ended(&session_id, crate::types::EndReason::ProcessGone, "2026-09-28T00:01:00Z");

        assert_eq!(registry.turn_activity(&session_id), TurnActivity::Unknown, "turn_activity leaked");
        assert!(!registry.take_close_requested(&session_id), "close_requested leaked");
        assert!(registry.peek_reported_status(&session_id).is_none(), "reported_status leaked");
        assert!(registry.peek_message_sent_gen(&session_id).is_none(), "message_sent_gen leaked");
        assert!(!registry.question_undelivered_this_turn(&session_id, 1), "question_posted leaked");
        assert!(!registry.is_turn_opened_by_wake(&session_id, 1), "turn_opened_by_wake leaked");
        assert_eq!(registry.record_builtin_ask_attempt(&session_id), 1, "builtin_ask_attempts leaked");
        assert!(registry.peek_mcp_tool_used_gen(&session_id).is_none(), "mcp_tool_used_gen leaked");
        assert!(registry.take_pending_turn_gen(&session_id).is_none(), "pending_turn_gen leaked");
    }
}
