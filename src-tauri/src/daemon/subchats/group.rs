//! A group's one main chat (docs/architecture/project-groups.md). A group ties
//! several repos together; its main chat is the main chat of the group's HOME
//! repo, so everything a project's main chat already is (the pointer, put-away,
//! "Goes to" for a new chat, adopt) applies unchanged and nothing here marks a
//! chat: a main chat whose project is a group's home repo IS that group's main
//! chat. What this module adds is the one thing such a chat must know that a
//! project's main chat does not: its subs may work in any repo of the group, and a
//! sub's commits merge into the repo the sub works in, not into the home repo.
//!
//! The sub side needs no code of its own: `spawn_chat` already accepts the `cwd`
//! of any registered project, the sub's worktree is made from that folder, and
//! `worktree::land` merges into the branch that repo's main checkout has out
//! (`a_sub_in_another_group_repo_merges_into_that_repo` pins it).

use crate::daemon::claude_config::append_system_prompt;
use crate::settings::identity::project_key;
use crate::types::{ProjectConfig, RepoGroup, Settings};
use std::path::Path;

/// The group whose home repo contains `cwd` (the repo itself or one of its
/// worktrees). `None` for every folder that is not a group's home repo, so a plain
/// repo, a non-home member and the "No project" folder get nothing.
pub fn group_homed_at(settings: &Settings, cwd: &Path) -> Option<RepoGroup> {
    let key = project_key(cwd);
    let project = settings.projects.iter().find(|p| project_key(&p.path) == key)?;
    settings.repo_groups.iter().find(|g| g.home_repo_id == project.id).cloned()
}

fn repo_line(p: &ProjectConfig, home: bool) -> String {
    let tag = if home { " (home, where this chat runs)" } else { "" };
    format!("- {}{}: {}", p.name, tag, p.path.display())
}

/// What a group's main chat is told, appended to its system prompt. Names every
/// repo of the group with its folder so the chat can hand a sub the right `cwd`
/// without asking Joe where a repo lives. A repo the group lists that has no
/// project on this machine is left out (ids are machine-local, `reposOfGroup`).
pub fn note(settings: &Settings, group: &RepoGroup) -> String {
    let ordered = std::iter::once(&group.home_repo_id).chain(group.repos.iter().filter(|r| **r != group.home_repo_id));
    let lines: Vec<String> = ordered
        .filter_map(|id| settings.projects.iter().find(|p| p.id == *id).map(|p| repo_line(p, *id == group.home_repo_id)))
        .collect();
    format!(
        "This chat is the main chat of the group \"{name}\": repos worked on as one product, with one main chat that runs in the home repo. Its repos:\n{repos}\nA sub you spawn may work in any of them: pass that repo's folder as `cwd` of `spawn_chat`. The sub gets its own worktree in THAT repo and its commits are merged into THAT repo's branch when it finishes, never into the home repo's. A job that changes several repos is one sub per repo (name each sub's repo in its task); a change in one repo that another repo needs (an API and its client) is ordered with `after`.",
        name = group.name,
        repos = lines.join("\n"),
    )
}

/// Adds [`note`] to a spawn's `--append-system-prompt` when `is_main` (the chat
/// has "Use subchats" on and is not a sub) and `cwd` is a group's home repo.
/// Idempotent, like the other role prompts, because a resumed child rebuilds its argv.
pub fn append_note(settings: &Settings, args: &mut [String], is_main: bool, cwd: &Path) {
    if !is_main {
        return;
    }
    let Some(group) = group_homed_at(settings, cwd) else { return };
    let text = note(settings, &group);
    if args.iter().any(|a| a.contains(&text)) {
        return;
    }
    append_system_prompt(args, &text);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::methods::spawn_chat::resolve_target_cwd;
    use crate::daemon::subchats::git::test_repo;
    use crate::daemon::subchats::worktree::{plan_spawn, land, Landing};
    use crate::daemon::subchats::{SubchatBrief, TempDataDir};

    fn project(id: &str, name: &str, path: &Path) -> ProjectConfig {
        let mut s = Settings::default();
        let (pid, _) = crate::settings::upsert_project_for_cwd(&mut s, path, "2026-11-30T00:00:00Z");
        let mut p = s.projects.into_iter().find(|p| p.id == pid).unwrap();
        p.id = id.to_string();
        p.name = name.to_string();
        p.main_chat_id = None;
        p
    }

    fn settings_with(repos: &[(&str, &str, &Path)], home: &str) -> Settings {
        let mut s = Settings::default();
        s.projects = repos.iter().map(|(id, name, path)| project(id, name, path)).collect();
        s.repo_groups = vec![RepoGroup {
            id: "g1".into(),
            name: "Zirtue".into(),
            repos: repos.iter().map(|(id, _, _)| id.to_string()).collect(),
            home_repo_id: home.into(),
            ..RepoGroup::default()
        }];
        s
    }

    fn brief() -> SubchatBrief {
        serde_json::from_str(r#"{"parent":"m","task":"t","goal":"g","done_when":"d","writes":true,"files":["a.txt"]}"#).unwrap()
    }

    #[test]
    fn only_the_home_repo_of_a_group_has_a_group_main_chat() {
        let (_a, app) = test_repo::init();
        let (_b, api) = test_repo::init();
        let (_c, solo) = test_repo::init();
        let mut s = settings_with(&[("app", "zng-app", &app), ("api", "zng-api", &api)], "app");
        s.projects.push(project("solo", "solo", &solo));
        assert_eq!(group_homed_at(&s, &app).map(|g| g.name), Some("Zirtue".to_string()));
        assert!(group_homed_at(&s, &api).is_none(), "a member that is not the home repo hosts no main chat of the group");
        assert!(group_homed_at(&s, &solo).is_none(), "a repo in no group is an ordinary project");
    }

    #[test]
    fn the_note_names_every_repo_with_its_folder_home_first_and_skips_an_id_with_no_project() {
        let (_a, app) = test_repo::init();
        let (_b, api) = test_repo::init();
        let mut s = settings_with(&[("api", "zng-api", &api), ("app", "zng-app", &app)], "app");
        s.repo_groups[0].repos.push("gone".into());
        let text = note(&s, &s.repo_groups[0]);
        let home_at = text.find("zng-app (home, where this chat runs)").expect("home is named and marked");
        let api_at = text.find("- zng-api:").expect("a member is named");
        assert!(home_at < api_at, "home first");
        assert!(text.contains(&app.display().to_string()) && text.contains(&api.display().to_string()), "folders are given");
        assert!(!text.contains("gone"), "an id with no project on this machine is left out");
        assert!(text.contains("THAT repo's branch"), "a sub's commits go to the repo it works in");
    }

    #[test]
    fn the_note_is_appended_once_to_a_main_chat_in_the_home_repo_and_to_nothing_else() {
        let (_a, app) = test_repo::init();
        let (_b, api) = test_repo::init();
        let s = settings_with(&[("app", "zng-app", &app), ("api", "zng-api", &api)], "app");
        let mut args = vec!["--append-system-prompt".to_string(), "base".to_string()];
        append_note(&s, &mut args, true, &app);
        append_note(&s, &mut args, true, &app);
        let joined = args.join("\n");
        assert_eq!(joined.matches("main chat of the group \"Zirtue\"").count(), 1, "a respawn does not double it");
        let mut other = vec!["--append-system-prompt".to_string(), "base".to_string()];
        append_note(&s, &mut other, true, &api);
        append_note(&s, &mut other, false, &app);
        assert_eq!(other.join("\n"), "--append-system-prompt\nbase", "not the home repo, and not a sub or a chat without the mode");
    }

    #[test]
    fn a_sub_in_another_group_repo_merges_into_that_repo() {
        let _data = TempDataDir::new();
        let (_a, app) = test_repo::init();
        let (_b, api) = test_repo::init();
        let s = settings_with(&[("app", "zng-app", &app), ("api", "zng-api", &api)], "app");
        // The main chat runs in the home repo and asks for a sub in the api repo.
        let target = resolve_target_cwd(&app, &api, &s.projects).expect("a registered project of the group is a valid cwd");
        let sid = uuid::Uuid::new_v4().to_string();
        let made = plan_spawn(&brief(), &target, &sid).unwrap().expect("a writer gets a tree");
        // Compared as text: the tree path comes back with forward slashes on Windows and the
        // temp repo's path carries the `\\?\` verbatim prefix.
        let norm = |p: &str| p.replace('\\', "/").trim_start_matches("//?/").to_lowercase();
        let api_trees = norm(&api.join(".claude").join("worktrees").display().to_string());
        assert!(
            norm(&made.info.path).starts_with(&api_trees),
            "the tree is made inside the api repo, not the home repo: {} (api trees at {}; home {})",
            made.info.path,
            api_trees,
            app.display()
        );
        assert!(!app.join(".claude").join("worktrees").exists(), "nothing was made in the home repo");
        let tree = Path::new(&made.info.cwd);
        std::fs::write(tree.join("api-change.txt"), "api\n").unwrap();
        test_repo::git(tree, &["add", "api-change.txt"]);
        test_repo::git(tree, &["commit", "-q", "-m", "api change"]);
        assert_eq!(land(&sid, &made.info), Landing::Merged);
        assert!(api.join("api-change.txt").exists(), "the commit landed in the api repo's checkout");
        assert!(!app.join("api-change.txt").exists(), "and not in the home repo");
    }
}
