//! Ownership checks: a policy row with `require_owner` lets a write through only
//! when the object it changes is Joe's. The engine fetches the object with the
//! service's own secret and these functions judge the answer; nothing here does
//! I/O, so every rule is a plain test.
//!
//! - Shortcut: a story or epic is Joe's when his member id is in `owner_ids` or
//!   is its `requested_by_id` (the person who filed it). The target is read from
//!   the request path (`/api/v3/stories/{id}[/...]`, `/api/v3/epics/{id}[/...]`).
//! - Linear: an issue is Joe's when he is its `creator` or `assignee`. The
//!   target comes from the mutation's variables, never its text (`graphql.rs`
//!   refuses literal arguments), per named operation.
//!
//! - Clockify: a time entry is changeable when it is Joe's own (`userId`) AND its start is in
//!   the current Monday-to-Sunday week, Europe/Zagreb. The target is read from the path
//!   (`/api/v1/workspaces/{ws}/time-entries/{id}`) and the start from the fetched entry.
//!
//! A call whose target cannot be named is not owned: the answer is "no",
//! never "assume yes".

use super::graphql::{GqlKind, GqlRequest};
use chrono::{DateTime, Datelike, NaiveDate, TimeZone, Utc};
use serde_json::Value;

/// A Shortcut object kind the path can name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutKind {
    Story,
    Epic,
}

impl ShortcutKind {
    pub fn collection(self) -> &'static str {
        match self {
            ShortcutKind::Story => "stories",
            ShortcutKind::Epic => "epics",
        }
    }
}

/// `/api/v3/stories/123/comments` -> (Story, 123). Anything that is not a
/// story or epic with a plain numeric id has no owner to check.
pub fn shortcut_target(path: &str) -> Option<(ShortcutKind, u64)> {
    let rest = path.strip_prefix("/api/v3/")?;
    let mut segs = rest.split('/');
    let kind = match segs.next()? {
        "stories" => ShortcutKind::Story,
        "epics" => ShortcutKind::Epic,
        _ => return None,
    };
    let id = segs.next()?;
    if id.is_empty() || id.len() > 18 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    id.parse().ok().map(|n| (kind, n))
}

pub fn shortcut_owned(obj: &Value, me: &str) -> bool {
    let in_owners = obj["owner_ids"].as_array().is_some_and(|a| a.iter().any(|v| v.as_str() == Some(me)));
    in_owners || obj["requested_by_id"].as_str() == Some(me)
}

/// The only fields of a `commentCreate` input the ownership rule accepts: the text and the issue it
/// goes on.
const COMMENT_CREATE_FIELDS: [&str; 3] = ["body", "bodyData", "issueId"];

/// The Linear issue a mutation acts on, from its variables.
pub fn linear_target(gql: &GqlRequest) -> Option<String> {
    let GqlKind::Mutation { field, .. } = &gql.kind else { return None };
    let id = match field.as_str() {
        "commentCreate" => {
            let input = gql.arg_variable("input")?;
            // Any other field of the input can name a different target (`parentId` a comment on someone
            // else's issue, `projectUpdateId`, `documentContentId`), so `issueId` would prove nothing.
            if !input.as_object()?.keys().all(|k| COMMENT_CREATE_FIELDS.contains(&k.as_str())) {
                return None;
            }
            input.get("issueId")?.as_str()?
        }
        "issueUpdate" => gql.arg_variable("id")?.as_str()?,
        _ => return None,
    };
    let plain = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    plain.then(|| id.to_string())
}

pub fn linear_owned(issue: &Value, me: &str) -> bool {
    issue["creator"]["id"].as_str() == Some(me) || issue["assignee"]["id"].as_str() == Some(me)
}

/// `/api/v1/workspaces/{ws}/time-entries/{id}` -> (ws, id). Both are 24-hex ids; anything else
/// (a sub-path, a report, a bulk route) names no single entry, so it has no owner to check.
pub fn clockify_time_entry_target(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix("/api/v1/workspaces/")?;
    let segs: Vec<&str> = rest.split('/').collect();
    let [ws, "time-entries", id] = segs[..] else { return None };
    let hex24 = |s: &str| s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit());
    (hex24(ws) && hex24(id)).then(|| (ws.to_string(), id.to_string()))
}

/// Why a Clockify time entry is not one an owner-only row may change.
#[derive(Debug, PartialEq, Eq)]
pub enum ClockifyRefusal {
    NotYours,
    OutsideCurrentWeek,
}

/// A Clockify entry passes when it is Joe's own (`userId`) and its own `timeInterval.start` falls in the
/// current Monday-to-Sunday week in Europe/Zagreb. The start is read from the fetched entry, never from
/// the caller. A missing or unreadable field is a refusal.
pub fn clockify_entry_changeable(entry: &Value, me: &str, now: DateTime<Utc>) -> Result<(), ClockifyRefusal> {
    if entry["userId"].as_str() != Some(me) {
        return Err(ClockifyRefusal::NotYours);
    }
    let start = entry["timeInterval"]["start"].as_str().and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc));
    let (from, until) = zagreb_week(now);
    match start {
        Some(s) if s >= from && s < until => Ok(()),
        _ => Err(ClockifyRefusal::OutsideCurrentWeek),
    }
}

/// Whether Europe/Zagreb is on summer time (CEST, UTC+2) at `t`: from the last Sunday of March 01:00 UTC
/// to the last Sunday of October 01:00 UTC (the EU rule). Written out because no timezone database is
/// in the tree and a crate for one rule is not worth it.
fn zagreb_summer_time(t: DateTime<Utc>) -> bool {
    let last_sunday = |month: u32| {
        let last = NaiveDate::from_ymd_opt(t.year(), month, 31).expect("March and October have 31 days");
        let day = last - chrono::Duration::days(i64::from(last.weekday().num_days_from_sunday()));
        Utc.from_utc_datetime(&day.and_hms_opt(1, 0, 0).expect("01:00 is a valid time"))
    };
    t >= last_sunday(3) && t < last_sunday(10)
}

/// The current week as `[Monday 00:00, next Monday 00:00)` in Europe/Zagreb, as UTC instants. A summer
/// time change is always on a Sunday, so Monday midnight is never ambiguous and each end takes its own offset.
pub fn zagreb_week(now: DateTime<Utc>) -> (DateTime<Utc>, DateTime<Utc>) {
    let offset = |t: DateTime<Utc>| chrono::Duration::hours(if zagreb_summer_time(t) { 2 } else { 1 });
    let local_today = (now + offset(now)).date_naive();
    let monday = local_today - chrono::Duration::days(i64::from(local_today.weekday().num_days_from_monday()));
    let midnight = |d: NaiveDate| {
        let naive = Utc.from_utc_datetime(&d.and_hms_opt(0, 0, 0).expect("midnight is a valid time"));
        // Local midnight read as UTC is 1 or 2 hours late; the offset at a point an hour before it is
        // the one in force, because no change falls on a Monday.
        naive - offset(naive - chrono::Duration::hours(1))
    };
    (midnight(monday), midnight(monday + chrono::Duration::days(7)))
}

/// GraphQL the engine sends for the check (fixed text; only `$id` varies).
pub const LINEAR_ISSUE_QUERY: &str = "query($id: String!) { issue(id: $id) { id creator { id } assignee { id } } }";
pub const LINEAR_VIEWER_QUERY: &str = "{ viewer { id } }";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::broker::graphql::parse_body;
    use serde_json::json;

    #[test]
    fn shortcut_targets_come_from_story_and_epic_paths_only() {
        assert_eq!(shortcut_target("/api/v3/stories/123"), Some((ShortcutKind::Story, 123)));
        assert_eq!(shortcut_target("/api/v3/stories/123/comments"), Some((ShortcutKind::Story, 123)));
        assert_eq!(shortcut_target("/api/v3/epics/9"), Some((ShortcutKind::Epic, 9)));
        for p in ["/api/v3/stories", "/api/v3/stories/", "/api/v3/stories/abc", "/api/v3/stories/12x", "/api/v3/labels/5", "/api/v3/search", "/api/v3/stories/-1"] {
            assert_eq!(shortcut_target(p), None, "{p}");
        }
    }

    #[test]
    fn a_shortcut_object_is_owned_by_owner_or_requester_only() {
        let me = "me-uuid";
        assert!(shortcut_owned(&json!({"owner_ids": ["x", "me-uuid"]}), me));
        assert!(shortcut_owned(&json!({"owner_ids": [], "requested_by_id": "me-uuid"}), me));
        assert!(!shortcut_owned(&json!({"owner_ids": ["x"], "requested_by_id": "y"}), me));
        assert!(!shortcut_owned(&json!({}), me));
        assert!(!shortcut_owned(&json!({"owner_ids": "me-uuid"}), me), "a string is not a list of owners");
    }

    fn gql(q: &str, vars: Value) -> GqlRequest {
        parse_body(&json!({ "query": q, "variables": vars })).unwrap()
    }

    #[test]
    fn linear_targets_come_from_variables_per_named_operation() {
        let c = gql(
            "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
            json!({"input": {"issueId": "MOB-12", "body": "hi"}}),
        );
        assert_eq!(linear_target(&c).as_deref(), Some("MOB-12"));
        let u = gql(
            "mutation($id: String!, $in: IssueUpdateInput!) { issueUpdate(id: $id, input: $in) { success } }",
            json!({"id": "4f0c-aa", "in": {"title": "x"}}),
        );
        assert_eq!(linear_target(&u).as_deref(), Some("4f0c-aa"));
        // A renamed variable is followed through the argument binding.
        let renamed = gql(
            "mutation($c: CommentCreateInput!) { commentCreate(input: $c) { success } }",
            json!({"c": {"issueId": "MOB-7"}}),
        );
        assert_eq!(linear_target(&renamed).as_deref(), Some("MOB-7"));
    }

    #[test]
    fn linear_has_no_target_for_create_a_missing_variable_or_a_strange_id() {
        let create = gql("mutation($i: IssueCreateInput!) { issueCreate(input: $i) { success } }", json!({"i": {"title": "t"}}));
        assert_eq!(linear_target(&create), None);
        let no_var = gql("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", json!({}));
        assert_eq!(linear_target(&no_var), None);
        let odd = gql(
            "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
            json!({"input": {"issueId": "MOB-1\") { x"}}),
        );
        assert_eq!(linear_target(&odd), None);
        let number = gql("mutation($id: String!, $i: I!) { issueUpdate(id: $id, input: $i) { success } }", json!({"id": 5, "i": {}}));
        assert_eq!(linear_target(&number), None);
        let query = gql("{ viewer { id } }", json!({}));
        assert_eq!(linear_target(&query), None);
    }

    #[test]
    fn a_comment_create_input_with_another_target_field_has_no_target() {
        let make = |input: Value| gql("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", json!({ "input": input }));
        // The issue is Joe's own, the parent comment is on someone else's issue.
        for extra in ["parentId", "projectUpdateId", "documentContentId", "initiativeUpdateId", "postId", "createAsUser", "id"] {
            let c = make(json!({"issueId": "MOB-12", "body": "hi", extra: "x"}));
            assert_eq!(linear_target(&c), None, "{extra}");
        }
        let ok = make(json!({"issueId": "MOB-12", "body": "hi", "bodyData": "{}"}));
        assert_eq!(linear_target(&ok).as_deref(), Some("MOB-12"));
        assert_eq!(linear_target(&make(json!("not an object"))), None);
    }

    fn utc(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    const WS: &str = "5c404f63b079871b775188fe";
    const ENTRY: &str = "6b0ee4d0f76b2d68e4e91080";

    #[test]
    fn a_clockify_target_is_one_time_entry_with_two_24_hex_ids() {
        let ok = format!("/api/v1/workspaces/{WS}/time-entries/{ENTRY}");
        assert_eq!(clockify_time_entry_target(&ok), Some((WS.to_string(), ENTRY.to_string())));
        for p in [
            format!("/api/v1/workspaces/{WS}/time-entries"),
            format!("/api/v1/workspaces/{WS}/time-entries/"),
            format!("/api/v1/workspaces/{WS}/time-entries/{ENTRY}/x"),
            format!("/api/v1/workspaces/{WS}/user/{ENTRY}/time-entries"),
            format!("/api/v1/workspaces/{WS}/time-entries/{}", &ENTRY[..23]),
            format!("/api/v1/workspaces/{WS}/time-entries/{}z", &ENTRY[..23]),
            format!("/api/v1/workspaces/w/time-entries/{ENTRY}"),
            format!("/api/v1/workspaces/{WS}/projects/{ENTRY}"),
            format!("/api/v3/workspaces/{WS}/time-entries/{ENTRY}"),
        ] {
            assert_eq!(clockify_time_entry_target(&p), None, "{p}");
        }
    }

    #[test]
    fn the_zagreb_week_runs_monday_midnight_to_monday_midnight_in_winter_and_summer_time() {
        let week = |now: &str| {
            let (a, b) = zagreb_week(utc(now));
            (a.to_rfc3339(), b.to_rfc3339())
        };
        // Winter (CET, UTC+1): Wed 2 Dec 2026 is in the week of Mon 30 Nov.
        assert_eq!(week("2026-12-02T12:00:00Z"), ("2026-11-29T23:00:00+00:00".into(), "2026-12-06T23:00:00+00:00".into()));
        // Summer (CEST, UTC+2).
        assert_eq!(week("2026-07-15T12:00:00Z"), ("2026-07-12T22:00:00+00:00".into(), "2026-07-19T22:00:00+00:00".into()));
        // The week that ends in the March change: starts in CET, ends in CEST.
        assert_eq!(week("2026-03-29T12:00:00Z"), ("2026-03-22T23:00:00+00:00".into(), "2026-03-29T22:00:00+00:00".into()));
        // The week that ends in the October change: starts in CEST, ends in CET.
        assert_eq!(week("2026-10-25T12:00:00Z"), ("2026-10-18T22:00:00+00:00".into(), "2026-10-25T23:00:00+00:00".into()));
        // Sunday 22:30 UTC is already Monday 23:30 / 00:30 local only after the week turns: Sun 23:30 CET is still this week.
        assert_eq!(week("2026-12-06T22:30:00Z").1, "2026-12-06T23:00:00+00:00");
        assert_eq!(week("2026-12-06T23:00:00Z").0, "2026-12-06T23:00:00+00:00");
    }

    #[test]
    fn a_clockify_entry_is_changeable_only_when_mine_and_started_this_week() {
        let now = utc("2026-12-02T12:00:00Z");
        let entry = |user: &str, start: &str| json!({"userId": user, "timeInterval": {"start": start, "end": "2026-12-01T10:00:00Z"}});
        assert_eq!(clockify_entry_changeable(&entry("me", "2026-11-30T07:00:00Z"), "me", now), Ok(()));
        // The first and last instants of the week.
        assert_eq!(clockify_entry_changeable(&entry("me", "2026-11-29T23:00:00Z"), "me", now), Ok(()));
        assert_eq!(clockify_entry_changeable(&entry("me", "2026-12-06T22:59:59Z"), "me", now), Ok(()));
        // One second before Monday (Sunday 23:59:59 local) and the first second of next week.
        assert_eq!(clockify_entry_changeable(&entry("me", "2026-11-29T22:59:59Z"), "me", now), Err(ClockifyRefusal::OutsideCurrentWeek));
        assert_eq!(clockify_entry_changeable(&entry("me", "2026-12-06T23:00:00Z"), "me", now), Err(ClockifyRefusal::OutsideCurrentWeek));
        // The same offset written as +01:00 counts by the instant, not the text.
        assert_eq!(clockify_entry_changeable(&entry("me", "2026-11-30T00:00:00+01:00"), "me", now), Ok(()));
        assert_eq!(clockify_entry_changeable(&entry("other", "2026-11-30T07:00:00Z"), "me", now), Err(ClockifyRefusal::NotYours));
        // Anything unreadable fails closed.
        assert_eq!(clockify_entry_changeable(&json!({}), "me", now), Err(ClockifyRefusal::NotYours));
        for bad in [json!({"userId": "me"}), json!({"userId": "me", "timeInterval": {}}), json!({"userId": "me", "timeInterval": {"start": "yesterday"}}), json!({"userId": "me", "timeInterval": {"start": 5}})] {
            assert_eq!(clockify_entry_changeable(&bad, "me", now), Err(ClockifyRefusal::OutsideCurrentWeek), "{bad}");
        }
        assert_eq!(clockify_entry_changeable(&json!({"timeInterval": {"start": "2026-11-30T07:00:00Z"}}), "me", now), Err(ClockifyRefusal::NotYours));
    }

    #[test]
    fn a_linear_issue_is_owned_by_creator_or_assignee_only() {
        let me = "u-1";
        assert!(linear_owned(&json!({"creator": {"id": "u-1"}, "assignee": null}), me));
        assert!(linear_owned(&json!({"creator": {"id": "u-2"}, "assignee": {"id": "u-1"}}), me));
        assert!(!linear_owned(&json!({"creator": {"id": "u-2"}, "assignee": {"id": "u-3"}}), me));
        assert!(!linear_owned(&json!({"creator": null, "assignee": null}), me));
        assert!(!linear_owned(&Value::Null, me));
    }
}
