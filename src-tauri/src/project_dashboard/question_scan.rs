//! The question cards one chat's transcript holds: what `ask_user_question` asked and the answer
//! message that came back (`list_chat_questions`). `history_scan` feeds it line by line.
//!
//! The transcript is read, not the decisions log (`daemon/subchats/decisions`): the log exists only
//! for subs and subchats-mode main chats (`decisions/write.rs` `log_owner`), dates an entry to the
//! day and never records a skip. `ask/answer_state.rs` stores nothing about question cards.

use crate::storage::skipped_question_store::SkipMark;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

const ASK_TOOL: &str = "mcp__cc_conductor__ask_user_question";
/// The first line of the answer the card sends back (`formatAnswersAsMessage`, `question-state.ts`).
const ANSWERED_LEAD: &str = "User answered the question(s):";
/// The line over the pairs of a correction Joe sent to the chat that asked (`HEAD`,
/// `views/sessions/question-correct.ts`).
const CORRECTION_HEAD: &str = "Correction to my earlier answer:";
/// The line under that heading naming the card, written when a later card asks the same words.
const CORRECTION_CARD: &str = "Earlier card: ";
/// The line closing a correction's pairs: held messages join into one text, so more may follow.
const CORRECTION_END: &str = "End of correction.";
/// Most questions listed for one chat, newest kept.
pub const MAX_LISTED: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionState {
    Answered,
    Skipped,
    /// The card is still on screen, waiting for Joe.
    Open,
    /// Neither answered nor skipped, and no card is open for it.
    Unanswered,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatQuestion {
    /// The ask's tool_use id, which is also the card's prompt id; empty for an old answer that
    /// names none.
    pub card_id: String,
    pub question: String,
    pub header: Option<String>,
    /// The labels of the options the card offered; empty for a free-text question, and from a
    /// paired machine too old to send them.
    #[serde(default)]
    pub options: Vec<String>,
    pub answer: Option<String>,
    /// What Joe wrote in the card's own free-text box, the same on each of the card's questions.
    #[serde(default)]
    pub note: Option<String>,
    pub state: QuestionState,
    pub asked_at_ms: i64,
    /// When it was answered or skipped.
    pub answered_at_ms: Option<i64>,
    /// `answer` is a later correction of what Joe first said.
    #[serde(default)]
    pub corrected: bool,
}

/// The questions of one transcript, in the order they were asked.
#[derive(Clone, Debug, Default)]
pub struct AskLog(Vec<ChatQuestion>);

/// Cheap reject before any JSON parse, in `history_scan`'s sense: over-inclusive on purpose. An
/// errored or unacknowledged result is read because it takes its ask back out.
pub fn might_matter(line: &str) -> bool {
    line.contains("ask_user_question")
        || line.contains("auq-answer")
        || line.contains("auq-extra")
        || line.contains(ANSWERED_LEAD)
        || line.contains(CORRECTION_HEAD)
        || (line.contains("\"tool_result\"") && (line.contains("\"is_error\":true") || line.contains("acknowledged")))
}

fn result_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

enum Segment<'a> {
    /// An `<auq-answer/>` marker's text, with the card id it names.
    Answer(Option<&'a str>, &'a str),
    /// The card's note (`<auq-extra/>`).
    Note(&'a str),
}

/// The text each card marker of `text` owns. The same rules as `auqSegments`
/// (`chat-event-to-message.ts`): a marker counts at a block or line start, the card's note also
/// anywhere once the block carries an answer, and each owns the text up to the next one.
fn segments(text: &str) -> Vec<Segment<'_>> {
    struct Marker<'a> {
        answer: bool,
        id: Option<&'a str>,
        at: usize,
        end: usize,
    }
    let mut found = Vec::new();
    for (at, _) in text.match_indices("<auq-") {
        let rest = &text[at..];
        let Some(close) = rest.find("/>") else { continue };
        let end = at + close + 2;
        if let Some(attrs) = rest[..close].strip_prefix("<auq-answer") {
            let named = attrs.trim();
            let id = named.strip_prefix("id=\"").and_then(|s| s.strip_suffix('"')).filter(|s| !s.contains('"'));
            let spaced = attrs.starts_with(char::is_whitespace);
            if named.is_empty() || (id.is_some() && spaced) {
                found.push(Marker { answer: true, id: id.filter(|s| !s.is_empty()), at, end });
            }
        } else if rest[..close].strip_prefix("<auq-extra").is_some_and(|a| a.trim().is_empty()) {
            found.push(Marker { answer: false, id: None, at, end });
        }
    }
    let line_start = |at: usize| at == 0 || text.as_bytes()[at - 1] == b'\n';
    let has_answer = found.iter().any(|m| m.answer && line_start(m.at));
    found.retain(|m| line_start(m.at) || (!m.answer && has_answer));
    (0..found.len())
        .map(|i| {
            let until = found.get(i + 1).map_or(text.len(), |n| n.at);
            let body = text[found[i].end..until.max(found[i].end)].trim();
            if found[i].answer {
                Segment::Answer(found[i].id, body)
            } else {
                Segment::Note(body)
            }
        })
        .collect()
}

/// Question and answer pairs of an answer message, either of them over several lines
/// (`parseAnswers`, `tool-views.ts`).
fn answer_pairs(text: &str) -> Vec<(String, String)> {
    fn flush(out: &mut Vec<(String, String)>, q: &mut Option<Vec<&str>>, a: &mut Option<Vec<&str>>) {
        if let (Some(q), Some(a)) = (q.take(), a.take()) {
            out.push((q.join("\n").trim().to_string(), a.join("\n").trim().to_string()));
        }
        *a = None;
    }
    let (mut out, mut q, mut a) = (Vec::new(), None::<Vec<&str>>, None::<Vec<&str>>);
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Q: ") {
            flush(&mut out, &mut q, &mut a);
            q = Some(vec![rest]);
        } else if let Some(rest) = line.strip_prefix("A: ").filter(|_| q.is_some()) {
            a = Some(vec![rest]);
        } else if let Some(lines) = a.as_mut() {
            lines.push(line);
        } else if let Some(lines) = q.as_mut() {
            lines.push(line);
        }
    }
    flush(&mut out, &mut q, &mut a);
    out
}

/// One correction in a message: the card it names, if any, and its question and answer pairs.
struct Correction<'a> {
    card: Option<&'a str>,
    pairs: Vec<(String, String)>,
}

/// Every correction of one text block, each from its heading line to its closing line.
fn corrections(text: &str) -> Vec<Correction<'_>> {
    let mut out = Vec::new();
    let mut lines = text.lines();
    while lines.by_ref().any(|l| l.trim_end() == CORRECTION_HEAD) {
        let body: Vec<&str> = lines.by_ref().take_while(|l| l.trim_end() != CORRECTION_END && !l.starts_with("<file:")).collect();
        let card = body.first().and_then(|l| l.strip_prefix(CORRECTION_CARD)).map(str::trim);
        out.push(Correction { card, pairs: answer_pairs(&body.join("\n")) });
    }
    out
}

impl AskLog {
    /// One `tool_use` block of an assistant line.
    pub fn asked(&mut self, block: &Value, at_ms: i64) {
        if block["name"] != ASK_TOOL {
            return;
        }
        let Some(id) = block["id"].as_str() else { return };
        // The MCP server also takes `questions` as a JSON string (`mcp/server/question_args.rs`).
        let parsed;
        let questions = match &block["input"]["questions"] {
            Value::String(s) => {
                parsed = serde_json::from_str::<Value>(s).unwrap_or_default();
                &parsed
            }
            other => other,
        };
        for q in questions.as_array().into_iter().flatten() {
            let Some(question) = q["question"].as_str().map(str::trim).filter(|s| !s.is_empty()) else { continue };
            self.0.push(ChatQuestion {
                card_id: id.to_string(),
                question: question.to_string(),
                header: q["header"].as_str().filter(|s| !s.trim().is_empty()).map(str::to_string),
                options: q["options"].as_array().into_iter().flatten().filter_map(|o| o["label"].as_str().map(str::to_string)).collect(),
                answer: None,
                note: None,
                state: QuestionState::Unanswered,
                asked_at_ms: at_ms,
                answered_at_ms: None,
                corrected: false,
            });
        }
    }

    /// One `tool_result` block of a user line. A refused ask (a hook, the argument check, a card
    /// nobody could be shown) never reached Joe, so it is not a question he was asked.
    pub fn result(&mut self, block: &Value, at_ms: i64) {
        let Some(id) = block["tool_use_id"].as_str() else { return };
        if !self.0.iter().any(|e| e.card_id == id) {
            return;
        }
        let text = result_text(&block["content"]);
        let unshown = serde_json::from_str::<Value>(&text).is_ok_and(|v| v["acknowledged"] == false);
        if block["is_error"] == true || unshown {
            self.0.retain(|e| e.card_id != id);
        } else if text.starts_with(ANSWERED_LEAD) {
            for (q, a) in answer_pairs(&text) {
                self.answer(Some(id), q, a, at_ms);
            }
        }
    }

    /// The text blocks of one user message, queued or sent. The card's note rides in the same
    /// message as its answer, which names the card; a note on its own (the answer went back as the
    /// tool's result) belongs to the card asked last.
    pub fn said(&mut self, texts: &[&str], at_ms: i64) {
        let mut notes = Vec::new();
        let mut named = None;
        for segment in texts.iter().flat_map(|t| segments(t)) {
            match segment {
                Segment::Answer(id, body) => {
                    named = id.or(named);
                    for (q, a) in answer_pairs(body) {
                        self.answer(id, q, a, at_ms);
                    }
                }
                Segment::Note(body) if !body.is_empty() => notes.push(body),
                Segment::Note(_) => {}
            }
        }
        if !notes.is_empty() {
            self.note(named, &notes.join("\n"));
        }
        for text in texts.iter().filter(|t| segments(t).is_empty()) {
            for correction in corrections(text) {
                for (q, a) in correction.pairs {
                    self.correct(correction.card, &q, a, at_ms);
                }
            }
        }
    }

    /// A correction changes what the card it names shows, else the newest ask of that question. It
    /// never adds one: the question has to have been asked here.
    fn correct(&mut self, card: Option<&str>, question: &str, answer: String, at_ms: i64) {
        let Some(entry) = self.0.iter_mut().rev().find(|e| e.question == question && card.map_or(true, |id| e.card_id == id)) else { return };
        if entry.answer.as_deref() == Some(answer.as_str()) {
            return;
        }
        entry.answer = Some(answer);
        entry.state = QuestionState::Answered;
        entry.answered_at_ms.get_or_insert(at_ms);
        entry.corrected = true;
    }

    fn note(&mut self, card: Option<&str>, note: &str) {
        let named = card.filter(|id| self.0.iter().any(|e| e.card_id == *id)).map(str::to_string);
        let Some(id) = named.or_else(|| self.0.last().map(|e| e.card_id.clone())).filter(|id| !id.is_empty()) else { return };
        for e in self.0.iter_mut().filter(|e| e.card_id == id && e.note.is_none()) {
            e.note = Some(note.to_string());
        }
    }

    fn answer(&mut self, card: Option<&str>, question: String, answer: String, at_ms: i64) {
        let of_card = |e: &ChatQuestion| card.is_some_and(|id| e.card_id == id);
        let known = self.0.iter().any(of_card);
        let at = if known {
            self.0.iter().position(|e| of_card(e) && e.question == question).or_else(|| {
                let mut open = self.0.iter().enumerate().filter(|(_, e)| of_card(e) && e.answer.is_none());
                open.next().filter(|_| open.next().is_none()).map(|(i, _)| i)
            })
        } else {
            self.0.iter().rposition(|e| e.question == question && e.answer.is_none())
        };
        if let Some(i) = at {
            let entry = &mut self.0[i];
            // A message queued mid-turn is recorded twice: the first copy keeps its time.
            if entry.answer.is_none() {
                entry.answer = Some(answer);
                entry.state = QuestionState::Answered;
                entry.answered_at_ms = Some(at_ms);
            }
            return;
        }
        let card_id = card.unwrap_or_default().to_string();
        if self.0.iter().any(|e| e.question == question && e.answer.as_deref() == Some(answer.as_str()) && (card.is_none() || e.card_id == card_id)) {
            return;
        }
        // The ask is not in this transcript (it ended before a handoff, say): the answer still counts.
        self.0.push(ChatQuestion {
            card_id,
            question,
            header: None,
            options: Vec::new(),
            note: None,
            answer: Some(answer),
            state: QuestionState::Answered,
            asked_at_ms: at_ms,
            answered_at_ms: Some(at_ms),
            corrected: false,
        });
    }

    /// The questions to list, newest card first and a card's own in the order it asked them.
    /// `skips` are the chat's skip marks (a skip never reaches the transcript) and `open` the ids
    /// of its cards still on screen.
    pub fn listed(&self, skips: &[SkipMark], open: &HashSet<String>) -> Vec<ChatQuestion> {
        let mut out = self.0.clone();
        for mark in skips {
            let card = match &mark.question_id {
                Some(id) => id.clone(),
                // A mark from before ids dismissed the newest card still open at the time.
                None => match out.iter().rev().find(|e| e.state == QuestionState::Unanswered && e.asked_at_ms <= mark.timestamp) {
                    Some(e) => e.card_id.clone(),
                    None => continue,
                },
            };
            for e in out.iter_mut().filter(|e| e.card_id == card && e.state == QuestionState::Unanswered) {
                e.state = QuestionState::Skipped;
                e.answered_at_ms = Some(mark.timestamp);
            }
        }
        for e in out.iter_mut().filter(|e| e.state == QuestionState::Unanswered && open.contains(&e.card_id)) {
            e.state = QuestionState::Open;
        }
        // Stable, so the questions of one card (one timestamp) keep their order.
        out.sort_by(|a, b| b.asked_at_ms.cmp(&a.asked_at_ms));
        out.truncate(MAX_LISTED);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_dashboard::history_scan::scan_reader;
    use serde_json::json;

    fn at(min: u32) -> String {
        format!("2026-12-02T10:{min:02}:00.000Z")
    }

    fn ms(min: u32) -> i64 {
        crate::project_dashboard::snapshot_parts::parse_ms(&at(min)).unwrap()
    }

    fn ask(id: &str, min: u32, questions: &[&str]) -> Value {
        let questions: Vec<Value> = questions.iter().map(|q| json!({"question": q, "header": "Pick"})).collect();
        json!({"type": "assistant", "timestamp": at(min), "message": {"content": [{"type": "tool_use", "id": id, "name": ASK_TOOL, "input": {"questions": questions}}]}})
    }

    fn user(min: u32, text: &str) -> Value {
        json!({"type": "user", "timestamp": at(min), "message": {"content": text}})
    }

    fn result(id: &str, min: u32, is_error: bool, text: &str) -> Value {
        json!({"type": "user", "timestamp": at(min), "message": {"content": [{"type": "tool_result", "tool_use_id": id, "is_error": is_error, "content": [{"type": "text", "text": text}]}]}})
    }

    fn scan(lines: &[Value]) -> AskLog {
        let jsonl: String = lines.iter().map(|l| format!("{l}\n")).collect();
        scan_reader(jsonl.as_bytes(), 0).asks
    }

    fn listed(lines: &[Value]) -> Vec<ChatQuestion> {
        scan(lines).listed(&[], &HashSet::new())
    }

    #[test]
    fn an_answer_message_pairs_each_question_with_its_answer_and_time() {
        let got = listed(&[
            ask("toolu_1", 1, &["Which lane?\n\nTwo are free.", "Move now?"]),
            result("toolu_1", 1, false, "{\"acknowledged\":true}"),
            user(5, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Which lane?\n\nTwo are free.\nA: The left one\n(note: for now)\nQ: Move now?\nA: Yes"),
        ]);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].question, "Which lane?\n\nTwo are free.");
        assert_eq!(got[0].answer.as_deref(), Some("The left one\n(note: for now)"));
        assert_eq!(got[1].answer.as_deref(), Some("Yes"));
        assert_eq!(got[1].header.as_deref(), Some("Pick"));
        assert_eq!((got[1].state, got[1].asked_at_ms, got[1].answered_at_ms), (QuestionState::Answered, ms(1), Some(ms(5))));
    }

    #[test]
    fn a_question_lists_the_labels_it_offered_even_from_stringified_questions() {
        let questions = json!([{"question": "Lane?", "options": [{"label": "Left", "description": "d"}, {"label": "Right"}]}, {"question": "Why?"}]);
        let line = json!({"type": "assistant", "timestamp": at(1), "message": {"content": [{"type": "tool_use", "id": "toolu_1", "name": ASK_TOOL, "input": {"questions": questions.to_string()}}]}});
        let got = listed(&[line]);
        assert_eq!(got[0].options, ["Left", "Right"]);
        assert!(got[1].options.is_empty());
    }

    #[test]
    fn the_newest_card_lists_first_and_one_without_an_answer_says_so() {
        let got = listed(&[ask("toolu_1", 1, &["First?"]), ask("toolu_2", 2, &["Second?"]), user(3, "just keep going")]);
        assert_eq!(got.iter().map(|q| q.question.as_str()).collect::<Vec<_>>(), ["Second?", "First?"]);
        assert!(got.iter().all(|q| q.state == QuestionState::Unanswered && q.answer.is_none()));
    }

    #[test]
    fn the_cards_note_and_held_prose_in_the_same_block_stay_out_of_the_answer() {
        let got = listed(&[
            ask("toolu_1", 1, &["Ship it?"]),
            user(2, "also this\n<auq-extra/>my note\n<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Ship it?\nA: Yes<auq-extra/>one more"),
        ]);
        assert_eq!(got[0].answer.as_deref(), Some("Yes"));
        assert_eq!(got[0].note.as_deref(), Some("my note\none more"));
    }

    #[test]
    fn a_note_belongs_to_the_card_its_message_answers_else_the_last_one_asked() {
        let blocks = json!({"type": "user", "timestamp": at(3), "message": {"content": [
            {"type": "text", "text": "<auq-extra/>for the first"},
            {"type": "text", "text": "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: First?\nA: Yes"},
        ]}});
        let alone = user(4, "<auq-extra/>on its own");
        let got = listed(&[ask("toolu_1", 1, &["First?"]), ask("toolu_2", 2, &["Second?"]), blocks, alone]);
        assert_eq!(got.iter().map(|q| q.note.as_deref()).collect::<Vec<_>>(), [Some("on its own"), Some("for the first")]);
    }

    #[test]
    fn a_message_that_only_mentions_the_marker_answers_nothing() {
        let got = listed(&[
            ask("toolu_1", 1, &["Ship it?"]),
            user(2, "the `<auq-answer id=\"toolu_1\"/>` marker is\nQ: Ship it?\nA: not an answer"),
            result("toolu_other", 3, false, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Ship it?\nA: read from a file"),
        ]);
        assert_eq!(got[0].answer, None);
    }

    #[test]
    fn a_correction_message_changes_the_newest_ask_of_its_question_and_adds_none() {
        let correction = "also, no rush\n\nCorrection to my earlier answer:\nQ: Which lane?\nA: The right one\nQ: Never asked here?\nA: Sure";
        let attached = json!({"type": "user", "timestamp": at(8), "message": {"content": [
            {"type": "text", "text": "Correction to my earlier answer:\nQ: Ship it?\nA: No"},
            {"type": "text", "text": "<file:C:/x.png::x.png>"},
        ]}});
        let got = listed(&[
            ask("toolu_1", 1, &["Which lane?"]),
            user(2, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Which lane?\nA: The left one"),
            ask("toolu_2", 3, &["Ship it?"]),
            user(5, correction),
            attached,
        ]);
        assert_eq!(got.len(), 2, "a question never asked here is not listed");
        assert_eq!((got[1].answer.as_deref(), got[1].corrected, got[1].answered_at_ms), (Some("The right one"), true, Some(ms(2))));
        // Skipped or never answered, it is answered by the correction.
        assert_eq!((got[0].answer.as_deref(), got[0].corrected, got[0].state), (Some("No"), true, QuestionState::Answered));
    }

    #[test]
    fn a_correction_that_names_its_card_leaves_a_later_ask_of_the_same_words_alone() {
        let got = listed(&[
            ask("toolu_1", 1, &["Good?"]),
            user(2, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Good?\nA: Yes"),
            ask("toolu_2", 3, &["Good?"]),
            user(4, "<auq-answer id=\"toolu_2\"/>User answered the question(s):\nQ: Good?\nA: Change it"),
            user(5, "Correction to my earlier answer:\nEarlier card: toolu_1\nQ: Good?\nA: Redo\nEnd of correction."),
        ]);
        assert_eq!(got.iter().map(|q| (q.answer.as_deref(), q.corrected)).collect::<Vec<_>>(), [(Some("Change it"), false), (Some("Redo"), true)]);
    }

    #[test]
    fn words_held_together_with_a_correction_stay_out_of_its_answers() {
        let held = "Correction to my earlier answer:\nQ: First?\nA: No\nEnd of correction.\n\nAlso fix the footer\n\nCorrection to my earlier answer:\nQ: Second?\nA: Later\nEnd of correction.\n\nthanks";
        let got = listed(&[ask("toolu_1", 1, &["First?", "Second?"]), user(2, held)]);
        assert_eq!(got.iter().map(|q| q.answer.as_deref()).collect::<Vec<_>>(), [Some("No"), Some("Later")]);
    }

    #[test]
    fn a_quoted_or_forwarded_correction_changes_nothing() {
        let got = listed(&[
            ask("toolu_1", 1, &["Ship it?"]),
            user(2, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Ship it?\nA: Yes"),
            user(3, "> Correction to my earlier answer:\n> Q: Ship it?\nQ: Ship it?\nA: No"),
            user(4, "> Re: Ship it? (from builder)\n\nCorrection to an answer I gave that chat:\nQ: Ship it?\nA: No"),
        ]);
        assert_eq!((got[0].answer.as_deref(), got[0].corrected), (Some("Yes"), false));
    }

    #[test]
    fn a_refused_or_unshown_ask_is_not_listed() {
        let got = listed(&[
            ask("toolu_1", 1, &["Refused?"]),
            result("toolu_1", 1, true, "question 1: a ux question needs a preview"),
            ask("toolu_2", 2, &["Unshown?"]),
            result("toolu_2", 2, false, "{\"acknowledged\":false,\"note\":\"nobody\"}"),
            ask("toolu_3", 3, &["Shown?"]),
            result("toolu_3", 3, false, "{\"acknowledged\":true}"),
        ]);
        assert_eq!(got.iter().map(|q| q.question.as_str()).collect::<Vec<_>>(), ["Shown?"]);
    }

    #[test]
    fn a_queued_answer_counts_once_from_the_time_it_was_given() {
        let answer = "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Ship it?\nA: Yes";
        let queued = json!({"type": "attachment", "timestamp": at(4), "attachment": {"type": "queued_command", "commandMode": "prompt", "prompt": answer}});
        let got = listed(&[ask("toolu_1", 1, &["Ship it?"]), queued.clone(), user(9, answer)]);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].answered_at_ms, Some(ms(4)));
    }

    #[test]
    fn an_answer_and_a_correction_delivered_mid_turn_by_the_daemon_count() {
        let held = |min: u32, message: &str| {
            let framed = crate::daemon::hooks_server::nudge::frame(&[message.to_string()]);
            json!({"type": "attachment", "timestamp": at(min), "attachment": {"type": "hook_additional_context", "content": [framed]}})
        };
        let got = listed(&[
            ask("toolu_1", 1, &["Two are free.\n\nShip it?"]),
            held(4, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Two are free.\n\nShip it?\nA: Yes"),
        ]);
        assert_eq!((got[0].answer.as_deref(), got[0].answered_at_ms), (Some("Yes"), Some(ms(4))));

        let got = listed(&[
            ask("toolu_1", 1, &["Ship it?"]),
            user(2, "<auq-answer id=\"toolu_1\"/>User answered the question(s):\nQ: Ship it?\nA: Yes"),
            held(5, "Correction to my earlier answer:\nQ: Ship it?\nA: No\nEnd of correction."),
        ]);
        assert_eq!((got[0].answer.as_deref(), got[0].corrected), (Some("No"), true));
    }

    #[test]
    fn an_answer_whose_ask_is_not_in_the_transcript_still_lists() {
        let got = listed(&[user(2, "<auq-answer id=\"toolu_gone\"/>User answered the question(s):\nQ: Old one?\nA: Sure")]);
        assert_eq!((got[0].card_id.as_str(), got[0].answer.as_deref()), ("toolu_gone", Some("Sure")));
    }

    #[test]
    fn a_compaction_summary_and_a_subagents_lines_are_not_the_chats_questions() {
        let mut summary = user(2, "<auq-answer/>User answered the question(s):\nQ: Quoted?\nA: yes");
        summary["isCompactSummary"] = json!(true);
        let mut inner = ask("toolu_9", 3, &["Subagent's?"]);
        inner["isSidechain"] = json!(true);
        assert!(listed(&[summary, inner]).is_empty());
    }

    #[test]
    fn skip_marks_and_open_cards_name_what_happened_to_an_unanswered_one() {
        let log = scan(&[ask("toolu_1", 1, &["Skipped by id?"]), ask("toolu_2", 2, &["Skipped before ids?"]), ask("toolu_3", 4, &["Still open?"])]);
        let skips = [
            SkipMark { timestamp: ms(3), question_id: Some("toolu_1".into()) },
            SkipMark { timestamp: ms(3), question_id: None },
        ];
        let got = log.listed(&skips, &HashSet::from(["toolu_3".to_string()]));
        assert_eq!(got.iter().map(|q| q.state).collect::<Vec<_>>(), [QuestionState::Open, QuestionState::Skipped, QuestionState::Skipped]);
        assert_eq!(got[2].answered_at_ms, Some(ms(3)));
    }
}
