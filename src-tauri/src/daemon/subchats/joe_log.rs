//! What Joe said to each sub, kept by the daemon so a card the sub writes can show the
//! message it answers (the Feed's Context fold).
//!
//! The daemon already holds every one of Joe's words that reaches a sub: the message that
//! started the job (`joe_message::latest` of the main chat at spawn), the message `subchat
//! send` copies word for word, what he typed to the sub itself (the sub peek, the Feed's
//! reply strip), and the answers he clicked on the sub's question cards. Asking the main
//! chat or the sub to quote the right part of his message would make the fold depend on a
//! model's habit; this record does not. A card is stamped when it is stored with the newest
//! message delivered before it (`stamp_in`), so the answer to a message and the message are
//! tied by order, not by what any chat wrote.
//!
//! One JSON line per message in `<data_dir>/subchats/<sub_id>.joe.jsonl`. Every field is
//! `#[serde(default)]` so a line written by another build still loads. Joe's words only: a
//! write into a sub counts as his unless the daemon says otherwise. The main chat's own text
//! (`subchat send`, a held follow-up, a merge note) goes through `continue_sub` or the held
//! queue's `hold_plain`, which call [`mark_not_joe`] first, and the daemon's own turns carry
//! `is_meta` or an author.

use super::card_log::{CardEntry, KIND_ANSWER, KIND_BLOCKER, KIND_FINISH, KIND_RATING};
use crate::types::now_epoch_ms as now_ms;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The message that started the job: Joe's newest message to the main chat when it spawned the sub.
pub const SOURCE_START: &str = "start";
/// Joe's message that `subchat send` copied to the sub.
pub const SOURCE_PASSED: &str = "passed";
/// Joe typed it into the sub himself (its peek, the Feed's reply strip, a held message).
pub const SOURCE_TYPED: &str = "typed";
/// Joe's click on one of the sub's question cards.
pub const SOURCE_CARD: &str = "card";

/// What one message keeps: a pasted log in Joe's message would only make the fold slower to draw.
const TEXT_MAX: usize = 8000;
/// How many of a sub's messages are read back; older ones are not worth a fold.
const KEEP: usize = 200;

/// One message Joe's words reached a sub in.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct JoeEntry {
    /// Unix milliseconds the sub was given it.
    #[serde(default)]
    pub at: i64,
    #[serde(default)]
    pub text: String,
    /// [`SOURCE_START`], [`SOURCE_PASSED`], [`SOURCE_TYPED`] or [`SOURCE_CARD`].
    #[serde(default)]
    pub source: String,
}

/// Serializes the read-check-append, so two paths seeing one delivery record it once.
static LOCK: Mutex<()> = Mutex::new(());

fn path_in(root: &Path, sub_id: &str) -> Option<PathBuf> {
    if sub_id.is_empty() || sub_id.contains(['/', '\\', '.']) {
        return None;
    }
    Some(root.join("subchats").join(format!("{sub_id}.joe.jsonl")))
}

/// The messages Joe gave `sub_id`, oldest first (the last [`KEEP`]). A line that does not
/// parse is skipped rather than failing the record.
pub fn read_in(root: &Path, sub_id: &str) -> Vec<JoeEntry> {
    let Some(path) = path_in(root, sub_id) else { return Vec::new() };
    let Ok(raw) = std::fs::read_to_string(path) else { return Vec::new() };
    let mut all: Vec<JoeEntry> = raw.lines().filter_map(|l| serde_json::from_str(l).ok()).filter(|e: &JoeEntry| !e.text.is_empty()).collect();
    if all.len() > KEEP {
        all.drain(..all.len() - KEEP);
    }
    all
}

/// [`read_in`] under the data folder.
pub fn read(sub_id: &str) -> Vec<JoeEntry> {
    crate::settings::paths::data_dir().map(|r| read_in(&r, sub_id)).unwrap_or_default()
}

/// Two records of the same words this close together are one delivery seen by two paths.
const SAME_WITHIN_MS: i64 = 5_000;

/// Appends one message. A blank text, or the text just recorded for this sub a moment ago
/// (one delivery seen by two paths), adds nothing; the same words sent again later are a new message.
pub fn record_in(root: &Path, sub_id: &str, text: &str, source: &str, at: i64) {
    let text: String = text.trim().chars().take(TEXT_MAX).collect();
    let Some(path) = path_in(root, sub_id) else { return };
    if text.is_empty() {
        return;
    }
    let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    if read_in(root, sub_id).last().is_some_and(|l| l.text == text && (at - l.at).abs() < SAME_WITHIN_MS) {
        return;
    }
    let entry = JoeEntry { at, text, source: source.to_string() };
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(path.parent().unwrap_or(root))?;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
        writeln!(f, "{}", serde_json::to_string(&entry).map_err(std::io::Error::other)?)
    };
    if let Err(e) = write() {
        log::warn!("subchats: could not record Joe's message to {sub_id}: {e}");
    }
}

/// Records a message Joe's words reached `sub_id` in, now.
pub fn record(sub_id: &str, text: &str, source: &str) {
    if let Ok(root) = crate::settings::paths::data_dir() {
        record_in(&root, sub_id, text, source, now_ms());
    }
}

/// The message a card written at `ts` most likely answers: the newest one delivered to the
/// sub at or before it.
pub fn answered_in(root: &Path, sub_id: &str, ts: i64) -> Option<JoeEntry> {
    read_in(root, sub_id).into_iter().rev().find(|e| e.at <= ts)
}

/// Whether a card of this kind answers something Joe said to its sub, and so carries the
/// message in its fold: the answer, the rating, the blocker and a finish that answers a
/// question. A card the app drew about the sub (`by_app`) is nobody's reply.
fn answers_joe(entry: &CardEntry) -> bool {
    if entry.by_app || entry.sub_id.is_none() {
        return false;
    }
    match entry.kind.as_str() {
        KIND_ANSWER | KIND_RATING | KIND_BLOCKER => true,
        KIND_FINISH => entry.question.as_deref().is_some_and(|q| !q.trim().is_empty()),
        _ => false,
    }
}

/// Fills the card's `joe` with the message it answers, or `started_for` with the sub's task
/// line when the sub never had a message of Joe's. Run when the card is stored.
pub fn stamp_in(root: &Path, entry: &mut CardEntry) {
    // A card that arrives already stamped (a peer machine's, stamped from the record of the machine its
    // sub runs on) keeps that stamp: this machine's record of that sub is empty or stale.
    if !answers_joe(entry) || entry.joe.is_some() || entry.started_for.is_some() {
        return;
    }
    let Some(sub_id) = entry.sub_id.clone() else { return };
    match answered_in(root, &sub_id, entry.ts) {
        Some(m) => entry.joe = Some(m),
        None => entry.started_for = super::routing::sub_task(&sub_id),
    }
}

/// Text the daemon or the main chat is about to write into a sub, by (sub, text, when). The
/// write's own tap ([`on_write`], [`on_delivered`]) finds it here and does not count it as his.
static NOT_JOE: Mutex<VecDeque<(String, String, i64)>> = Mutex::new(VecDeque::new());

/// A text that was never delivered (the sub ended first) must not be mistaken for a later
/// message of Joe's with the same words, nor pile up.
const NOT_JOE_TTL_MS: i64 = 10 * 60_000;
const NOT_JOE_MAX: usize = 200;

/// Says the next write of `text` into `sub_id` is not Joe's: it is the main chat's own words
/// or a daemon note. Called before the text is written or held.
pub fn mark_not_joe(sub_id: &str, text: &str) {
    let now = now_ms();
    let mut q = NOT_JOE.lock().unwrap_or_else(|p| p.into_inner());
    q.retain(|(s, t, at)| now - at < NOT_JOE_TTL_MS && !(s == sub_id && t == text));
    // One mark per (sub, text): a held text is marked when held and again when its flush sends it,
    // and the single write that follows consumes only one, so a duplicate would linger and swallow
    // a later identical message of Joe's.
    if q.len() >= NOT_JOE_MAX {
        q.pop_front();
    }
    q.push_back((sub_id.to_string(), text.to_string(), now));
}

/// Withdraws a [`mark_not_joe`] whose write failed, so the same words typed later by Joe count.
pub fn unmark_not_joe(sub_id: &str, text: &str) {
    take_not_joe(sub_id, text);
}

fn take_not_joe(sub_id: &str, text: &str) -> bool {
    let mut q = NOT_JOE.lock().unwrap_or_else(|p| p.into_inner());
    match q.iter().position(|(s, t, _)| s == sub_id && t == text) {
        Some(i) => {
            q.remove(i);
            true
        }
        None => false,
    }
}

/// What the daemon itself writes to a chat that is not `is_meta`: the "continue" a restart
/// sends to an interrupted turn.
const DAEMON_PLAIN_TEXTS: [&str; 1] = ["continue"];

/// Joe's words in a write of `text`: a plain message, or the answer to a question card
/// (`<auq-answer id=".."/>` leads the clicked one, `<auq-extra>` his note beside it), which
/// reads as the sentences after the tag. `None` for nothing but a tag.
pub(super) fn classify(text: &str) -> Option<(String, &'static str)> {
    let t = text.trim_start();
    let (body, source) = match t.strip_prefix("<auq-answer").or_else(|| t.strip_prefix("<auq-extra")) {
        Some(rest) => (rest.split_once("/>").map_or(rest, |(_, after)| after), SOURCE_CARD),
        None => (text, SOURCE_TYPED),
    };
    let body = body.trim();
    (!body.is_empty()).then(|| (body.to_string(), source))
}

/// Whether `session_id` is a sub that runs here (a visiting sub's cards are drawn on its home,
/// which keeps its own record of what the home's main chat passed on).
pub(super) fn is_local_sub(session_id: &str) -> bool {
    crate::sessions::chat_config::get(session_id).and_then(|c| c.subchat).is_some_and(|b| b.home.is_none())
}

fn is_daemon_text(text: &str) -> bool {
    // The first message of a sub is its brief, composed by the daemon from the main chat's words.
    text.starts_with("Job: ") || DAEMON_PLAIN_TEXTS.contains(&text.trim())
}

/// Every message written into a chat's child (`joe_message::note_sent`): kept when the chat is
/// a sub and the text is Joe's.
pub fn on_write(session_id: &str, text: &str, is_meta: bool, author: Option<&str>) {
    if is_meta || author.is_some() {
        return;
    }
    if !is_local_sub(session_id) || take_not_joe(session_id, text) || is_daemon_text(text) {
        return;
    }
    if let Some((body, source)) = classify(text) {
        record(session_id, &body, source);
    }
}

/// Held messages the mid-turn hook delivered into a running sub (`joe_message::note_delivered`).
/// The queue also holds the main chat's follow-ups and daemon notes, which [`mark_not_joe`] named
/// when they were held.
pub fn on_delivered(session_id: &str, texts: &[String]) {
    if !is_local_sub(session_id) {
        return;
    }
    for text in texts {
        if take_not_joe(session_id, text) || is_daemon_text(text) {
            continue;
        }
        if let Some((body, source)) = classify(text) {
            record(session_id, &body, source);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_kept_in_order_and_the_one_before_a_time_is_the_one_it_answers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        record_in(root, "sub-a", "first", SOURCE_START, 1_000);
        record_in(root, "sub-a", "  second  ", SOURCE_TYPED, 2_000);
        record_in(root, "sub-a", "third", SOURCE_PASSED, 3_000);
        let all = read_in(root, "sub-a");
        assert_eq!(all.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(), ["first", "second", "third"], "oldest first, trimmed");
        assert_eq!(answered_in(root, "sub-a", 2_500).unwrap().text, "second", "the newest delivered before the card");
        assert_eq!(answered_in(root, "sub-a", 3_000).unwrap().text, "third", "a message at the same instant counts as delivered");
        assert_eq!(answered_in(root, "sub-a", 500), None, "nothing was delivered before it");
        assert_eq!(answered_in(root, "sub-b", 9_999), None, "another sub has its own record");
    }

    #[test]
    fn a_blank_text_a_path_like_id_and_an_immediate_repeat_record_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        record_in(root, "sub-a", "  \n", SOURCE_TYPED, 1_000);
        record_in(root, "../evil", "x", SOURCE_TYPED, 1_000);
        record_in(root, "a.b", "x", SOURCE_TYPED, 1_000);
        assert!(read_in(root, "sub-a").is_empty());
        assert!(!root.join("evil.joe.jsonl").exists() && !root.join("subchats").join("a.b.joe.jsonl").exists());
        record_in(root, "sub-a", "yes", SOURCE_TYPED, 1_000);
        record_in(root, "sub-a", "yes", SOURCE_TYPED, 2_000);
        record_in(root, "sub-a", "yes", SOURCE_TYPED, 600_000);
        record_in(root, "sub-a", "no", SOURCE_TYPED, 700_000);
        assert_eq!(read_in(root, "sub-a").iter().map(|e| e.text.as_str()).collect::<Vec<_>>(), ["yes", "yes", "no"], "one delivery seen twice is one message, the same words sent again later are a second");
    }

    #[test]
    fn a_line_another_build_wrote_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let path = path_in(root, "sub-a").unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{\"text\":\"old line\"}\nnot json\n{\"at\":5,\"text\":\"kept\",\"source\":\"typed\",\"extra\":1}\n").unwrap();
        let all = read_in(root, "sub-a");
        assert_eq!(all.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(), ["old line", "kept"]);
    }

    fn card(kind: &str, ts: i64) -> CardEntry {
        CardEntry { id: format!("{kind}-1"), ts, parent_id: "main".into(), kind: kind.into(), sub_id: Some("sub-a".into()), ..CardEntry::default() }
    }

    /// Every kind of card a sub writes into the Feed carries the message it answers.
    #[test]
    fn every_card_kind_that_is_a_feed_row_is_stamped_with_the_message_it_answers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        record_in(root, "sub-a", "can you edit all files?", SOURCE_TYPED, 1_000);
        record_in(root, "sub-a", "later message", SOURCE_PASSED, 9_000);
        let mut finish = card(KIND_FINISH, 2_000);
        finish.question = Some("can he edit all files?".into());
        for mut c in [card(KIND_ANSWER, 2_000), card(KIND_RATING, 2_000), card(KIND_BLOCKER, 2_000), finish] {
            stamp_in(root, &mut c);
            assert_eq!(c.joe.as_ref().map(|j| j.text.as_str()), Some("can you edit all files?"), "{}", c.kind);
            assert_eq!(c.started_for, None, "{}: a card with his message needs no task line", c.kind);
        }
    }

    #[test]
    fn a_card_that_is_no_reply_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        record_in(root, "sub-a", "hello", SOURCE_TYPED, 1_000);
        let mut plain_finish = card(KIND_FINISH, 2_000);
        let mut by_app = card(KIND_BLOCKER, 2_000);
        by_app.by_app = true;
        let mut no_sub = card(KIND_ANSWER, 2_000);
        no_sub.sub_id = None;
        let mut all_done = card("all_finished", 2_000);
        for c in [&mut plain_finish, &mut by_app, &mut no_sub, &mut all_done] {
            stamp_in(root, c);
            assert!(c.joe.is_none() && c.started_for.is_none(), "{}", c.kind);
        }
    }

    #[test]
    fn a_card_answer_reads_as_the_sentences_after_its_tag_and_a_bare_tag_is_nothing() {
        assert_eq!(classify("  go ahead  "), Some(("go ahead".into(), SOURCE_TYPED)));
        assert_eq!(
            classify("<auq-answer id=\"p1\"/>User answered the question(s):\nQ: edit all?\nA: yes"),
            Some(("User answered the question(s):\nQ: edit all?\nA: yes".into(), SOURCE_CARD)),
            "the tag is not part of what he said"
        );
        assert_eq!(classify("<auq-extra id=\"p1\"/>and the header too"), Some(("and the header too".into(), SOURCE_CARD)));
        assert_eq!(classify("<auq-answer id=\"p1\"/>  "), None);
    }

    fn texts(sub_id: &str) -> Vec<(String, String)> {
        let root = crate::settings::paths::data_dir().unwrap();
        read_in(&root, sub_id).into_iter().map(|e| (e.text, e.source)).collect()
    }

    /// Joe typing to a sub (its peek, the Feed's reply strip) is recorded by the one tap every
    /// write into a chat passes, with nothing in the main chat's transcript to find it by.
    #[test]
    fn what_joe_types_to_a_sub_is_recorded_and_what_the_daemon_or_main_chat_writes_is_not() {
        let _data = super::super::TempDataDir::new();
        super::super::store_sub_brief("wr-sub", "wr-main");
        super::super::store_visiting_brief("wr-visit", "wr-main", "pc");
        on_write("wr-sub", "can you edit all files?", false, None);
        on_write("wr-sub", "<auq-answer id=\"p1\"/>User answered the question(s):\nQ: edit?\nA: yes", false, None);
        on_write("wr-sub", "Sub \"x\" has finished", true, None);
        on_write("wr-sub", "relayed by another chat", false, Some("jarvis-1"));
        on_write("wr-sub", "Job: build the footer\n\nGoal: x", false, None);
        on_write("wr-sub", "continue", false, None);
        mark_not_joe("wr-sub", "main chat words");
        on_write("wr-sub", "main chat words", false, None);
        on_write("wr-sub", "main chat words", false, None);
        on_write("wr-visit", "typed to a visiting sub", false, None);
        on_write("wr-plain", "typed to an ordinary chat", false, None);
        assert_eq!(
            texts("wr-sub"),
            [
                ("can you edit all files?".to_string(), SOURCE_TYPED.to_string()),
                ("User answered the question(s):\nQ: edit?\nA: yes".to_string(), SOURCE_CARD.to_string()),
                ("main chat words".to_string(), SOURCE_TYPED.to_string()),
            ],
            "the second identical write is Joe's, the first was named as the main chat's"
        );
        assert!(texts("wr-visit").is_empty() && texts("wr-plain").is_empty(), "only a sub that runs here keeps a record");
    }

    #[test]
    fn a_held_message_delivered_mid_turn_is_recorded_unless_the_main_chat_held_it() {
        let _data = super::super::TempDataDir::new();
        super::super::store_sub_brief("dl-sub", "dl-main");
        mark_not_joe("dl-sub", "tweak from the main chat");
        on_delivered("dl-sub", &["also the header".to_string(), "tweak from the main chat".to_string(), "  ".to_string()]);
        assert_eq!(texts("dl-sub"), [("also the header".to_string(), SOURCE_TYPED.to_string())]);
    }

    #[test]
    fn a_card_that_arrives_stamped_keeps_its_stamp() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        record_in(root, "sub-a", "local words", SOURCE_TYPED, 1_000);
        let mut c = card(KIND_ANSWER, 2_000);
        c.joe = Some(JoeEntry { at: 5, text: "the home machine's words".into(), source: SOURCE_PASSED.into() });
        stamp_in(root, &mut c);
        assert_eq!(c.joe.unwrap().text, "the home machine's words");
    }

    #[test]
    fn marking_one_text_twice_leaves_one_mark_so_a_later_identical_message_of_joes_counts() {
        mark_not_joe("jl-twice", "same words");
        mark_not_joe("jl-twice", "same words");
        assert!(take_not_joe("jl-twice", "same words"));
        assert!(!take_not_joe("jl-twice", "same words"), "no stale second mark left to swallow Joe's own message");
    }

    #[test]
    fn a_text_named_not_joes_is_skipped_once_and_the_next_identical_one_is_his() {
        mark_not_joe("jl-skip", "from the main chat");
        assert!(take_not_joe("jl-skip", "from the main chat"));
        assert!(!take_not_joe("jl-skip", "from the main chat"), "named once, skipped once");
        assert!(!take_not_joe("jl-other", "never named"));
    }
}
