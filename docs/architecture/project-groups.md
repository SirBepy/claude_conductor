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

## The group's main chat (step 2)

A group has **one main chat, and it is the main chat of its home repo**: the chat `ProjectConfig.main_chat_id` of the home project points at (kept by `subchats/main_pointer.rs`). There is no group marker on a chat, no daemon-side mapping file and no new Tauri command: the pointer, put-away, the draft's "Goes to" routing and adopt all behave exactly as for any project's main chat. A group's repos other than the home keep their own main chats, drawn as before.

- **Start**: the home repo's main-chat start (a draft in the home repo with Use subchats on). The Ctrl+N group row is a later step.
- **Prompt** (`daemon/subchats/group.rs`): `lifecycle/spawn.rs` calls `group::append_note` after `role.append_prompts`. When the launch is a main chat (`RoleLaunch::is_main()`, which a sub never is) and its cwd is a group's home repo, the system prompt gains a note listing every repo of the group with its folder, home first, and the rules for subs: pass the repo's folder as the sub's `cwd`, the sub's commits merge into that repo, one sub per repo at a time, order with `after`. The note is appended once (idempotent) and says nothing for any other launch.
- **Cross-repo subs need no new code**: `spawn_chat`'s `resolve_target_cwd` accepts the folder of any registered project, `worktree::plan_spawn` makes the tree under THAT repo's `.claude/worktrees/sub-<id>/tree`, and `worktree::land` merges into the branch that repo's main checkout has out. `group.rs`'s `a_sub_in_another_group_repo_merges_into_that_repo` pins it.
- **Face** (`chat-heads.ts`, `session-header.ts`): `groupOfMainChat(s, sessions)` in `project-main-chats.ts` is "the project's pointed main chat, in a project that is a group's home" (never a chat on a paired machine, never a second main chat the pointer does not name). The sidemenu's heads rail draws that one head with the purple stack face, a small stack badge in place of the project badge, `data-group="<name>"` and the label "<name> group". The header shows the same face and the group's name where a project's main chat shows its project, and nothing else: no repo heads, no group chip. The group list loads with the pointers (`loadProjectMainChats` ends with `refreshRepoGroups`) and a group change repaints the heads like a pointer move.
- The sidemenu is the heads rail (`chat-heads.ts`); there is no `sidebar-entries.ts` entry for a group.

## Backlog in a group (step 5)

`src/views/sessions/backlog-panel/backlog-group.ts` (rules, no DOM) and `backlog-panel.ts` (wiring). Todos stay stored per repo under each repo's `.claude/todos`; claims and the contract in `~/.claude/refs/ai-todos-format.md` apply per repo. The panel adds no daemon method: it calls the existing per-folder ones (`list_ai_backlog`, `read_ai_todo`, `search_ai_todos`, `ai_todo_plan_move`, `ai_todo_archive`, `ai_todo_unarchive`, `ai_todo_start_chat`) with each todo's own repo folder.

- **Who sees the merged list.** Only the group's main chat (`groupScopeFor`): the home repo project's `main_chat_id` equals the chat's session id, the group has two or more repos on this machine, the chat is local and the chat is not on the phone. A plain chat in a member repo keeps that repo's own Backlog. The test is one function so a different "is this the group main chat" marker is a one-line change.
- **Merge.** `mergeBacklogs`: every repo is fetched in parallel, a failed repo keeps its last answer, plan groups of the same name join (home repo's rows first, then each repo in PLAN.md order), the unplanned group is newest first across repos. Each todo is a copy tagged `repoId`, `repoName`, `repoCwd`.
- **Identity.** A todo id repeats across repos (two repos on one PC both mint `pc-0001`), so a row is keyed by `todoKey` = `<repoId>::<id>` (the plain id outside a group). `data-bl-id`, the open row, the reader's cache, search hits and the archive Undo all use the key; `targetOf(key)` turns it back into the folder and plain id every read and write sends.
- **UI (the whole panel, group or not): quiet, nothing to click until it is wanted.** A row is its title and nothing else. A second line exists only when it has something to say: "In progress" (a chat holds the claim; replaces the old green dot) and, in a group, the todo's repo name as plain text. The id and difficulty are in the row's tooltip (`metaLine`) and in the reader's meta line, never on the row. The reader is the title, one small muted meta line (Archived, In progress, repo, id in Fira Code, difficulty, who wrote it; none of it is a control), the summary, a plain Why and the folded sections. There are no footer buttons: Start, Move to and Archive are one menu (`todoMenuHtml`), opened by right-click on a row (which also opens that todo in the reader) or by the reader's "..." button. "Start working on this" never names a repo; in a group the chat still opens in the todo's own repo and that repo's folder holds the claim. Move to lists the todo's own repo's plan groups. Archive opens the note box and confirm under the reader (the only thing that ever sits there), and an Undo toast follows. The menu is desktop only (`canAct`): the phone and a chat mirrored from a peer read only.
- **Filter.** One funnel button beside the search box (`backlog-filter.ts` holds the rules, `filterPopoverHtml` the markup, `backlog-panel.ts` the state). Everything is "shown unless switched off", so the default hides nothing and a repo the panel has never seen is never lost. The popover has, in a group, one eye per repo with its todo count (an eye to switch a repo on and off, no "All repos" chip), then Status (Not started, In progress), Difficulty (Easy, Medium, Hard, Not rated), Written by (Joe, AI), and on a local chat "Look in finished todos" (a search also reads `done/`; it filters nothing in the list itself), and Reset when anything differs. A dot on the button says something is filtered. Filters are in memory and reset on a chat switch, and a todo asked for from outside the filter (Due card, a todo link) lifts it. While a filter hides todos, drag is off like it is while searching. Escape and a press elsewhere close the popover and the menu.
- **Look.** `backlog-panel.css`: rows are flat on the page background with a faint fill on hover and a primary tint when open (never a one-sided accent bar), a plan heading is the app's section label (DM Sans, uppercase, `--sb-muted`), Fira Code stays on todo ids only, section carets are Phosphor icons, the popover and menu are one raised surface (`--color-surface-alt`, ambient shadow), and the empty state is the shared `.v-empty`. Class names and the 230px list width are a contract of `e2e/view-harness/backlog-panel.view.spec.ts`; restyle through the CSS, not by renaming. A board (columns) view was considered and dropped: Joe chose the list.
- **What a group does not do.** No drag: the merged list has no single PLAN.md to drop into (Move to in the menu still works, on the todo's own repo's plan groups). The Due card's note ("Also due in ...") lists only repos outside the group.
- **Loading.** The first fetch waits for the group lookup (cached groups plus `list_projects`), so the list never paints one repo and then swaps. A chat whose cached groups are empty fetches at once; if the groups load later, `onRepoGroupsChanged` restarts the panel only when its own scope differs.

## Frontend

`src/shared/repo-groups.ts`: a cache (`setCachedRepoGroups`, `listCachedRepoGroups`, `onRepoGroupsChanged`, `refreshRepoGroups`) and pure lookups: `groupOfProject`, `groupHomedAt` (the group a repo is the home of), `reposOfGroup` (home first, ids with no project skipped), `homeRepoOfGroup`, `defaultSource`. Types come from `src/types/ipc.generated.ts` (regenerate with `cargo test --manifest-path src-tauri/Cargo.toml --test export_types`).

## The combined git chip (step 4)

A group's main chat (the pointed main chat of the group's **home repo**, `groupGitSpecFor` in `src/views/sessions/group-git-resolve.ts`) draws ONE `git` chip instead of its own repo's: the group name, then `↑N ↓M` summed over every repo (`groupGitTotals`), or "<name> in sync" with the check icon when nothing is to push or pull. A plain chat in a member repo keeps its own repo's chip, since it only touches that repo; a chat on a paired machine or the phone never gets the group chip. Only commits feed the sums: uncommitted files show in the table.

Clicking it opens `GroupGitPopover` (`group-git-popover.ts`, css `group-git-popover.css`): a table Repo | Branch | To push | To pull | Changed, home repo first, the three number columns centered, one mono face and size throughout, no title and no padding around the table. A repo with nothing to push, pull or commit is listed muted (`.is-clean`), never hidden.

Reads are the single chip's own, per repo: `get_git_info` through `fetchGitInfo` (shared `gitInfoCache`, one call in flight per folder) and `get_git_dirty`, with a dirty cache beside it so a remount paints from cache while `SessionStatusbar.refreshGroupGit` (single-flight) refreshes behind it; it reruns when a turn finishes and on `refreshGit()`. The chat open never waits on it: `mountStatusbar` resolves the spec afterwards and calls `setGroupGit`, so the first paint is the ordinary chip and the group chip swaps in. A repo whose read fails keeps its cached state; one with no upstream adds 0 to the sums.

## The Ctrl+N row (step 3)

Each group is one normal-size row in the project picker (`project-picker.ts`, helpers in `project-picker/group-rows.ts`): the stack icon on the primary colour, the group name with a **GROUP** tag (`.pp-group-tag`), and a "4 repos: zng-app, zng-api, zng-admin, zng-infra" line (four names, then "..."). A group is offered only when its home repo has a row and its folder exists. The row sits right before its first member repo in the current sort (at the top, below "No project", when none of its repos is listed); "No project" stays first. A member repo keeps its own row and gains a small group-name chip (`.pp-group-chip`). Search finds a group by its name or by any member repo's name. A peer machine's list has no group rows (project ids are per machine).

- **Picking** a group is picking its home repo: the row is the home repo's row (`PickerRow.grp`), so the Location step, the remembered worktree and the draft work unchanged, and the draft's Use subchats default makes it the group's main chat (step 2) or routes to the existing one ("Goes to").
- **Favourites**: a group is stored in a slot as the string `group:<id>` (`groupSlotKey` in `project-favorites.ts`), so the slot array keeps its strings-or-null format. A group row drags onto a number like a project; ctrl+N in the picker and the Ctrl+Shift+N shortcut (`startNewSessionWithFavorite`) open the home repo; the tile, the composer strip and the drag ghost draw the stack icon. A slot whose group was deleted keeps its number and goes quiet, like a missing project.
- The picker reads the group list from the `repo-groups.ts` cache and refreshes it once per open.

## Settings UI and inheritance (step 7)

**Where.** Settings > Project groups (`settings-project-groups`, desktop only: the group writers are desktop-pipe methods, so the phone never lists it). `src/views/settings/subviews/project-groups/`: `project-groups.ts` (the list, and a group's page with the header card, REPOS box, group defaults and Delete group), `new-group-modal.ts` (name, repos from `eligibleRepos`, home select; the first repo picked is the home until another is chosen; `groupFormError` gates Create), `group-defaults.ts` (the four default rows). Every edit goes through `update_repo_group` and shows a daemon refusal as worded; a repo removed from a group hands the home to the first one left, and the last repo cannot be removed. Deleting a group asks inline and calls `delete_repo_group` only: repos, chats and files are untouched.

**Defaults and the repo's own value.** A group's `defaults` hold an account, a ticket tracker, project MCP servers and broker services. A repo's own value wins field by field; a field counts as unset when the account or tracker is `None`, the MCP list is empty, or `broker_services` is `None`. `Some([])` for broker services is a choice ("no services") and stays the repo's. The same rule is `defaultSource` / `groupSetsField` in `src/shared/repo-groups.ts`, which feeds the "from group" / "own" tags and `inheritSummary` ("inherits all", "own account, MCP servers").

**Spawn path (Rust).** `settings::repo_groups::effective_projects(projects, groups)` (and `Settings::effective_projects()`) returns the project list with each grouped repo's unset fields filled from its group. Every resolver reads that list instead of `Settings.projects`: `lifecycle/spawn.rs` (MCP list, tracker), `lifecycle/broker_env.rs` (bound services), `resolve_project_account` (daemon and `ipc/projects.rs`), `get_ticket_tracker` and the tickets IPC, `picker_data`, the new-session bundle's `projectAccounts` and `spawn_chat/todo.rs`. Because the resolvers keep their worktree-to-main-repo fallback, a worktree of a grouped repo inherits too. `daemon::project_mcp::forget_unlisted` counts a group's default MCP list as a listing, so removing a server from one repo never signs out of a server the group still names. Tests: `settings/repo_groups.rs` `inherit_tests`.

**MCP servers and broker services.** The group's MCP list uses the project row's own editor (`renderMcpServersList` over an `McpStore`), so validation, the connect check and sign-in behave the same; a stdio command is still added only in Settings by Joe (project-mcp.md). A repo with no list of its own shows the group's servers read-only, and adding one gives it its own list. `broker-row.ts` is the first Settings control for `broker_services` (service chips plus "Use the default"); it writes through the generic `update_project` patch for a repo and through the group's `defaults` for a group.

**Repo tags.** A grouped repo's settings rail shows "In the <group> group" and a `from group` / `own` chip beside Account, Tickets, MCP servers and Broker services (`group-source.ts`). "own" only shows while the group sets that field, and its reset button writes the unset value back so the group's applies again. Account and Tickets name the group in their blank option ("Zirtue group (Linear, zirtue)").

**Not built.** The New group dialog does not offer to start from a vault note (no usable read API for it yet).
