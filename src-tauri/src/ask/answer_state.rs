//! What the chat dashboard's Answers card remembers per chat:
//! `<data>/ask/<chat_session_id>.answers.json`, beside that chat's Ask threads.
//!
//! Kept daemon-side because a Got it must survive a reload, an app restart and
//! the other device (the persistence rule in the global CLAUDE.md), and the
//! card's threads already live here as Ask threads.
//!
//! An answer's key is the `send_message` tool_use id that drew it, or
//! `ask:<thread id>` for the reply to a question Joe started with the card's +.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct NewQuestion {
    pub thread_id: String,
    #[serde(default)]
    #[ts(type = "number")]
    pub asked_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct AnswerState {
    /// Answer key -> when Joe pressed Got it (ms). An answer whose thread got a
    /// reply after this is unread again. The Feed reads it as a dismissal
    /// (`migrate_read`); the field stays so an older window keeps working.
    #[serde(default)]
    #[ts(type = "Record<string, number>")]
    pub read: BTreeMap<String, i64>,
    /// Answer key -> the Ask thread holding its follow-ups.
    #[serde(default)]
    pub threads: BTreeMap<String, String>,
    /// Questions Joe started with +, oldest first. Each one's thread is its answer.
    #[serde(default)]
    pub questions: Vec<NewQuestion>,
    /// Answer key -> the short question a model wrote for an answer whose
    /// `send_message` carried none, so it is written once per answer and not on
    /// every render (`methods/answers.rs::rewrite_question`).
    #[serde(default)]
    pub rewrites: BTreeMap<String, String>,
    /// Feed row key (the dashboard's `waitingKey`) -> when Joe dismissed the row (ms).
    /// A key is in `dismissed` or in `restored`, never both.
    #[serde(default)]
    #[ts(type = "Record<string, number>")]
    pub dismissed: BTreeMap<String, i64>,
    /// Feed row key -> when Joe brought a dismissed row back (ms). Kept so a
    /// migrated read mark (`migrate_read`) never dismisses a restored row again.
    #[serde(default)]
    #[ts(type = "Record<string, number>")]
    pub restored: BTreeMap<String, i64>,
    /// The merged cards of every "Recap & dismiss", oldest first. They are Feed rows of their own,
    /// so they have to survive a reload, a restart and the other device like the dismissals do.
    #[serde(default)]
    pub recaps: Vec<RecapCard>,
}

/// One merged Feed card a recap wrote: one subject, and the messages it stands for.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct RecapCard {
    /// The card's own row key (`recap:...`), dismissed and restored like any row's.
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    #[ts(type = "number")]
    pub at: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub line: String,
    #[serde(default)]
    pub urgent: bool,
    /// Joe had already dealt with its subject, so it was filed with the dismissed rows.
    #[serde(default)]
    pub settled: bool,
    /// The row keys the card replaced.
    #[serde(default)]
    pub covers: Vec<String>,
    /// The page's own snapshot of those messages: the transcript that holds them may not be loaded
    /// when the card is drawn again. The daemon never reads inside.
    #[serde(default)]
    #[ts(type = "unknown[]")]
    pub sources: Vec<serde_json::Value>,
}

/// Cards kept per chat, since the whole state is sent to every window that opens the chat, a phone
/// included. Only dismissed ones are evicted: a card still in the Feed is the only way to its
/// messages.
const RECAPS_KEPT: usize = 40;

/// What `feed_mark` does to the keys it is given.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub enum FeedMark {
    Dismissed,
    Restored,
}

/// One message of the Feed's Context fold: Joe's own words or a `send_message` text of the chat.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct FeedMessage {
    /// `user` (Joe) or `claude` (a `send_message` text).
    pub role: String,
    pub text: String,
    #[ts(type = "number")]
    pub at_ms: i64,
    /// True for the first message of a sub's transcript, which is its brief.
    pub brief: bool,
}

/// What `feed_context` returns for one Feed row.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct FeedContext {
    /// Joe's message that started the row's turn (the nearest one before the row).
    pub started_by: Option<FeedMessage>,
    /// The page of messages before `started_by`, oldest first.
    pub earlier: Vec<FeedMessage>,
    /// Whether messages remain before this page.
    pub has_more: bool,
}

impl AnswerState {
    pub fn mark(&mut self, keys: &[String], read: bool, now: i64) {
        for k in keys.iter().map(|k| k.trim()).filter(|k| !k.is_empty()) {
            if read {
                self.read.insert(k.to_string(), now);
            } else {
                self.read.remove(k);
            }
        }
    }

    /// Dismisses or restores Feed rows. The two maps are exclusive: the newest
    /// call for a key decides.
    pub fn feed_mark(&mut self, keys: &[String], mark: FeedMark, now: i64) {
        for k in keys.iter().map(|k| k.trim()).filter(|k| !k.is_empty()) {
            match mark {
                FeedMark::Dismissed => {
                    self.restored.remove(k);
                    self.dismissed.insert(k.to_string(), now);
                }
                FeedMark::Restored => {
                    self.dismissed.remove(k);
                    self.restored.insert(k.to_string(), now);
                }
            }
        }
    }

    /// A recap landed: its cards join the Feed and the rows it read are dismissed, in one write, so
    /// a crash can never leave rows gone with nothing in their place. A settled card is filed
    /// dismissed.
    pub fn keep_recap(&mut self, cards: Vec<RecapCard>, keys: &[String], now: i64) {
        let mut filed: Vec<String> = keys.to_vec();
        for card in cards {
            if card.settled {
                filed.push(card.key.clone());
            }
            self.recaps.retain(|c| c.key != card.key);
            self.recaps.push(card);
        }
        self.feed_mark(&filed, FeedMark::Dismissed, now);
        while self.recaps.len() > RECAPS_KEPT {
            let Some(gone) = self.recaps.iter().position(|c| self.dismissed.contains_key(&c.key) && !keys.contains(&c.key)) else { break };
            self.recaps.remove(gone);
        }
    }

    /// Ctrl+Z on a recap: its cards go and the rows it read come back.
    pub fn undo_recap(&mut self, cards: &[String], keys: &[String], now: i64) {
        self.recaps.retain(|c| !cards.contains(&c.key));
        for k in cards {
            self.dismissed.remove(k);
            self.restored.remove(k);
        }
        self.feed_mark(keys, FeedMark::Restored, now);
    }

    /// An old "read" mark counts as dismissed, unless Joe already settled that
    /// key in the Feed. Run on every load, so a state saved before the Feed
    /// existed needs no one-off pass.
    pub fn migrate_read(&mut self) {
        for (k, at) in &self.read {
            if !self.dismissed.contains_key(k) && !self.restored.contains_key(k) {
                self.dismissed.insert(k.clone(), *at);
            }
        }
    }

    pub fn set_rewrite(&mut self, key: &str, question: &str) {
        self.rewrites.insert(key.to_string(), question.to_string());
    }

    pub fn link_thread(&mut self, key: &str, thread_id: &str) {
        self.threads.insert(key.to_string(), thread_id.to_string());
    }

    pub fn add_question(&mut self, thread_id: &str, now: i64) {
        if self.questions.iter().any(|q| q.thread_id == thread_id) {
            return;
        }
        self.questions.push(NewQuestion { thread_id: thread_id.to_string(), asked_at: now });
    }

    /// The thread an answer's follow-ups go to: a + question is its own thread,
    /// unless that thread went missing from the store and a fresh one was linked
    /// in its place.
    pub fn thread_of(&self, key: &str) -> Option<String> {
        if let Some(linked) = self.threads.get(key) {
            return Some(linked.clone());
        }
        key.strip_prefix("ask:").map(str::to_string)
    }
}

pub fn file_for(chat_session_id: &str) -> Result<PathBuf> {
    let safe: String = chat_session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    Ok(super::store::ask_dir()?.join(format!("{safe}.answers.json")))
}

/// A file that does not parse is moved aside as `.bad` rather than read as
/// empty and then overwritten, so a bad write never silently unreads a chat.
pub fn load_from(path: &Path) -> AnswerState {
    let Ok(bytes) = std::fs::read(path) else { return AnswerState::default() };
    match serde_json::from_slice::<AnswerState>(&bytes) {
        Ok(mut s) => {
            s.migrate_read();
            s
        }
        Err(e) => {
            log::warn!("answer state {} unreadable, kept as .bad: {e}", path.display());
            let _ = std::fs::rename(path, path.with_extension("json.bad"));
            AnswerState::default()
        }
    }
}

pub fn save_to(path: &Path, state: &AnswerState) -> Result<()> {
    let json = serde_json::to_string_pretty(state).context("serialize answer state")?;
    crate::util::write_json_atomic(path, &json).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

/// Serializes every read-modify-write: a thread reply landing links its thread
/// while a Got it on another answer may be saving.
static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn load(chat_session_id: &str) -> AnswerState {
    match file_for(chat_session_id) {
        Ok(p) => load_from(&p),
        Err(_) => AnswerState::default(),
    }
}

/// Applies `f` to the stored state and saves it, returning the new state.
pub fn update(chat_session_id: &str, f: impl FnOnce(&mut AnswerState)) -> Result<AnswerState> {
    update_at(&file_for(chat_session_id)?, f)
}

/// `update` on an explicit file, so a test never touches the live data dir.
pub fn update_at(path: &Path, f: impl FnOnce(&mut AnswerState)) -> Result<AnswerState> {
    let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut state = load_from(path);
    f(&mut state);
    save_to(path, &state)?;
    Ok(state)
}

pub fn drop_for_chat(chat_session_id: &str) {
    if let Ok(path) = file_for(chat_session_id) {
        let _ = std::fs::remove_file(path);
    }
}

/// Folds `from`'s state into `into`, never overwriting what `into` already holds
/// (a second run after a crash completes the move). Pure, so a test needs no files.
pub fn merge_into(into: &mut AnswerState, from: &AnswerState) {
    for (k, v) in &from.read {
        into.read.entry(k.clone()).or_insert(*v);
    }
    for (k, v) in &from.threads {
        into.threads.entry(k.clone()).or_insert_with(|| v.clone());
    }
    for q in &from.questions {
        if !into.questions.iter().any(|x| x.thread_id == q.thread_id) {
            into.questions.push(q.clone());
        }
    }
    for (k, v) in &from.rewrites {
        into.rewrites.entry(k.clone()).or_insert_with(|| v.clone());
    }
    // A key `into` already settled keeps its own verdict.
    for (k, v) in &from.dismissed {
        if !into.dismissed.contains_key(k) && !into.restored.contains_key(k) {
            into.dismissed.insert(k.clone(), *v);
        }
    }
    for (k, v) in &from.restored {
        if !into.dismissed.contains_key(k) && !into.restored.contains_key(k) {
            into.restored.insert(k.clone(), *v);
        }
    }
    for card in &from.recaps {
        if !into.recaps.iter().any(|c| c.key == card.key) {
            into.recaps.push(card.clone());
        }
    }
    // Oldest first again; the sort is stable, so one recap's own order stands.
    into.recaps.sort_by_key(|c| c.at);
}

/// Hands `old`'s answer state to `new` on a respawn, then removes `old`'s file.
/// The new file is written before the old one goes, so a crash in between leaves
/// both and a re-run merges again.
pub fn move_to(old: &str, new: &str) {
    if old == new {
        return;
    }
    let (Ok(old_path), Ok(new_path)) = (file_for(old), file_for(new)) else { return };
    if !old_path.exists() {
        return;
    }
    let from = load_from(&old_path);
    if update_at(&new_path, |s| merge_into(s, &from)).is_ok() {
        let _ = std::fs::remove_file(&old_path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_state_round_trips_through_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.answers.json");
        let mut s = AnswerState::default();
        s.mark(&["toolu_1".into(), "toolu_2".into()], true, 100);
        s.link_thread("toolu_2", "th-a");
        s.add_question("th-b", 200);
        save_to(&path, &s).unwrap();

        let back = load_from(&path);
        // A load reads each read mark as a dismissal; nothing else changes.
        let mut want = s.clone();
        want.migrate_read();
        assert_eq!(back, want);
        assert_eq!(back.read, s.read);
        assert_eq!(back.read.get("toolu_1"), Some(&100));
        assert_eq!(back.thread_of("toolu_2").as_deref(), Some("th-a"));
        assert_eq!(back.thread_of("ask:th-b").as_deref(), Some("th-b"));
        assert_eq!(back.thread_of("toolu_1"), None);
    }

    #[test]
    fn merging_a_predecessors_state_keeps_the_successors_own_entries() {
        let mut old = AnswerState::default();
        old.mark(&["k1".into(), "k2".into()], true, 10);
        old.link_thread("k1", "th-old");
        old.add_question("q-old", 1);
        old.set_rewrite("k1", "old words");
        let mut new = AnswerState::default();
        new.mark(&["k2".into()], true, 99);
        new.add_question("q-old", 5);
        new.set_rewrite("k1", "new words");

        merge_into(&mut new, &old);
        assert_eq!(new.read.get("k1"), Some(&10), "the predecessor's Got it carries over");
        assert_eq!(new.read.get("k2"), Some(&99), "the successor's own time wins");
        assert_eq!(new.thread_of("k1").as_deref(), Some("th-old"));
        assert_eq!(new.questions.len(), 1, "a question is added once");
        assert_eq!(new.rewrites.get("k1").map(String::as_str), Some("new words"));
    }

    #[test]
    fn a_relinked_question_thread_wins_over_its_own_id() {
        let mut s = AnswerState::default();
        assert_eq!(s.thread_of("ask:old").as_deref(), Some("old"));
        s.link_thread("ask:old", "fresh");
        assert_eq!(s.thread_of("ask:old").as_deref(), Some("fresh"));
    }

    #[test]
    fn unmark_removes_and_blank_keys_are_ignored() {
        let mut s = AnswerState::default();
        s.mark(&["a".into(), "  ".into()], true, 5);
        assert_eq!(s.read.len(), 1);
        s.mark(&["a".into()], false, 6);
        assert!(s.read.is_empty());
    }

    #[test]
    fn a_question_is_added_once() {
        let mut s = AnswerState::default();
        s.add_question("t", 1);
        s.add_question("t", 2);
        assert_eq!(s.questions, vec![NewQuestion { thread_id: "t".into(), asked_at: 1 }]);
    }

    #[test]
    fn a_missing_file_is_empty_and_a_bad_one_is_kept_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.answers.json");
        assert_eq!(load_from(&path), AnswerState::default());
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(load_from(&path), AnswerState::default());
        assert!(!path.exists());
        assert!(dir.path().join("x.answers.json.bad").exists());
    }

    #[test]
    fn an_older_file_without_newer_fields_still_reads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("o.answers.json");
        std::fs::write(&path, r#"{"read":{"k":7}}"#).unwrap();
        let s = load_from(&path);
        assert_eq!(s.read.get("k"), Some(&7));
        assert!(s.threads.is_empty() && s.questions.is_empty());
        assert!(s.restored.is_empty());
    }

    #[test]
    fn dismissing_and_restoring_are_exclusive_and_survive_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f.answers.json");
        let mut s = AnswerState::default();
        s.feed_mark(&["a".into(), " b ".into(), "  ".into()], FeedMark::Dismissed, 10);
        assert_eq!(s.dismissed.keys().collect::<Vec<_>>(), ["a", "b"]);
        s.feed_mark(&["a".into()], FeedMark::Restored, 20);
        assert!(!s.dismissed.contains_key("a"));
        assert_eq!(s.restored.get("a"), Some(&20));
        s.feed_mark(&["a".into()], FeedMark::Dismissed, 30);
        assert!(s.restored.is_empty(), "a later dismissal replaces the restore");
        s.feed_mark(&["b".into()], FeedMark::Restored, 40);
        save_to(&path, &s).unwrap();
        let back = load_from(&path);
        assert_eq!(back.dismissed.get("a"), Some(&30));
        assert_eq!(back.restored.get("b"), Some(&40));
        assert!(!back.dismissed.contains_key("b"));
    }

    #[test]
    fn an_old_read_mark_loads_as_dismissed_unless_the_feed_settled_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.answers.json");
        std::fs::write(&path, r#"{"read":{"old":7,"back":8,"gone":9},"restored":{"back":50},"dismissed":{"gone":60}}"#).unwrap();
        let s = load_from(&path);
        assert_eq!(s.dismissed.get("old"), Some(&7), "a read mark is a dismissal");
        assert!(!s.dismissed.contains_key("back"), "a restored row is not dismissed again");
        assert_eq!(s.dismissed.get("gone"), Some(&60), "the Feed's own time wins");
        assert_eq!(s.read.len(), 3, "the read marks stay for an older window");
    }

    fn card(key: &str, settled: bool, covers: &[&str]) -> RecapCard {
        RecapCard { key: key.into(), settled, covers: covers.iter().map(|c| c.to_string()).collect(), ..RecapCard::default() }
    }

    #[test]
    fn a_recap_files_its_rows_and_settled_cards_and_survives_the_file_and_a_respawn() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r.answers.json");
        let mut s = AnswerState::default();
        s.keep_recap(vec![card("recap:1", false, &["a"]), card("recap:2", true, &["b"])], &["a".into(), "b".into()], 10);
        save_to(&path, &s).unwrap();
        let back = load_from(&path);
        assert_eq!(back.recaps.iter().map(|c| c.key.as_str()).collect::<Vec<_>>(), ["recap:1", "recap:2"]);
        assert_eq!(back.dismissed.keys().collect::<Vec<_>>(), ["a", "b", "recap:2"], "a card to read stays in the Feed");

        let mut successor = AnswerState::default();
        merge_into(&mut successor, &back);
        assert_eq!(successor.recaps, back.recaps);

        let mut undone = back;
        undone.undo_recap(&["recap:1".into(), "recap:2".into()], &["a".into(), "b".into()], 20);
        assert!(undone.recaps.is_empty() && undone.dismissed.is_empty());
        assert_eq!(undone.restored.keys().collect::<Vec<_>>(), ["a", "b"]);
    }

    #[test]
    fn past_the_cap_the_oldest_dismissed_card_goes_before_one_still_in_the_feed() {
        let mut s = AnswerState::default();
        s.keep_recap(vec![card("open", false, &[]), card("done", true, &[])], &[], 1);
        let more: Vec<RecapCard> = (0..RECAPS_KEPT - 1).map(|i| card(&format!("n{i}"), false, &[])).collect();
        s.keep_recap(more, &[], 2);
        assert_eq!(s.recaps.len(), RECAPS_KEPT);
        assert!(s.recaps.iter().any(|c| c.key == "open") && !s.recaps.iter().any(|c| c.key == "done"));
    }

    #[test]
    fn a_card_still_in_the_feed_is_never_evicted() {
        let mut s = AnswerState::default();
        s.keep_recap((0..RECAPS_KEPT + 5).map(|i| card(&format!("n{i}"), false, &[])).collect(), &[], 1);
        assert_eq!(s.recaps.len(), RECAPS_KEPT + 5);
        assert_eq!(s.recaps[0].key, "n0");
    }

    #[test]
    fn a_predecessors_cards_merge_in_before_the_newer_ones() {
        let at = |key: &str, at: i64| RecapCard { at, ..card(key, false, &[]) };
        let mut new = AnswerState { recaps: vec![at("new", 20)], ..AnswerState::default() };
        merge_into(&mut new, &AnswerState { recaps: vec![at("old", 10)], ..AnswerState::default() });
        assert_eq!(new.recaps.iter().map(|c| c.key.as_str()).collect::<Vec<_>>(), ["old", "new"]);
    }

    #[test]
    fn merging_keeps_the_successors_feed_verdicts_and_adds_the_rest() {
        let mut old = AnswerState::default();
        old.feed_mark(&["k1".into(), "k2".into()], FeedMark::Dismissed, 1);
        old.feed_mark(&["k3".into()], FeedMark::Restored, 2);
        let mut new = AnswerState::default();
        new.feed_mark(&["k2".into()], FeedMark::Restored, 9);
        merge_into(&mut new, &old);
        assert_eq!(new.dismissed.get("k1"), Some(&1));
        assert!(!new.dismissed.contains_key("k2") && new.restored.get("k2") == Some(&9));
        assert_eq!(new.restored.get("k3"), Some(&2));
    }
}
