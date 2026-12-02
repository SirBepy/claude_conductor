//! Every sub that finished under a project's main chats, newest first, for the dashboard's Done
//! list and its Full history (`list_done_history`).
//!
//! Read from the card logs (`card_log.rs`), which are never pruned: `auto_close` takes a finished
//! sub off the instance list after 12 hours, and a finish record carries no name. A finish card
//! has the name, the verdict and the time; the brief in `chat-config.json` has the kind and the
//! feature.

use super::card_log::{self, CardEntry, KIND_FINISH};
use crate::sessions::chat_config::ChatConfig;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// One finished sub, as its latest finish card left it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DoneSub {
    pub sub_id: String,
    pub name: String,
    /// Unix milliseconds of the latest finish.
    pub finished_at: i64,
    pub verdict: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
}

/// The project a main chat belongs to, as the folder name Claude files its transcripts under
/// (`encode_cwd_as_project_dir`, compared without case: Windows hands out both `c:` and `C:`).
pub fn project_key(cwd: &Path) -> String {
    crate::tokens::encode_cwd_as_project_dir(cwd).to_lowercase()
}

/// Which main chats belong to the project of the chat that asks.
pub struct Project<'a> {
    /// The asking chat: its own log always counts.
    pub main_id: &'a str,
    pub key: String,
    /// `~/.claude/projects`, where an ended main chat's transcript still says which folder it ran in.
    pub projects_dir: Option<PathBuf>,
    /// The folder of a main chat the registry still holds.
    pub cwd_of: &'a dyn Fn(&str) -> Option<PathBuf>,
}

impl Project<'_> {
    fn transcript_folders(&self) -> Vec<PathBuf> {
        let Some(root) = &self.projects_dir else { return Vec::new() };
        let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
        entries
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().to_lowercase() == self.key)
            .map(|e| e.path())
            .collect()
    }

    fn holds(&self, main: &str, folders: &[PathBuf]) -> bool {
        if main == self.main_id {
            return true;
        }
        match (self.cwd_of)(main) {
            Some(cwd) => project_key(&cwd) == self.key,
            None => folders.iter().any(|f| f.join(format!("{main}.jsonl")).is_file()),
        }
    }
}

/// Every main chat with a card log under `root`.
fn mains_in(root: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root.join("subchats")) else { return Vec::new() };
    entries.flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".cards.jsonl").map(str::to_string)).collect()
}

fn row(card: CardEntry, config: Option<&ChatConfig>) -> Option<DoneSub> {
    let sub_id = card.sub_id.filter(|s| !s.is_empty())?;
    let brief = config.and_then(|c| c.subchat.as_ref());
    let name = card.sub_name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| sub_id.chars().take(8).collect());
    Some(DoneSub {
        name,
        finished_at: card.ts,
        verdict: card.verdict,
        tone: card.tone,
        model: card.model.filter(|s| !s.is_empty()),
        effort: card.effort.filter(|s| !s.is_empty()),
        kind: brief.map(|b| super::kind::of_brief(b).to_string()),
        feature: brief.and_then(|b| b.feature.clone()),
        sub_id,
    })
}

/// The project's finished subs, newest finish first, one row per sub.
pub fn list_in(root: &Path, project: &Project<'_>, configs: &HashMap<String, ChatConfig>) -> Vec<DoneSub> {
    let folders = project.transcript_folders();
    let mut latest: HashMap<String, CardEntry> = HashMap::new();
    for main in mains_in(root).into_iter().filter(|m| project.holds(m, &folders)) {
        for card in card_log::read_in(root, &main) {
            if card.kind != KIND_FINISH || card.retracted {
                continue;
            }
            let Some(id) = card.sub_id.clone() else { continue };
            // A sub moved between main chats has cards in both logs: its latest finish is the one.
            if latest.get(&id).is_none_or(|held| held.ts < card.ts) {
                latest.insert(id, card);
            }
        }
    }
    let mut rows: Vec<DoneSub> = latest.into_iter().filter_map(|(id, card)| row(card, configs.get(&id))).collect();
    rows.sort_by(|a, b| b.finished_at.cmp(&a.finished_at).then_with(|| a.sub_id.cmp(&b.sub_id)));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::subchats::SubchatBrief;
    use serde_json::json;

    const HOUR: i64 = 3_600_000;

    fn log(root: &Path, main: &str, cards: &[serde_json::Value]) {
        std::fs::create_dir_all(root.join("subchats")).unwrap();
        let body: String = cards.iter().map(|c| format!("{c}\n")).collect();
        std::fs::write(root.join("subchats").join(format!("{main}.cards.jsonl")), body).unwrap();
    }

    fn finish(sub: &str, name: &str, ts: i64, verdict: &str) -> serde_json::Value {
        json!({"id": format!("finish-{sub}-{ts}"), "ts": ts, "kind": "finish", "sub_id": sub, "sub_name": name, "verdict": verdict, "tone": "good", "model": "sonnet", "effort": "medium"})
    }

    fn transcript(projects: &Path, folder: &str, id: &str) {
        std::fs::create_dir_all(projects.join(folder)).unwrap();
        std::fs::write(projects.join(folder).join(format!("{id}.jsonl")), "{}\n").unwrap();
    }

    fn ids(rows: &[DoneSub]) -> Vec<&str> {
        rows.iter().map(|r| r.sub_id.as_str()).collect()
    }

    #[test]
    fn finished_subs_of_every_main_chat_of_the_project_list_newest_first_however_old() {
        let dir = tempfile::tempdir().unwrap();
        let (root, projects) = (dir.path().join("data"), dir.path().join("projects"));
        let now = 1_800_000_000_000;
        let old = now - 40 * 24 * HOUR;
        log(&root, "main-now", &[finish("new", "new-job", now - HOUR, "Built")]);
        // An ended main chat of the same project, known by where its transcript lies.
        log(&root, "main-gone", &[finish("old", "old-job", old, "Shipped")]);
        log(&root, "main-elsewhere", &[finish("other", "other-job", now, "Built")]);
        transcript(&projects, "C--Work-app", "main-gone");
        transcript(&projects, "C--Work-other", "main-elsewhere");
        let none = |_: &str| None;
        let project = Project { main_id: "main-now", key: project_key(Path::new("c:\\Work\\app")), projects_dir: Some(projects), cwd_of: &none };
        let rows = list_in(&root, &project, &HashMap::new());
        assert_eq!(ids(&rows), ["new", "old"]);
        assert_eq!((rows[1].name.as_str(), rows[1].verdict.as_str(), rows[1].finished_at), ("old-job", "Shipped", old));
    }

    #[test]
    fn a_sub_lists_once_with_its_latest_finish_and_a_retracted_or_other_card_never() {
        let dir = tempfile::tempdir().unwrap();
        let mut gone = finish("dropped", "dropped", 50, "Wrong");
        gone["retracted"] = json!(true);
        let blocker = json!({"id": "b", "ts": 60, "kind": "blocker", "sub_id": "stuck", "sub_name": "stuck"});
        log(dir.path(), "main", &[finish("a", "job", 10, "First"), finish("a", "job", 30, "Second"), gone, blocker]);
        log(dir.path(), "former", &[finish("a", "job", 20, "Between")]);
        let same = |_: &str| Some(PathBuf::from("/w/app"));
        let project = Project { main_id: "main", key: project_key(Path::new("/w/app")), projects_dir: None, cwd_of: &same };
        let rows = list_in(dir.path(), &project, &HashMap::new());
        assert_eq!(ids(&rows), ["a"]);
        assert_eq!((rows[0].verdict.as_str(), rows[0].finished_at), ("Second", 30));
    }

    #[test]
    fn the_brief_gives_the_kind_and_the_feature() {
        let dir = tempfile::tempdir().unwrap();
        log(dir.path(), "main", &[finish("a", "job", 10, "Done")]);
        let brief: SubchatBrief = serde_json::from_value(json!({"parent": "main", "task": "t", "goal": "g", "done_when": "d", "kind": "review", "feature": "Merged card"})).unwrap();
        let configs = HashMap::from([("a".to_string(), ChatConfig { subchat: Some(brief), ..ChatConfig::default() })]);
        let none = |_: &str| None;
        let project = Project { main_id: "main", key: String::new(), projects_dir: None, cwd_of: &none };
        let rows = list_in(dir.path(), &project, &configs);
        assert_eq!((rows[0].kind.as_deref(), rows[0].feature.as_deref()), (Some("review"), Some("Merged card")));
    }
}
