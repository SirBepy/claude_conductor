use super::project::ProjectMcpServer;
use serde::{Deserialize, Serialize};

/// Settings every repo of a group inherits unless the repo sets its own value.
/// A repo shows "from group" while its own field is unset and the group's is set
/// (`src/shared/repo-groups.ts` `defaultSource`). Same meaning per field as on
/// `ProjectConfig`: `preferred_account_id`, `tracker`, `mcp_servers`,
/// `broker_services` (`None` = key absent, `Some([])` = bind nothing), `browser`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct GroupDefaults {
    #[serde(default)]
    pub preferred_account_id: Option<String>,
    #[serde(default)]
    pub tracker: Option<crate::tickets::TicketTracker>,
    #[serde(default)]
    pub mcp_servers: Vec<ProjectMcpServer>,
    #[serde(default)]
    pub broker_services: Option<Vec<String>>,
    #[serde(default)]
    pub browser: Option<String>,
}

/// Several repos worked on as one product (Zirtue = zng-app, zng-api, ...). The
/// repos stay separate projects; the group only ties them together, so removing a
/// group never touches a repo, a chat or a file. Not to be confused with
/// `ProjectGroup`, the project picker's row for one folder and its worktrees.
///
/// A repo belongs to at most one group (`settings::repo_groups` enforces it).
/// `repos` holds `ProjectConfig.id`s, not paths: a path is machine-local and the
/// project already carries it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct RepoGroup {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// Member projects, in the order Joe listed them.
    #[serde(default)]
    pub repos: Vec<String>,
    /// The repo that hosts the group's one main chat; always one of `repos`.
    #[serde(default)]
    pub home_repo_id: String,
    #[serde(default)]
    pub defaults: GroupDefaults,
    #[serde(default)]
    pub created_at: String,
}

/// A partial edit of a group. Absent = unchanged. `defaults` replaces the whole
/// struct, so a field cleared in the UI is cleared here too.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct RepoGroupPatch {
    #[serde(default)]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub repos: Option<Vec<String>>,
    #[serde(default)]
    #[ts(optional)]
    pub home_repo_id: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub defaults: Option<GroupDefaults>,
}

#[cfg(test)]
mod tests {
    use super::*;

    // A settings.json written by a build that knew fewer group fields must still load.
    #[test]
    fn a_group_missing_every_key_but_its_name_still_deserializes() {
        let g: RepoGroup = serde_json::from_str(r#"{"name":"Zirtue"}"#).unwrap();
        assert_eq!(g.name, "Zirtue");
        assert!(g.repos.is_empty() && g.home_repo_id.is_empty());
        assert_eq!(g.defaults, GroupDefaults::default());
    }

    #[test]
    fn defaults_with_a_partial_object_still_deserialize() {
        let d: GroupDefaults = serde_json::from_str(r#"{"preferred_account_id":"a1"}"#).unwrap();
        assert_eq!(d.preferred_account_id.as_deref(), Some("a1"));
        assert!(d.mcp_servers.is_empty() && d.broker_services.is_none() && d.tracker.is_none());
    }

    #[test]
    fn broker_services_none_and_empty_survive_a_round_trip_as_different_values() {
        for stored in [None, Some(vec![]), Some(vec!["figma".to_string()])] {
            let d = GroupDefaults { broker_services: stored.clone(), ..Default::default() };
            let back: GroupDefaults = serde_json::from_str(&serde_json::to_string(&d).unwrap()).unwrap();
            assert_eq!(back.broker_services, stored);
        }
    }
}
