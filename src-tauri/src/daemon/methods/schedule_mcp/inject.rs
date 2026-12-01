//! Turn-hook rendering for the `schedule` tool: the pending-items block the
//! daemon injects on `UserPromptSubmit`, split out of the parent module
//! (todo 1011) because it is the one concern here with no MCP-facing
//! counterpart - it only ever runs on the daemon's own hook path.

use crate::daemon::methods::injection_util::{append_capped, short};
use crate::daemon::state::DaemonState;
use crate::sessions::scheduled_items::{self, RecurrenceRule, ScheduledItem, ScheduledKind, ScheduledStatus};
use chrono::{DateTime, Local};
use std::sync::Arc;

/// Cap on injected rows, mirroring `user_todos::MAX_INJECTED`.
const MAX_INJECTED: usize = 10;

/// Pending items this session can act on: anything firing into this session,
/// plus new-chat items aimed at the directory it is working in. Deliberately
/// not every item on the machine - an unrelated project's schedule is noise
/// here, and the point of this block is to hand over ids the model may cancel.
pub(crate) fn render_for_injection(state: &Arc<DaemonState>, session_id: &str) -> Option<String> {
    let caller = state.registry.get(session_id)?;
    let mine: Vec<ScheduledItem> = scheduled_items::list()
        .into_iter()
        .filter(|it| matches!(it.status, ScheduledStatus::Pending))
        .filter(|it| match &it.kind {
            ScheduledKind::Message { session_id: target, .. } => target == session_id,
            ScheduledKind::NewChat { cwd, .. } | ScheduledKind::MainChat { cwd, .. } => {
                crate::util::same_dir(&caller.cwd, std::path::Path::new(cwd))
            }
            ScheduledKind::JarvisHygiene => false,
        })
        .collect();
    if mine.is_empty() {
        return None;
    }

    let mut out = String::from(
        "[scheduled] Prompts already queued to fire later, from the app's Schedule panel. \
         They run on their own - never re-create one, and never promise to \"remember\" to do \
         something one of these already covers. Cancel with the `schedule` tool's \
         `cancel` action and the id below.\n",
    );
    append_capped(&mut out, &mine, MAX_INJECTED, |it| line_for(it));
    Some(out)
}

fn line_for(item: &ScheduledItem) -> String {
    let when = DateTime::parse_from_rfc3339(&item.fire_at)
        .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|_| item.fire_at.clone());
    let repeat = match item.recurrence.as_ref().map(|r| &r.rule) {
        None => String::new(),
        Some(RecurrenceRule::Daily) => ", daily".to_string(),
        Some(RecurrenceRule::Weekly { weekdays }) => format!(", weekly on {weekdays:?}"),
        Some(RecurrenceRule::EveryNDays { n }) => format!(", every {n}d"),
    };
    let target = match &item.kind {
        ScheduledKind::Message { .. } => "this chat",
        ScheduledKind::NewChat { .. } => "new chat",
        ScheduledKind::JarvisHygiene => "jarvis",
        ScheduledKind::MainChat { .. } => "main chat",
    };
    let guarded = if item.guard_command().is_some() { ", guarded" } else { "" };
    let after_meeting = if item.waits_for_meeting() { ", after meeting" } else { "" };
    let paused = if item.is_paused() { ", SWITCHED OFF" } else { "" };
    format!("- [{}] {when}{repeat}{after_meeting}{guarded}{paused} -> {target}: {}", short(&item.id), item.prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guarded_item_is_marked_so_the_model_knows_it_may_not_fire() {
        let mut item = ScheduledItem::new(ScheduledKind::JarvisHygiene, "p".into(), "2026-10-30T10:00:00Z".into(), None);
        assert!(!line_for(&item).contains("guarded"));
        item.guard = Some("exit 0".into());
        assert!(line_for(&item).contains(", guarded ->"), "{}", line_for(&item));
        item.guard = Some("  ".into());
        assert!(!line_for(&item).contains("guarded"), "a blank stored guard is no guard");
    }

    #[test]
    fn an_after_meeting_item_is_marked_so_the_model_knows_it_may_wait() {
        let mut item = ScheduledItem::new(ScheduledKind::JarvisHygiene, "p".into(), "2026-10-30T10:00:00Z".into(), None);
        assert!(!line_for(&item).contains("after meeting"));
        item.after_meeting = Some(true);
        assert!(line_for(&item).contains(", after meeting ->"), "{}", line_for(&item));
    }

    #[test]
    fn short_id_is_the_injected_prefix() {
        assert_eq!(short("0123456789abcdef"), "01234567");
    }
}
