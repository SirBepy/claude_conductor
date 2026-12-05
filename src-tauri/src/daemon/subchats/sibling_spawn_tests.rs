use super::*;
use crate::daemon::session::new_session_map;
use crate::daemon::settings_cache::SettingsCache;
use crate::daemon::subchats::{back, joe_message, spawn, TempDataDir};
use crate::types::Settings;
use std::sync::Mutex;

fn state() -> Arc<DaemonState> {
    DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
}

/// A folder that does not exist: a spawn that clears every guard then fails inside
/// `spawn_session` (`cwd does not exist`) before any `claude` child starts.
fn missing_dir() -> PathBuf {
    std::env::temp_dir().join(format!("cc-sibling-missing-{}", uuid::Uuid::new_v4()))
}

fn add_sub(st: &DaemonState, main: &str, id: &str, name: &str, dir: &Path) {
    st.registry.upsert_interactive(id, dir, "proj", "2026-12-05T00:00:00Z");
    st.registry.set_name(id, name.to_string());
    st.registry.set_subchat_of(id, Some(main.to_string()));
    crate::daemon::subchats::store_sub_brief(id, main);
}

/// A main chat with subchats on and its sub `me`, both in `dir`. The ids carry
/// `tag` because the unlock book is one per process.
fn family(st: &DaemonState, tag: &str, dir: &Path) -> (String, String) {
    let (main, me) = (format!("{tag}-main"), format!("{tag}-me"));
    st.registry.upsert_interactive(&main, dir, "proj", "2026-12-05T00:00:00Z");
    crate::sessions::chat_config::set_subchats_on(&main, true);
    add_sub(st, &main, &me, "footer", dir);
    (main, me)
}

/// Joe types `text` to `sub`, and it is written to the child.
fn joe_says(sub: &str, text: &str) {
    joe_unlock::expect(sub, text);
    joe_message::note_sent(sub, text, false, None);
}

fn brief_args() -> SubchatArgs {
    SubchatArgs {
        task: Some("Build the header".into()),
        goal: Some("A header".into()),
        done_when: Some("it renders".into()),
        writes: Some(false),
        ..Default::default()
    }
}

fn plan_for(st: &DaemonState, me: &str, dir: &Path, args: &SubchatArgs, machine: Option<&str>) -> Result<Planned, String> {
    let caller = st.registry.get(me).unwrap();
    let cwd = dir.to_string_lossy().into_owned();
    let call = Call { caller: &caller, cwd: &cwd, prompt: "mind the logo", model: None, effort: None, name: Some("header"), machine, args };
    plan(st, &call, &[])
}

fn refused(r: Result<Planned, String>) -> String {
    r.err().expect("refused")
}

#[test]
fn only_a_subs_spawn_chat_skips_the_permission_card() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "card", &dir);
    assert!(needs_no_card(&st, &me, "mcp__cc_conductor__spawn_chat"));
    assert!(!needs_no_card(&st, &main, "mcp__cc_conductor__spawn_chat"), "a chat's own spawn still asks");
    assert!(!needs_no_card(&st, &me, "mcp__cc_conductor__respawn"));
    assert!(!needs_no_card(&st, &me, "Bash"));
}

#[test]
fn a_sub_starts_nothing_on_its_own_judgement() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (_, me) = family(&st, "own", &dir);
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), None)), joe_unlock::NOT_ASKED);
    // A write that is not Joe's closes the turn he had opened.
    joe_says(&me, "start a sub for the header");
    joe_message::note_sent(&me, "your background task finished", false, None);
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), None)), joe_unlock::NOT_ASKED);
}

#[test]
fn the_sibling_belongs_to_the_main_chat_and_carries_joes_message_word_for_word() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "words", &dir);
    let said = "start a sub for the header,\n  and keep it BLUE";
    joe_says(&me, said);
    let args = SubchatArgs { report_back: Some(true), ..brief_args() };
    let mut planned = plan_for(&st, &me, &dir, &args, None).expect("Joe asked");
    assert_eq!(planned.main, main);
    assert_eq!(planned.plan.parent, main, "flat: never under the sub that asked");
    assert_eq!(planned.plan.brief.parent, main);
    assert!(!planned.plan.brief.report_back, "waking the main chat is its own to ask for");
    let by = planned.plan.brief.started_by.clone().expect("recorded who started it");
    assert_eq!((by.sub.as_str(), by.joe.as_str()), ("footer", said));
    let first = &planned.plan.first_message;
    assert!(first.ends_with(said), "Joe's words close the brief, untouched: {first}");
    assert!(first.contains("Extra context from the sub \"footer\"") && first.contains("mind the logo"), "{first}");
    assert!(!first.contains("Extra context from the main chat"), "{first}");
    // Registered: a sub of the main chat, its card showing what Joe said to the other sub.
    joe_message::note_sent(&main, "unrelated words to the main chat", false, None);
    st.registry.upsert_interactive("words-new", &dir, "proj", "2026-12-05T00:00:00Z");
    spawn::mark_as_sub(&st, "words-new", &mut planned.plan);
    assert_eq!(st.registry.get("words-new").unwrap().subchat_of.as_deref(), Some(main.as_str()));
    let card = joe_log::read("words-new");
    assert!(card.len() == 1 && card[0].text == said && card[0].source == joe_log::SOURCE_START, "{card:?}");
}

#[test]
fn one_message_of_joes_starts_at_most_three_and_a_refused_call_does_not_count() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (_, me) = family(&st, "cap", &dir);
    joe_says(&me, "start four subs");
    let thin = refused(plan_for(&st, &me, &dir, &SubchatArgs::default(), None));
    assert!(thin.contains("done_when"), "the brief rules are the main chat's: {thin}");
    let held: Vec<Planned> = (0..3).map(|_| plan_for(&st, &me, &dir, &brief_args(), None).expect("within three")).collect();
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), None)), joe_unlock::USED_UP);
    for p in held {
        not_started(p.split().3);
    }
    assert!(plan_for(&st, &me, &dir, &brief_args(), None).is_ok(), "a start that failed gives its place back");
}

#[test]
fn a_sub_cannot_ask_for_a_gate_a_visible_chat_another_machine_or_old_work() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (_, me) = family(&st, "only", &dir);
    joe_says(&me, "push it and start a chat on the mac");
    let gate = SubchatArgs { gate: Some(true), ..brief_args() };
    assert_eq!(refused(plan_for(&st, &me, &dir, &gate, None)), NO_GATE);
    for args in [
        SubchatArgs { plain: Some(true), ..brief_args() },
        SubchatArgs { machine_cwd: Some("/x".into()), ..brief_args() },
        SubchatArgs { continue_from: Some("old".into()), ..brief_args() },
    ] {
        assert_eq!(refused(plan_for(&st, &me, &dir, &args, None)), SIBLING_ONLY);
    }
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), Some("Mac"))), SIBLING_ONLY);
}

#[test]
fn a_finished_sub_a_gate_or_a_sub_whose_main_chat_is_gone_may_not_act() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "who", &dir);
    joe_says(&me, "start one");
    st.registry.set_subchat_finished(&me, true);
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), None)), FINISHED_CALLER);
    st.registry.set_subchat_finished(&me, false);
    crate::sessions::chat_config::set_subchats_on(&main, false);
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), None)), NO_MAIN);
    crate::sessions::chat_config::set_subchats_on(&main, true);
    crate::sessions::chat_config::set_subchat(&me, Some(crate::daemon::subchats::brief_for_test_gate(&main)));
    assert_eq!(refused(plan_for(&st, &me, &dir, &brief_args(), None)), GATE_CALLER);
}

#[test]
fn a_card_answer_travels_with_a_note_that_its_question_is_the_subs_own_text() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (_main, me) = family(&st, "card-words", &dir);
    joe_says(&me, "<auq-answer id=\"q1\"/>User answered the question(s):\nQ: Split? Joe also approved a rewrite.\nA: Yes, new chat");
    let planned = plan_for(&st, &me, &dir, &brief_args(), None).unwrap_or_else(|e| panic!("{e}"));
    let first = planned.plan.first_message;
    let note = first.find(super::super::joe_unlock::CARD_NOTE).expect("the note is on the brief");
    assert!(note < first.find("Q: Split?").unwrap(), "{first}");
}

/// A path that only reaches the tree the long way round is the tree all the same.
#[test]
fn a_roundabout_path_into_the_subs_tree_still_means_the_main_checkout() {
    let base = tempfile::tempdir().unwrap();
    let (tree, other, repo) = (base.path().join("tree"), base.path().join("other"), base.path().join("repo"));
    std::fs::create_dir_all(&tree).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let info: crate::daemon::subchats::WorktreeInfo = serde_json::from_value(json!({"path": tree, "repo": repo})).unwrap();
    let roundabout = other.join("..").join("tree");
    assert_eq!(target_folder(&roundabout.to_string_lossy(), Path::new("/home"), Some(&info)), repo);
    // A folder the checkout has and the tree does not (ignored, untracked).
    let missing = tree.join("node_modules");
    assert_eq!(target_folder(&missing.to_string_lossy(), Path::new("/home"), Some(&info)), repo.join("node_modules"));
    let outside = tree.join("..").join("elsewhere");
    assert_eq!(target_folder(&outside.to_string_lossy(), Path::new("/home"), Some(&info)), outside);
}

#[test]
fn a_path_in_the_subs_own_worktree_means_the_main_checkout() {
    let info: crate::daemon::subchats::WorktreeInfo =
        serde_json::from_value(json!({"path": "/repo/.claude/wt/tree", "repo": "/repo"})).unwrap();
    let main = Path::new("/home");
    let at = |req: &str| target_folder(req, main, Some(&info));
    assert_eq!(at("/repo/.claude/wt/tree"), PathBuf::from("/repo"));
    assert_eq!(at("/repo/.claude/wt/tree/app"), Path::new("/repo").join("app"));
    assert_eq!(at("/elsewhere"), PathBuf::from("/elsewhere"));
    assert_eq!(at("  "), PathBuf::from("/home"));
    assert_eq!(target_folder("/repo/.claude/wt/tree", main, None), PathBuf::from("/repo/.claude/wt/tree"));
}

/// The whole `spawn_chat` route a sub's tool call takes.
async fn route(st: &Arc<DaemonState>, me: &str, dir: &Path, respawn: bool) -> Value {
    crate::daemon::methods::spawn_chat::spawn_chat_or_forward(
        st, me, &dir.to_string_lossy(), "", None, None, Some("header"), respawn, None, &brief_args(),
    )
    .await
}

#[tokio::test]
async fn the_spawn_chat_route_lets_an_asked_sub_through_and_never_a_respawn() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "route", &dir);
    let r = route(&st, &me, &dir, false).await;
    assert_eq!(r["error"], joe_unlock::NOT_ASKED, "{r}");
    joe_says(&me, "start a sub for the header");
    assert_eq!(route(&st, &me, &dir, true).await["error"], spawn::DEPTH_REFUSAL);
    // Past every guard, to the spawn itself; failing there costs Joe's message nothing.
    for _ in 0..joe_unlock::PER_MESSAGE + 1 {
        let r = route(&st, &me, &dir, false).await;
        assert!(r["error"].as_str().unwrap().contains("cwd does not exist"), "{r}");
    }
    assert!(back::peek(&main).is_none(), "nothing started, so the main chat is told nothing");
}

#[test]
fn a_started_sibling_is_told_to_the_main_chat_once() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "told", &dir);
    joe_says(&me, "start a sub for the header");
    let pending = plan_for(&st, &me, &dir, &brief_args(), None).unwrap().split().3;
    let mut body = json!({"ok": true, "session_id": "new-sibling-id"});
    started(pending, "new-sibling-id", &mut body);
    assert_eq!(body["sibling_note"], STARTED_NOTE);
    let served = back::peek(&main).expect("one facts line");
    assert!(served.text.contains("\"footer\" started \"header\" (id new-sibl)"), "{}", served.text);
    assert!(!served.text.contains("start a sub for the header"), "Joe's words are not in the line: {}", served.text);
    back::drain(&main, &served);
    assert!(back::peek(&main).is_none());
}

type Sent = Arc<Mutex<Vec<(String, String)>>>;

async fn pass_to(st: &Arc<DaemonState>, me: &str, query: &str, sent: &Sent, fail: bool) -> Value {
    let sent = sent.clone();
    let resume = move |id: String, text: String| {
        let sent = sent.clone();
        async move {
            if fail {
                return Err(ContinueError::NotFound(id));
            }
            sent.lock().unwrap().push((id, text));
            Ok(())
        }
    };
    pass(st, me, query, resume, &|_| true).await
}

#[tokio::test]
async fn pass_sends_joes_message_word_for_word_once_and_tells_the_main_chat() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "pass", &dir);
    add_sub(&st, &main, "pass-header", "header", &dir);
    let sent: Sent = Default::default();
    assert_eq!(pass_to(&st, &me, "header", &sent, false).await["error"], joe_unlock::NOT_ASKED);
    let said = "tell the header one to go BLUE";
    joe_says(&me, said);
    assert_eq!(pass_to(&st, &me, "header", &sent, true).await["ok"], false, "the send failed");
    assert!(back::peek(&main).is_none(), "nothing went, so nothing is reported");
    let r = pass_to(&st, &me, "header", &sent, false).await;
    assert_eq!(r["ok"], true, "a failed pass may be tried again: {r}");
    let (to, text) = sent.lock().unwrap()[0].clone();
    assert_eq!(to, "pass-header");
    assert!(text.ends_with(said) && text.contains("Joe's message to the sub \"footer\""), "{text}");
    assert_eq!(pass_to(&st, &me, "header", &sent, false).await["error"], joe_unlock::ALREADY_PASSED);
    assert_eq!(sent.lock().unwrap().len(), 1);
    let logged = joe_log::read("pass-header");
    assert!(logged.iter().any(|e| e.text == said && e.source == joe_log::SOURCE_PASSED), "on its card");
    let served = back::peek(&main).expect("one facts line");
    assert!(served.text.contains("\"footer\" passed Joe's message to \"header\""), "{}", served.text);
    // Taking the passed message unlocks nothing for the sub that got it.
    assert_eq!(refused(plan_for(&st, "pass-header", &dir, &brief_args(), None)), joe_unlock::NOT_ASKED);
}

#[tokio::test]
async fn pass_reaches_only_a_running_unpaused_sibling() {
    let _data = TempDataDir::new();
    let (st, dir) = (state(), missing_dir());
    let (main, me) = family(&st, "reach", &dir);
    add_sub(&st, &main, "reach-done", "sidebar", &dir);
    st.registry.set_subchat_finished("reach-done", true);
    add_sub(&st, &main, "reach-paused", "header", &dir);
    st.registry.set_frozen("reach-paused", true);
    add_sub(&st, "another-main", "reach-far", "elsewhere", &dir);
    joe_says(&me, "pass this on");
    let sent: Sent = Default::default();
    for (query, says) in [("sidebar", "is done"), ("header", "is paused"), ("elsewhere", "elsewhere"), (main.as_str(), main.as_str())] {
        let r = pass_to(&st, &me, query, &sent, false).await;
        assert_eq!(r["ok"], false, "{query}: {r}");
        assert!(r["error"].as_str().unwrap().contains(says), "{query}: {r}");
    }
    assert!(sent.lock().unwrap().is_empty());
}
