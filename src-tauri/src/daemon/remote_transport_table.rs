//! The phone/peer-machine RPC allowlist consulted by `remote_handlers::rpc_dispatch`
//! and by `machines/forward.rs` before relaying a call to a paired peer. Split out of
//! `remote_handlers.rs` (ai_todo 934): the table's own per-method rationale comments
//! (required by this repo's `CLAUDE.md`) and its coupled `#[cfg(test)] mod tests` were
//! most of that file's regrowth past its size convention. `remote_handlers.rs`
//! re-exports `TransportMask`, `TRANSPORT_TABLE`, and `allowed` so every existing
//! `remote_handlers::...` path (`machines/forward.rs`'s import, doc comments across
//! `daemon/methods/`, `remote_server.rs`'s glob import) keeps resolving unchanged.

use crate::daemon::rpc::Transport;

/// Which transports may invoke one daemon RPC method. `phone` is the
/// original (and only, pre-federation) remote surface; `machine` is a
/// paired peer daemon mirroring/forwarding a session. `Transport::Local`
/// (the desktop pipe) is never gated - see `allowed`.
#[derive(Clone, Copy)]
pub(crate) struct TransportMask {
    pub phone: bool,
    pub machine: bool,
}
const P: TransportMask = TransportMask { phone: true, machine: false };
const PM: TransportMask = TransportMask { phone: true, machine: true };
// Machine-only: session mirroring control-plane RPCs a phone has no
// business calling. First user: `peer_unpaired` below.
const M: TransportMask = TransportMask { phone: false, machine: true };

/// Daemon RPC methods a remote client (phone or peer machine) may invoke via
/// `POST /api/rpc`, and which of the two may. This is the load-bearing
/// security allowlist: anything NOT here is 403, so adding a method is a
/// deliberate, reviewable act. Deliberately EXCLUDED: `shutdown_daemon`,
/// `set_settings` (could disable security), and the streaming methods `attach_session` /
/// `detach_session` / `subscribe_global` (connection-scoped; the WS endpoint
/// handles streaming instead). See the tests below.
pub(crate) const TRANSPORT_TABLE: &[(&str, TransportMask)] = &[
    // Session-mirroring surface: a peer machine needs these to list, spawn,
    // drive and read a chat it mirrors, same as the phone always could.
    ("list_instances", PM),
    // A peer machine mirroring a session needs its own open question/
    // permission cards merged in (the handler already restricts a
    // PeerMachine caller to its OWN local prompts, never a prompt WE
    // mirrored from a third machine - see methods/permission.rs's one-hop
    // guard). No new trust class: a peer is already trusted with
    // send_message/respond_permission/cancel_turn, and this is read-only.
    ("list_pending_prompts", PM),
    // Write: spawns a claude process rooted at any client-supplied cwd. The
    // baseline capability every "strictly weaker" rationale below is measured against.
    ("start_session", PM),
    // Write: session_id is looked up in the live session map, not a path.
    ("send_message", PM),
    ("cancel_turn", PM),
    // Write: Chat menu's Freeze/Unfreeze and the composer's "Send now
    // (unfreezes chat)" choice. Freeze is `cancel_turn` plus a registry flag
    // on a session_id the caller already knows; unfreeze clears that flag and
    // at most re-sends "continue" - both strictly weaker than send_message, and
    // a peer machine forwarding either for a chat it mirrors adds no new trust
    // class over the send_message/cancel_turn it already has.
    ("freeze_session", PM),
    ("unfreeze_session", PM),
    // Sidebar Hide/Unhide and the project-rail filter, so the phone shows the
    // same chats hidden as the desktop. Reads/writes only lists of opaque
    // session ids and project cwds in its own file (sessions/hidden_chats.rs);
    // hides nothing from any other surface.
    // PM (was P): the machine hosting a chat owns its hidden flag, so a paired
    // peer reads our list and forwards a hide/unhide for a chat we host. The
    // handler clamps a peer-origin write to our own session ids and drops its
    // project fields, so a peer cannot hide anything but chats we host and
    // gains nothing a phone token lacks.
    ("get_hidden_chats", PM),
    ("update_hidden_chats", PM),
    ("respond_permission", PM),
    ("respond_question", PM),
    // A correction of an answered card, from the same surfaces that may answer one. It writes only
    // to the decisions log of the window's own chat, for that chat or a sub of it.
    ("correct_card_answer", PM),
    // `respond_secret` is machine-only, further down: a secret is typed on the
    // desktop only. list_pending_prompts shows the card to a phone, but a
    // stolen phone token must not be able to plant an attacker-chosen
    // credential into the agent's cwd, so a phone never gets a row.
    // Write: resolves one render-confirmation waiter by client-supplied id.
    // Strictly weaker than `respond_question` above, which takes the same kind
    // of id and also delivers an answer. A phone is a legitimate renderer, so
    // excluding it would ack false for every phone-delivered question (todo 735).
    // PM: a peer machine mirroring the chat is an equally legitimate renderer,
    // and it already carries respond_question - no new trust class.
    ("confirm_question_rendered", PM),
    // Read-only: durable Skip marks for one session_id, so a phone reopening
    // a chat sees "Skipped" instead of "awaiting answer" forever (todo 661).
    // PM: a peer machine mirroring the chat needs the same Skip history; it
    // already sees the chat's full transcript via load_history_page.
    ("get_skipped_question_marks", PM),
    // Write: the phone sidemenu's Jarvis entry, the desktop Jarvis window's
    // get-or-spawn. Takes no params; spawns at most the one Jarvis singleton
    // in its fixed jarvis-home cwd through the same billing-gated
    // spawn_session, so strictly weaker than start_session. Phone only: a
    // peer machine never sees this daemon's Jarvis row either.
    ("ensure_jarvis_session", P),
    // Write: model/effort/auto-accept for a session_id the caller already
    // knows. Each is strictly weaker than start_session (picks the model the
    // NEXT spawn uses) or send_message (auto-accept only skips a permission
    // prompt the caller could `respond_permission` through anyway) - a peer
    // machine mirroring the chat adds no new trust class over what it
    // already has.
    ("set_session_effort", PM),
    ("set_session_model", PM),
    ("set_auto_accept", PM),
    ("list_auto_accept", PM),
    // Same class as set_auto_accept/list_auto_accept just above: it steers the
    // chat's own system prompt and, when turned on, moves the chat's recorded
    // model to Opus (what set_session_model already lets a peer do). The API-credit refusal is checked daemon-side, so a peer
    // or phone cannot use it to reach that account kind.
    ("set_subchats_on", PM),
    ("list_subchats_on", PM),
    // Phone only: "Turn into main chat" in the same folder, set_subchats_on with the rule that
    // a covered project takes no second main chat, and optionally a hand-off note (weaker than
    // send_message). The preview is read-only. A mirrored chat is not offered it, so no `M`; a
    // move into another folder (promote_to_project) creates folders and stays desktop-only.
    ("turn_main_preview", P),
    ("turn_into_main", P),
    // Read-only: a main chat's stored sub cards, which the chat pane merges into
    // its timeline. A peer machine mirroring the chat renders the same pane, so PM.
    ("list_subchat_cards", PM),
    // Read-only: the finished subs of a project's main chats, read from those same card
    // logs, for the dashboard's Done list. Same pane on a mirrored main chat, so PM.
    ("list_done_history", PM),
    // Phone only: the phone reads a sub in place from the main chat's header and
    // needs the way out too. Sub rows do reach a paired peer's mirror (remote lists
    // keep them and the client hides them, so a mirrored main chat's cards and
    // prompts still route), but turning a sub into a chat is its host's decision, so
    // this is refused from a peer. The client hides "Move to sidebar" on a mirrored
    // chat (`isMirrored`) so the refusal is never what Joe finds out by clicking.
    ("move_sub_to_sidebar", P),
    // A sub menu's Pin to sidemenu (it replaced Move to sidebar in the chat
    // menu, which the phone shares). Phone only for the same reason as the row
    // above: whether a sub gets a sidebar shortcut is its host's decision, so a
    // paired peer is refused. It only sets a flag on a sub; nothing leaves the PC.
    ("set_sub_pinned", P),
    // Opaque gallery ids of every image in one sub's transcript, no bytes (the
    // ids go to dashboard_gallery_image, itself P). A paired machine too: the home of
    // a main chat lists the images of a sub that runs here. The handler answers a
    // peer only for a sub whose stored `home.machine_id` is the caller (ctx.transport,
    // never a payload field) and an empty list for any other id, so a peer is never
    // handed the transcript file paths of a chat of this machine's own. The ids it
    // gets back it can only redeem through `sub_gallery_image` below.
    ("list_session_images", PM),
    // Read-only: what one chat asked Joe and what he answered, for the Questions tab of an
    // opened chat. The phone already shows both in that chat's transcript. A paired machine
    // too, for a sub that runs here: held to the same rule as `list_session_images` (a sub
    // whose stored `home.machine_id` is the caller, an empty list for any other id).
    ("list_chat_questions", PM),
    // Machine-only: one image of a sub that runs here, for its home (methods/sub_view.rs).
    // Acts only on a sub whose stored `home.machine_id` is the calling machine's, and reads
    // an id only when this machine's own scan of that sub's transcript lists it, so a peer
    // cannot make the host read any other file. Any other case is the same refusal as a
    // missing image. A view-only peer is held to the chats it started by peer_scope's
    // generic `session_id` rule (`started_by`), not by the stored home. A phone reads its gallery through
    // dashboard_gallery_image, so it has no row.
    ("sub_gallery_image", M),
    // The three brief lines (task, goal, done when) of one sub, for the card's
    // details. A paired machine too: the home of a main chat shows the card of a sub
    // that runs here, and the brief lives on this host. A peer reads only a sub whose
    // stored `home.machine_id` is the caller (the handler checks it against
    // ctx.transport and answers any other id as an unknown one), and the three
    // lines are what the home composed itself, so nothing new leaves this machine.
    ("get_sub_brief", PM),
    // A card menu's "Shown badly" flag (methods/registry/shown_badly.rs). The menu
    // is shared with the phone and the call only appends the card and Joe's note
    // to this PC's shown-badly log. Phone only: a peer never writes here, and a
    // flag on a mirrored chat stays on this PC because the call names the chat
    // `chat_id`, which machines/forward.rs does not route.
    ("flag_shown_badly", P),
    // Phone only, for the same reason: the phone's chat menu offers "Move into main
    // chat" and needs the picker's default. Both are refused from a peer, since
    // which main chat a chat belongs to is its host's decision, and the daemon
    // reads only its own registry and card logs. The client hides the item on a
    // mirrored chat.
    ("move_chat_into_main", P),
    ("former_main_chat", P),
    // Read-only transcript paging - the chat pane's own render path, so a
    // peer machine mirroring a session needs it too.
    ("load_history_page", PM),
    // Read-only: fetch one ToolResult's untruncated output (the "Load full
    // output" affordance on a page-truncated tool row). Same read-only
    // transcript access as load_history_page, just addressed by seq.
    ("load_event_detail", PM),
    // Read-only past-session browsing for the phone History view (mirrors
    // desktop's `list_history` / `load_history` Tauri commands). Without
    // these HttpTransport had no case for either name, so the view silently
    // rendered empty.
    ("list_history", P),
    // PM: read-only, same transcript access as load_history_page above - a
    // peer machine mirroring the chat needs it for the same render path.
    ("load_history", PM),
    // Read-only: the same transcript as load_history, folded to a message count
    // and a model name so the session-detail cards never ship the file itself.
    // PM for the same reason load_history is: a peer mirroring the chat reads
    // its own statusbar off this.
    ("transcript_stats", PM),
    // Write: re-registers an ended session as Interactive (History's "Continue
    // this chat"). Narrow mutation, strictly weaker than start_session
    // (already remote-callable). Without this the button silently no-op'd on
    // remote (403, swallowed by the caller).
    ("register_historical", P),
    // Read-only: path is canonicalized and prefix-checked against
    // <app-data>/chat-attachments/ in read_attachment_impl. PM: a peer
    // machine mirroring the chat renders the same pasted images the chat
    // pane does locally, over its OWN <app-data>/chat-attachments/ (the
    // optional session_id param lets forward.rs route the call there).
    ("read_attachment", PM),
    // Write: phone composer paperclip upload. Bytes land in the path-validated
    // chat-attachments dir (write_attachment rejects path-traversal session ids),
    // so this is not an arbitrary-write primitive. PM: a peer forwarding an
    // upload into a chat it mirrors writes into ITS OWN validated dir, same
    // guard - no new trust class over the send_message it already has.
    ("paste_attachment", PM),
    ("list_characters", P),
    ("list_project_groups", P),
    // Read-only: the repo groups (docs/architecture/project-groups.md), so the phone
    // can draw a group's chip and picker row. Ids and names only plus the group's
    // defaults (the same account id, tracker and MCP server list `list_projects`
    // already returns per project). P, never M: the member ids are this machine's
    // own project ids, meaningless to a peer.
    // `create_repo_group` / `update_repo_group` / `delete_repo_group` have NO row on
    // purpose: a group's defaults can list a stdio MCP server that runs on this PC
    // every turn, and only the desktop's Settings may write that (CLAUDE.md,
    // project MCP servers). They stay desktop-pipe-only like `update_project`.
    ("list_repo_groups", P),
    // Read-only: list_project_groups + per-project stats, CLAUDE.md scopes and
    // account bindings, plus settings/accounts/projects, all of which are
    // already P individually. Every path it touches comes from the daemon's
    // own project list, never from params (it takes none).
    // PM: `list_machine_projects` forwards this to the machine whose projects
    // the new-chat picker is showing. The handler answers a PeerMachine caller
    // with only `{groups, stats}` (image-avatar disk paths blanked), decided
    // from the connection's transport and not a param, so the settings,
    // account registry and CLAUDE.md scopes stay phone-only data.
    ("new_session_bundle", PM),
    // Read-only: `file` is canonicalized and prefix-checked against the
    // character's own dir via Character::asset_path_checked (todo 656).
    ("character_asset_url", P),
    // Read-only: resolves the same character/slot voiceline rule
    // `notifications::fire` uses natively (mute/whitelist/character gating
    // included) and returns a data URL instead of playing bytes, so the
    // remote client can mirror the sound the desktop app just played.
    ("resolve_voiceline", P),
    ("resolve_whitelist_characters", P),
    ("list_session_characters", P),
    // Write: assigns a character to a freshly-created remote session (the
    // desktop-only Tauri command `ensure_session_character` had no remote
    // mirror, so remote-started chats never got an avatar - ai_todo fix).
    // Only mutates `session_characters` for the given session_id via
    // whitelist pick_random; cannot touch any other settings field.
    ("ensure_session_character", P),
    // Read-only project list. PM only for a paired machine still on a build
    // whose `list_machine_projects` forwards this method (current builds
    // forward `new_session_bundle`); nothing in this tree calls it from a peer.
    ("list_projects", PM),
    // Read-only self+peers view for the phone's new-chat machine picker
    // (parity with desktop's own picker). P, never M: a peer machine already
    // knows its own federation state from its own registry, and this
    // daemon's OTHER peers are none of its business. `PeerMachineView`
    // (registry.rs) already strips the bearer `token` field before this
    // response is built, so nothing secret crosses the wire either way.
    ("list_machines", P),
    // Read-only cross-machine project list for the same picker: `machine_id
    // == self` returns this daemon's own `{groups, stats}`, any other known
    // machine forwards `new_session_bundle` to it (see methods/machines.rs). P,
    // never M, same reasoning as list_machines above.
    ("list_machine_projects", P),
    // The same picker's account step for a chat aimed at another machine:
    // `list_machine_accounts` lists that machine's accounts (display fields
    // only) plus its binding for the project, and `set_machine_project_account`
    // saves a pick as that binding there. P, never M, like the two above. The
    // write wrapper refuses this machine's own id, so the phone cannot rebind
    // its own desktop's projects through it (its local flow skips persisting on
    // purpose); the host decides whether a paired machine may write, see
    // `peer_set_project_account` below.
    ("list_machine_accounts", P),
    ("set_machine_project_account", P),
    // Read-only, gated by reject_unknown(cwd) in registry.rs (todo 656).
    ("project_last_activity_at", P),
    // Read-only account-pin resolution, gated by reject_unknown(cwd) in the
    // handler (registry.rs) since cwd is client-supplied.
    ("resolve_project_account", P),
    // Read-only tracker lookup for linking ticket ids in a phone-rendered chat,
    // reject_unknown(cwd)-gated in project_meta.rs. Never returns a token.
    ("get_ticket_tracker", P),
    // PM (was P): the statusbar's todos chip counts the todos of a chat
    // mirrored from a paired machine, forwarded by `session_id` exactly like
    // `list_ai_todos` below, and the picker badge keeps its cwd-only call. Same
    // handler-level trust rule (project_meta.rs: `resolve_cwd_for`), and the
    // count is read-only and strictly less than the list it replaced for the chip.
    ("count_ai_todos", PM),
    // PM: the todos chip of a chat mirrored from a paired machine reads the
    // host's list, forwarded by `session_id`. With a `session_id` the host
    // resolves the cwd from its own registry (pr_review.rs `resolve_cwd`), so
    // a peer cannot steer the read to an arbitrary path. A peer that sends no
    // `session_id` is refused by the handler (`resolve_cwd_for`), because
    // without one the cwd falls to `reject_unknown`, which accepts any
    // registered project. Every PM method below that takes a cwd plus an
    // optional `session_id` carries the same handler-level refusal.
    ("list_ai_todos", PM),
    // PM, same reasoning as `list_ai_todos` above: the Backlog panel's list and
    // reader for a mirrored chat are forwarded by `session_id` to the host,
    // which resolves the cwd from its own registry (a peer naming only a cwd is
    // refused, as for `list_ai_todos`; `read_ai_todo` returns full bodies). Read-only. The panel's
    // writes (`ai_todo_archive`, `ai_todo_unarchive`, `ai_todo_plan_move`,
    // `ai_todo_plan_reorder_groups`, `ai_todo_start_chat`) are deliberately
    // absent: desktop-pipe only, so neither a phone nor a peer can edit PLAN.md,
    // move a todo to `done/`, or spawn a chat through them.
    ("list_ai_backlog", PM),
    ("read_ai_todo", PM),
    // Read-only, gated by reject_unknown(root) in registry.rs (todo 656).
    // PM (was P): an optional `machine_id` param now lets a caller ask for a
    // peer's own project icon/tech instead of this daemon's filesystem
    // (project_meta.rs's `forward_project_read_if_peer`) - the peer's own
    // copy of this method, reached that way, must accept a PeerMachine
    // caller too, same as the method itself being forwarded.
    ("get_project_tech", PM),
    // Read-only fs read + base64 return; gated by reject_unknown(root) in
    // registry.rs - was the worst of the four todo-656 findings (unguarded).
    // PM (was P): same machine_id-forward reasoning as get_project_tech above.
    ("get_project_icon", PM),
    // Read-only usage/token history for the remote homescreen + statistics.
    ("get_history", P),
    // Row count of a usage-history range, so the phone can tell its cached
    // copy still matches the PC's table. Read-only, returns one integer.
    ("get_history_meta", P),
    ("get_token_history", P),
    ("get_active_sessions", P),
    // Read-only current-usage-percentage + per-account login-state maps for the
    // phone Dashboard (mirrors desktop's `get_usage_map` / `get_auth_state_map`
    // Tauri commands). See their handlers in `daemon/methods/registry.rs` for
    // the cross-process derivation notes.
    ("get_usage_map", P),
    ("get_auth_state_map", P),
    // Write-ish but narrow: triggers a live claude.ai poll on the connected
    // desktop app (click-to-refresh usage dials) - it cannot mutate anything
    // besides the usage snapshot cache/DB the read-only methods above already
    // expose, and only refreshes (never adds/removes) an account.
    ("request_live_usage_refresh", P),
    // Read-only cached API-credit figures per API-credit account (balance, spend,
    // limit, blocked flag), the phone's counterpart of the desktop meter. Phone
    // only: the figures describe THIS machine's accounts, which a peer has no
    // use for (it mirrors chats, not billing), so no `PM`.
    ("get_api_credit_status", P),
    // Narrow write: makes the daemon re-read the Console for one account and
    // update that cache. No input reaches the Console beyond the account id,
    // the stored credential is untouched, and the Console read is idempotent.
    // Phone only, for the same reason as the read above.
    ("refresh_api_credit_status", P),
    // Figures only, no key: each Endpoint account's provider balance / key cap /
    // plan window and the token sums Conductor counted on it. Like `list_accounts`
    // it describes THIS machine's accounts, so phone only, no `PM`. The key is
    // read inside the daemon fetcher and never reaches a result.
    ("get_provider_usage", P),
    // `set_console_session` is deliberately ABSENT (desktop pipe only): it
    // stores a credential, and a stolen phone token must not be able to plant
    // one, same stance as `respond_secret` above.
    // Read-only, transcript-derived context-window status for a session
    // (mirrors desktop's `context_status` Tauri command). Without this the
    // phone had no daemon RPC for it at all - it silently fell back to a
    // frontend heuristic using a possibly-stale cached model, which could
    // show a wildly different % than desktop for the same session.
    // PM (was P): missed in the G10 git/file-read remask sweep, so the
    // context chip never reached a session mirrored from a paired peer
    // machine - `resolve_cwd` doesn't apply here since this reads the
    // OWNING daemon's own transcript/registry by session_id, same as
    // load_history_page above.
    ("context_status", PM),
    // Read-only account registry so the phone's new-chat picker lists the same
    // accounts as desktop (ai_todo 241). Read-only: no add/remove/logout/default
    // mutators are exposed - the phone can pick an account to spawn under, not
    // reconfigure the desktop's accounts. An Endpoint account's row carries its
    // base URL and model ids (the picker needs the models) but never its key,
    // which lives only in the DPAPI key file the desktop-process
    // `add_endpoint_account` / `replace_endpoint_key` commands write. Those
    // commands are not daemon methods, so no row here can expose the key.
    ("list_accounts", P),
    // The statusbar account chip's "move this chat to another account". It
    // re-points one existing chat at an account the daemon already holds (the
    // handler only sets the id and restarts the child), so it reconfigures no
    // account itself - the same trust class as start_session's account_id.
    // P, not PM: accounts are per-machine, so a peer's account ids mean nothing
    // to this daemon's registry.
    ("move_session_to_account", P),
    // Visual settings (theme, colors) so the phone mirrors the desktop appearance.
    // set_settings is deliberately NOT here (phone must not mutate desktop settings).
    ("get_settings", P),
    // Read-only: the PC app's release version and build date, for the phone's
    // Settings > About. Nothing a paired phone could not already learn from the
    // app it installs; P, not PM, because a peer machine has no About page.
    ("get_version_info", P),
    // The phone hands over its own connection journal so a drop shows up in the
    // daemon log next to the PC's side of it. P, not PM: only a phone has such a
    // journal, and a method that writes log lines is not something another
    // machine should reach. The handler caps lines, length and rate per device.
    ("report_link_journal", P),
    // The phone's voice-note upload (voice_upload/): begin asks where the PC's copy
    // of one recording ends, chunk appends the next piece and the last one publishes
    // a hash-verified file into the app-data audio folder. Write, so the rationale:
    // phone only, because only the phone records and a peer machine has no recording
    // to send. The files are filed under the device id of the authenticated
    // connection (never a param), names are plain identifiers, chunks and total size
    // are capped, and nothing a caller sends is ever executed or read back, so a
    // stolen phone token can add audio files to one folder and no more. Not PM.
    ("voice_upload_begin", P),
    ("voice_upload_chunk", P),
    // Read-only: where the transcription of the phone's own uploads stands, so the
    // phone can move a row to "Transcribed". Phone only, like the upload it
    // follows; it answers a state word per recording the caller's own device
    // uploaded (the device comes from the connection, never a param), reads one
    // small receipt each, caps the list, and returns no transcript text or path.
    ("voice_transcription_status", P),
    // Read-only filesystem scan of the slash-command/skill dirs so the phone's
    // `/` autocomplete popup populates like desktop's (was always empty otherwise).
    // Guarded by reject_unknown(project_dir) in registry.rs when project_dir is set.
    ("list_slash_commands", P),
    // Scheduled-items list + mutators (ai_todo 257 shipped the read; ai_todo 259
    // added the writes). Rationale for exposing the mutators remotely: a paired
    // client can already `start_session` + `send_message` (spawn and drive an
    // arbitrary `claude` run) and `respond_permission`, so every schedule
    // mutator is strictly WEAKER than the remote surface already granted -
    // `schedule_fire_now` just fires a pre-composed message `send_message`
    // could already send, and create/update/delete only manage a queue of
    // future sends. The trust boundary is the same pairing token for all of
    // them. `schedule_list_external` stays desktop-only (it's a Windows Task
    // Scheduler read, not a daemon RPC).
    ("schedule_list", P),
    ("schedule_create", P),
    ("schedule_update", P),
    ("schedule_delete", P),
    ("schedule_fire_now", P),
    // Switching a repeating item off/on is weaker than `schedule_delete`, which
    // the phone already has; same pairing-token boundary as the rows above.
    ("schedule_set_paused", P),
    // Read-only HTML preview store (ai_todo 138), phone-ready per the design's
    // "RPC-mirrored like read_attachment" decision. The WRITE path
    // (`push_preview`) is deliberately NOT here: pushes go through the
    // unauthenticated `/hooks/preview` hook-server endpoint instead, mirroring
    // the existing push(hook server)/read(remote RPC) split for this feature.
    // PM: a paired peer reads the previews of a chat IT mirrors from this
    // machine (the store lives on the host). The handler narrows a peer to
    // one named chat hosted here and never serves session-less previews, so
    // a peer gets strictly less than the phone's whole-timeline read.
    ("list_previews", PM),
    ("get_preview", PM),
    // P: the phone saves the control values and page state it changes, same as
    // the desktop. Not PM: a peer must not write a preview this machine hosts.
    ("set_preview_state", P),
    // P: a long-press on a shared mockup element on the phone messages the chat
    // owning it, the same user-message path the phone's own sends use. Not PM: a
    // peer must not post into this machine's chats through a preview.
    ("message_shared_element", P),
    // Read-only: one raster image (png/jpg/gif/webp/bmp, size-capped) under a
    // registered project root, a session cwd or the chat-attachments dir.
    // The ask_user_question option previews and the status bar's
    // agent-surfaced images need it for a mirrored chat. PM because the same
    // path guard (`registry/image_read.rs`) applies to the phone and a peer
    // alike; a peer must also name a chat hosted here. The desktop's own
    // unrestricted `read_image_file` Tauri command is NOT this method.
    ("read_image_file", PM),
    // Close-chat (ai_todo: phone's "clear_session" had no remote path at all,
    // so the button silently no-op'd). Strictly weaker than the remote surface
    // already granted: a paired client can already `start_session` +
    // `send_message` to spawn and drive an arbitrary `claude` run, so ending
    // one it already knows the id of is not a new capability class. Mirrors
    // desktop's `ipc::clear_session` (builtins.rs): `end_session` kills the
    // underlying process for daemon-hosted (interactive) sessions and marks
    // the registry entry ended; `mark_session_ended` alone is the fallback for
    // sessions `end_session` doesn't know about (e.g. External, not in the
    // daemon's SessionMap) so the sidebar entry still clears instead of
    // leaving a ghost row. Without both, remote close-chat would either 403
    // or silently leak the subprocess (the exact bug `clear_session` exists
    // to prevent - see builtins.rs's doc comment).
    ("end_session", PM),
    ("mark_session_ended", PM),
    // The way back from a put-away (Joe, 2026-12-05). A phone can put a project's main chat
    // away with the two rows above, so it gets the reopen doors too: read the put-away rows
    // (the ordinary listing strips them), reopen, read what is paused, answer "Continue the
    // plan?". A phone is a person at a screen, and waking paused subs is weaker than the
    // `start_session` it already has. Phone only: a paired machine never reopens a chat here.
    ("list_put_away", P),
    ("reopen_main_chat", P),
    ("put_away_paused", P),
    ("resume_paused", P),
    // Read/write worktree picker data (ai_todo 434): phone had no daemon RPC
    // for any of these, so the picker silently showed nothing. Same git
    // subprocess calls the desktop Tauri commands already run locally.
    // All path params reject_unknown-gated in worktrees.rs (verified todo 656).
    ("list_worktree_details", P),
    ("create_worktree", P),
    ("remove_worktree", P),
    // PM (was P): Code mode's branch switcher for a session
    // mirrored from a paired peer machine needs the same read. `resolve_cwd`
    // (pr_review.rs) resolves `cwd` from the owning daemon's own registry
    // when `session_id` is sent, ignoring the forwarded `cwd` - no new trust
    // class, a peer forwarding this already carries send_message/
    // load_history_page.
    ("get_recent_branches", PM),
    // Read-only PR-review file browsing (ai_todo 244), mirrors desktop's
    // `ipc::git_diff` commands; pr_review.rs rejects any unknown `cwd`.
    // PM (was P): Code mode's diff/range-files views for a
    // session mirrored from a paired peer, same `resolve_cwd` guard as above.
    ("get_range_files", PM),
    ("get_file_diff", PM),
    // Read-only: turns hex words in a phone-rendered chat into commit links.
    // pr_review.rs rejects any unknown `cwd`; candidates are hex-filtered.
    ("resolve_commit_refs", P),
    // Read-only: a file's committed content for the PR/commit modal's File
    // view. reject_unknown(cwd)-gated in pr_review.rs; rev/path refuse `-`.
    // PM (was P): Code mode's file-at-rev view for a mirrored
    // session, same `resolve_cwd` guard as get_range_files above.
    ("get_file_at_rev", PM),
    // Read-only branch-preview tree listing: `git ls-tree` of another branch
    // without checking it out, for Code mode's branch switcher Preview
    // action. Same reject_unknown(cwd) gate as
    // get_range_files/get_file_at_rev above; branch name is
    // `--end-of-options`-guarded and leading-dash-rejected in git_diff.rs so
    // it can never be read as a git flag. PM (was P): same
    // `resolve_cwd` guard as above.
    ("list_branch_files", PM),
    // Read-only statusbar chips + location-picker scan (mirrors desktop's
    // `ipc::git` / `ipc::servers` / `ipc::claude_scopes` commands), path
    // params reject_unknown-gated in statusbar.rs. Missing here was the
    // confirmed root cause of the phone's forever-loading git chips.
    // PM (was P) for the first four: un-hides the git/branch/
    // commits chips and the commits popover for a session mirrored from a
    // paired peer machine - `resolve_cwd` resolves `cwd` from the OWNING
    // daemon's own registry when `session_id` is sent, ignoring the
    // forwarded `cwd`, so a peer can't steer these reads by whatever path it
    // sends. `list_project_servers`/`list_claude_md_scopes` stay P: no
    // mirrored-chat caller for either yet.
    ("get_git_info", PM),
    ("get_git_dirty", PM),
    ("get_commit_sync", PM),
    ("get_commit_history", PM),
    // Write action off the commits chip's push button (path gated by
    // reject_unknown in statusbar.rs, same as the worktree writes above).
    ("push_commits", P),
    // Read-only `@`-mention file-autocomplete popup source (todo 1022, split
    // from todo 1007's reachability table). Gated by reject_unknown(cwd) in
    // files.rs, same as the statusbar/worktree/pr_review reads above - without
    // it a remote client could point `git ls-files` at any path on disk.
    // PM (was P): Code mode's file tree for a session mirrored
    // from a paired peer machine needs this too; `resolve_cwd` resolves
    // `project_dir` from the owning daemon's own registry when `session_id`
    // is sent.
    ("list_project_files", PM),
    // Read-only sidebar token-drain-sort leaderboard (todo 1022, split from
    // todo 1007). Aggregate token counts only, ids validated against a strict
    // charset before touching disk (daemon/methods/drain.rs).
    ("chat_drains", P),
    // PM: the overflow panel's message and turn counts and the drain popover
    // of a chat mirrored from a paired machine are answered by the host, which
    // resolves the transcript from its own registry by `session_id` (a peer
    // must name a chat hosted here, see `daemon/methods/drain.rs`). Read-only
    // aggregate token counts; the phone gets the same answer.
    ("instance_token_stats", PM),
    ("chat_drain", PM),
    // Write: phone's "Create <name>" new-project flow (todo 1058). Narrow:
    // `name` is a single validated path segment (daemon/methods/create_project.rs
    // rejects separators/"..`/drive letters and re-checks via a canonicalized
    // prefix comparison), and the root is resolved SERVER-SIDE (stored
    // setting or majority-parent inference) rather than trusted from the
    // client - a paired phone can create exactly one folder, under the
    // desktop's own projects root, never an arbitrary path on disk.
    ("create_project_folder", P),
    // "Add a project from GitHub" in the new-chat picker. The phone sends a
    // search string and an `owner/repo`, never a path: the clone lands in
    // `<projects root>/<repo>` (resolved server-side like the row above),
    // `full_name` is charset-checked, and a `gh` login is only ever used to
    // look up that account's own stored token (daemon/methods/github_repos.rs).
    // Not `M`: a peer machine's own `gh` accounts are not this daemon's to offer.
    ("github_search_repos", P),
    ("github_clone_repo", P),
    ("list_project_servers", P),
    ("list_claude_md_scopes", P),
    // Cross-surface draft sync: composer text, AUQ answers, held messages.
    // Session-scoped, not path-scoped - same "session_id known to this
    // daemon" boundary as send_message/respond_permission above. In-memory
    // (draft_store.rs), capped + LRU-evicted, never touches disk.
    ("get_session_drafts", PM),
    ("set_composer_draft", PM),
    ("clear_composer_draft", PM),
    ("set_auq_draft", PM),
    ("clear_auq_draft", PM),
    ("add_held_message", PM),
    ("update_held_message", PM),
    ("remove_held_message", PM),
    ("clear_held_messages", PM),
    // Read-only local-process log tail for a `waiting_on` chip (todo 675).
    // NETWORK-REACHABLE FILE READ: `path` is re-validated by `safe_local_path`
    // against the session's OWN registered cwd at the point the daemon
    // actually opens the file (methods/registry/waiting_tail.rs).
    ("tail_waiting_log", P),
    // Todos panel: the phone's FAB dial mounts it unconditionally (no
    // isRemote() guard in fab-dial.ts); read and edit the same user-todo
    // board as desktop (todo 1007). Backend handlers already existed
    // (methods/user_todos.rs) - only the allowlist entry was missing.
    ("list_user_todos", P),
    ("set_user_todo_state", P),
    ("mark_todos_seen", P),
    ("set_todo_columns", P),
    ("clear_archived_todos", P),
    // Dictation cleanup pass (todo: voice dictation cleanup, 2026-10-18): the
    // phone composer dictates too, so its "clean on finalize" hook needs the
    // same stateless `claude -p` round trip as desktop.
    ("voice_clean_transcript", P),
    // Drafts panel: same fab-dial reachability as Todos above (todo 1007).
    // A DIFFERENT command namespace than get_session_drafts/set_composer_draft
    // (composer/AUQ draft sync, PM above) - this is the Drafts panel's own
    // list/edit store (methods/drafts_store/routes.rs).
    ("list_message_drafts", P),
    ("set_draft_body", P),
    ("set_draft_version", P),
    ("set_draft_state", P),
    // Peer-message chip's inline panel (todo 893): a read-only, non-consuming
    // backlog fetch for the caller's own project, same shared-SPA
    // reachability as the Drafts panel above - it renders identically on the
    // phone PWA and the desktop webview. Registered by
    // `methods::channel::register_channel_rpc`.
    ("list_channel_messages", P),
    // Projects tab on the phone: the dashboards' reads (methods/project_dashboard/).
    // A snapshot/history only summarises this PC's own chats, todos, git state
    // and transcripts, which the phone already reaches piecemeal through the
    // list_* methods above. Every card, group and pin WRITE stays absent: a
    // card config can run a local command, so configs are written only from
    // this PC (the desktop UI or a local chat's MCP tool).
    ("dashboard_list_targets", P),
    ("dashboard_snapshot", P),
    ("dashboard_history", P),
    // One page of a target's ended chats behind the History modal: the same
    // titles dashboard_snapshot already lists, only further back.
    ("dashboard_closed_chats", P),
    // Lazy data URL of one image listed by dashboard_history. The id encodes a
    // transcript path and offset; `history_scan::read_image` canonicalises it,
    // refuses anything but a .jsonl inside the Claude projects folder, and
    // returns only an image block - transcripts the phone already reads.
    ("dashboard_gallery_image", P),
    // Runs a card's STORED config by id; the caller cannot supply or change
    // what it runs, only when, the same as tapping its refresh on the desktop.
    ("dashboard_card_refresh", P),
    // The dashboard's todo checkbox: the same user-todo write as
    // set_user_todo_state above, keyed by project instead of session.
    ("dashboard_todo_set_state", P),
    // Write: stores the Android shell's relay handle + secret (length-capped,
    // deduped, at most 20 kept) so blocked-prompt pushes reach that phone. The
    // handle is only a send address into the relay, not a credential for this
    // daemon, and the same pairing token can already enrol a Web Push
    // subscription through /api/push/subscribe. P, never M: a peer machine has
    // no phone of its own to enrol on this daemon.
    ("register_fcm_handle", P),
    // Write: flips the single privacy boolean `pushShowChatName` in
    // Settings.extra and nothing else (the value is bool-validated, no key
    // comes from params), so the phone gets this one setting without being
    // allowed `save_settings`. P, never M: a peer has no phone UI here.
    ("set_push_show_chat_name", P),
    // Write: replaces the one `Settings.extra` key `chatHeadsOrder` (the chat heads'
    // manual order) and nothing else, so the phone can drag a head durably without
    // `save_settings`. The value is a list of non-empty id strings, capped in length
    // and count and deduplicated, never a free-form patch, and an id in it only
    // orders heads: it names no path and opens nothing. P, never M: the order is this
    // daemon's own settings, a peer has no phone UI here.
    ("set_chat_heads_order", P),
    // Write: stores one number (the daemon's own clock, never one from params) in the
    // chat's own `chat-config.json` entry: "Joe had this chat on screen now". It only
    // moves forward, names a session id the caller already knows and opens nothing, so
    // it is strictly weaker than `send_message`. PM: a device viewing a chat mirrored from
    // a paired peer sends its mark to the host (`machines/forward.rs` routes on
    // `session_id`), which is what lets a view clear the badge on every device. A peer is
    // clamped to chats this daemon hosts (`methods/chat_seen.rs`).
    ("chat_seen_mark", PM),
    // Read-only: the viewed marks of a list of session ids, so a device that was offline
    // catches up on reconnect. The handler splits the ids by host itself (the forwarder
    // routes on one `session_id` only), and a call that came from a peer is answered with
    // this daemon's own marks, never forwarded again.
    ("chat_seen_list", PM),
    // Write: the composer's "Enable here" on a phone. Only ADDS the calling
    // chat's own project to the scope of one key that is already scoped (the
    // project is read from the session registry's cwd, or a project dir this
    // daemon already knows for a draft, never a project id from params), so the
    // phone gets this one step without `save_settings`: it cannot remove a
    // project, create or delete a scope, or change `elsewhere`. P, never M: a
    // chat hosted on a peer is refused as not forwardable rather than edited here.
    ("add_project_to_skill_scope", P),
    // Write: kills and respawns one chat's `claude` (history kept) so the scope
    // above, read only at spawn, applies now. P: the phone already restarts a
    // chat this way through `set_session_model`/`set_session_effort`, and it
    // takes only a `session_id` that must be live here, no path or content. Never
    // M: a peer asks the owning machine's own model/effort swap instead.
    ("restart_session_process", P),
    // Edits a machine's name and icon. PM so a phone or paired peer can edit any
    // machine. The owner only ever executes the edit on its OWN registry: the
    // forwarding daemon strips `machine_id`, and a PeerMachine caller that names
    // a machine other than this one is refused, so a peer cannot rename a third
    // machine through us. Names and icons are display data, no secrets involved.
    ("set_machine_profile", PM),
    // Machine-only: a peer announcing its own new name and icon so this daemon
    // refreshes its cache. The sender is ctx.transport's machine, never a params
    // id, and the handler never pushes onward (no ping-pong). Also in peer_scope
    // SEE_ONLY: it touches no chat.
    ("peer_profile_changed", M),
    // Machine-only: `unpair_machine`'s outbound half. Removes ctx.transport's
    // own entry, never a params-supplied id (see methods/machines.rs).
    ("peer_unpaired", M),
    // Machine-only: the peer-facing half of `spawn_chat`'s `machine` param
    // (multi-machine chat parity) - a phone has its own `start_session`
    // already and never relays a chat spawn between two OTHER machines.
    // Registered by `methods::spawn_chat::register_spawn_chat_rpc`.
    ("spawn_chat", M),
    // Machine-only: the peer-facing half of `post_message`'s `to` param when
    // it addresses a session mirrored from a paired peer - a phone never
    // relays a repo-channel post between two OTHER machines either.
    // Registered by `methods::channel::register_channel_rpc`.
    ("peer_channel_post", M),
    // Machine-only: the host half of `list_machine_accounts`. Answers with each
    // account's id/label/colour/icon/email/tier, the default account id and
    // the host's binding for a project, never `config_dir`,
    // `chrome_profile_dir`, `org_uuid` or any path. Deliberately not
    // `list_accounts` (P, full registry): the shape is fixed by this method's
    // own handler, not by who is asking. Read-only, so a view-only peer may
    // call it (peer_scope SEE_ONLY): it still starts chats here.
    ("peer_accounts", M),
    // Machine-only: the host half of `set_machine_project_account`. Writes one
    // project's `preferred_account_id` (the same value the desktop's own
    // new-chat modal saves), for a project the host already knows and an
    // account in the host's own registry. Strictly weaker than `start_session`
    // (which a peer may already call with any account id). Absent from
    // peer_scope SEE_ONLY, so a view-only peer is refused.
    ("peer_set_project_account", M),
    // Machine-only: a paired peer's personal-settings changes. The
    // handler refuses unless the owner switched "Sync settings" on for the calling
    // machine, takes the sender from ctx.transport (never a stamp's `by`), keeps
    // only keys on settings::sync::PERSONAL_KEYS, and hands them to the app, whose
    // merge refuses a value that does not fit `Settings`. Machine-local keys
    // (paths, ports, tokens, session ids) cannot arrive this way. A phone has no
    // machine peers, so never PM. Also in peer_scope SEE_ONLY: it touches no chat.
    ("settings_sync", M),
    // Machine-only: the two halves of the character voice-pack sync that go with
    // "Sync settings" (machines/asset_sync.rs). Both refuse unless the owner switched
    // sync on for the calling machine (ctx.transport), answer only for paths of the
    // form <game>/<character>/<file> with a media extension (read-only, no symlinks,
    // never a path outside the characters dir) and write nothing here. A phone has
    // its own character_asset_url for the same files, so never PM. Also in peer_scope
    // SEE_ONLY: they touch no chat.
    ("character_assets_manifest", M),
    ("character_asset_chunk", M),
    // Machine-only: the host half of a sub spawned from a main chat on a paired
    // machine (subchats/remote/host.rs). `sub_git_have` is read-only: it answers
    // which of a list of commit ids (full hex ids only, anything else skipped
    // unread) the matched project's clone has, and nothing else. The project is
    // found by the home's normalised origin URL or, for `machine_cwd`, only if it
    // is already a registered project here, never an arbitrary path. Also in
    // peer_scope SEE_ONLY: it touches no chat. A phone has no such project to match.
    ("sub_git_have", M),
    // Machine-only: starts a hidden sub on this machine for the calling peer's main
    // chat. Weaker than `start_session` (a peer may already start a chat at any
    // known cwd with any prompt): the folder is a registered project, a writing sub
    // only gets its own worktree (never the project's checkout), the bundle is
    // imported only into refs/cc-sub/ after `index-pack --strict`, the tier rules
    // and the rolling start cap apply, a gate is refused, and the home machine is
    // taken from ctx.transport, never the payload. A `scratch` spawn runs outside
    // any registered project, in a folder made here from the sub's uuid (never a
    // peer-supplied path), and a writing sub is refused there. With `copy` that
    // folder also gets a throwaway repository: the peer's bundle goes into its
    // refs/cc-sub/ through the same `index-pack --strict` import, its head must be
    // the named base, and that commit is checked out, so the files in it are the
    // peer's. In peer_scope STARTS_A_CHAT like `spawn_chat`: a view-only peer may
    // start chats here and drive its own.
    ("sub_spawn", M),
    // Machine-only: the home asking a host how much disk it has free before it offloads a
    // read-only research or test sub there (subchats/remote/scratch.rs). Read-only and takes
    // no parameters: it answers `ok`, two capability flags (`scratch`, `copy`) and one number
    // (free bytes on the disk this machine's scratch folders sit on, null when unknown),
    // names no path and touches no chat or project. Callable only by a paired machine
    // (ctx.transport); a phone never places subs. Also in peer_scope SEE_ONLY: a view-only
    // peer still starts subs here and asks this first.
    ("sub_host_info", M),
    // Machine-only: a sub's host reporting to the home of its main chat
    // (subchats/remote/home.rs): finished (the record and facts), ended, or an app
    // plumbing wake. Acts only when the remote-subs record names that sub id AND the
    // machine of ctx.transport (never a payload field), so a peer cannot speak for a
    // sub it does not host or for a local chat; a number already seen is dropped, a
    // finish round already stored is never run twice, and every text is cut to size
    // and never reaches an is_meta message (the home writes those from ids and fixed
    // words). Also in peer_scope's own branch for a view-only peer, which checks the
    // same record: the Mac's sub still reports when the PC's drive switch is off.
    ("sub_event", M),
    // Machine-only: the home landing a visiting sub's commits (subchats/remote/host_land.rs).
    // Each acts only on a sub whose stored `home.machine_id` is the calling machine's
    // (ctx.transport, never a payload field), and every other case is one refusal that
    // does not say whether the id exists. `sub_update_branch` moves only the sub's own
    // refs/cc-sub/ copy of the home's target and rebases the sub's own branch (a sub
    // that finished; a bundle is imported only into refs/cc-sub/ after index-pack
    // --strict); `sub_fetch_branch` reads that branch as a bundle; `sub_cleanup` removes
    // the sub's tree, and only when the head the home merged is everything the branch
    // holds. Also in peer_scope's own branch for a view-only peer, which checks the same
    // stored home. A phone has no sub of its own to land.
    ("sub_update_branch", M),
    ("sub_fetch_branch", M),
    ("sub_cleanup", M),
    // Machine-only: the home's desktop answering a visiting sub's secret card, forwarded
    // to the host that runs the sub (methods/secret.rs). The handler refuses a paired
    // machine unless the prompt is a sub's whose stored `home.machine_id` is the caller
    // (ctx.transport, never a payload field), so a peer cannot plant a credential for a
    // chat of this machine's own; peer_scope reads the same prompt for a view-only peer.
    // The home forwards only over an encrypted link (iroh): `machines::mirrored_prompts`
    // never shows a secret card for a plain `http://` peer, so the value is never sent
    // in the clear, and nothing on the way logs a call's params. A phone has no row.
    ("respond_secret", M),
    // Machine-only: what a main chat does to its visiting subs (subchats/remote/
    // host_actions.rs). Each acts only on a sub whose stored `home.machine_id` is the
    // calling machine's (ctx.transport, never a payload field), and every other case is
    // one refusal that does not say whether the id exists, so a peer cannot message,
    // start, end, drop or read a chat of this machine's own or another machine's sub.
    // `sub_deliver` hands text the home composed to the sub's own continue path (a reader
    // cannot be made a writer, an Opus sub cannot write); `sub_status` reads the sub's own
    // row; `sub_start` only starts a sub that is waiting (hold) or whose start failed;
    // `sub_end` and `sub_drop` end the sub, and drop only one that never ran. Also in
    // peer_scope's own branch for a view-only peer, which checks the same stored home. A
    // phone has no sub of its own to act on.
    ("sub_deliver", M),
    ("sub_status", M),
    ("sub_start", M),
    ("sub_end", M),
    ("sub_drop", M),
    // Machine-only: the home's main chat closed with this sub running, so it becomes an
    // ordinary chat of this machine's (`move_to_sidebar`, its work in flight kept). Acts
    // only on a sub whose stored home is the caller, like the rows above, and queued
    // through the home's outbox so a gap in the link does not lose it.
    ("sub_to_sidebar", M),
    // Machine-only: the home's main chat was respawned, so its successor took the family
    // over (subchats/remote/host_actions.rs). Acts only on a sub whose stored
    // `home.machine_id` is the caller (ctx.transport, never a payload field); it rewrites
    // only the sub's parent label and its home's main chat id, never the home machine, and
    // refuses a new main chat id that names a chat of this machine. Queued through the
    // home's outbox. In peer_scope's own branch for a view-only peer, which checks the
    // same stored home. A phone has no sub of its own to move.
    ("sub_reparent", M),
    // Machine-only: the home's main chat was put away (pc-1806 step 4), so a sub it runs
    // here is paused, and `sub_resume` lets it go when the chat is reopened. Both act only
    // on a sub whose stored `home.machine_id` is the caller (ctx.transport, never a payload
    // field; peer_scope's own branch checks the same stored home for a view-only peer), and
    // every other case is the one refusal that does not say whether the id exists. `sub_pause`
    // closes this machine's gate for that family (`put_away::visiting_pause`: nothing of it
    // starts or wakes here until the home resumes it) and stops the sub at its next turn end,
    // never mid-tool; `sub_resume` opens the gate and unfreezes it, sending "continue" only when
    // the pause cut a turn. Neither starts a chat, reads a transcript or touches a chat of this
    // machine's own, and neither can be used to wake a paused sub: the gate they close holds
    // every other door. Queued through the home's outbox so a gap in the link loses neither,
    // and in that order. A phone has no sub of its own to pause.
    ("sub_pause", M),
    ("sub_resume", M),
    // The main chat dashboard's reads and card actions, for the phone's dashboard pages.
    // `answers_mark`, `answers_rewrite_question` and the `answers_thread_*` methods get no
    // row: no dashboard card calls them while the ask chat is off, and the last three can
    // start a billed model call.
    //
    // Read-only: one chat's own answer state (read marks, the Feed's dismissals, rewritten
    // questions, thread links). PM: a chat mirrored from a paired peer keeps that state on
    // its host. A peer is answered only for chats this daemon hosts
    // (`methods/answers.rs`). Also in peer_scope SEE_ONLY.
    ("answers_state", PM),
    // Write: the Feed's dismiss and undo, opaque row keys (capped in count and length) into
    // one chat's own answer state, strictly weaker than `send_message`. PM with the same
    // hosted-here clamp for a peer, and not in peer_scope SEE_ONLY, so a view-only peer may
    // only mark chats it started.
    ("feed_mark", PM),
    // Read-only: Joe's own messages behind one Feed row, read out of that chat's transcript,
    // or, for a sub's answer card (`card:` keys), out of the daemon's record of what Joe sent
    // that sub (`joe_log`). Either way they are words `load_history_page` on the chat or on
    // the sub already gives a phone and a mirroring peer. Plain session ids only. Also in
    // peer_scope SEE_ONLY.
    ("feed_context", PM),
    // Starts one billed subscription call (the lean recap of the Feed rows the caller sends,
    // plus Joe's own words since), writing nothing: weaker than `send_message`, which a phone
    // and a peer already have. PM with the hosted-here clamp (`methods/feed_recap.rs`), row
    // count capped. Not in peer_scope SEE_ONLY, because it spends.
    ("feed_recap", PM),
    // Write: the recap's merged cards and the dismissal of the rows they replace (or the undo
    // of both) into one chat's own answer state, capped in count and size, so no stronger than
    // `feed_mark`. PM with the same hosted-here clamp, and not in peer_scope SEE_ONLY.
    ("feed_recap_keep", PM),
    // Read-only: the events the dashboard's durable cards are built from, for the transcript
    // lines before the loaded page: nothing `load_history_page` would not give by paging
    // back. PM so a mirrored chat's digest comes from its host. Also in peer_scope SEE_ONLY.
    ("load_dashboard_digest", PM),
    // Read-only: the autopilot picks of a chat's main chat (question, options, pick,
    // reason), text that chat itself wrote. P, never M: the card shows no picks for a
    // mirrored chat, and the list is this machine's own.
    ("picks_state", P),
    // Write: Joe agrees with or overrules one pick, his tap on the card. An overrule appends
    // his capped words to the main chat's decisions log (still written by the daemon only),
    // weaker than the `send_message` a phone already has. P, never M: a peer must not speak
    // as Joe in this machine's decisions log.
    ("picks_review", P),
    // Read-only: one of three fixed things of a registered chat (the project's PLAN.md, the
    // chat's decisions log, the project's memory folder). The caller names a view word and a
    // session id, never a path, and each file is size capped. P, never M: these are files of
    // this PC.
    ("chat_quick_view", P),
    // Write: Joe's Start now and Drop on a queued sub's menu. The daemon refuses anything
    // that is not a queued sub (a started one, a gate on Start now, a plain chat), and a
    // phone can already start and end whole chats. P, never M: when a sub of this machine's
    // main chat runs is not a peer's decision; a sub placed on a peer is reached through its
    // home (`sub_start`, `sub_drop`).
    ("start_queued_sub", P),
    ("drop_queued_sub", P),
    // Deliberately absent (desktop-pipe only): the API broker (`daemon/broker/`). A chat
    // reaches it through the `api_read` / `api_write` MCP tools, which relay to the loopback
    // hooks route `/hooks/api-broker` from the chat's own MCP child, so a phone-driven chat on
    // this PC and a mirrored chat on its host both use the broker of the machine the `claude`
    // process runs on, and no RPC is needed. A row here would let a phone token or a paired
    // machine call the engine with a session id it names itself, which the broker's scope
    // (the chat's own claims) exists to prevent, and every call spends Joe's personal tokens.
    // `broker_tools_are_desktop_pipe_only` names the methods that must never get a row.
];

/// True when `t` may invoke `method`. `Transport::Local` (the desktop pipe)
/// is never gated. Absent from the table means refused for every remote
/// transport.
pub(crate) fn allowed(method: &str, t: &Transport) -> bool {
    if matches!(t, Transport::Local) {
        return true;
    }
    let Some((_, mask)) = TRANSPORT_TABLE.iter().find(|(m, _)| *m == method) else {
        return false;
    };
    match t {
        Transport::Local => true,
        Transport::Phone => mask.phone,
        Transport::PeerMachine(_) => mask.machine,
    }
}

#[cfg(test)]
mod tests;
