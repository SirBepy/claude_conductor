//! Drafts in a project group (docs/architecture/project-groups.md, step 6).
//! Drafts stay stored per repo; a group's main chat reads every member repo's
//! drafts as one list, each tagged with its repo. Only the group's main chat
//! sees the merge (the same rule as the merged Backlog), so a plain chat in a
//! member repo keeps listing that repo alone.

use super::{list_for, MessageDraft};
use crate::types::Settings;
use std::path::Path;

/// One member repo of the group a chat reads drafts for.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct GroupRepo {
    pub id: String,
    pub name: String,
}

/// The repos a chat's Drafts panel merges, or `None` for every chat that is not
/// a group's main chat (or whose group has fewer than two repos on this machine).
/// The group's main chat is the home repo project's `main_chat_id`.
pub(super) fn merged_repos(settings: &Settings, project_id: &str, session_id: &str) -> Option<Vec<GroupRepo>> {
    let home = settings.projects.iter().find(|p| p.id == project_id)?;
    if home.main_chat_id.as_deref() != Some(session_id) {
        return None;
    }
    let group = settings.repo_groups.iter().find(|g| g.home_repo_id == project_id)?;
    // Home first, then the group's own order; a repo with no project here is skipped (ids are machine-local).
    let ordered = std::iter::once(&group.home_repo_id).chain(group.repos.iter().filter(|r| **r != group.home_repo_id));
    let repos: Vec<GroupRepo> = ordered
        .filter_map(|id| settings.projects.iter().find(|p| p.id == *id))
        .map(|p| GroupRepo { id: p.id.clone(), name: p.name.clone() })
        .collect();
    (repos.len() > 1).then_some(repos)
}

/// The repo that stores draft `id`: the caller's own project, else the sibling
/// repo of its group that holds it. An id found nowhere falls back to the
/// caller's project, so the usual "no such draft" error names it.
pub(super) fn owner_project(
    root: Option<&Path>,
    settings: &Settings,
    project_id: &str,
    session_id: &str,
    id: &str,
) -> String {
    let own = list_for(root, project_id);
    if own.iter().any(|d: &MessageDraft| d.id == id) {
        return project_id.to_string();
    }
    let Some(repos) = merged_repos(settings, project_id, session_id) else { return project_id.to_string() };
    repos
        .into_iter()
        .find(|r| r.id != project_id && list_for(root, &r.id).iter().any(|d| d.id == id))
        .map(|r| r.id)
        .unwrap_or_else(|| project_id.to_string())
}
