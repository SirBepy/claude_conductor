//! Whether Joe asked: the daemon's proof for a sub that starts a sibling or passes
//! Joe's message to one (`sibling_spawn`).
//!
//! Joe picked "Your message unlocks it" (2026-12-05): either one works only in the
//! turn his own words opened (typed to the sub, answered on its card, or passed on
//! by the main chat), up to [`PER_MESSAGE`] siblings per message. The daemon can
//! tell that a message of his reached the sub, never what it meant, so the sub's
//! instructions are what stop it starting one he did not ask for.
//!
//! A positive list, so it fails closed. The places Joe's words enter the daemon name
//! what he sent ([`expect`], [`expect_passed`]), and only a write of exactly that
//! text to the sub opens a grant. Any other write closes it, and so does the end of
//! the turn ([`end_turn`]). In memory on purpose: a restart ends the turn.

use crate::types::chat::ContentBlock;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// How many siblings one message of Joe's may start.
pub(crate) const PER_MESSAGE: u32 = 3;

/// Text the app sends on its own into a sub: the card's Skip line, which is not
/// Joe asking for anything. Mirrors `SUB_SKIP_MESSAGE` in `question-submit.ts`.
const SKIP_MESSAGE: &str = "Joe skipped this. Pick the safest default, or finish and report it as blocked.";

/// What a restart sends to an interrupted turn, and what a bare resume button sends.
const BARE_CONTINUE: &str = "continue";

/// A held message waits for the sub's next step, which for a queued sub can be hours.
const EXPECT_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const EXPECT_MAX: usize = 200;

pub(crate) const NOT_ASKED: &str = "Refused: no message of Joe's opened this turn. A sub starts a sibling, or passes Joe's message to one, only in the turn Joe's own words opened (typed to you, answered on your card, or passed on by your main chat), and only when those words tell you to. If he did not ask for it, do not; if the job needs another chat, say so when you finish.";
pub(crate) const USED_UP: &str = "Refused: this message of Joe's has already started 3 siblings, the most one message allows.";
pub(crate) const ALREADY_PASSED: &str = "That sub already got this message of Joe's from you.";

/// Joe's words on their way to a sub.
struct Expected {
    sub: String,
    /// Exactly what will be written to the sub.
    written: String,
    /// Joe's own words inside it.
    words: String,
    at: Instant,
}

struct Grant {
    /// The write that opened it, so the same write retried keeps the count. Empty
    /// for words delivered into a running turn.
    written: String,
    words: String,
    used: u32,
    /// Which message this is, so a refund never credits a newer one.
    seq: u64,
    passed_to: HashSet<String>,
}

#[derive(Default)]
struct Book {
    expected: VecDeque<Expected>,
    grants: HashMap<String, Grant>,
    seq: u64,
}

impl Book {
    fn push(&mut self, sub: &str, written: &str, words: &str) {
        self.expected.retain(|e| e.at.elapsed() < EXPECT_TTL && !(e.sub == sub && e.written == written));
        if self.expected.len() >= EXPECT_MAX {
            self.expected.pop_front();
        }
        self.expected.push_back(Expected { sub: sub.into(), written: written.into(), words: words.into(), at: Instant::now() });
    }

    fn take(&mut self, sub: &str, written: &str) -> Option<String> {
        let at = self.expected.iter().position(|e| e.sub == sub && e.written == written && e.at.elapsed() < EXPECT_TTL)?;
        self.expected.remove(at).map(|e| e.words)
    }

    fn open(&mut self, sub: &str, written: &str, words: String) {
        self.seq += 1;
        let grant = Grant { written: written.into(), words, used: 0, seq: self.seq, passed_to: HashSet::new() };
        self.grants.insert(sub.into(), grant);
    }
}

fn book() -> MutexGuard<'static, Book> {
    static BOOK: OnceLock<Mutex<Book>> = OnceLock::new();
    BOOK.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

/// Joe's words in `text`, or `None` for the app's own canned lines.
fn joes_words(text: &str) -> Option<String> {
    let (words, _) = super::joe_log::classify(text)?;
    (words != SKIP_MESSAGE && words != BARE_CONTINUE).then_some(words)
}

/// A message Joe sent to `sub_id`, exactly as it entered the daemon. Called only
/// where his own words enter (the send routes, the held queue's RPC, an element
/// message), before the text is written or held. Anything but a local sub is ignored.
pub(crate) fn expect(sub_id: &str, text: &str) {
    if !super::joe_log::is_local_sub(sub_id) {
        return;
    }
    if let Some(words) = joes_words(text) {
        book().push(sub_id, text, &words);
    }
}

/// [`expect`] for a message Joe's window holds for the sub, as the mid-turn delivery
/// reads it (`hooks_server::nudge`): text blocks only. One with an image reaches the
/// sub through the send route instead.
pub(crate) fn expect_held(sub_id: &str, blocks: &[ContentBlock]) {
    let texts: Option<Vec<&str>> = blocks
        .iter()
        .map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            ContentBlock::Image { .. } => None,
        })
        .collect();
    if let Some(texts) = texts {
        expect(sub_id, &texts.join("\n"));
    }
}

/// `subchat send` is about to give `sub_id` the text `written`, which carries Joe's
/// message `words`. Only his words unlock and travel on, never the main chat's text
/// around them.
pub(crate) fn expect_passed(sub_id: &str, written: &str, words: &str) {
    if super::joe_log::is_local_sub(sub_id) && !words.trim().is_empty() {
        book().push(sub_id, written, words);
    }
}

/// Messages held while the chat could not take them, about to be written as the one
/// turn `joined`.
pub(crate) fn on_joined(sub_id: &str, texts: &[String], joined: &str) {
    let mut book = book();
    let words: Vec<String> = texts.iter().filter_map(|t| book.take(sub_id, t)).collect();
    if !words.is_empty() {
        book.push(sub_id, joined, &words.join("\n\n"));
    }
}

/// Every write to a chat's child (`joe_message::note_sent`): the turn it opens is
/// unlocked only when it is a message of Joe's.
pub(super) fn on_write(sub_id: &str, text: &str, is_meta: bool, author: Option<&str>) {
    let mut book = book();
    if !is_meta && author.is_none() {
        if let Some(words) = book.take(sub_id, text) {
            book.open(sub_id, text, words);
            return;
        }
        if book.grants.get(sub_id).is_some_and(|g| g.written == text) {
            return;
        }
    }
    book.grants.remove(sub_id);
}

/// Held messages delivered into a running turn (`joe_message::note_delivered`). Joe's
/// among them unlock the rest of that turn, with a fresh count. Others change nothing.
pub(super) fn on_delivered(sub_id: &str, texts: &[String]) {
    let mut book = book();
    let words: Vec<String> = texts.iter().filter_map(|t| book.take(sub_id, t)).collect();
    if words.is_empty() {
        return;
    }
    let mut all: Vec<String> = book.grants.get(sub_id).map(|g| g.words.clone()).into_iter().collect();
    all.extend(words);
    book.open(sub_id, "", all.join("\n\n"));
}

/// The sub's turn ended: what Joe said opened that turn and no later one.
pub(crate) fn end_turn(session_id: &str) {
    book().grants.remove(session_id);
}

/// The chat ended.
pub(super) fn forget(session_id: &str) {
    let mut book = book();
    book.grants.remove(session_id);
    book.expected.retain(|e| e.sub != session_id);
}

/// Joe's words that unlocked one action, and which message of his they are.
#[derive(Debug)]
pub(super) struct Ticket {
    pub words: String,
    seq: u64,
}

/// Takes one of the [`PER_MESSAGE`] siblings the message that opened this turn allows.
pub(super) fn take_spawn(sub_id: &str) -> Result<Ticket, &'static str> {
    let mut book = book();
    let grant = book.grants.get_mut(sub_id).ok_or(NOT_ASKED)?;
    if grant.used >= PER_MESSAGE {
        return Err(USED_UP);
    }
    grant.used += 1;
    Ok(Ticket { words: grant.words.clone(), seq: grant.seq })
}

/// The spawn did not happen, so it does not count.
pub(super) fn refund_spawn(sub_id: &str, ticket: &Ticket) {
    if let Some(grant) = book().grants.get_mut(sub_id).filter(|g| g.seq == ticket.seq) {
        grant.used = grant.used.saturating_sub(1);
    }
}

/// Claims passing this turn's message to `target`, once per target and message.
pub(super) fn claim_pass(sub_id: &str, target: &str) -> Result<Ticket, &'static str> {
    let mut book = book();
    let grant = book.grants.get_mut(sub_id).ok_or(NOT_ASKED)?;
    if !grant.passed_to.insert(target.to_string()) {
        return Err(ALREADY_PASSED);
    }
    Ok(Ticket { words: grant.words.clone(), seq: grant.seq })
}

/// The pass failed, so it may be tried again.
pub(super) fn unclaim_pass(sub_id: &str, target: &str, ticket: &Ticket) {
    if let Some(grant) = book().grants.get_mut(sub_id).filter(|g| g.seq == ticket.seq) {
        grant.passed_to.remove(target);
    }
}

#[cfg(test)]
#[path = "joe_unlock_tests.rs"]
mod tests;
