//! Pure edits of `Settings.repo_groups` (docs/architecture/project-groups.md). The
//! daemon's methods and the app process both call these, so a group is validated
//! one way wherever it is written. Every function checks before it mutates, so a
//! refused call leaves the settings as they were.

use crate::accounts::model::Account;
use crate::types::{GroupDefaults, ProjectConfig, RepoGroup, RepoGroupPatch, Settings};

/// The group `project_id` belongs to, if any. A repo is in at most one group.
pub fn group_of<'a>(s: &'a Settings, project_id: &str) -> Option<&'a RepoGroup> {
    s.repo_groups.iter().find(|g| g.repos.iter().any(|r| r == project_id))
}

/// Why `group` cannot be stored, or `Ok`. `before` is the stored group being
/// edited: its own repos are not "already in another group", and a repo it
/// already lists is not re-checked against `projects` (so a rename still works
/// when this process has lost sight of a project). `check_defaults` is false for
/// an edit that leaves `defaults` alone, so an account or server that went stale
/// since it was stored never blocks an unrelated edit.
fn validate(
    s: &Settings,
    before: Option<&RepoGroup>,
    group: &RepoGroup,
    accounts: &[Account],
    check_defaults: bool,
) -> Result<(), String> {
    let own_id = before.map(|g| g.id.as_str());
    if group.name.trim().is_empty() {
        return Err("invalid_group: a group needs a name".into());
    }
    if group.repos.is_empty() {
        return Err("invalid_group: a group needs at least one repo".into());
    }
    for (i, repo) in group.repos.iter().enumerate() {
        if group.repos[..i].contains(repo) {
            return Err(format!("invalid_group: {repo} is listed twice"));
        }
        let already_listed = before.is_some_and(|g| g.repos.contains(repo));
        if !already_listed && !s.projects.iter().any(|p| &p.id == repo) {
            return Err(format!("invalid_group: unknown project {repo}"));
        }
        if let Some(other) = s.repo_groups.iter().find(|g| Some(g.id.as_str()) != own_id && g.repos.contains(repo)) {
            return Err(format!("repo_in_other_group: {repo} is already in \"{}\"", other.name));
        }
    }
    if !group.repos.contains(&group.home_repo_id) {
        return Err("invalid_group: the home repo must be one of the group's repos".into());
    }
    if check_defaults { validate_defaults(&group.defaults, accounts) } else { Ok(()) }
}

fn validate_defaults(d: &GroupDefaults, accounts: &[Account]) -> Result<(), String> {
    if let Some(id) = &d.preferred_account_id {
        crate::accounts::validate_project_binding(accounts, id).map_err(|e| format!("invalid_group: {e}"))?;
    }
    // A listed stdio server runs on this PC every turn, so a group's list obeys
    // the same rule as a project's (`daemon::project_mcp::check`).
    for (i, server) in d.mcp_servers.iter().enumerate() {
        crate::daemon::project_mcp::check(server).map_err(|why| format!("invalid_group: server \"{}\": {why}", server.name))?;
        if d.mcp_servers[..i].iter().any(|o| o.name == server.name) {
            return Err(format!("invalid_group: server \"{}\" is listed twice", server.name));
        }
    }
    Ok(())
}

/// Adds a group. `home` defaults to the first repo. Returns the stored group.
pub fn create(
    s: &mut Settings,
    name: &str,
    repos: Vec<String>,
    home: Option<String>,
    defaults: GroupDefaults,
    accounts: &[Account],
    now: &str,
) -> Result<RepoGroup, String> {
    let group = RepoGroup {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.trim().to_string(),
        home_repo_id: home.or_else(|| repos.first().cloned()).unwrap_or_default(),
        repos,
        defaults,
        created_at: now.to_string(),
    };
    validate(s, None, &group, accounts, true)?;
    s.repo_groups.push(group.clone());
    s.bump_generation();
    Ok(group)
}

/// Applies `patch` to the group `id`. Removing the home repo from `repos` without
/// naming a new home is refused rather than guessed.
pub fn update(s: &mut Settings, id: &str, patch: RepoGroupPatch, accounts: &[Account]) -> Result<RepoGroup, String> {
    let Some(current) = s.repo_groups.iter().find(|g| g.id == id) else {
        return Err(format!("group_not_found: {id}"));
    };
    let mut next = current.clone();
    if let Some(name) = patch.name {
        next.name = name.trim().to_string();
    }
    if let Some(repos) = patch.repos {
        next.repos = repos;
    }
    if let Some(home) = patch.home_repo_id {
        next.home_repo_id = home;
    }
    if let Some(defaults) = patch.defaults {
        next.defaults = defaults;
    }
    validate(s, Some(current), &next, accounts, next.defaults != current.defaults)?;
    if let Some(slot) = s.repo_groups.iter_mut().find(|g| g.id == id) {
        *slot = next.clone();
    }
    s.bump_generation();
    Ok(next)
}

/// Removes the group `id` and nothing else: its repos stay projects, and no chat
/// or file is touched. False when there is no such group.
pub fn delete(s: &mut Settings, id: &str) -> bool {
    let before = s.repo_groups.len();
    s.repo_groups.retain(|g| g.id != id);
    if s.repo_groups.len() == before {
        return false;
    }
    s.bump_generation();
    true
}

/// Brings the groups back in line with `projects` after a project went away or a
/// stale list arrived: drops repo ids that name no project, moves a lost home to
/// the first repo left, and deletes a group left with no repo. True when anything
/// changed.
pub fn prune_dangling(s: &mut Settings) -> bool {
    let known: std::collections::HashSet<String> = s.projects.iter().map(|p| p.id.clone()).collect();
    let before = s.repo_groups.clone();
    // A repo is in at most one group even if a hand-edited file or a direct
    // settings save listed it twice: the first group keeps it.
    let mut claimed = std::collections::HashSet::new();
    for g in &mut s.repo_groups {
        g.repos.retain(|r| known.contains(r) && claimed.insert(r.clone()));
        if !g.repos.contains(&g.home_repo_id) {
            g.home_repo_id = g.repos.first().cloned().unwrap_or_default();
        }
    }
    s.repo_groups.retain(|g| !g.repos.is_empty());
    // An empty or repeated id (a hand-edited file) would make update and delete
    // hit the wrong group, so such a group gets a fresh id.
    let mut seen_ids = std::collections::HashSet::new();
    for g in &mut s.repo_groups {
        if g.id.is_empty() || !seen_ids.insert(g.id.clone()) {
            g.id = uuid::Uuid::new_v4().to_string();
            seen_ids.insert(g.id.clone());
        }
    }
    if s.repo_groups == before {
        return false;
    }
    s.bump_generation();
    true
}

/// Replaces the whole list (the app process applying what the daemon stored),
/// pruned against this process's own projects. True when the stored list changed.
pub fn replace_all(s: &mut Settings, groups: Vec<RepoGroup>) -> bool {
    if s.repo_groups == groups {
        return false;
    }
    s.repo_groups = groups;
    // `prune_dangling` bumps when it changes anything, so bump here only otherwise.
    if !prune_dangling(s) {
        s.bump_generation();
    }
    true
}

/// The projects as the spawn path must read them: each repo of a group with its
/// own unset fields filled from the group's defaults, so a repo's own value always
/// wins and a repo with none takes the group's. "Unset" is the same rule
/// `defaultSource` in `src/shared/repo-groups.ts` draws: no account, no tracker, an
/// empty server list, an absent `broker_services` (`Some([])` is a choice and stays).
/// Every resolver in `settings::identity` (account, tracker, MCP servers, broker
/// services) takes this list instead of `Settings.projects`, so its worktree-to-main-repo
/// fallback also reaches a worktree of a grouped repo. Never write the result back:
/// a stored project keeps only what Joe set on it.
pub fn effective_projects(projects: &[ProjectConfig], groups: &[RepoGroup]) -> Vec<ProjectConfig> {
    let mut out = projects.to_vec();
    for g in groups {
        let d = &g.defaults;
        for p in out.iter_mut().filter(|p| g.repos.contains(&p.id)) {
            if p.preferred_account_id.is_none() {
                p.preferred_account_id = d.preferred_account_id.clone();
            }
            if p.tracker.is_none() {
                p.tracker = d.tracker.clone();
            }
            if p.mcp_servers.is_empty() {
                p.mcp_servers = d.mcp_servers.clone();
            }
            if p.broker_services.is_none() {
                p.broker_services = d.broker_services.clone();
            }
            if p.browser.is_none() {
                p.browser = d.browser.clone();
            }
        }
    }
    out
}

impl Settings {
    /// `projects` with the group defaults applied (see [`effective_projects`]).
    pub fn effective_projects(&self) -> Vec<ProjectConfig> {
        effective_projects(&self.projects, &self.repo_groups)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ProjectConfig, ProjectMcpServer};

    fn settings_with(ids: &[&str]) -> Settings {
        let mut s = Settings::default();
        for id in ids {
            let raw = format!(r#"{{"id":"{id}","path":"C:/x/{id}","name":"{id}","created_at":"2026-11-30T00:00:00Z"}}"#);
            s.projects.push(serde_json::from_str::<ProjectConfig>(&raw).unwrap());
        }
        s
    }

    fn make(s: &mut Settings, name: &str, repos: &[&str]) -> Result<RepoGroup, String> {
        create(s, name, repos.iter().map(|r| r.to_string()).collect(), None, GroupDefaults::default(), &[], "now")
    }

    #[test]
    fn create_stores_the_group_with_the_first_repo_as_home_and_bumps_the_generation() {
        let mut s = settings_with(&["app", "api"]);
        let before = s.settings_generation;
        let g = make(&mut s, "  Zirtue ", &["app", "api"]).unwrap();
        assert_eq!(g.name, "Zirtue");
        assert_eq!(g.home_repo_id, "app");
        assert_eq!(s.repo_groups, vec![g]);
        assert_eq!(s.settings_generation, before + 1);
    }

    #[test]
    fn a_repo_in_two_groups_is_refused_and_nothing_is_stored() {
        let mut s = settings_with(&["app", "api", "web"]);
        make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        let generation = s.settings_generation;
        let err = make(&mut s, "Other", &["web", "api"]).unwrap_err();
        assert!(err.starts_with("repo_in_other_group"), "{err}");
        assert_eq!(s.repo_groups.len(), 1);
        assert_eq!(s.settings_generation, generation, "a refused create leaves the generation alone");
    }

    #[test]
    fn a_group_can_keep_its_own_repos_when_edited() {
        let mut s = settings_with(&["app", "api", "web"]);
        let g = make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        let patch = RepoGroupPatch { repos: Some(vec!["app".into(), "api".into(), "web".into()]), ..Default::default() };
        let got = update(&mut s, &g.id, patch, &[]).unwrap();
        assert_eq!(got.repos.len(), 3);
        assert_eq!(group_of(&s, "web").map(|g| g.id.clone()), Some(g.id));
    }

    #[test]
    fn invalid_groups_are_refused() {
        let mut s = settings_with(&["app"]);
        assert!(make(&mut s, "  ", &["app"]).is_err(), "blank name");
        assert!(make(&mut s, "G", &[]).is_err(), "no repos");
        assert!(make(&mut s, "G", &["ghost"]).unwrap_err().contains("unknown project"));
        assert!(make(&mut s, "G", &["app", "app"]).unwrap_err().contains("twice"));
        let bad_home = create(&mut s, "G", vec!["app".into()], Some("zzz".into()), GroupDefaults::default(), &[], "now");
        assert!(bad_home.unwrap_err().contains("home repo"));
        assert!(s.repo_groups.is_empty());
    }

    #[test]
    fn defaults_with_a_malformed_mcp_server_or_duplicate_name_are_refused() {
        let mut s = settings_with(&["app"]);
        let server = |name: &str, url: &str| ProjectMcpServer { name: name.into(), url: url.into(), command: String::new(), args: Vec::new() };
        let try_defaults = |s: &mut Settings, servers: Vec<ProjectMcpServer>| {
            create(s, "G", vec!["app".into()], None, GroupDefaults { mcp_servers: servers, ..Default::default() }, &[], "now")
        };
        assert!(try_defaults(&mut s, vec![server("bad name", "https://x.test/mcp")]).is_err());
        assert!(try_defaults(&mut s, vec![server("a", "ftp://x.test")]).is_err());
        let twice = vec![server("a", "https://x.test/mcp"), server("a", "https://y.test/mcp")];
        assert!(try_defaults(&mut s, twice).unwrap_err().contains("twice"));
        assert!(try_defaults(&mut s, vec![server("a", "https://x.test/mcp")]).is_ok());
    }

    #[test]
    fn update_changes_only_the_named_fields_and_refuses_a_lost_home() {
        let mut s = settings_with(&["app", "api"]);
        let g = make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        let renamed = update(&mut s, &g.id, RepoGroupPatch { name: Some("Z".into()), ..Default::default() }, &[]).unwrap();
        assert_eq!((renamed.name.as_str(), renamed.repos.len()), ("Z", 2));
        let drop_home = RepoGroupPatch { repos: Some(vec!["api".into()]), ..Default::default() };
        assert!(update(&mut s, &g.id, drop_home, &[]).unwrap_err().contains("home repo"));
        let move_home = RepoGroupPatch { repos: Some(vec!["api".into()]), home_repo_id: Some("api".into()), ..Default::default() };
        assert_eq!(update(&mut s, &g.id, move_home, &[]).unwrap().home_repo_id, "api");
        assert!(update(&mut s, "nope", RepoGroupPatch::default(), &[]).unwrap_err().starts_with("group_not_found"));
    }

    #[test]
    fn delete_removes_the_group_and_leaves_every_repo_project_untouched() {
        let mut s = settings_with(&["app", "api"]);
        let g = make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        let projects_before = s.projects.clone();
        assert!(delete(&mut s, &g.id));
        assert!(s.repo_groups.is_empty());
        assert_eq!(s.projects, projects_before, "deleting a group never deletes or edits a repo");
        assert!(!delete(&mut s, &g.id), "a second delete finds nothing");
    }

    #[test]
    fn a_deleted_project_leaves_its_group_with_a_new_home_or_removes_an_emptied_group() {
        let mut s = settings_with(&["app", "api", "solo"]);
        make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        make(&mut s, "Solo", &["solo"]).unwrap();
        s.projects.retain(|p| p.id != "app" && p.id != "solo");
        assert!(prune_dangling(&mut s));
        assert_eq!(s.repo_groups.len(), 1);
        assert_eq!((s.repo_groups[0].repos.clone(), s.repo_groups[0].home_repo_id.as_str()), (vec!["api".to_string()], "api"));
        assert!(!prune_dangling(&mut s), "a second pass has nothing to do");
    }

    // The real delete path (`delete_project`) runs this, so a deleted repo never lingers in a group.
    #[test]
    fn deleting_a_project_through_the_projects_helper_prunes_its_group() {
        let mut s = settings_with(&["app", "api"]);
        make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        assert!(crate::ipc::projects::projects_test_helpers::delete_in(&mut s, "app"));
        assert_eq!(s.repo_groups[0].repos, vec!["api".to_string()]);
        assert_eq!(s.repo_groups[0].home_repo_id, "api");
    }

    #[test]
    fn a_repo_listed_in_two_groups_by_a_direct_write_stays_only_in_the_first() {
        let mut s = settings_with(&["app", "api"]);
        let g = |id: &str, repos: &[&str]| RepoGroup {
            id: id.into(), name: id.into(), repos: repos.iter().map(|r| r.to_string()).collect(), home_repo_id: repos[0].into(), ..Default::default()
        };
        s.repo_groups = vec![g("one", &["app", "api"]), g("two", &["api"])];
        assert!(prune_dangling(&mut s));
        assert_eq!(s.repo_groups.len(), 1, "the second group lost its only repo and went");
        assert_eq!(group_of(&s, "api").map(|g| g.id.as_str()), Some("one"));
    }

    #[test]
    fn groups_with_an_empty_or_repeated_id_get_fresh_ones() {
        let mut s = settings_with(&["app", "api"]);
        let g = |id: &str, repo: &str| RepoGroup {
            id: id.into(), name: repo.into(), repos: vec![repo.into()], home_repo_id: repo.into(), ..Default::default()
        };
        s.repo_groups = vec![g("", "app"), g("dup", "api")];
        s.repo_groups.push(RepoGroup { repos: vec![], ..g("dup", "x") });
        assert!(prune_dangling(&mut s));
        let ids: std::collections::HashSet<_> = s.repo_groups.iter().map(|g| g.id.clone()).collect();
        assert_eq!(ids.len(), 2);
        assert!(!ids.contains(""));
    }

    #[test]
    fn a_rename_is_allowed_for_a_repo_this_process_cannot_see_but_a_new_unknown_repo_is_not() {
        let mut s = settings_with(&["app", "api"]);
        let g = make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        s.projects.retain(|p| p.id != "api");
        let renamed = update(&mut s, &g.id, RepoGroupPatch { name: Some("Z".into()), ..Default::default() }, &[]).unwrap();
        assert_eq!(renamed.repos, vec!["app".to_string(), "api".to_string()], "nothing is pruned by an edit");
        let add_ghost = RepoGroupPatch { repos: Some(vec!["app".into(), "api".into(), "ghost".into()]), ..Default::default() };
        assert!(update(&mut s, &g.id, add_ghost, &[]).unwrap_err().contains("unknown project"));
    }

    #[test]
    fn an_edit_that_leaves_defaults_alone_is_not_blocked_by_a_default_that_went_stale() {
        let mut s = settings_with(&["app"]);
        let g = make(&mut s, "Zirtue", &["app"]).unwrap();
        // Stored directly, as an old settings file or an account kind that changed since would leave it.
        s.repo_groups[0].defaults.mcp_servers = vec![crate::types::ProjectMcpServer { name: "bad name".into(), url: "https://x.test".into(), command: String::new(), args: vec![] }];
        let renamed = update(&mut s, &g.id, RepoGroupPatch { name: Some("Z".into()), ..Default::default() }, &[]);
        assert!(renamed.is_ok(), "{renamed:?}");
        let retouch = RepoGroupPatch { defaults: Some(s.repo_groups[0].defaults.clone()), ..Default::default() };
        let same = update(&mut s, &g.id, retouch, &[]);
        assert!(same.is_ok(), "an identical defaults patch changes nothing, so is not re-validated");
    }

    #[test]
    fn replace_all_bumps_the_generation_once_even_when_it_also_prunes() {
        let mut s = settings_with(&["app"]);
        let before = s.settings_generation;
        let stale = RepoGroup { id: "g".into(), name: "G".into(), repos: vec!["app".into(), "gone".into()], home_repo_id: "app".into(), ..Default::default() };
        replace_all(&mut s, vec![stale]);
        assert_eq!(s.settings_generation, before + 1);
    }

    #[test]
    fn replace_all_prunes_ids_this_process_does_not_know() {
        let mut s = settings_with(&["app"]);
        let stale = RepoGroup { id: "g".into(), name: "G".into(), repos: vec!["app".into(), "gone".into()], home_repo_id: "gone".into(), ..Default::default() };
        assert!(replace_all(&mut s, vec![stale.clone()]));
        assert_eq!((s.repo_groups[0].repos.clone(), s.repo_groups[0].home_repo_id.as_str()), (vec!["app".to_string()], "app"));
        let same = s.repo_groups.clone();
        assert!(!replace_all(&mut s, same), "an identical list changes nothing");
    }

    // A settings.json from before groups existed keeps loading, with no groups.
    #[test]
    fn a_settings_file_without_the_field_loads_with_no_groups() {
        let s: Settings = serde_json::from_str(r#"{"poll_interval_secs":900,"projects":[]}"#).unwrap();
        assert!(s.repo_groups.is_empty());
        assert_eq!(s.poll_interval_secs, 900);
    }

    // One group of the wrong shape drops itself, not the other groups or the file.
    #[test]
    fn an_unreadable_group_entry_drops_only_itself() {
        let raw = r#"{"poll_interval_secs":900,"repo_groups":[{"id":"a","name":"A","repos":["x"],"home_repo_id":"x"},{"id":7,"name":"B"}]}"#;
        let s: Settings = serde_json::from_str(raw).unwrap();
        assert_eq!(s.poll_interval_secs, 900);
        assert_eq!(s.repo_groups.len(), 1);
        assert_eq!(s.repo_groups[0].id, "a");
    }

    // Groups persist: written to settings.json, read back by the loader a restart runs.
    #[test]
    fn groups_survive_a_save_and_load_from_disk() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let mut s = settings_with(&["app", "api"]);
        let g = make(&mut s, "Zirtue", &["app", "api"]).unwrap();
        crate::settings::save(&path, &s).unwrap();
        let back = crate::settings::load(&path);
        assert_eq!(back.repo_groups, vec![g]);
    }
}

/// Inheritance as the spawn path reads it: every resolver gets `effective_projects`,
/// so a repo with no value of its own takes its group's and a repo's own value wins.
#[cfg(test)]
mod inherit_tests {
    use super::*;
    use crate::settings::identity as id;
    use crate::tickets::{TicketTracker, TrackerKind};
    use crate::types::ProjectMcpServer;

    fn project(id: &str, path: &std::path::Path) -> ProjectConfig {
        serde_json::from_value(serde_json::json!({
            "id": id, "path": path, "name": id, "created_at": "2026-12-01T00:00:00Z"
        }))
        .unwrap()
    }

    fn server(name: &str, url: &str) -> ProjectMcpServer {
        ProjectMcpServer { name: name.into(), url: url.into(), command: String::new(), args: vec![] }
    }

    fn tracker(ws: &str) -> TicketTracker {
        TicketTracker { kind: TrackerKind::Shortcut, workspace: ws.into() }
    }

    fn group(repos: &[&str], defaults: GroupDefaults) -> RepoGroup {
        RepoGroup {
            id: "g1".into(),
            name: "Zirtue".into(),
            repos: repos.iter().map(|r| r.to_string()).collect(),
            home_repo_id: repos[0].into(),
            defaults,
            created_at: String::new(),
        }
    }

    fn full_defaults() -> GroupDefaults {
        GroupDefaults {
            browser: None,
            preferred_account_id: Some("acct-group".into()),
            tracker: Some(tracker("zirtue")),
            mcp_servers: vec![server("shared", "http://shared/mcp")],
            broker_services: Some(vec!["linear".into()]),
        }
    }

    #[test]
    fn a_repo_with_no_own_value_takes_the_groups_through_every_resolver() {
        let dir = tempfile::tempdir().unwrap();
        let (app, api) = (dir.path().join("app"), dir.path().join("api"));
        let projects = vec![project("app", &app), project("api", &api)];
        let eff = effective_projects(&projects, &[group(&["app", "api"], full_defaults())]);
        for p in [&app, &api] {
            assert_eq!(id::resolve_effective_preferred_account_id(&eff, p).as_deref(), Some("acct-group"));
            assert_eq!(id::resolve_project_tracker(&eff, p), Some(tracker("zirtue")));
            assert_eq!(id::resolve_project_mcp_servers(&eff, p), vec![server("shared", "http://shared/mcp")]);
            assert_eq!(id::resolve_project_broker_services(&eff, p), Some(vec!["linear".to_string()]));
        }
        // Stored projects stay as Joe left them.
        assert_eq!(projects[0].preferred_account_id, None);
    }

    #[test]
    fn a_repos_own_value_wins_field_by_field_and_an_empty_broker_list_is_a_choice() {
        let dir = tempfile::tempdir().unwrap();
        let (app, api) = (dir.path().join("app"), dir.path().join("api"));
        let mut own = project("api", &api);
        own.preferred_account_id = Some("acct-own".into());
        own.mcp_servers = vec![server("mine", "http://mine/mcp")];
        own.broker_services = Some(Vec::new());
        let projects = vec![project("app", &app), own];
        let eff = effective_projects(&projects, &[group(&["app", "api"], full_defaults())]);
        assert_eq!(id::resolve_effective_preferred_account_id(&eff, &api).as_deref(), Some("acct-own"));
        assert_eq!(id::resolve_project_mcp_servers(&eff, &api), vec![server("mine", "http://mine/mcp")]);
        assert_eq!(id::resolve_project_broker_services(&eff, &api), Some(Vec::new()), "binds nothing, not the group's list");
        // The fields the repo left alone still come from the group.
        assert_eq!(id::resolve_project_tracker(&eff, &api), Some(tracker("zirtue")));
        assert_eq!(id::resolve_effective_preferred_account_id(&eff, &app).as_deref(), Some("acct-group"));
    }

    #[test]
    fn a_repo_outside_every_group_and_a_group_with_nothing_set_change_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (app, other) = (dir.path().join("app"), dir.path().join("other"));
        let projects = vec![project("app", &app), project("other", &other)];
        let eff = effective_projects(&projects, &[group(&["app"], full_defaults())]);
        assert_eq!(id::resolve_effective_preferred_account_id(&eff, &other), None);
        assert_eq!(effective_projects(&projects, &[group(&["app"], GroupDefaults::default())]), projects);
        assert_eq!(effective_projects(&projects, &[]), projects);
    }

    #[test]
    fn a_worktree_of_a_grouped_repo_inherits_through_its_main_repo() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("app");
        let worktree = repo.join(".claude").join("worktrees").join("sub-1");
        let gitdir = repo.join(".git").join("worktrees").join("sub-1");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::create_dir_all(&gitdir).unwrap();
        std::fs::write(worktree.join(".git"), format!("gitdir: {}\n", gitdir.to_string_lossy())).unwrap();
        let eff = effective_projects(&[project("app", &repo)], &[group(&["app"], full_defaults())]);
        assert_eq!(id::resolve_effective_preferred_account_id(&eff, &worktree).as_deref(), Some("acct-group"));
        assert_eq!(id::resolve_project_mcp_servers(&eff, &worktree).len(), 1);
    }

    // The broker binds a chat to the set `project_services` returns; a group's list reaches it.
    #[test]
    fn the_broker_binding_and_the_effective_tracker_follow_the_group() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("app");
        let only_tracker = group(&["app"], GroupDefaults { tracker: Some(tracker("zirtue")), ..Default::default() });
        let eff = effective_projects(&[project("app", &app)], &[only_tracker]);
        let t = crate::tickets::effective_tracker(&eff, &app).map(|(t, inferred)| (t.workspace, inferred));
        assert_eq!(t, Some(("zirtue".to_string(), false)), "the group's tracker is used, not inferred from a remote");
        let services = crate::daemon::broker::binding::project_services(&eff, &app, Some(&tracker("zirtue")));
        let names: Vec<_> = services.iter().map(|s| s.name()).collect();
        assert_eq!(names, ["figma", "shortcut"], "an absent list is still the tracker plus Figma");

        let with_list = GroupDefaults { broker_services: Some(vec!["clockify".into()]), ..Default::default() };
        let eff = effective_projects(&[project("app", &app)], &[group(&["app"], with_list)]);
        let services = crate::daemon::broker::binding::project_services(&eff, &app, None);
        assert_eq!(services.iter().map(|s| s.name()).collect::<Vec<_>>(), ["clockify"]);
    }

    #[tokio::test]
    async fn a_sign_in_a_groups_default_list_still_names_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("mcp-oauth.json");
        for u in ["http://shared/mcp", "http://gone/mcp"] {
            crate::daemon::mcp_oauth::seed_for_test(&store, u, "tok");
        }
        let g = group(&["app"], full_defaults());
        let urls = ["http://shared/mcp".to_string(), "http://gone/mcp".to_string()];
        let gone = crate::daemon::project_mcp::forget_unlisted(&store, &[], &[g], &urls).await.unwrap();
        assert_eq!(gone, vec!["http://gone/mcp".to_string()]);
        assert!(crate::daemon::mcp_oauth::signed_in(&store, "http://shared/mcp"));
    }
}
