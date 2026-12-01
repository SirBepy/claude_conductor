//! MCP-facing half of the scheduler: the `schedule` tool's `add`/`cancel`,
//! plus the `UserPromptSubmit` block that lists this session's pending items.
//!
//! Separate from `methods::schedule` (the desktop RPC surface) because the
//! caller is different in the one way that matters: the `session_id` arriving
//! here is claimed by an MCP child and untrusted, so everything the item
//! carries - cwd, model, effort, account - is re-derived from the registry
//! and `chat_config`, never taken from the request. That is the same trust
//! model `methods::spawn_chat` uses, and its `resolve_target_cwd` guard is
//! reused verbatim rather than re-implemented: a tool advertised to every
//! session must not become a way to start chats at an arbitrary path.
//!
//! There is deliberately no `list` action. Pending items ride
//! `render_for_injection` on the turn hook the daemon already fires, which
//! costs nothing when the list is empty and hands the model real ids without
//! a round trip.
//!
//! Split into `when` (free-text time + repeat-rule parsing) and `inject`
//! (turn-hook rendering) so no file here carries every concern; this file
//! keeps the MCP dispatch, item construction, and id resolution shared by
//! `add` and `cancel`.

use super::injection_util::short;
use super::spawn_chat;
use crate::daemon::state::DaemonState;
use crate::sessions::scheduled_items::{self, ScheduledItem, ScheduledKind, ScheduledStatus};
use chrono::{DateTime, Local, Utc};
use serde_json::{json, Value};
use std::sync::Arc;

mod inject;
mod when;

pub(crate) use inject::render_for_injection;
use when::{resolve_fire_at, resolve_recurrence};

/// One `add`/`cancel` call. Every field is optional at this boundary because
/// the MCP relay omits absent keys rather than sending nulls; the per-action
/// requirements are enforced below, where the error message can say which
/// field is missing.
#[derive(Debug, Default)]
pub(crate) struct ScheduleArgs {
    pub action: String,
    pub prompt: Option<String>,
    pub target: Option<String>,
    pub in_minutes: Option<i64>,
    pub at: Option<String>,
    pub repeat: Option<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub id: Option<String>,
    /// Pre-fire guard command (`ScheduledItem::guard`). A command nobody sees
    /// run, so `hooks_server::schedule::needs_card` always has a human approve
    /// it first, auto-accept or not.
    pub guard: Option<String>,
    /// `ScheduledItem::after_meeting`.
    pub after_meeting: Option<bool>,
    /// `pause` only: switch back on by itself after this many days.
    pub days: Option<i64>,
}

pub(crate) fn write_schedule(
    state: &Arc<DaemonState>,
    session_id: &str,
    args: &ScheduleArgs,
) -> Result<Value, String> {
    match args.action.as_str() {
        "add" => add(state, session_id, args, Utc::now()),
        "cancel" => cancel(state, args),
        "pause" => set_paused(state, args, true, Utc::now()),
        "resume" => set_paused(state, args, false, Utc::now()),
        other => Err(format!("unknown action {other:?}; expected add, cancel, pause or resume")),
    }
}

fn add(
    state: &Arc<DaemonState>,
    session_id: &str,
    args: &ScheduleArgs,
    now: DateTime<Utc>,
) -> Result<Value, String> {
    let caller = state
        .registry
        .get(session_id)
        .ok_or_else(|| format!("unknown caller session: {session_id}"))?;
    let settings = state.settings.snapshot();
    let mut inherited = crate::sessions::chat_config::get(session_id).unwrap_or_default();
    inherited.auto_accept = crate::daemon::session_registration::spawned_auto_accept(
        inherited.auto_accept,
        settings.spawned_chats_inherit_auto_accept(),
        false,
    );
    let item = build_item(
        &caller.cwd,
        &settings.projects,
        &inherited,
        session_id,
        crate::daemon::subchats::is_sub(&caller),
        args,
        now,
    )?;
    let id = item.id.clone();
    let fire_at = item.fire_at.clone();
    scheduled_items::upsert(item);
    super::schedule::publish_changed(state);
    Ok(json!({
        "ok": true,
        "id": short(&id),
        "fire_at_local": DateTime::parse_from_rfc3339(&fire_at)
            .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or(fire_at),
        "name": args.name,
    }))
}

/// Everything `add` decides, with no store or notifier I/O, so the whole
/// decision surface (time form, recurrence, kind selection, inheritance, the
/// two refusals) is unit-testable without writing to the real
/// `scheduled-items.json`. `add` is then just this plus an `upsert` and a
/// publish.
fn build_item(
    caller_cwd: &std::path::Path,
    known_projects: &[crate::types::ProjectConfig],
    inherited: &crate::sessions::chat_config::ChatConfig,
    session_id: &str,
    caller_is_sub: bool,
    args: &ScheduleArgs,
    now: DateTime<Utc>,
) -> Result<ScheduledItem, String> {
    let prompt = args
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or("add needs a prompt")?;

    let fire_at = resolve_fire_at(args.in_minutes, args.at.as_deref(), now)?;
    let recurrence = resolve_recurrence(args.repeat.as_deref(), fire_at)?;
    let target = args.target.as_deref().unwrap_or("new_chat");

    let kind = match target {
        "this_chat" => {
            // Refused rather than silently downgraded: a recurring prompt into
            // the session that created it appends to one context window every
            // time it fires, so it degrades until the window is full. A
            // recurring item belongs in a fresh chat.
            if recurrence.is_some() {
                return Err(
                    "a repeating item cannot target this_chat - it would refill this session's \
                     own context on every fire. Use the default new_chat for anything recurring."
                        .to_string(),
                );
            }
            ScheduledKind::Message {
                session_id: session_id.to_string(),
                cwd: caller_cwd.to_string_lossy().to_string(),
            }
        }
        "new_chat" => {
            let target_cwd = spawn_cwd(caller_cwd, known_projects, caller_is_sub, args)?;
            ScheduledKind::NewChat {
                cwd: target_cwd.to_string_lossy().to_string(),
                // Same fallbacks `spawn_chat` applies, and for the same
                // reason: a caller with no recorded `chat_config` yields an
                // EMPTY model/effort, which `fire_new_chat` would hand to
                // `StartSessionParams` verbatim at fire time - long after
                // anyone could connect the failure to this call.
                model: non_empty(&inherited.model, spawn_chat::FALLBACK_MODEL),
                effort: non_empty(&inherited.effort, spawn_chat::FALLBACK_EFFORT),
                account_id: Some(inherited.account_id.clone()).filter(|a| !a.is_empty()),
                placeholder_id: None,
                // Left to the frontend's `ensure_session_character`, same as a
                // `spawn_chat` sibling: this is a separate chat, not a handoff,
                // so it must not wear the scheduling session's face.
                character_id: None,
                auto_accept: inherited.auto_accept,
                subchats_on: false,
            }
        }
        // Repeating is fine here, unlike this_chat: a main chat compacts in place
        // and hands work to its subs, and the target is re-resolved every firing.
        "main_chat" => ScheduledKind::MainChat {
            cwd: spawn_cwd(caller_cwd, known_projects, caller_is_sub, args)?
                .to_string_lossy()
                .to_string(),
            model: non_empty(&inherited.model, spawn_chat::FALLBACK_MODEL),
            effort: non_empty(&inherited.effort, spawn_chat::FALLBACK_EFFORT),
            account_id: Some(inherited.account_id.clone()).filter(|a| !a.is_empty()),
            auto_accept: inherited.auto_accept,
        },
        other => return Err(format!("unknown target {other:?}; expected new_chat, main_chat or this_chat")),
    };

    let mut item = ScheduledItem::new(kind, prompt.to_string(), fire_at.to_rfc3339(), recurrence);
    item.guard = scheduled_items::normalize_guard(args.guard.as_deref()).map(str::to_string);
    item.after_meeting = args.after_meeting.filter(|on| *on);
    Ok(item)
}

/// The project folder a `new_chat` or `main_chat` item may start a chat in.
/// Both can start an ordinary visible chat at fire time (`fire_new_chat` has no
/// sub check), so a sub that could schedule one would reach past depth 1.
fn spawn_cwd(
    caller_cwd: &std::path::Path,
    known_projects: &[crate::types::ProjectConfig],
    caller_is_sub: bool,
    args: &ScheduleArgs,
) -> Result<std::path::PathBuf, String> {
    if caller_is_sub {
        return Err(crate::daemon::subchats::spawn::DEPTH_REFUSAL.to_string());
    }
    let requested = args
        .cwd
        .as_deref()
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| caller_cwd.to_path_buf());
    crate::daemon::methods::spawn_chat::resolve_target_cwd(caller_cwd, &requested, known_projects)
}

fn set_paused(state: &Arc<DaemonState>, args: &ScheduleArgs, paused: bool, now: DateTime<Utc>) -> Result<Value, String> {
    let wanted = args
        .id
        .as_deref()
        .map(str::trim)
        .filter(|i| !i.is_empty())
        .ok_or("pause and resume need an id")?;
    let full = resolve_id(wanted)?;
    let until = pause_until(paused, args.days, now)?;
    let item = scheduled_items::set_paused(&full, paused, until, now)?;
    super::schedule::publish_changed(state);
    Ok(json!({
        "ok": true,
        "id": short(&full),
        "paused": item.is_paused(),
        "fire_at": item.fire_at,
        "paused_until": item.paused_until,
    }))
}

/// `days` turns a pause into one that switches itself back on; it means
/// nothing on a resume.
fn pause_until(paused: bool, days: Option<i64>, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>, String> {
    match (paused, days) {
        (_, None) | (false, Some(_)) => Ok(None),
        (true, Some(d)) if d >= 1 => Ok(Some(now + chrono::Duration::days(d))),
        (true, Some(d)) => Err(format!("days must be 1 or more, got {d}")),
    }
}

fn non_empty(value: &str, fallback: &str) -> String {
    if value.is_empty() { fallback.to_string() } else { value.to_string() }
}

fn cancel(state: &Arc<DaemonState>, args: &ScheduleArgs) -> Result<Value, String> {
    let wanted = args
        .id
        .as_deref()
        .map(str::trim)
        .filter(|i| !i.is_empty())
        .ok_or("cancel needs an id")?;
    let full = resolve_id(wanted)?;
    let existed = scheduled_items::delete(&full);
    if existed {
        super::schedule::publish_changed(state);
    }
    Ok(json!({"ok": existed, "id": short(&full)}))
}

/// Accepts the short id the injected list prints, or a full uuid. Only
/// `Pending` items are cancellable because that's the only status
/// `render_for_injection` ever hands the model an id for. An id that matches no
/// Pending item but exactly one settled (`Sent`/`Missed`/`Skipped`/`Failed`/`Firing`)
/// item reports that item's outcome instead of "no scheduled item matching": a
/// model whose wake-up never arrived needs to learn it already fired or was
/// missed, not that the id is unknown.
fn resolve_id(wanted: &str) -> Result<String, String> {
    resolve_id_in(scheduled_items::list(), wanted)
}

fn resolve_id_in(items: Vec<ScheduledItem>, wanted: &str) -> Result<String, String> {
    let pending = items
        .iter()
        .filter(|it| matches!(it.status, ScheduledStatus::Pending))
        .map(|it| it.id.clone());
    match resolve_unique_prefix(pending, wanted) {
        Ok(id) => Ok(id),
        Err(err) => {
            // The settled lookup only answers a prefix no Pending item matches; an
            // ambiguous Pending prefix keeps its own "more characters" error.
            let pending_hit = items
                .iter()
                .any(|it| matches!(it.status, ScheduledStatus::Pending) && it.id.starts_with(wanted));
            if pending_hit {
                return Err(err);
            }
            let not_found = err;
            let settled: Vec<&ScheduledItem> = items
                .iter()
                .filter(|it| !matches!(it.status, ScheduledStatus::Pending))
                .filter(|it| it.id == wanted || it.id.starts_with(wanted))
                .collect();
            match settled.as_slice() {
                [one] => Err(describe_settled(one)),
                _ => Err(not_found),
            }
        }
    }
}

/// The user-facing sentence for a cancel aimed at an item that is no longer
/// Pending. Times are local, the same form `add` echoes back.
fn describe_settled(item: &ScheduledItem) -> String {
    let local = |rfc: &str| {
        DateTime::parse_from_rfc3339(rfc)
            .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or_else(|_| rfc.to_string())
    };
    let id = short(&item.id);
    match &item.status {
        ScheduledStatus::Sent => {
            let at = item.last_fired_at.as_deref().unwrap_or(&item.fire_at);
            format!("scheduled item {id} already fired at {} - nothing left to cancel", local(at))
        }
        ScheduledStatus::Missed => format!(
            "scheduled item {id} was missed at {} (its fire time passed without it firing) - it will not fire, nothing left to cancel",
            local(&item.fire_at)
        ),
        ScheduledStatus::Failed { reason } => format!(
            "scheduled item {id} already fired at {} and failed: {reason} - nothing left to cancel",
            local(item.last_fired_at.as_deref().unwrap_or(&item.fire_at))
        ),
        ScheduledStatus::Skipped => format!(
            "scheduled item {id} was skipped by its guard ({}) - it will not fire, nothing left to cancel",
            item.last_skip.as_ref().map(|s| s.reason.as_str()).unwrap_or("no reason recorded")
        ),
        ScheduledStatus::Firing => format!("scheduled item {id} is firing right now - it can no longer be cancelled"),
        ScheduledStatus::Pending => format!("scheduled item {id} is pending"),
    }
}

/// Pure over an id iterator so the ambiguity rule is unit-testable without
/// touching the real `scheduled-items.json`. Exact match wins outright, even
/// over a second item that merely starts with `wanted` - can't happen with
/// uuids in practice, but keeps the rule simple to state. Otherwise requires
/// EXACTLY ONE prefix hit: taking the first of several would let `cancel`
/// silently delete a different item than the one the model meant.
fn resolve_unique_prefix(ids: impl Iterator<Item = String>, wanted: &str) -> Result<String, String> {
    let ids: Vec<String> = ids.collect();
    if let Some(exact) = ids.iter().find(|id| id.as_str() == wanted) {
        return Ok(exact.clone());
    }
    let hits: Vec<&String> = ids.iter().filter(|id| id.starts_with(wanted)).collect();
    match hits.as_slice() {
        [] => Err(format!("no scheduled item matching {wanted:?}")),
        [one] => Ok((*one).clone()),
        many => Err(format!(
            "{} scheduled items match {wanted:?} - use more characters to narrow it down",
            many.len()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    // --- resolve_unique_prefix: the ambiguity rule, pure over an id
    // list so none of these touch the real scheduled-items.json ---

    fn ids(raw: &[&str]) -> impl Iterator<Item = String> {
        raw.iter().map(|s| s.to_string()).collect::<Vec<_>>().into_iter()
    }

    #[test]
    fn two_items_sharing_a_prefix_is_refused_not_the_first_one() {
        let err = resolve_unique_prefix(ids(&["abcd1111", "abcd2222"]), "abcd").unwrap_err();
        assert!(err.contains('2'), "got {err}");
        assert!(err.contains("more characters"), "got {err}");
    }

    #[test]
    fn a_one_character_id_matching_several_is_refused() {
        let err = resolve_unique_prefix(ids(&["a111", "a222", "a333"]), "a").unwrap_err();
        assert!(err.contains('3'), "got {err}");
    }

    #[test]
    fn an_exact_full_uuid_resolves_even_if_it_also_prefixes_another_id() {
        assert_eq!(
            resolve_unique_prefix(ids(&["abcd1111", "abcd2222"]), "abcd1111").unwrap(),
            "abcd1111"
        );
    }

    #[test]
    fn a_unique_prefix_still_resolves() {
        assert_eq!(resolve_unique_prefix(ids(&["abcd1111", "zzzz9999"]), "abcd").unwrap(), "abcd1111");
    }

    #[test]
    fn no_match_keeps_the_original_error_wording() {
        let err = resolve_unique_prefix(ids(&["abcd1111"]), "zzzz").unwrap_err();
        assert_eq!(err, "no scheduled item matching \"zzzz\"");
    }

    // --- resolve_id_in: a cancel on a settled item says what happened ---

    fn item_with(id: &str, status: ScheduledStatus) -> ScheduledItem {
        let mut it = ScheduledItem::new(
            ScheduledKind::Message { session_id: "s".into(), cwd: "C:/proj".into() },
            "hi".into(),
            "2026-10-29T10:00:00Z".into(),
            None,
        );
        it.id = id.to_string();
        it.status = status;
        it
    }

    #[test]
    fn cancel_on_a_missed_item_says_it_was_missed_not_unknown() {
        let items = vec![item_with("14be89a0-1111", ScheduledStatus::Missed)];
        let err = resolve_id_in(items, "14be89a0").unwrap_err();
        assert!(err.contains("missed"), "got {err}");
        assert!(!err.contains("no scheduled item matching"), "got {err}");
    }

    #[test]
    fn cancel_on_a_sent_item_says_it_already_fired() {
        let items = vec![item_with("14be89a0-1111", ScheduledStatus::Sent)];
        let err = resolve_id_in(items, "14be89a0").unwrap_err();
        assert!(err.contains("already fired"), "got {err}");
    }

    #[test]
    fn cancel_on_a_failed_item_carries_the_reason() {
        let items = vec![item_with("14be89a0-1111", ScheduledStatus::Failed { reason: "boom".into() })];
        let err = resolve_id_in(items, "14be89a0").unwrap_err();
        assert!(err.contains("failed: boom"), "got {err}");
    }

    #[test]
    fn a_pending_match_still_wins_and_an_unknown_id_keeps_the_original_error() {
        let items = vec![
            item_with("aaaa1111", ScheduledStatus::Pending),
            item_with("bbbb2222", ScheduledStatus::Sent),
        ];
        assert_eq!(resolve_id_in(items.clone(), "aaaa").unwrap(), "aaaa1111");
        assert_eq!(resolve_id_in(items, "zzzz").unwrap_err(), "no scheduled item matching \"zzzz\"");
    }

    #[test]
    fn an_ambiguous_settled_prefix_falls_back_to_not_found_rather_than_guessing() {
        let items = vec![
            item_with("cccc1111", ScheduledStatus::Sent),
            item_with("cccc2222", ScheduledStatus::Missed),
        ];
        let err = resolve_id_in(items, "cccc").unwrap_err();
        assert_eq!(err, "no scheduled item matching \"cccc\"");
    }

    #[test]
    fn an_ambiguous_pending_prefix_is_not_masked_by_one_settled_match() {
        let items = vec![
            item_with("dddd1111", ScheduledStatus::Pending),
            item_with("dddd2222", ScheduledStatus::Pending),
            item_with("dddd3333", ScheduledStatus::Sent),
        ];
        let err = resolve_id_in(items, "dddd").unwrap_err();
        assert!(err.contains("more characters"), "got {err}");
    }

    // --- build_item: the whole decision surface, pure (no store I/O), so
    // these never touch the real scheduled-items.json ---

    use crate::sessions::chat_config::ChatConfig;

    fn cfg(model: &str, effort: &str) -> ChatConfig {
        ChatConfig {
            model: model.to_string(),
            effort: effort.to_string(),
            account_id: "acct-7".to_string(),
            auto_accept: true,
            ..Default::default()
        }
    }

    fn args(extra: impl FnOnce(&mut ScheduleArgs)) -> ScheduleArgs {
        let mut a = ScheduleArgs {
            action: "add".into(),
            prompt: Some("check CI".into()),
            in_minutes: Some(30),
            ..Default::default()
        };
        extra(&mut a);
        a
    }

    fn build(cfg: &ChatConfig, a: &ScheduleArgs) -> Result<ScheduledItem, String> {
        build_item(
            std::path::Path::new("C:/proj"),
            &[],
            cfg,
            "sess-1",
            false,
            a,
            utc("2026-01-05T10:00:00Z"),
        )
    }

    #[test]
    fn a_sub_cannot_schedule_a_new_chat_but_can_remind_itself() {
        let sub = |a: &ScheduleArgs| {
            build_item(
                std::path::Path::new("C:/proj"),
                &[],
                &cfg("sonnet", "high"),
                "sub-1",
                true,
                a,
                utc("2026-01-05T10:00:00Z"),
            )
        };
        // The default target is new_chat.
        let err = sub(&args(|_| {})).expect_err("default target is a new chat");
        assert_eq!(err, crate::daemon::subchats::spawn::DEPTH_REFUSAL);
        let err = sub(&args(|a| a.target = Some("new_chat".into()))).expect_err("new_chat refused");
        assert_eq!(err, crate::daemon::subchats::spawn::DEPTH_REFUSAL);
        assert!(sub(&args(|a| a.target = Some("this_chat".into()))).is_ok(), "a reminder to itself makes no chat");
        // A main chat is unaffected.
        assert!(build(&cfg("opus", "high"), &args(|_| {})).is_ok());
    }

    #[test]
    fn a_guard_is_carried_trimmed_and_a_blank_one_is_dropped() {
        let item = build(&cfg("opus", "high"), &args(|a| a.guard = Some("  python check.py  ".into()))).unwrap();
        assert_eq!(item.guard.as_deref(), Some("python check.py"));
        let item = build(&cfg("opus", "high"), &args(|a| a.guard = Some("   ".into()))).unwrap();
        assert_eq!(item.guard, None);
    }

    #[test]
    fn a_guard_works_on_a_repeating_new_chat_and_a_one_shot_this_chat() {
        let repeating = build(&cfg("opus", "high"), &args(|a| {
            a.repeat = Some("weekdays".into());
            a.guard = Some("exit 0".into());
        })).unwrap();
        assert!(repeating.recurrence.is_some() && repeating.guard.is_some());
        let reminder = build(&cfg("opus", "high"), &args(|a| {
            a.target = Some("this_chat".into());
            a.guard = Some("exit 0".into());
        })).unwrap();
        assert!(matches!(reminder.kind, ScheduledKind::Message { .. }) && reminder.guard.is_some());
    }

    #[test]
    fn after_meeting_is_carried_onto_the_item_and_defaults_off() {
        let item = build(&cfg("opus", "high"), &args(|_| {})).unwrap();
        assert!(!item.waits_for_meeting(), "an add that does not ask for it never waits on a meeting");
        let item = build(&cfg("opus", "high"), &args(|a| a.after_meeting = Some(true))).unwrap();
        assert!(item.waits_for_meeting());
        let item = build(&cfg("opus", "high"), &args(|a| a.after_meeting = Some(false))).unwrap();
        assert!(!item.waits_for_meeting());
        let reminder = build(&cfg("opus", "high"), &args(|a| {
            a.target = Some("this_chat".into());
            a.after_meeting = Some(true);
        })).unwrap();
        assert!(reminder.waits_for_meeting(), "a this_chat nudge can wait for the meeting too");
    }

    #[test]
    fn cancel_on_a_skipped_item_names_the_guard_reason() {
        let mut it = item_with("aaaaaaaa-1111", ScheduledStatus::Skipped);
        it.last_skip = Some(scheduled_items::SkippedFire { at: "2026-10-30T20:55:00Z".into(), reason: "already ran".into() });
        let err = resolve_id_in(vec![it], "aaaaaaaa").unwrap_err();
        assert!(err.contains("skipped by its guard") && err.contains("already ran"), "{err}");
    }

    #[test]
    fn default_target_is_a_new_chat_inheriting_the_callers_config() {
        let item = build(&cfg("opus", "high"), &args(|_| {})).unwrap();
        match item.kind {
            ScheduledKind::NewChat { model, effort, account_id, auto_accept, character_id, .. } => {
                assert_eq!(model, "opus");
                assert_eq!(effort, "high");
                assert_eq!(account_id.as_deref(), Some("acct-7"));
                assert!(auto_accept);
                assert_eq!(character_id, None, "a scheduled chat is a sibling, not a handoff");
            }
            other => panic!("expected NewChat, got {other:?}"),
        }
        assert_eq!(item.status, ScheduledStatus::Pending);
        assert_eq!(item.prompt, "check CI");
    }

    /// The bug this test exists for: a caller with no recorded `chat_config`
    /// yields empty model/effort strings, and `fire_new_chat` hands them
    /// straight to `StartSessionParams` at fire time - hours later, where
    /// nothing connects the failure back to the call that scheduled it.
    #[test]
    fn a_caller_with_no_chat_config_gets_the_spawn_chat_fallbacks_not_empty_strings() {
        let item = build(&ChatConfig::default(), &args(|_| {})).unwrap();
        match item.kind {
            ScheduledKind::NewChat { model, effort, account_id, .. } => {
                assert_eq!(model, spawn_chat::FALLBACK_MODEL);
                assert_eq!(effort, spawn_chat::FALLBACK_EFFORT);
                assert_eq!(account_id, None, "an empty account id is None, not an empty string");
            }
            other => panic!("expected NewChat, got {other:?}"),
        }
    }

    #[test]
    fn this_chat_targets_the_calling_session_by_id_and_cwd() {
        let a = args(|a| a.target = Some("this_chat".into()));
        let item = build(&cfg("opus", "high"), &a).unwrap();
        match item.kind {
            ScheduledKind::Message { session_id, cwd } => {
                assert_eq!(session_id, "sess-1");
                assert_eq!(cwd, "C:/proj");
            }
            other => panic!("expected Message, got {other:?}"),
        }
    }

    /// A recurring Message into its own session refills that one context
    /// window on every fire. Refused at the call, never downgraded silently.
    #[test]
    fn a_repeating_this_chat_item_is_refused() {
        let a = args(|a| {
            a.target = Some("this_chat".into());
            a.repeat = Some("daily".into());
        });
        let err = build(&cfg("opus", "high"), &a).unwrap_err();
        assert!(err.contains("cannot target this_chat"), "got {err}");
    }

    #[test]
    fn a_repeating_new_chat_item_is_fine() {
        let a = args(|a| a.repeat = Some("daily".into()));
        let item = build(&cfg("opus", "high"), &a).unwrap();
        assert!(item.recurrence.is_some());
    }

    /// The guard that keeps a tool advertised to every session from starting a
    /// chat anywhere on disk. Reused from `spawn_chat`, asserted here because
    /// this call site passes its own `known_projects`.
    #[test]
    fn an_unknown_cwd_is_refused_rather_than_spawning_anywhere() {
        let a = args(|a| a.cwd = Some("C:/somewhere/else".into()));
        let err = build(&cfg("opus", "high"), &a).unwrap_err();
        assert!(err.contains("refusing"), "got {err}");
    }

    #[test]
    fn an_unknown_target_names_the_two_that_exist() {
        let a = args(|a| a.target = Some("somewhere".into()));
        let err = build(&cfg("opus", "high"), &a).unwrap_err();
        assert!(err.contains("new_chat") && err.contains("this_chat"), "got {err}");
    }

    #[test]
    fn a_repeating_main_chat_item_is_allowed_and_inherits_the_callers_picks() {
        let a = args(|a| {
            a.target = Some("main_chat".into());
            a.repeat = Some("weekdays".into());
        });
        let item = build(&cfg("opus", "high"), &a).unwrap();
        assert!(item.recurrence.is_some());
        match item.kind {
            ScheduledKind::MainChat { cwd, model, effort, account_id, auto_accept } => {
                assert_eq!(cwd, "C:/proj");
                assert_eq!((model.as_str(), effort.as_str()), ("opus", "high"));
                assert_eq!(account_id.as_deref(), Some("acct-7"));
                assert!(auto_accept);
            }
            other => panic!("expected MainChat, got {other:?}"),
        }
    }

    #[test]
    fn a_sub_cannot_book_a_main_chat_item_since_it_may_start_a_chat() {
        let a = args(|a| a.target = Some("main_chat".into()));
        let err = build_item(std::path::Path::new("C:/proj"), &[], &cfg("opus", "high"), "sub-1", true, &a, utc("2026-01-05T10:00:00Z"))
            .unwrap_err();
        assert_eq!(err, crate::daemon::subchats::spawn::DEPTH_REFUSAL);
    }

    #[test]
    fn a_main_chat_item_for_an_unknown_folder_is_refused() {
        let a = args(|a| {
            a.target = Some("main_chat".into());
            a.cwd = Some("C:/somewhere/else".into());
        });
        assert!(build(&cfg("opus", "high"), &a).unwrap_err().contains("refusing"));
    }

    #[test]
    fn pause_days_sets_an_end_and_a_bad_count_is_refused() {
        let now = utc("2026-01-05T10:00:00Z");
        assert_eq!(pause_until(true, None, now).unwrap(), None);
        assert_eq!(pause_until(true, Some(3), now).unwrap(), Some(utc("2026-01-08T10:00:00Z")));
        assert_eq!(pause_until(false, Some(3), now).unwrap(), None, "a resume ignores days");
        assert!(pause_until(true, Some(0), now).is_err());
    }

    #[test]
    fn a_blank_prompt_is_refused() {
        let a = args(|a| a.prompt = Some("   ".into()));
        assert!(build(&cfg("opus", "high"), &a).is_err());
        let a = args(|a| a.prompt = None);
        assert!(build(&cfg("opus", "high"), &a).is_err());
    }
}
