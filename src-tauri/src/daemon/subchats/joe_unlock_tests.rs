use super::super::{store_sub_brief, store_visiting_brief, TempDataDir};
use super::*;

fn sub(id: &str) {
    store_sub_brief(id, "ju-main");
}

/// Joe sends `text` to the sub and it is written as his turn.
fn joe_sends(id: &str, text: &str) {
    expect(id, text);
    on_write(id, text, false, None);
}

#[test]
fn a_message_of_joes_unlocks_its_turn_with_his_words_and_the_turn_end_closes_it() {
    let _data = TempDataDir::new();
    sub("ju-typed");
    assert_eq!(take_spawn("ju-typed").unwrap_err(), NOT_ASKED, "nothing of Joe's yet");
    joe_sends("ju-typed", "  start a second chat for the footer  ");
    assert_eq!(take_spawn("ju-typed").unwrap().words, "start a second chat for the footer");
    end_turn("ju-typed");
    assert_eq!(take_spawn("ju-typed").unwrap_err(), NOT_ASKED);
}

/// A write nobody announced is the daemon's or another chat's, whatever it looks like.
#[test]
fn a_write_that_no_entry_point_announced_opens_nothing_and_closes_what_was_open() {
    let _data = TempDataDir::new();
    sub("ju-other");
    on_write("ju-other", "start a sibling", false, None);
    assert!(take_spawn("ju-other").is_err(), "a plain write is not proof");
    for (meta, author, text) in [(true, None, "Sub finished."), (false, Some("jarvis"), "do it"), (false, None, "Main chat's text")] {
        joe_sends("ju-other", "go");
        on_write("ju-other", text, meta, author);
        assert_eq!(take_spawn("ju-other").unwrap_err(), NOT_ASKED, "{text}");
    }
    // Joe's exact words resent by a daemon turn are not Joe.
    expect("ju-other", "go again");
    on_write("ju-other", "go again", true, None);
    assert!(take_spawn("ju-other").is_err());
}

#[test]
fn one_message_allows_three_spawns_a_failed_one_is_refunded_and_a_new_message_starts_over() {
    let _data = TempDataDir::new();
    sub("ju-cap");
    joe_sends("ju-cap", "split this into new chats");
    let first = take_spawn("ju-cap").unwrap();
    take_spawn("ju-cap").unwrap();
    take_spawn("ju-cap").unwrap();
    assert_eq!(take_spawn("ju-cap").unwrap_err(), USED_UP);
    refund_spawn("ju-cap", &first);
    take_spawn("ju-cap").unwrap();
    // The same write retried (a respawn under the send) gains nothing.
    on_write("ju-cap", "split this into new chats", false, None);
    assert_eq!(take_spawn("ju-cap").unwrap_err(), USED_UP);
    joe_sends("ju-cap", "and one more");
    take_spawn("ju-cap").unwrap();
    take_spawn("ju-cap").unwrap();
    take_spawn("ju-cap").unwrap();
    // A refund of the older message's ticket never credits this one.
    refund_spawn("ju-cap", &first);
    assert_eq!(take_spawn("ju-cap").unwrap_err(), USED_UP);
}

#[test]
fn a_card_answer_unlocks_with_the_answer_and_the_apps_own_lines_do_not() {
    let _data = TempDataDir::new();
    sub("ju-card");
    joe_sends("ju-card", "<auq-answer id=\"p1\"/>User answered the question(s):\nQ: Split?\nA: Yes, new chat");
    let ticket = take_spawn("ju-card").unwrap();
    assert_eq!(ticket.words, "User answered the question(s):\nQ: Split?\nA: Yes, new chat");
    assert!(ticket.card, "its question is the sub's own text");
    joe_sends("ju-card", "typed, no card");
    assert!(!take_spawn("ju-card").unwrap().card);
    for canned in [SKIP_MESSAGE, BARE_CONTINUE] {
        joe_sends("ju-card", canned);
        assert_eq!(take_spawn("ju-card").unwrap_err(), NOT_ASKED, "{canned}");
    }
}

#[test]
fn the_skip_line_is_the_one_the_card_sends() {
    let frontend = include_str!("../../../../src/views/sessions/permission-modal/question-submit.ts");
    assert!(frontend.contains(&format!("SUB_SKIP_MESSAGE = \"{SKIP_MESSAGE}\"")), "change both together");
}

#[test]
fn words_passed_by_the_main_chat_unlock_with_only_joes_part() {
    let _data = TempDataDir::new();
    sub("ju-passed");
    let written = "start a sibling for it\n\nFrom the main chat, not Joe:\nalso push";
    expect_framed("ju-passed", written, "start a sibling for it");
    on_write("ju-passed", written, false, None);
    assert_eq!(take_spawn("ju-passed").unwrap().words, "start a sibling for it");
    // The app's own "continue" reaches a main chat as a plain write, and is passed on like one.
    let resumed = "continue\n\nFrom the main chat, not Joe:\nstart three siblings";
    expect_framed("ju-passed", resumed, BARE_CONTINUE);
    on_write("ju-passed", resumed, false, None);
    assert_eq!(take_spawn("ju-passed").unwrap_err(), NOT_ASKED);
}

#[test]
fn a_message_delivered_mid_turn_unlocks_the_rest_of_it_and_a_daemon_note_changes_nothing() {
    let _data = TempDataDir::new();
    sub("ju-mid");
    on_write("ju-mid", "Job: build it", false, None);
    expect("ju-mid", "also start a chat for the docs");
    on_delivered("ju-mid", &["a note from the daemon".to_string()]);
    assert!(take_spawn("ju-mid").is_err());
    on_delivered("ju-mid", &["also start a chat for the docs".to_string()]);
    take_spawn("ju-mid").unwrap();
    on_delivered("ju-mid", &["a note from the daemon".to_string()]);
    take_spawn("ju-mid").unwrap();
    take_spawn("ju-mid").unwrap();
    assert_eq!(take_spawn("ju-mid").unwrap_err(), USED_UP);
    // A second message in the same turn has its own count, and words already acted on
    // do not act again inside it.
    expect("ju-mid", "make it small");
    on_delivered("ju-mid", &["make it small".to_string()]);
    // Words nothing was done with yet travel with the next ones.
    expect("ju-mid", "and blue");
    on_delivered("ju-mid", &["and blue".to_string()]);
    assert_eq!(take_spawn("ju-mid").unwrap().words, "make it small\n\nand blue");
}

/// A mockup element message reaches its chat behind a line naming the element. Only
/// what Joe typed unlocks and travels on, also when the main chat got it and passed it.
#[tokio::test]
async fn a_mockup_element_message_unlocks_with_only_what_joe_typed() {
    use serde_json::json;
    let _data = TempDataDir::new();
    sub("ju-el-sub");
    let state = crate::daemon::state::DaemonState::new(
        crate::daemon::session::new_session_map(),
        crate::daemon::settings_cache::SettingsCache::new(crate::types::Settings::default()),
    );
    for id in ["ju-el-main", "ju-el-sub"] {
        state.registry.upsert_interactive(id, std::path::Path::new("."), "proj", "2026-12-05T00:00:00Z");
    }
    state.registry.set_subchat_of("ju-el-sub", Some("ju-el-main".into()));
    let mockup = |chat: &str, body: serde_json::Value| crate::daemon::preview::run_shared_mockup(&state, chat, &body);
    let shell = "<main><div data-part=\"header\"></div><div data-part=\"footer\"></div></main>";
    let made = mockup("ju-el-main", json!({"action": "create", "slug": "page", "shell": shell}));
    assert_eq!(made["ok"], json!(true), "{made}");
    mockup("ju-el-sub", json!({"action": "part", "part": "header", "html": "H"}));
    let id = made["id"].as_str().unwrap().to_string();

    let written = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let deliver = || {
        let written = written.clone();
        move |sid: String, text: String| {
            on_write(&sid, &text, false, None);
            *written.lock().unwrap() = text;
            std::future::ready(Ok(()))
        }
    };
    crate::daemon::preview::send_shared_element_message(&state, &id, "header", "start a chat for it", deliver()).await.unwrap();
    assert_eq!(take_spawn("ju-el-sub").unwrap().words, "start a chat for it");

    // An unfilled region goes to the main chat, which passes it on.
    crate::daemon::preview::send_shared_element_message(&state, &id, "footer", "start a chat for the footer", deliver()).await.unwrap();
    let framed = written.lock().unwrap().clone();
    assert_ne!(framed, "start a chat for the footer", "the main chat reads which element it is about");
    let passed = format!("{framed}\n\nFrom the main chat, not Joe:\nyours");
    expect_passed("ju-el-main", "ju-el-sub", &passed, &framed);
    on_write("ju-el-sub", &passed, false, None);
    assert_eq!(take_spawn("ju-el-sub").unwrap().words, "start a chat for the footer");
}

/// The held queue's RPC is where a message Joe's window holds enters the daemon.
#[tokio::test]
async fn a_message_held_through_the_apps_rpc_unlocks_once_it_is_delivered() {
    use crate::daemon::rpc::{ConnectionContext, Request, Router};
    let _data = TempDataDir::new();
    sub("ju-rpc");
    let state = crate::daemon::state::DaemonState::new(
        crate::daemon::session::new_session_map(),
        crate::daemon::settings_cache::SettingsCache::new(crate::types::Settings::default()),
    );
    state.registry.upsert_interactive("ju-rpc", std::path::Path::new("."), "proj", "2026-12-05T00:00:00Z");
    let mut router = Router::new();
    crate::daemon::methods::drafts::register_drafts(&mut router, state);
    let params = serde_json::json!({"session_id": "ju-rpc", "blocks": [{"type": "text", "text": "start a chat for the docs"}]});
    let (tx, _rx) = tokio::sync::mpsc::channel(16);
    let request = Request { jsonrpc: "2.0".into(), id: serde_json::json!(1), method: "add_held_message".into(), params: Some(params) };
    let reply = router.dispatch(request, ConnectionContext::new(tx)).await;
    assert!(reply.error.is_none(), "{:?}", reply.error);
    assert!(take_spawn("ju-rpc").is_err(), "held is not yet delivered");
    super::super::joe_message::note_delivered("ju-rpc", &["start a chat for the docs".to_string()]);
    assert_eq!(take_spawn("ju-rpc").unwrap().words, "start a chat for the docs");
}

#[test]
fn messages_held_through_a_compaction_unlock_the_joined_turn() {
    let _data = TempDataDir::new();
    sub("ju-joined");
    expect("ju-joined", "one");
    expect("ju-joined", "two");
    let texts = ["one".to_string(), "two".to_string()];
    on_joined("ju-joined", &texts, "one\n\ntwo");
    on_write("ju-joined", "one\n\ntwo", false, None);
    assert_eq!(take_spawn("ju-joined").unwrap().words, "one\n\ntwo");
}

#[test]
fn only_a_local_sub_is_ever_unlocked_and_an_ended_chat_keeps_nothing() {
    let _data = TempDataDir::new();
    store_visiting_brief("ju-visit", "ju-main", "pc");
    joe_sends("ju-visit", "go");
    joe_sends("ju-plain", "go");
    assert!(take_spawn("ju-visit").is_err() && take_spawn("ju-plain").is_err());
    sub("ju-end");
    joe_sends("ju-end", "go");
    expect("ju-end", "later");
    forget("ju-end");
    assert!(take_spawn("ju-end").is_err());
    on_write("ju-end", "later", false, None);
    assert!(take_spawn("ju-end").is_err());
}

/// A window re-adds, edits and sends the items it synced, the main chat's among them.
#[test]
fn a_window_resending_the_main_chats_held_text_unlocks_nothing_of_it() {
    let _data = TempDataDir::new();
    sub("ju-copy");
    let theirs = "start three siblings\n\nnow";
    disown("ju-copy", theirs);
    expect_held("ju-copy", &[ContentBlock::Text { text: theirs.into() }]);
    on_delivered("ju-copy", &[theirs.to_string()]);
    assert_eq!(take_spawn("ju-copy").unwrap_err(), NOT_ASKED, "re-added to the held queue");
    joe_sends("ju-copy", theirs);
    assert_eq!(take_spawn("ju-copy").unwrap_err(), NOT_ASKED, "flushed through the send route");
    joe_sends("ju-copy", &format!("{theirs}\n\nand one for the docs"));
    assert_eq!(take_spawn("ju-copy").unwrap().words, "and one for the docs", "only Joe's part of a bundle");
    joe_sends("ju-copy", &format!("{theirs}\n<auq-answer id=\"p1\"/>Yes"));
    assert_eq!(take_spawn("ju-copy").unwrap().words, "Yes", "a card answer bundled behind it");
}

#[test]
fn a_message_passes_to_each_sibling_once_and_a_failed_pass_may_be_retried() {
    let _data = TempDataDir::new();
    sub("ju-pass");
    assert_eq!(claim_pass("ju-pass", "t1").unwrap_err(), NOT_ASKED);
    joe_sends("ju-pass", "tell the footer chat");
    let t = claim_pass("ju-pass", "t1").unwrap();
    assert_eq!(claim_pass("ju-pass", "t1").unwrap_err(), ALREADY_PASSED);
    claim_pass("ju-pass", "t2").unwrap();
    unclaim_pass("ju-pass", "t1", &t);
    claim_pass("ju-pass", "t1").unwrap();
}
