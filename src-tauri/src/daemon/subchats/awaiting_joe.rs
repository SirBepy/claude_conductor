//! A sub that waits on Joe raises a question card instead of finishing (Joe
//! 2026-12-02: a mockup sub showed its board and stopped, with nothing approved
//! and nothing asked). The prompts say so; this is the part that does not depend
//! on a brief or on the sub reading them.

use super::finish::{FinishArgs, FinishRecord};
use super::SubchatBrief;
use std::path::PathBuf;

/// `Some(refusal)` when this finish would leave Joe with something to approve and
/// no card that asks him: the sub showed a page this round (since its last
/// committed finish), no question card of its own came after the newest one, and
/// neither `nothing_waits_on_joe` nor the question exemption applies. Only
/// structured facts are read, never the wording of the finish.
pub(super) async fn refusal(
    transcript: PathBuf,
    brief: Option<SubchatBrief>,
    previous: Option<FinishRecord>,
    args: &FinishArgs,
) -> Option<String> {
    if args.nothing_waits_on_joe.is_some() {
        return None;
    }
    let since = previous.and_then(|p| chrono::DateTime::parse_from_rfc3339(&p.finished_at).ok()).map(|t| t.to_utc());
    let page = tokio::task::spawn_blocking(move || super::facts::unasked_page(&transcript, since)).await.ok().flatten()?;
    if !names_a_wait(args) && brief.is_some_and(|b| only_informs(&b, page.answered)) {
        return None;
    }
    Some(format!(
        "You showed the page {slug:?} and no ask_user_question card of yours came after it. If anything waits on Joe (a mockup or design he has not approved, variants to pick, a plan not yet scheduled, an open question), finishing now stops the job with nothing asked: call ask_user_question now (final_stamp true for a taste or product call; the app links your page to the card), end your turn, and call finish_subchat after he answers. This holds whatever your brief says about how to finish. Only if nothing at all waits on him (a pure rating or answer, a result he need not act on), call finish_subchat again with nothing_waits_on_joe set to one line saying why.",
        slug = page.slug
    ))
}

/// Whether the finish itself lists something Joe or someone else still has to do.
fn names_a_wait(args: &FinishArgs) -> bool {
    [&args.your_move, &args.waiting_on]
        .into_iter()
        .flatten()
        .flatten()
        .map(|row| row.trim())
        .any(|row| !row.is_empty() && !row.eq_ignore_ascii_case("nothing"))
}

/// A read-only question or rating sub, whose page is the long form of what it
/// tells Joe. `answered` is its own answer or rating card, which spends the
/// brief's question before the finish. A plan (mockups and designs are plans)
/// is never one: it exists to be approved.
fn only_informs(brief: &SubchatBrief, answered: bool) -> bool {
    !brief.writes && !brief.gate && super::kind::of_brief(brief) != "plan" && (brief.question.is_some() || answered)
}

#[cfg(test)]
mod tests {
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::state::DaemonState;
    use crate::daemon::subchats::finish::{request_finish_with, write_record_in, FinishArgs, FinishRecord};
    use crate::daemon::subchats::{runtime::runtime, SubchatBrief, TempDataDir};
    use crate::types::Settings;
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    fn sub(tag: &str, cwd: &Path) -> (Arc<DaemonState>, String) {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let (main, sub) = (format!("{tag}-main"), format!("{tag}-sub"));
        st.registry.upsert_interactive(&main, cwd, "proj", "2026-11-05T00:00:00Z");
        st.registry.upsert_interactive(&sub, cwd, "proj", "2026-11-05T00:00:00Z");
        st.registry.set_subchat_of(&sub, Some(main));
        (st, sub)
    }

    fn brief(sub: &str, patch: Value) {
        let mut v = json!({"parent": "m", "writes": false, "review": false});
        for (k, val) in patch.as_object().unwrap() {
            v[k] = val.clone();
        }
        let b: SubchatBrief = serde_json::from_value(v).unwrap();
        crate::sessions::chat_config::set_subchat(sub, Some(b));
    }

    /// One call and its result, as two transcript lines stamped `at`.
    fn call(id: &str, tool: &str, input: Value, failed: bool, at: &str) -> [Value; 2] {
        [
            json!({"type": "assistant", "timestamp": at, "message": {"content": [{"type": "tool_use", "id": id, "name": format!("mcp__cc_conductor__{tool}"), "input": input}]}}),
            json!({"type": "user", "timestamp": at, "message": {"content": [{"type": "tool_result", "tool_use_id": id, "is_error": failed, "content": "ok"}]}}),
        ]
    }

    const AT: &str = "2026-12-02T16:00:00.000Z";

    fn shown(id: &str) -> [Value; 2] {
        call(id, "show_preview", json!({"slug": "board-a"}), false, AT)
    }

    fn asked(id: &str) -> [Value; 2] {
        call(id, "ask_user_question", json!({"questions": []}), false, AT)
    }

    fn transcript(dir: &Path, calls: &[[Value; 2]]) -> PathBuf {
        let path = dir.join("t.jsonl");
        let lines: Vec<String> = calls.iter().flatten().map(Value::to_string).collect();
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    fn args() -> FinishArgs {
        FinishArgs {
            verdict: Some("Board is up".into()),
            text: Some("The board is shown".into()),
            decided: vec!["nothing".into()],
            ruled_out: vec!["nothing".into()],
            learned: vec!["nothing".into()],
            ..FinishArgs::default()
        }
    }

    async fn finish(tag: &str, patch: Value, calls: &[[Value; 2]], args: FinishArgs) -> Result<String, String> {
        let _data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let (st, id) = sub(tag, dir.path());
        brief(&id, patch);
        let r = request_finish_with(&st, &id, args, Some(transcript(dir.path(), calls))).await;
        assert_eq!(runtime().finish_pending(&id), r.is_ok(), "a refusal parks nothing");
        r
    }

    /// The incident: a read-only mockup sub of kind plan showed its board and
    /// called finish with a move for Joe, and no card.
    #[tokio::test]
    async fn a_sub_that_showed_a_page_and_asked_nothing_is_refused_with_both_fixes() {
        let mut a = args();
        a.your_move = Some(vec!["Pick the layout on the board".into()]);
        let e = finish("aw-refused", json!({"kind": "plan"}), &[shown("p1")], a).await.unwrap_err();
        assert!(e.contains("board-a") && e.contains("ask_user_question") && e.contains("nothing_waits_on_joe"), "{e}");
        assert!(!e.contains('\u{2014}'));
    }

    #[tokio::test]
    async fn a_region_of_the_shared_mockup_counts_as_a_shown_design() {
        let part = call("m1", "shared_mockup", json!({"action": "part", "slug": "page-x"}), false, AT);
        let e = finish("aw-mockup", json!({"writes": true, "kind": "build"}), &[part], args()).await.unwrap_err();
        assert!(e.contains("page-x"), "{e}");
    }

    #[tokio::test]
    async fn a_card_asked_after_the_page_lets_the_finish_through() {
        finish("aw-answered", json!({"kind": "plan"}), &[shown("p1"), asked("q1")], args()).await.unwrap();
    }

    #[tokio::test]
    async fn a_card_from_before_the_newest_page_or_a_refused_card_does_not_count() {
        let old = finish("aw-stale", json!({"kind": "plan"}), &[shown("p1"), asked("q1"), shown("p2")], args()).await;
        assert!(old.is_err(), "{old:?}");
        let failed = call("q2", "ask_user_question", json!({}), true, AT);
        let r = finish("aw-failedcard", json!({"kind": "plan"}), &[shown("p1"), failed], args()).await;
        assert!(r.is_err(), "{r:?}");
    }

    #[tokio::test]
    async fn saying_nothing_waits_lets_it_through_and_is_kept_on_the_record() {
        let _data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let (st, id) = sub("aw-nothing", dir.path());
        brief(&id, json!({"kind": "research"}));
        let mut a = args();
        a.nothing_waits_on_joe = Some("The page only reports the measurements".into());
        request_finish_with(&st, &id, a, Some(transcript(dir.path(), &[shown("p1")]))).await.unwrap();
        let record = runtime().take_pending_finish(&id).unwrap();
        assert_eq!(record.nothing_waits_on_joe.as_deref(), Some("The page only reports the measurements"));
    }

    #[tokio::test]
    async fn a_sub_that_showed_nothing_or_whose_page_failed_is_not_stopped() {
        finish("aw-noshow", json!({"kind": "research"}), &[], args()).await.unwrap();
        let failed = call("p1", "show_preview", json!({"slug": "x"}), true, AT);
        finish("aw-failedshow", json!({"kind": "plan"}), &[failed], args()).await.unwrap();
    }

    /// A question or a rating may put its long answer on a page: nothing to approve.
    #[tokio::test]
    async fn a_read_only_question_or_rating_sub_is_not_refused_for_its_page() {
        finish("aw-question", json!({"kind": "talk", "question": "Why is it slow?"}), &[shown("p1")], args()).await.unwrap();
        // Its own answer card spends the brief's question before the finish.
        let rating = call("s1", "send_message", json!({"kind": "rating"}), false, AT);
        finish("aw-rating", json!({"kind": "review"}), &[shown("p1"), rating], args()).await.unwrap();
        let answer = call("s2", "send_message", json!({"kind": "answer"}), false, AT);
        finish("aw-answer", json!({"kind": "talk"}), &[answer, shown("p1")], args()).await.unwrap();
    }

    #[tokio::test]
    async fn the_question_exemption_ends_at_a_plan_a_writer_or_a_move_for_joe() {
        let plan = finish("aw-plan-q", json!({"kind": "plan", "question": "How would it look?"}), &[shown("p1")], args()).await;
        assert!(plan.is_err(), "{plan:?}");
        let writer = finish("aw-writer-q", json!({"kind": "build", "writes": true, "question": "How would it look?"}), &[shown("p1")], args()).await;
        assert!(writer.is_err(), "{writer:?}");
        for (tag, field) in [("aw-move-q", true), ("aw-wait-q", false)] {
            let mut a = args();
            let rows = Some(vec!["Pick one".to_string()]);
            if field {
                a.your_move = rows;
            } else {
                a.waiting_on = rows;
            }
            let r = finish(tag, json!({"kind": "talk", "question": "Which?"}), &[shown("p1")], a).await;
            assert!(r.is_err(), "{tag}: {r:?}");
        }
    }

    /// A page of an earlier, committed round was dealt with by that finish.
    #[tokio::test]
    async fn a_page_from_before_the_last_committed_finish_is_not_asked_about_again() {
        let data = TempDataDir::new();
        let dir = tempfile::tempdir().unwrap();
        let (st, id) = sub("aw-round", dir.path());
        brief(&id, json!({"kind": "plan"}));
        let record = FinishRecord { sub_id: id.clone(), round: 1, finished_at: "2026-12-02T17:00:00+00:00".into(), ..FinishRecord::default() };
        write_record_in(&crate::settings::paths::data_dir().unwrap(), &record).unwrap();
        let t = transcript(dir.path(), &[shown("p1")]);
        request_finish_with(&st, &id, args(), Some(t)).await.unwrap();
        runtime().reset(&id);
        let later = call("p2", "show_preview", json!({"slug": "board-b"}), false, "2026-12-02T18:00:00.000Z");
        let t = transcript(dir.path(), &[shown("p1"), later]);
        let e = request_finish_with(&st, &id, args(), Some(t)).await.unwrap_err();
        assert!(e.contains("board-b"), "{e}");
        drop(data);
    }

    #[test]
    fn the_reason_is_optional_trimmed_and_capped() {
        let base = json!({"decided": ["a"], "ruled_out": ["b"], "learned": ["c"]});
        assert_eq!(FinishArgs::parse(&base).unwrap().nothing_waits_on_joe, None);
        let with = |v: Value| {
            let mut b = base.clone();
            b["nothing_waits_on_joe"] = v;
            FinishArgs::parse(&b)
        };
        assert_eq!(with(json!("  ")).unwrap().nothing_waits_on_joe, None);
        assert_eq!(with(json!(" a rating ")).unwrap().nothing_waits_on_joe.as_deref(), Some("a rating"));
        assert!(with(json!(true)).unwrap_err().contains("nothing_waits_on_joe must be a string"));
        assert!(with(json!("x".repeat(201))).unwrap_err().contains("over 200"));
    }
}
