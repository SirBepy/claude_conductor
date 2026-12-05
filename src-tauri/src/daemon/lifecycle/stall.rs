//! Whether a busy turn looks stuck. The held-answer rescue (todo 926) interrupts a
//! turn by itself, and an interrupt makes a running tool call read as rejected by
//! Joe although its work may be done (pc-1913), so it may only hit a turn that is
//! doing nothing at all.

use crate::daemon::session::Session;
use crate::types::Instance;
use chrono::{DateTime, Utc};

/// How long the child must have written nothing. Just under the rescue's 60s fuse,
/// so a turn silent since the answer was held counts despite timer jitter.
const STALL_SILENCE_SECS: i64 = 55;

/// A tool call writes nothing while it runs, so silence alone says nothing; and
/// thinking or composing a long tool input reaches no client event, only stdout
/// lines, which is why the daemon decides this and not the page.
pub fn turn_stalled(inst: &Instance, session: &Session, now: DateTime<Utc>) -> bool {
    inst.busy
        && !session.tool_running()
        && inst
            .last_event_at
            .as_deref()
            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            .is_some_and(|at| (now - at.with_timezone(&Utc)).num_seconds() >= STALL_SILENCE_SECS)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::daemon::lifecycle::probe::live_session;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::types::chat::{ChatEvent, ContentBlock};

    fn call(id: &str) -> ChatEvent {
        ChatEvent::ToolUse {
            tool_name: "mcp__cc_conductor__run_plan".into(),
            input: serde_json::json!({}),
            id: id.into(),
            timestamp: 0,
            parent_tool_use_id: None,
        }
    }

    fn result(id: &str) -> ChatEvent {
        ChatEvent::ToolResult {
            tool_use_id: id.into(),
            output: ContentBlock::Text { text: "done".into() },
            is_error: false,
            timestamp: 0,
            output_truncated: false,
            full_seq: None,
            output_bytes: None,
        }
    }

    /// The tests below feed `note_tool_event` themselves, so they stay green if
    /// the pump stops doing it, and every long tool call would read as stalled.
    #[test]
    fn the_stdout_pump_feeds_the_open_tool_set() {
        assert!(include_str!("../pump.rs").contains("pump_session.note_tool_event(&ev)"));
    }

    #[tokio::test]
    async fn only_a_silent_turn_with_no_running_tool_is_stalled() {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        let (_child, session) = live_session(&state, "s", ("sonnet", "low"), ("sonnet", "low"));
        state.registry.set_busy("s", true);
        let inst = || state.registry.get("s").unwrap();
        let later = Utc::now() + chrono::Duration::seconds(61);

        assert!(!turn_stalled(&inst(), &session, Utc::now()), "the child just wrote");
        assert!(turn_stalled(&inst(), &session, later));

        session.note_tool_event(&call("a"));
        session.note_tool_event(&call("b"));
        session.note_tool_event(&result("a"));
        assert!(!turn_stalled(&inst(), &session, later), "call b is still running");
        session.note_tool_event(&result("b"));
        assert!(turn_stalled(&inst(), &session, later));

        let mut inner = call("c");
        if let ChatEvent::ToolUse { parent_tool_use_id, .. } = &mut inner {
            *parent_tool_use_id = Some("agent".into());
        }
        session.note_tool_event(&inner);
        assert!(turn_stalled(&inst(), &session, later), "a subagent's own call sits under its parent's");

        state.registry.set_busy("s", false);
        assert!(!turn_stalled(&inst(), &session, later), "no turn to interrupt");
    }
}
