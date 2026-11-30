# Project groups (repo groups)

Several repos worked on as one product (Zirtue = zng-app, zng-api, zng-admin and one more) are a **group** over today's separate projects. The repos stay projects with their own folder, chats, drafts, todos and notes; the group only ties them together. This doc covers step 1, the data. Later steps (Settings UI, the combined git chip, the merged Backlog, the one main chat, the Ctrl+N row, favourites) read what is described here.

## Naming

The Rust type is `RepoGroup`, the methods are `*_repo_group(s)` and the settings key is `repo_groups`. `ProjectGroup` and `list_project_groups` are taken: they are the project picker's row for one folder and its worktrees (`ipc/project_groups.rs`), unrelated to this. In the UI the word is just "Group".

## Data model

`src-tauri/src/types/repo_group.rs`, stored as `Settings.repo_groups` (`types/notifications.rs`).

- `RepoGroup { id, name, repos, home_repo_id, defaults, created_at }`. `repos` holds `ProjectConfig.id`s in the order Joe listed them, not paths: a path is machine-local and the project already carries it. `home_repo_id` is the repo that hosts the group's one main chat and is always one of `repos`.
- `GroupDefaults { preferred_account_id, tracker, mcp_servers, broker_services }`: the same four fields `ProjectConfig` has, with the same meaning (`broker_services` `None` = key absent, `Some([])` = bind nothing). A repo inherits a default while its own field is unset; `defaultSource` in `src/shared/repo-groups.ts` says "own", "group" or "none" per field. Applying the inheritance to spawns is a later step; step 1 only stores it.
- `RepoGroupPatch`: every field optional, `defaults` replaces the whole struct.

Every field of every new struct has `#[serde(default)]`, and `Settings.repo_groups` parses leniently (`deserialize_lenient_repo_groups`): an entry of the wrong shape drops only itself, never the other groups or the file. A `settings.json` from before groups loads with an empty list.

## Rules the edits enforce

`src-tauri/src/settings/repo_groups.rs`, one place both the daemon and the app process call:

- A repo belongs to **at most one group**: a create or update that lists a repo another group holds is refused (`repo_in_other_group: ...`).
- A group needs a name, at least one repo, no repo twice, only ids that name a project, and a home repo among its repos.
- `defaults.preferred_account_id` refuses an API-credit account (`accounts::validate_project_binding`). `defaults.mcp_servers` pass `daemon::project_mcp::check` and have unique names, because a listed stdio server runs on this PC every turn.
- Deleting a group removes the group only: no project, chat or file is touched.
- Deleting a project prunes it from its group (`prune_dangling`, called by `delete_project`): a lost home moves to the first repo left and a group left empty is deleted.

## Persistence

The app process owns `settings.json`; the daemon holds a cache. A write goes to the daemon cache (`SettingsCache::edit_repo_groups`, which commits only if the edit succeeds), then `repo_groups_set` is published and `daemon_link/handlers.rs` replaces the app's list (pruned against its own projects) and persists it, the same path as `project_mcp_servers_set`. After applying and persisting, the handler pushes the app's settings back to the daemon (`push_settings_to_daemon`), so the daemon cache matches the pruned, persisted list even when the app dropped ids the daemon still listed, or an unrelated settings push landed between a daemon write and its notification. An edit in the daemon never prunes (`update` skips the unknown-project check for repos the group already holds, and re-validates `defaults` only when the patch changes them), so a rename is never refused for something the daemon cannot see; only the app process, which owns the project list, prunes (`prune_dangling`, which also gives a group with an empty or repeated id a fresh one). `prune_dangling` also keeps a repo in only the first group, so a direct settings write that lists it twice self-heals on the next prune. The key is machine-local in `settings/sync.rs` (`MACHINE_LOCAL_KEYS`): project ids differ per machine, so groups never sync to a paired machine.

## Methods

`daemon/methods/registry/repo_groups.rs`; the desktop reaches them through Tauri commands of the same names (`ipc/repo_groups.rs`) and `api.listRepoGroups` / `createRepoGroup` / `updateRepoGroup` / `deleteRepoGroup` in `src/shared/api.ts`.

| Method | Params | Remote |
| --- | --- | --- |
| `list_repo_groups` | none | phone only (`P`): read-only, member ids are this machine's own |
| `create_repo_group` | `name`, `repos`, `home_repo_id?` (first repo), `defaults?` | desktop pipe only |
| `update_repo_group` | `id`, `patch` | desktop pipe only |
| `delete_repo_group` | `id` | desktop pipe only |

The phone's `http-transport.ts` has no `list_repo_groups` case yet: the daemon method and its row exist, and the step that draws groups on the phone adds the case (it also needs the `shot-658-backlog-visuals` spec touched, per `check:view-spec-coverage`). The three writers have no `TRANSPORT_TABLE` row on purpose (the rationale is the comment above `list_repo_groups` in `remote_transport_table.rs`): a group's defaults can list a stdio MCP server, and only the desktop's Settings writes those. A refused write answers `invalid_params` naming the reason and publishes nothing.

## Frontend

`src/shared/repo-groups.ts`: a cache (`setCachedRepoGroups`, `listCachedRepoGroups`, `onRepoGroupsChanged`, `refreshRepoGroups`) and pure lookups: `groupOfProject`, `reposOfGroup` (home first, ids with no project skipped), `homeRepoOfGroup`, `defaultSource`. Types come from `src/types/ipc.generated.ts` (regenerate with `cargo test --manifest-path src-tauri/Cargo.toml --test export_types`).

## The combined git chip (step 4)

A group's main chat (the pointed main chat of the group's **home repo**, `groupGitSpecFor` in `src/views/sessions/group-git-resolve.ts`) draws ONE `git` chip instead of its own repo's: the group name, then `↑N ↓M` summed over every repo (`groupGitTotals`), or "<name> in sync" with the check icon when nothing is to push or pull. A plain chat in a member repo keeps its own repo's chip, since it only touches that repo; a chat on a paired machine or the phone never gets the group chip. Only commits feed the sums: uncommitted files show in the table.

Clicking it opens `GroupGitPopover` (`group-git-popover.ts`, css `group-git-popover.css`): a table Repo | Branch | To push | To pull | Changed, home repo first, the three number columns centered, one mono face and size throughout, no title and no padding around the table. A repo with nothing to push, pull or commit is listed muted (`.is-clean`), never hidden.

Reads are the single chip's own, per repo: `get_git_info` through `fetchGitInfo` (shared `gitInfoCache`, one call in flight per folder) and `get_git_dirty`, with a dirty cache beside it so a remount paints from cache while `SessionStatusbar.refreshGroupGit` (single-flight) refreshes behind it; it reruns when a turn finishes and on `refreshGit()`. The chat open never waits on it: `mountStatusbar` resolves the spec afterwards and calls `setGroupGit`, so the first paint is the ordinary chip and the group chip swaps in. A repo whose read fails keeps its cached state; one with no upstream adds 0 to the sums.
