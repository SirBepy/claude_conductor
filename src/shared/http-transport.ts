// Transport for the browser PWA (phone): talks to the daemon's remote-access
// server (REST `/api/rpc` + per-session WebSocket) instead of the Tauri
// runtime. Split out of transport.ts so each transport implementation has its
// own file (ai_todo 93).

import type { CallOptions, Transport, Unlisten } from "./transport";
import {
  GLOBAL_KEBAB_EVENTS,
  addGlobalListener,
  allGlobalListenersEmpty,
  awaitNextInstancesFrame,
  ensureGlobalStream,
  nextStreamRetryDelay,
  removeGlobalListener,
  streamedInstances,
  teardownGlobalStream,
} from "./global-stream";
import { beginLoad, readTrackedJson, type LoadTracker } from "./load-progress";
import { BACKGROUND_READS, reportRequestFailure, reportRequestSuccess, trackRequest } from "./connection-state";
import { note, noteRequestFailure } from "./link-journal";
import { inSendLane, pendingHeldWrites } from "./send-lane";
import { LinkError } from "./link-error";
import { PromptClosedError } from "./prompt-closed-error";
import { isSessionBusyError } from "./session-busy";
import { isAndroidShell } from "./mobile/android-shell";

/** localStorage key holding the per-device bearer token the user pasted/paired. */
export const REMOTE_TOKEN_KEY = "rc_token";

/** sessionStorage flag set when a stored token was rejected (401) so the token
 *  gate can explain "expired / changed" instead of looking like a first pairing. */
export const REMOTE_TOKEN_EXPIRED_KEY = "rc_token_expired";

/** True once we've reacted to a 401 this page-load, so a burst of concurrent
 *  failing requests (e.g. the 3.5s poll plus a view's fetches) triggers exactly
 *  one token-clear + reload rather than a reload storm. */
let authFailureHandled = false;

/**
 * React to a rejected bearer token (HTTP 401 from the daemon): the stored token
 * is stale or was rotated. Clear it, flag the reason, and reload so the boot
 * path renders the token gate with an "expired" message instead of every view
 * silently showing empty data (which is indistinguishable from "no data").
 * One-shot per page-load; a no-op in non-browser (test) environments.
 */
function handleAuthFailure(): void {
  if (authFailureHandled) return;
  authFailureHandled = true;
  if (typeof window === "undefined" || typeof location === "undefined") return;
  try {
    localStorage.removeItem(REMOTE_TOKEN_KEY);
    sessionStorage.setItem(REMOTE_TOKEN_EXPIRED_KEY, "1");
  } catch {
    /* storage unavailable - the reload still drops us at the gate */
  }
  location.reload();
}

export function remoteToken(): string {
  try {
    return localStorage.getItem(REMOTE_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Silence budget for a read: no response head, or no new body bytes, for this
 *  long means the request is riding a dead connection. Measured from the last
 *  progress, so a big transcript that keeps streaming is never cut off. */
const READ_TIMEOUT_MS = 15_000;
/** The same budget inside the Android shell. Its tunnel sends a read again on the
 *  redialed connection (the request carries `X-Link-Replay`), so one drop costs
 *  the tunnel's own detection (8-12s of silence) plus the redial before the answer
 *  starts; a page that gave up at 15s cut those requests off just before the
 *  replay answered them. */
const SHELL_READ_TIMEOUT_MS = 35_000;
function readTimeoutMs(): number {
  return isAndroidShell() ? SHELL_READ_TIMEOUT_MS : READ_TIMEOUT_MS;
}
/** Set on a request that may run twice, which only the page can say: a read RPC,
 *  or a send that carries its own `client_msg_id` (the daemon runs that once).
 *  The Android tunnel sends such a request again when its connection is lost
 *  before any answer byte (`android/src-tauri/src/forward.rs`, `replay_safe`); a
 *  request without it is never sent twice. */
export const REPLAY_HEADER = "X-Link-Replay";
/** Inline tool-result preview the phone asks the daemon for (the desktop keeps 4000). */
const PHONE_TOOL_PREVIEW_CHARS = 600;
/** Writes get a far longer budget: some legitimately run long (git push,
 *  worktree creation) and aborting one does not undo it. Still finite, so a
 *  dead connection can never leave a button spinning forever. */
const MUTATION_TIMEOUT_MS = 120_000;
const SEND_TIMEOUT_MS = 30_000;
/** A photo chunk gets the answer within this or the page sends it again; it also has
 *  to outlast the tunnel's own detection and replay after a drop (about 20-45 s). */
const CHUNK_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = 500;
/** A chat socket that has heartbeated and then goes this long without any
 *  frame is dead. The daemon heartbeats every 15s (remote_ws_pump.rs); two
 *  missed beats plus slack, so one stalled relay hop does not read as death. */
export const CHAT_STREAM_STALE_MS = 35_000;
const CHAT_STREAM_CONNECT_LIMIT_MS = 10_000;
const CHAT_STREAM_WATCHDOG_MS = 5_000;
const WS_CONNECTING = 0;
const WS_OPEN = 1;

const READ_ONLY_METHOD = /^(list_|get_|load_|read_|resolve_|count_|tail_)|^(context_status|transcript_stats|chat_drains|character_asset_url|project_last_activity_at|answers_state|feed_context|picks_state|chat_quick_view)$/;

/** Safe to retry: the daemon methods that only read. */
export function isReadOnlyMethod(method: string): boolean {
  return READ_ONLY_METHOD.test(method);
}

export { LinkError };

/** Aborts its signal after `ms` of silence; `bump` restarts the countdown. */
class StallTimer {
  private controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  fired = false;

  constructor(readonly ms: number) {
    this.bump();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  bump(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.fired = true;
      this.controller.abort();
    }, this.ms);
  }

  clear(): void {
    clearTimeout(this.timer);
  }
}

/** `machine_id` only when the caller named a machine, so a call about a chat on
 *  the daemon's own machine keeps the exact wire shape it always had. */
function machineParam(args: Record<string, any>): { machine_id?: string } {
  const id = args.machineId ?? args.machine_id;
  return id ? { machine_id: id } : {};
}

function linkError(what: string, cause: unknown, stall: StallTimer): LinkError {
  reportRequestFailure();
  noteRequestFailure(what, stall.fired);
  if (stall.fired) {
    return new LinkError(`${what}: your PC did not answer for ${Math.round(stall.ms / 1000)}s`);
  }
  return new LinkError(`${what}: could not reach your PC (${cause instanceof Error ? cause.message : String(cause)})`);
}

/** Thrown when a frontend command has no remote (phone) equivalent. Callers that
 *  already tolerate failure (e.g. event-store's loadInitial catch) degrade
 *  gracefully; surfaced ones show a clear "not available on the phone" message. */
export class RemoteUnavailableError extends Error {
  constructor(command: string) {
    super(`"${command}" is not available on the remote (phone) client`);
    this.name = "RemoteUnavailableError";
  }
}

/**
 * Transport for the browser PWA: talks to the daemon's remote-access server
 * (REST `/api/rpc` + per-session WebSocket) instead of the Tauri runtime.
 * Same-origin with the served SPA, so requests use relative paths; the bearer
 * token is read from localStorage on each call (browsers can't set the
 * Authorization header on a WS handshake, so the WS carries it as `?token=`).
 *
 * Frontend command names are NOT 1:1 with daemon RPC methods, and some Tauri
 * commands orchestrate multiple daemon calls + app-process logic (ai_todo 105
 * CRUX). So `call` routes through an explicit mapping table: most commands
 * forward to the allowlisted `/api/rpc` with reshaped params, `send_message`
 * uses its dedicated REST endpoint, and app-process-only commands degrade with
 * RemoteUnavailableError. (start_session / history are pending backend work -
 * tasks #2/#4; until then opening an EXISTING session + sending is the path.)
 */
export class HttpTransport implements Transport {
  // Session ids the daemon will NOT live-stream: external + automated sessions
  // aren't in the daemon's hosted-session registry, so `GET /stream` 404s for
  // them. Opening a WS there just 404-loops forever via the onclose backoff
  // (their content loads via load_history_page instead). Populated from every
  // list_instances result; "known non-streamable" semantics so a live session
  // we haven't polled yet still opens its WS (no live-stream regression).
  private nonStreamable = new Set<string>();

  private noteStreamability(instances: unknown): void {
    if (!Array.isArray(instances)) return;
    for (const inst of instances) {
      const rec = inst as { session_id?: unknown; kind?: unknown };
      if (typeof rec.session_id !== "string") continue;
      if (rec.kind === "external" || rec.kind === "automated") {
        this.nonStreamable.add(rec.session_id);
      } else {
        // interactive (or took-over external -> interactive): it can stream now.
        this.nonStreamable.delete(rec.session_id);
      }
    }
  }

  async call<T>(command: string, args: Record<string, unknown> = {}, opts?: CallOptions): Promise<T> {
    switch (command) {
      case "list_instances": {
        // The open global stream already holds this list (a snapshot, then the
        // changed rows), and the page asks for it on every change frame. Each
        // answer from the PC is the whole list again, about 190KB on a relay
        // link measured at 20KB/s, so the stream's copy is used when there is one.
        const streamed = streamedInstances();
        const instances = streamed ? structuredClone(streamed) : await this.rpc<unknown>("list_instances", null, opts);
        this.noteStreamability(instances);
        return instances as T;
      }
      case "list_pending_prompts":
        return this.rpc<T>("list_pending_prompts", null);
      // The phone sidemenu's Jarvis entry (open-jarvis.ts): get-or-spawn the
      // singleton and return its session id.
      case "ensure_jarvis_session":
        return this.rpc<T>("ensure_jarvis_session", null);
      case "list_characters":
        return this.rpc<T>("list_characters", null);
      case "list_accounts":
        return this.rpc<T>("list_accounts", null);
      case "list_project_groups":
        return this.rpc<T>("list_project_groups", null);
      // Phone "Create <name>" new-project flow (todo 1058): the daemon
      // resolves the projects root server-side (stored setting, else
      // majority-parent inference) and creates <root>/<name> - the phone
      // never sends a path, only a bare name (daemon/methods/create_project.rs).
      case "create_project_folder":
        return this.rpc<T>("create_project_folder", { name: args.name });
      // "Add a project from GitHub": the daemon runs gh and clones into the
      // projects root itself, so the phone sends a search string / repo name,
      // never a path (daemon/methods/github_repos.rs).
      case "github_search_repos":
        return this.rpc<T>("github_search_repos", { query: args.query, scope: args.scope });
      case "github_clone_repo":
        return this.rpc<T>("github_clone_repo", { full_name: args.fullName, account: args.account ?? "" });
      // Worktree picker (ai_todo 434): mirrors the desktop `ipc::worktrees`
      // Tauri commands so the phone picker isn't silently empty/dead.
      case "list_worktree_details":
        return this.rpc<T>("list_worktree_details", { repo_path: args.repoPath ?? args.repo_path });
      case "create_worktree":
        return this.rpc<T>("create_worktree", {
          repo_path: args.repoPath ?? args.repo_path,
          branch_name: args.branchName ?? args.branch_name,
          worktree_name: args.worktreeName ?? args.worktree_name ?? null,
          base_branch: args.baseBranch ?? args.base_branch ?? null,
        });
      case "remove_worktree":
        return this.rpc<T>("remove_worktree", {
          repo_path: args.repoPath ?? args.repo_path,
          worktree_path: args.worktreePath ?? args.worktree_path,
          force: args.force ?? false,
        });
      case "get_recent_branches":
        return this.rpc<T>("get_recent_branches", { cwd: args.cwd });
      // PR-review Commits/Files browsing (ai_todo 244): mirrors desktop's
      // `ipc::git_diff` Tauri commands. Daemon rejects an unrecognized cwd.
      case "get_range_files":
        return this.rpc<T>("get_range_files", { cwd: args.cwd, from: args.from ?? null, to: args.to ?? null, base: args.base ?? null });
      case "get_file_diff":
        return this.rpc<T>("get_file_diff", {
          cwd: args.cwd,
          from: args.from ?? null,
          to: args.to ?? null,
          base: args.base ?? null,
          path: args.path,
          context: args.context ?? null,
        });
      case "get_file_at_rev":
        return this.rpc<T>("get_file_at_rev", { cwd: args.cwd, rev: args.rev ?? null, path: args.path });
      // Code mode's branch-preview tree: daemon rejects an unrecognized cwd,
      // same gate as get_range_files/get_file_at_rev above.
      case "list_branch_files":
        return this.rpc<T>("list_branch_files", { cwd: args.cwd, branch: args.branch });
      case "get_ticket_tracker":
        return this.rpc<T>("get_ticket_tracker", { cwd: args.cwd });
      // `.claude/todos` backlog: the chat statusbar's todos chip and the
      // project picker's badge. Missing here left the chip a skeleton forever.
      case "list_ai_todos":
        return this.rpc<T>("list_ai_todos", { cwd: args.cwd, session_id: args.sessionId ?? args.session_id });
      case "count_ai_todos":
        // session_id only for a chat hosted on a paired machine, so the daemon
        // forwards the count to the host (its cwd is a path on the host's disk).
        return this.rpc<T>("count_ai_todos", { cwd: args.cwd, session_id: args.sessionId ?? args.session_id });
      // The Backlog panel's two reads. Its writes (archive, plan moves, start a
      // chat) edit the host's disk and are desktop-pipe only, so never mapped.
      case "list_ai_backlog":
        return this.rpc<T>("list_ai_backlog", { cwd: args.cwd, session_id: args.sessionId ?? args.session_id });
      case "read_ai_todo":
        return this.rpc<T>("read_ai_todo", { cwd: args.cwd, id: args.id, session_id: args.sessionId ?? args.session_id });
      // Phone-only: the whole new-chat flow's data in one request (see
      // new-session-cache.ts). Desktop has no Tauri twin; it reads locally.
      case "new_session_bundle":
        return this.rpc<T>("new_session_bundle", {});
      case "resolve_commit_refs":
        return this.rpc<T>("resolve_commit_refs", { cwd: args.cwd, candidates: args.candidates });
      // Session-statusbar git/servers chips + location-picker scan (mirrors
      // desktop's `ipc::git` / `ipc::servers` / `ipc::claude_scopes`
      // commands). Missing here was the confirmed root cause of the phone's
      // forever-loading chips and the modal's raw exception string.
      case "get_git_info":
        return this.rpc<T>("get_git_info", { cwd: args.cwd });
      case "get_git_dirty":
        return this.rpc<T>("get_git_dirty", { cwd: args.cwd });
      case "get_commit_sync":
        return this.rpc<T>("get_commit_sync", { cwd: args.cwd });
      case "get_commit_history":
        return this.rpc<T>("get_commit_history", {
          cwd: args.cwd,
          offset: args.offset ?? 0,
          limit: args.limit ?? 30,
        });
      // Commits chip's push button (todo 1007): daemon already allowlists this
      // as P (remote_transport_table.rs:218); only this frontend case was missing.
      case "push_commits":
        return this.rpc<T>("push_commits", { cwd: args.cwd, publish: args.publish });
      // `@`-mention file autocomplete popup (todo 1022): daemon gates an
      // unknown project_dir via reject_unknown, same as the git/servers chips.
      case "list_project_files":
        return this.rpc<T>("list_project_files", { project_dir: args.projectDir ?? args.project_dir });
      // Sidebar token-drain sort (todo 1022): daemon reuses the same
      // leaderboard math as desktop (ipc::drain::drain_board).
      case "chat_drains":
        return this.rpc<T>("chat_drains", { session_ids: args.sessionIds ?? args.session_ids });
      case "list_project_servers":
        return this.rpc<T>("list_project_servers", { cwd: args.cwd });
      case "list_claude_md_scopes":
        return this.rpc<T>("list_claude_md_scopes", {
          worktree_path: args.worktreePath ?? args.worktree_path,
        });
      // Waiting-on chip's live-tail popover (todo 1007): daemon already
      // allowlists this as P (remote_transport_table.rs:238); only this
      // frontend case was missing.
      case "tail_waiting_log":
        return this.rpc<T>("tail_waiting_log", {
          session_id: args.sessionId ?? args.session_id,
          path: args.path,
          offset: args.offset ?? null,
        });
      // Todos panel (todo 1007): the phone's FAB dial mounts it unconditionally
      // (fab-dial.ts has no isRemote() guard); it reads and edits the same
      // user-todo board as desktop. Daemon already allowlists these as P
      // (remote_transport_table.rs) - only these frontend cases were missing.
      case "list_user_todos":
        return this.rpc<T>("list_user_todos", { session_id: args.sessionId ?? args.session_id });
      case "set_user_todo_state":
        return this.rpc<T>("set_user_todo_state", {
          session_id: args.sessionId ?? args.session_id,
          id: args.id,
          next: args.next,
        });
      case "mark_todos_seen":
        return this.rpc<T>("mark_todos_seen", {
          session_id: args.sessionId ?? args.session_id,
          origin_session_id: args.originSessionId ?? args.origin_session_id,
        });
      case "set_todo_columns":
        return this.rpc<T>("set_todo_columns", {
          session_id: args.sessionId ?? args.session_id,
          columns: args.columns,
        });
      case "clear_archived_todos":
        return this.rpc<T>("clear_archived_todos", { session_id: args.sessionId ?? args.session_id });
      // Sidebar Hide/Unhide: a daemon-owned list, so phone and desktop agree.
      case "get_hidden_chats":
        return this.rpc<T>("get_hidden_chats", {});
      case "update_hidden_chats":
        return this.rpc<T>("update_hidden_chats", {
          add: args.add ?? [],
          remove: args.remove ?? [],
          add_projects: args.addProjects ?? [],
          remove_projects: args.removeProjects ?? [],
        });
      // The chat heads' viewed mark: viewing a chat on any device clears its purple and green badge on the others.
      case "chat_seen_mark":
        return this.rpc<T>("chat_seen_mark", { session_id: args.sessionId ?? args.session_id });
      case "chat_seen_list":
        return this.rpc<T>("chat_seen_list", { session_ids: args.sessionIds ?? args.session_ids ?? [] });
      // Android shell's FCM relay handle (shared/native-push.ts).
      case "register_fcm_handle":
        return this.rpc<T>("register_fcm_handle", { handle: args.handle, secret: args.secret });
      // The phone's one settings write (it is refused save_settings).
      case "set_push_show_chat_name":
        return this.rpc<T>("set_push_show_chat_name", { value: args.value });
      // The phone's durable chat-head drag: one settings key, validated daemon side.
      case "set_chat_heads_order":
        return this.rpc<T>("set_chat_heads_order", { order: args.order });
      // Dictation cleanup pass: stateless.
      case "voice_clean_transcript":
        return this.rpc<T>("voice_clean_transcript", { text: args.text });
      // Drafts panel (todo 1007): same fab-dial reachability as Todos above.
      // A DIFFERENT command namespace than the already-working
      // get_session_drafts/set_composer_draft (composer/AUQ draft sync, PM
      // below) - this is the Drafts panel's own store.
      case "list_message_drafts":
        return this.rpc<T>("list_message_drafts", { session_id: args.sessionId ?? args.session_id }, opts);
      // Peer-message chip's inline panel (todo 893): read-only repo-channel
      // backlog fetch, same shared-SPA reachability as the Drafts panel above.
      case "list_channel_messages":
        return this.rpc<T>("list_channel_messages", { session_id: args.sessionId ?? args.session_id });
      case "set_draft_body":
        return this.rpc<T>("set_draft_body", {
          session_id: args.sessionId ?? args.session_id,
          id: args.id,
          recipient: args.recipient ?? "",
          body: args.body,
        });
      case "set_draft_version":
        return this.rpc<T>("set_draft_version", {
          session_id: args.sessionId ?? args.session_id,
          id: args.id,
          recipient: args.recipient ?? "",
          n: args.n,
        });
      case "set_draft_state":
        return this.rpc<T>("set_draft_state", {
          session_id: args.sessionId ?? args.session_id,
          id: args.id,
          next: args.next,
        });
      case "start_session": {
        // Daemon expects snake_case; tolerate camelCase from callers (matches
        // the set_session_effort normalization pattern above). Params forwarded
        // mirror the desktop call site in pending-pane.ts.
        //
        // Two differences from the desktop Tauri IPC path:
        // 1. The daemon RPC returns {session_id: "uuid"}, not the bare string
        //    the desktop IPC handler returns. Extract it so callers get a string.
        // 2. The daemon RPC StartSessionParams has no `prompt` field (dropped at
        //    deserialization). Send the first turn via a follow-up send_message
        //    call, mirroring what run.rs::start_session_daemon does on desktop.
        const spawnResult = await this.rpc<{ session_id: string }>("start_session", {
          cwd: args.cwd,
          model: args.model,
          effort: args.effort,
          remote: args.remote,
          placeholder_id: args.placeholderId ?? args.placeholder_id,
          account_id: args.accountId ?? args.account_id ?? null,
          // Machine federation (todo: multi-machine milestone) - null spawns on
          // this (the daemon's own) machine, same as omitting it entirely.
          machine_id: args.machineId ?? args.machine_id ?? null,
          // Must land in this same RPC (not a follow-up set_auto_accept call):
          // the send_message below fires immediately after this resolves, with
          // no wait for the "session_started" WS event that would otherwise
          // drive that follow-up call - see pending-pane.ts's autoAccept comment.
          auto_accept: (args.autoAccept ?? args.auto_accept) !== false,
          // Same reason: the first spawn already has to carry the main-chat prompt.
          subchats_on: (args.subchatsOn ?? args.subchats_on) === true,
        });
        const sid = spawnResult.session_id;
        const promptText = typeof args.prompt === "string" ? args.prompt.trim() : "";
        if (promptText) {
          await this.rpc<unknown>("send_message", { session_id: sid, text: promptText });
        }
        return sid as unknown as T;
      }
      case "set_session_effort":
        return this.rpc<T>("set_session_effort", {
          session_id: args.session_id ?? args.sessionId,
          effort: args.effort,
        });
      case "set_session_model":
        return this.rpc<T>("set_session_model", {
          session_id: args.session_id ?? args.sessionId,
          model: args.model,
        });
      // The composer's "Enable here": two narrow daemon RPCs standing in for the
      // desktop's single `enable_skill_here` command, which edits settings.json
      // directly and so has no phone twin. Returns whether a live chat restarted.
      case "enable_skill_here": {
        const sid = (args.sessionId ?? args.session_id ?? null) as string | null;
        await this.rpc<unknown>("add_project_to_skill_scope", {
          project_dir: args.projectDir ?? args.project_dir,
          key: args.key,
          session_id: sid,
        });
        if (!sid) return false as unknown as T;
        const res = await this.rpc<{ restarted: boolean }>("restart_session_process", { session_id: sid });
        return res.restarted as unknown as T;
      }
      // The daemon answers {session_id}; the Tauri command returns the bare id.
      case "move_session_to_account": {
        const res = await this.rpc<{ session_id: string }>("move_session_to_account", {
          session_id: args.sessionId ?? args.session_id,
          target_account_id: args.targetAccountId ?? args.target_account_id,
        });
        return res.session_id as unknown as T;
      }
      case "set_auto_accept":
        return this.rpc<T>("set_auto_accept", {
          session_id: args.session_id ?? args.sessionId,
          value: args.value,
        });
      case "list_auto_accept":
        return this.rpc<T>("list_auto_accept", null);
      // The phone's Main chats group is built from this set, and the menu flip
      // writes it; both are PM in remote_transport_table.rs, but unmapped here
      // they fell to RemoteUnavailableError and the group never formed.
      case "set_subchats_on":
        return this.rpc<T>("set_subchats_on", {
          session_id: args.session_id ?? args.sessionId,
          value: args.value,
        });
      case "list_subchats_on":
        return this.rpc<T>("list_subchats_on", null);
      // "Turn into main chat" in the same folder; a move into another one is desktop only.
      case "turn_main_preview":
        return this.rpc<T>("turn_main_preview", { session_id: args.sessionId });
      case "turn_into_main":
        return this.rpc<T>("turn_into_main", { session_id: args.sessionId, hand_off: args.handOff });
      // The daemon's turn-a-sub-into-a-chat RPC: a phone-only row in
      // remote_transport_table.rs, kept although no menu item calls it now.
      case "move_sub_to_sidebar":
        return this.rpc<T>("move_sub_to_sidebar", {
          session_id: args.session_id ?? args.sessionId,
        });
      // Pin to sidemenu and a sub's image list: phone rows in
      // remote_transport_table.rs; unmapped, the shared chat-menu item would throw.
      case "set_sub_pinned":
        return this.rpc<T>("set_sub_pinned", {
          session_id: args.session_id ?? args.sessionId,
          pinned: args.pinned,
        });
      // A card menu's "Shown badly" flag: a phone row in remote_transport_table.rs;
      // unmapped, the shared card menu item would throw on the phone.
      case "flag_shown_badly":
        return this.rpc<T>("flag_shown_badly", {
          chat_id: args.chat_id ?? args.chatId,
          message_id: args.message_id ?? args.messageId ?? null,
          message: args.message,
          note: args.note ?? null,
        });
      case "get_sub_brief":
      case "list_session_images":
        return this.rpc<T>(command, {
          session_id: args.session_id ?? args.sessionId,
        }, opts);
      // "Move into main chat" and its picker default: phone rows in
      // remote_transport_table.rs; unmapped, the phone's menu item would throw.
      case "move_chat_into_main":
        return this.rpc<T>("move_chat_into_main", {
          session_id: args.session_id ?? args.sessionId,
          main_id: args.main_id ?? args.mainId,
        });
      case "former_main_chat":
        return this.rpc<T>("former_main_chat", {
          session_id: args.session_id ?? args.sessionId,
        });
      // Unwrapped to whether an interrupt went out, as the Tauri command answers.
      case "cancel_turn":
        return this.rpc<{ interrupted?: boolean }>("cancel_turn", {
          session_id: args.sessionId ?? args.session_id,
          ...(args.onlyIfStalled ? { only_if_stalled: true } : {}),
        }).then((r) => (r?.interrupted !== false) as T);
      // Chat menu Freeze/Unfreeze + the composer's "Send now (unfreezes
      // chat)" path. The daemon answers `{ok}`; the Tauri command is
      // `Result<()>`, so callers ignore the value either way.
      case "freeze_session":
        return this.rpc<T>(command, {
          session_id: args.sessionId ?? args.session_id,
        });
      // A send to a frozen chat wakes it first. In the send lane, two such sends
      // wake it, and so go out, in the order they were typed.
      case "unfreeze_session": {
        const sessionId = String(args.sessionId ?? args.session_id ?? "");
        const skip = args.skipContinue ? { skip_continue: true } : {};
        const wake = (): Promise<T> => this.rpc<T>(command, { session_id: sessionId, ...skip });
        return inSendLane(sessionId, wake).catch((err) => {
          // Refused untried behind a mid-turn send: unlike a message, the wake cannot
          // be queued, so it goes out on its own.
          if (isSessionBusyError(err)) return wake();
          throw err;
        });
      }
      case "respond_permission":
        return this.rpc<T>("respond_permission", {
          request_id: args.id,
          // Lets forward.rs::extract_session_id route a mirrored chat's
          // answer to the owning peer - unused for local routing, which
          // still keys on request_id alone.
          session_id: args.sessionId ?? args.session_id ?? null,
          allow: args.behavior === "allow",
          updated_input: args.updatedInput,
          message: args.message,
        });
      // Unwrapped to a bare bool, matching the Tauri command's `Result<bool>`:
      // the daemon router answers `{ok, delivered}`, and the caller treats any
      // truthy value as "already delivered in-band" and drops its own answer
      // message (permission-modal/index.ts) - so the raw object loses answers.
      case "respond_question": {
        const res = await this.rpc<{ delivered?: boolean; open?: boolean } | boolean | null>("respond_question", {
          request_id: args.id,
          // Lets forward.rs::extract_session_id route a mirrored chat's
          // answer to the owning peer - unused for local routing, which
          // still keys on request_id alone.
          session_id: args.sessionId ?? args.session_id ?? null,
          answers: args.answers,
          skipped: args.skipped ?? false,
        });
        // `open: false` is the daemon saying it held no such question. A caller that
        // must not answer one twice asks with `requireOpen`; an older daemon or peer
        // says nothing, which proceeds.
        if (args.requireOpen && typeof res === "object" && res !== null && res.open === false) throw new PromptClosedError();
        const delivered = typeof res === "object" && res !== null ? res.delivered === true : res === true;
        return delivered as T;
      }
      case "list_subchat_cards":
        return this.rpc<T>("list_subchat_cards", { session_id: args.sessionId ?? args.session_id });
      case "list_done_history":
        return this.rpc<T>("list_done_history", { session_id: args.sessionId ?? args.session_id, limit: args.limit ?? null }, opts);
      case "list_chat_questions":
        return this.rpc<T>("list_chat_questions", { session_id: args.sessionId ?? args.session_id }, opts);
      // The main chat dashboard's reads and card actions: rows in remote_transport_table.rs.
      case "answers_state":
      case "picks_state":
      case "start_queued_sub":
      case "drop_queued_sub":
        return this.rpc<T>(command, { session_id: args.sessionId ?? args.session_id }, opts);
      case "feed_mark":
        return this.rpc<T>("feed_mark", { session_id: args.sessionId ?? args.session_id, keys: args.keys, state: args.state });
      case "feed_context":
        return this.rpc<T>("feed_context", {
          session_id: args.sessionId ?? args.session_id,
          key: args.key,
          before: args.before ?? 0,
          limit: args.limit ?? 2,
        });
      case "feed_recap":
        return this.rpc<T>("feed_recap", { session_id: args.sessionId ?? args.session_id, rows: args.rows });
      case "feed_recap_keep":
        return this.rpc<T>("feed_recap_keep", {
          session_id: args.sessionId ?? args.session_id,
          cards: args.cards,
          keys: args.keys,
          undo: args.undo,
        });
      case "load_dashboard_digest":
        return this.rpc<T>("load_dashboard_digest", {
          session_id: args.sessionId ?? args.session_id,
          cwd: args.cwd ?? null,
          before_seq: args.beforeSeq ?? args.before_seq ?? null,
        }, opts);
      case "picks_review":
        return this.rpc<T>("picks_review", {
          session_id: args.sessionId ?? args.session_id,
          id: args.id,
          action: args.action,
          instead: args.instead ?? "",
        });
      case "chat_quick_view":
        return this.rpc<T>("chat_quick_view", { session_id: args.sessionId ?? args.session_id, view: args.view });
      case "correct_card_answer":
        return this.rpc<T>("correct_card_answer", {
          session_id: args.sessionId ?? args.session_id,
          asker_id: args.askerId ?? args.asker_id,
          answers: args.answers,
          previous: args.previous,
        });
      case "get_skipped_question_marks":
        return this.rpc<T>("get_skipped_question_marks", {
          session_id: args.sessionId ?? args.session_id,
        });
      // Without this case the phone silently degrades: the card renders but no
      // confirmation reaches on_question_request, so every ask acks false.
      case "confirm_question_rendered":
        return this.rpc<T>("confirm_question_rendered", {
          id: args.id,
          // Lets forward.rs::extract_session_id route a mirrored chat's ack
          // to the owning peer - unused for local routing, which still keys
          // on id alone.
          session_id: args.sessionId ?? args.session_id ?? null,
        });
      case "send_message":
        return this.sendMessage<T>(args);
      case "delivered_sends":
        return this.deliveredSends<T>(args);
      // The phone's connection journal (link-journal.ts). A write: never in
      // READ_ONLY_METHOD, so it is never retried; the journal retries itself.
      case "report_link_journal":
        return this.rpc<T>("report_link_journal", { lines: args.lines });
      // Cross-surface draft sync (composer/AUQ/held messages): one round trip
      // reconciles everything, the rest are debounced writes - see
      // shared/chat/session-draft-sync.ts, the frontend-side callers.
      case "get_session_drafts":
        return this.rpc<T>("get_session_drafts", { session_id: args.sessionId ?? args.session_id }, opts);
      case "set_composer_draft":
        return this.rpc<T>("set_composer_draft", { session_id: args.sessionId ?? args.session_id, text: args.text });
      case "clear_composer_draft":
        return this.rpc<T>("clear_composer_draft", { session_id: args.sessionId ?? args.session_id });
      case "set_auq_draft":
        return this.rpc<T>("set_auq_draft", {
          session_id: args.sessionId ?? args.session_id,
          prompt_id: args.promptId ?? args.prompt_id,
          payload: args.payload,
        });
      case "clear_auq_draft":
        return this.rpc<T>("clear_auq_draft", {
          session_id: args.sessionId ?? args.session_id,
          prompt_id: args.promptId ?? args.prompt_id,
        });
      case "add_held_message":
        return this.rpc<T>("add_held_message", { session_id: args.sessionId ?? args.session_id, blocks: args.blocks });
      case "update_held_message":
        return this.rpc<T>("update_held_message", {
          session_id: args.sessionId ?? args.session_id,
          id: args.id,
          blocks: args.blocks,
        });
      case "remove_held_message":
        return this.rpc<T>("remove_held_message", { session_id: args.sessionId ?? args.session_id, id: args.id });
      case "clear_held_messages":
        return this.rpc<T>("clear_held_messages", { session_id: args.sessionId ?? args.session_id });
      case "load_history_page":
        return this.rpc<T>("load_history_page", {
          session_id: args.sessionId ?? args.session_id,
          cwd: args.cwd ?? null,
          before_seq: args.beforeSeq ?? args.before_seq ?? null,
          message_limit: args.messageLimit ?? args.message_limit ?? 20,
          // Short inline tool output: a page of 4000-char previews is hundreds of KB over a
          // slow link, and a result's full text loads through load_event_detail when opened.
          tool_preview_chars: PHONE_TOOL_PREVIEW_CHARS,
        }, opts);
      case "load_event_detail":
        return this.rpc<T>("load_event_detail", {
          session_id: args.sessionId ?? args.session_id,
          cwd: args.cwd ?? null,
          seq: args.seq,
          tool_use_id: args.toolUseId ?? args.tool_use_id,
        });
      // Past-session browsing for the phone History view (mirrors desktop's
      // `list_history` / `load_history` Tauri commands - see daemon RPC
      // handlers in daemon/methods/history.rs).
      case "list_history":
        return this.rpc<T>("list_history", {
          project_id: args.projectId ?? args.project_id ?? null,
          search: args.search ?? null,
          limit: args.limit ?? 200,
          offset: args.offset ?? 0,
          model_filter: args.modelFilter ?? args.model_filter ?? null,
          date_from: args.dateFrom ?? args.date_from ?? null,
          date_to: args.dateTo ?? args.date_to ?? null,
        });
      case "load_history":
        return this.rpc<T>("load_history", {
          session_id: args.sessionId ?? args.session_id,
          cwd: args.cwd ?? null,
        });
      case "transcript_stats":
        return this.rpc<T>("transcript_stats", {
          session_id: args.sessionId ?? args.session_id,
          cwd: args.cwd ?? null,
        });
      // History view's "Continue this chat": re-registers an ended session as
      // Interactive so Sessions can find it (mirrors desktop's
      // `register_historical_session` Tauri command / daemon RPC
      // `register_historical`).
      case "register_historical_session":
        return this.rpc<T>("register_historical", {
          session_id: args.sessionId ?? args.session_id,
          cwd: args.cwd,
          account_id: args.accountId ?? args.account_id,
        });
      case "character_asset_url":
        return this.rpc<T>("character_asset_url", {
          character_id: args.characterId ?? args.character_id,
          file: args.file,
        });
      // Resolves the voiceline data URL for a `turn_sound` event so the phone
      // can mirror the same clip the desktop app just played natively.
      case "resolve_voiceline":
        return this.rpc<T>("resolve_voiceline", {
          session_id: args.sessionId ?? args.session_id ?? null,
          cwd: args.cwd ?? null,
          awaiting: args.awaiting,
        });
      case "read_attachment":
        // Pasted chat-image attachments. The daemon path-validates against the
        // chat-attachments dir, so a malicious path can't read arbitrary files.
        // session_id lets forward.rs::extract_session_id route a mirrored
        // chat's attachment read to the owning peer's own validated dir.
        // machine_id: a new chat aimed at a paired machine has only a
        // `pending-*` id, so the machine names where its attachments live.
        return this.rpc<T>("read_attachment", {
          path: args.path,
          session_id: args.sessionId ?? args.session_id ?? null,
          ...machineParam(args),
        });
      case "paste_attachment":
        // Composer paperclip upload from the phone: the daemon writes the bytes
        // into <app-data>/chat-attachments/<session>/ and returns the PC-side
        // path, which the composer turns into a <file:...> mention on send.
        // machine_id: a new chat aimed at another machine has only a
        // `pending-*` id, so the Mac forwards the upload to that machine
        // (forward.rs) instead of saving a path its `claude` cannot read.
        return this.rpc<T>("paste_attachment", {
          session_id: args.sessionId ?? args.session_id,
          base64_data: args.base64Data ?? args.base64_data,
          mime: args.mime,
          ...machineParam(args),
        });
      // One chunk of a resumable photo upload (chunked-upload.ts), raw bytes on
      // its own route; the daemon appends it only at the offset it holds.
      case "attachment_upload_chunk":
        return this.uploadChunk<T>(args);
      case "resolve_whitelist_characters":
        return this.rpc<T>("resolve_whitelist_characters", {
          project_id: args.projectId ?? args.project_id,
        });
      case "list_session_characters":
        // Per-session character map { session_id: character_id }; drives the
        // sidebar + chat-header avatars. Without it every row shows the "?"
        // placeholder on the phone.
        return this.rpc<T>("list_session_characters", null);
      case "ensure_session_character":
        // Assigns a character to a freshly-started session. Without this the
        // Tauri-only command had no remote mirror, so a remote-created chat
        // never got a sidebar avatar (silently swallowed by the caller's
        // `.catch(() => null)`).
        return this.rpc<T>("ensure_session_character", {
          session_id: args.sessionId ?? args.session_id,
        });
      case "list_projects":
        return this.rpc<T>("list_projects", {});
      // Phone new-chat machine picker (multi-machine federation): mirrors
      // desktop's `ipc::machines::list_machines`/`list_machine_projects`
      // Tauri commands, same arg names (`machineId`) so both platforms'
      // picker code calls this transport identically.
      case "list_machines":
        return this.rpc<T>("list_machines", null);
      case "set_machine_profile":
        // The RPC reads `icon: null` as "back to automatic"; the desktop command
        // spells that `clearIcon: true` because Tauri cannot tell null from absent.
        return this.rpc<T>("set_machine_profile", {
          machine_id: args.machineId ?? args.machine_id ?? null,
          ...(args.label !== undefined ? { label: args.label } : {}),
          ...(args.clearIcon ? { icon: null } : args.icon !== undefined ? { icon: args.icon } : {}),
        });
      case "list_machine_projects":
        return this.rpc<T>("list_machine_projects", {
          machine_id: args.machineId ?? args.machine_id,
        });
      // New-chat account step for a paired machine (see api.listMachineAccounts):
      // the phone reaches the peer through this daemon's forward.
      case "list_machine_accounts":
        return this.rpc<T>("list_machine_accounts", {
          machine_id: args.machineId ?? args.machine_id,
          cwd: args.cwd ?? null,
        });
      case "set_machine_project_account":
        return this.rpc<T>("set_machine_project_account", {
          machine_id: args.machineId ?? args.machine_id,
          cwd: args.cwd,
          account_id: args.accountId ?? args.account_id,
        });
      case "project_last_activity_at":
        return this.rpc<T>("project_last_activity_at", {
          cwd: args.cwd,
        });
      case "resolve_project_account":
        return this.rpc<T>("resolve_project_account", {
          cwd: args.cwd,
        });
      case "get_project_tech":
        return this.rpc<T>("get_project_tech", {
          root: args.root,
          machine_id: args.machineId ?? args.machine_id ?? null,
        });
      case "get_project_icon":
        return this.rpc<T>("get_project_icon", {
          root: args.root,
          machine_id: args.machineId ?? args.machine_id ?? null,
          if_hash: args.ifHash ?? args.if_hash ?? null,
        });
      // Usage + token history: served from the daemon's shared companion.db so
      // the phone homescreen + statistics populate (the daemon is the writer).
      case "get_history":
        return this.rpc<T>("get_history", {
          limit: args.limit ?? null,
          since: args.since ?? null,
          until: args.until ?? null,
          account_id: args.accountId ?? null,
        });
      // Row count of a history range: the phone's saved copy of the recent
      // history is kept only while this matches the rows it holds there.
      case "get_history_meta":
        return this.rpc<T>("get_history_meta", {
          since: args.since ?? null,
          until: args.until ?? null,
        });
      case "get_token_history":
        // `since` (unix seconds) bounds the window. Unbounded here used to be
        // a 100MB response on this dev's machine - see boot.ts's window.
        return this.rpc<T>("get_token_history", { since: args.since ?? 0 });
      case "get_active_sessions":
        return this.rpc<T>("get_active_sessions", null);
      // Per-account current-usage-percentage + login-state maps for the phone
      // Dashboard (mirrors desktop's `get_usage_map` / `get_auth_state_map`
      // Tauri commands). No params. See the daemon RPC handlers in
      // daemon/methods/registry.rs for how each is derived cross-process.
      case "get_usage_map":
        return this.rpc<T>("get_usage_map", null);
      case "get_auth_state_map":
        return this.rpc<T>("get_auth_state_map", null);
      // API-credit meter's reads (both `P` in remote_transport_table.rs).
      // Adding the account, the Console login and set_console_session stay
      // desktop-only: they take a key or open a browser on the PC.
      case "get_api_credit_status":
        return this.rpc<T>("get_api_credit_status", {});
      case "get_provider_usage":
        return this.rpc<T>("get_provider_usage", {});
      case "refresh_api_credit_status":
        return this.rpc<T>("refresh_api_credit_status", { account_id: args.accountId ?? args.account_id });
      // Click-to-refresh usage dials (api.refreshUsageLive on the remote
      // branch): asks the daemon to forward a live-poll request to the
      // connected desktop app and wait for a fresh snapshot - see
      // daemon/methods/usage.rs's `request_live_usage_refresh` handler.
      case "request_live_usage_refresh":
        return this.rpc<T>("request_live_usage_refresh", { account_id: args.accountId ?? null });
      // Transcript-derived context-window status (mirrors desktop's
      // `context_status` Tauri command). Without this the phone had no way to
      // reach the daemon's authoritative computation and silently fell back
      // to a frontend heuristic - see session-statusbar.ts's renderContext.
      case "context_status":
        return this.rpc<T>("context_status", {
          session_id: args.sessionId ?? args.session_id,
        }, opts);
      case "get_settings":
        return this.rpc<T>("get_settings", null, opts);
      // The PC app's release version for Settings > About on the phone
      // (daemon/health.rs); the page degrades to "unknown" without this case.
      case "get_version_info":
        return this.rpc<T>("get_version_info", null);
      case "list_slash_commands":
        // Read-only filesystem scan for the `/` autocomplete popup; the daemon
        // runs on the same PC and can read the same disk as desktop.
        return this.rpc<T>("list_slash_commands", {
          project_dir: args.projectDir ?? args.project_dir,
        });
      // Scheduled-items list (ai_todo 257) + mutators (ai_todo 259). The
      // mutators are exposed on remote because they're strictly weaker than
      // start_session/send_message, which the phone already has - see the
      // SAFE_METHODS comment in remote_handlers.rs. Param shapes mirror the
      // daemon RPC handlers in daemon/methods/schedule.rs (camelCase fireAt
      // from the composer is normalized to the fire_at the RPC expects).
      case "schedule_list":
        return this.rpc<T>("schedule_list", null);
      case "schedule_create":
        return this.rpc<T>("schedule_create", {
          kind: args.kind,
          prompt: args.prompt,
          fire_at: args.fireAt ?? args.fire_at,
          recurrence: args.recurrence ?? null,
        });
      case "schedule_update":
        // Daemon RPC deserializes the params directly as a ScheduledItem (no
        // { item } envelope, unlike the desktop Tauri command).
        return this.rpc<T>("schedule_update", args.item);
      case "schedule_delete":
        return this.rpc<T>("schedule_delete", { id: args.id });
      case "schedule_fire_now":
        return this.rpc<T>("schedule_fire_now", { id: args.id });
      case "schedule_set_paused":
        return this.rpc<T>("schedule_set_paused", { id: args.id, paused: args.paused, until: args.until ?? null });
      // Read-only HTML preview store (ai_todo 138), phone-ready by design: same
      // allowlisted RPCs the desktop panel already calls, just routed through
      // /api/rpc instead of Tauri invoke.
      // session_id narrows to one chat and, for a chat mirrored from a paired
      // machine, routes the read to the machine holding that chat's store.
      case "list_previews": {
        const sid = args?.sessionId ?? args?.session_id;
        return this.rpc<T>("list_previews", sid ? { session_id: sid } : null, opts);
      }
      case "get_preview": {
        const sid = args.sessionId ?? args.session_id;
        // An archived version rides along only when one is named.
        return this.rpc<T>("get_preview", {
          id: args.id,
          ...(sid ? { session_id: sid } : {}),
          ...(args.version != null ? { version: args.version } : {}),
        });
      }
      case "message_shared_element":
        return this.rpc<T>("message_shared_element", { id: args.id, element: args.element, text: args.text });
      case "set_preview_state":
        return this.rpc<T>("set_preview_state", { id: args.id, key: args.key, value: args.value ?? null });
      // One raster image off the daemon host's disk (ask_user_question option
      // pictures, status-bar images). The daemon confines the path to project
      // roots and raster extensions; session_id also routes a mirrored chat's
      // read to its host.
      case "read_image_file":
        return this.rpc<T>("read_image_file", {
          path: args.path,
          session_id: args.sessionId ?? args.session_id ?? null,
        }, opts);
      // Iframe render (todo 715): same-origin URL, no CSP change needed -
      // see remote_preview_render.rs.
      case "render_preview_doc":
        return this.renderPreviewDoc<T>(args);
      // Reopening a put-away main chat: mirrors `ipc::put_away` and `ipc::instances::list_put_away`,
      // so the phone has the same doors as the PC.
      case "list_put_away":
        return this.rpc<T>("list_put_away", null, opts);
      case "put_away_paused":
        return this.rpc<T>("put_away_paused", { session_id: args.sessionId ?? args.session_id }, opts);
      case "reopen_main_chat": {
        const reopened = await this.rpc<T>("reopen_main_chat", { session_id: args.sessionId ?? args.session_id });
        // The reopened rows must be in the refresh that follows, ahead of the stream's frame.
        awaitNextInstancesFrame();
        return reopened;
      }
      case "resume_paused":
        return this.rpc<T>("resume_paused", { session_id: args.sessionId ?? args.session_id, end: args.end ?? [] });
      // Close-chat: mirrors desktop's `ipc::clear_session` (builtins.rs).
      // `end_session` kills the underlying `claude` process for daemon-hosted
      // (interactive) sessions and marks the registry entry ended in one RPC;
      // it 404s for sessions the daemon's SessionMap doesn't know about (e.g.
      // External), so that failure is swallowed and `mark_session_ended` runs
      // regardless to clear the sidebar row either way.
      case "clear_session": {
        const close = { session_id: args.sessionId ?? args.session_id, via: args.via };
        try {
          await this.rpc<unknown>("end_session", close);
        } catch {
          /* not daemon-hosted (e.g. External) - fall through to registry cleanup */
        }
        // `held` is true when the chat has running subs: the daemon asks Joe on a
        // card instead of closing, and the caller must not treat the chat as
        // closed. The desktop's `clear_session` resolves the same boolean.
        const ended = await this.rpc<{ held?: boolean } | null>("mark_session_ended", close);
        return (ended?.held === true) as T;
      }
      // Project dashboards: reads, a card's refresh (it runs the stored config,
      // it cannot change it) and the dashboard's own todo checkbox (the same
      // write set_user_todo_state already allows). Every card, group and pin
      // write stays desktop-only, so none of those are here.
      case "dashboard_list_targets":
        return this.rpc<T>("dashboard_list_targets", {});
      case "dashboard_snapshot":
      case "dashboard_history":
        return this.rpc<T>(command, { target: args.target });
      case "dashboard_closed_chats":
        return this.rpc<T>(command, { target: args.target, offset: args.offset, limit: args.limit });
      case "dashboard_gallery_image":
      case "dashboard_card_refresh":
        return this.rpc<T>(command, { id: args.id });
      case "dashboard_todo_set_state":
        return this.rpc<T>("dashboard_todo_set_state", {
          project_id: args.projectId ?? args.project_id,
          id: args.id,
          next: args.next,
        });
      // No remote path: poll_now (a CDP scrape needing Chrome), takeover,
      // editor/window/local-FS commands, and file watchers. Degrade clearly.
      default:
        throw new RemoteUnavailableError(command);
    }
  }

  async listen<T>(event: string, cb: (payload: T) => void): Promise<Unlisten> {
    // ── Global live-state stream ──────────────────────────────────────────────
    // The desktop fires a Tauri event whenever the session registry (or the
    // schedule, etc.) mutates. On the phone there is no Tauri event bus, so
    // these fan out through the singleton `/api/global/stream` WebSocket
    // above instead, with a poll degrade path while it's down/stale.
    if (GLOBAL_KEBAB_EVENTS.has(event)) {
      const globalCb = cb as (payload: unknown) => void;
      addGlobalListener(event, globalCb);
      ensureGlobalStream(this);
      if (event === "instances-changed") {
        // Fire once immediately so the session list populates without
        // waiting for the first WS frame / poll tick (pre-WS behavior).
        this.call<unknown>("list_instances", {}, { background: true })
          .then(() => { cb(undefined as unknown as T); })
          .catch(() => { /* network blip - the WS snapshot frame will catch up */ });
      }
      return () => {
        removeGlobalListener(event, globalCb);
        if (allGlobalListenersEmpty()) teardownGlobalStream();
      };
    }

    const chat = /^chat:(.+)$/.exec(event);
    const id = chat?.[1];
    if (!id || typeof WebSocket === "undefined" || typeof location === "undefined") {
      // No per-session channel (chat-watch:<id> is redundant on the phone since
      // the WS already carries the turn; global channels have no global WS yet,
      // task #5), or no browser WS/location in this environment (node tests).
      // A real browser always has both; degrade to no-op otherwise.
      return () => {};
    }
    if (this.nonStreamable.has(id)) {
      // A read-only / external session has no daemon broadcast; the WS would
      // 404 and the onclose backoff would retry it forever (console-noisy,
      // battery/network drain). Its transcript already loaded via
      // load_history_page, so there is nothing live to attach to.
      return () => {};
    }
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const url =
      `${proto}://${location.host}/api/sessions/${encodeURIComponent(id)}` +
      `/stream?token=${encodeURIComponent(remoteToken())}&hb=1`;
    let stopped = false;
    let ws: WebSocket | null = null;
    let retryDelay = 1000;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let everOpened = false;
    // Per socket: only a socket that has heartbeated can be judged dead by
    // silence, so an older daemon (no heartbeat) keeps today's behaviour.
    let sawHeartbeat = false;
    let lastFrameAt = 0;
    let connectStartedAt = 0;

    const scheduleRetry = (): void => {
      if (stopped || retryTimer !== undefined) return;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        connect();
      }, retryDelay);
      retryDelay = nextStreamRetryDelay(retryDelay);
    };

    // A half-open socket's close handshake can take a long time to report, so
    // a socket judged dead is detached and replaced here rather than waiting
    // for its own onclose.
    const dropSocket = (dead: WebSocket, immediate: boolean): void => {
      dead.onclose = null;
      dead.onmessage = null;
      dead.onopen = null;
      try {
        dead.close();
      } catch {
        /* ignore */
      }
      if (ws === dead) ws = null;
      if (immediate) {
        retryDelay = 1000;
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        connect();
      } else {
        scheduleRetry();
      }
    };

    const connect = (): void => {
      if (stopped) return;
      const sock = new WebSocket(url);
      ws = sock;
      sawHeartbeat = false;
      lastFrameAt = Date.now();
      connectStartedAt = lastFrameAt;
      sock.onmessage = (e: MessageEvent) => {
        lastFrameAt = Date.now();
        try {
          const frame = JSON.parse(e.data as string) as { method?: string };
          if (frame?.method === "heartbeat") {
            sawHeartbeat = true;
            return;
          }
          cb(frame as unknown as T);
        } catch {
          /* ignore non-JSON frames */
        }
      };
      sock.onopen = () => {
        retryDelay = 1000;
        lastFrameAt = Date.now();
        note("cws_open", id.slice(0, 8));
        // Frames sent while the socket was down are gone; the store turns this
        // event into a transcript re-read (event-store-delivery.ts).
        if (everOpened) cb({ type: "events_lagged", timestamp: Date.now() } as unknown as T);
        everOpened = true;
      };
      sock.onclose = () => {
        // Mobile connections drop frequently (network handoff, screen sleep).
        // Reconnect with capped exponential backoff unless unlisten() was called.
        if (ws === sock) ws = null;
        note("cws_close", id.slice(0, 8));
        scheduleRetry();
      };
    };
    connect();

    const staleOpenSocket = (sock: WebSocket): boolean =>
      sock.readyState === WS_OPEN && sawHeartbeat && Date.now() - lastFrameAt > CHAT_STREAM_STALE_MS;

    const watchdog = setInterval(() => {
      const sock = ws;
      if (stopped || !sock) return;
      if (sock.readyState === WS_CONNECTING) {
        if (Date.now() - connectStartedAt > CHAT_STREAM_CONNECT_LIMIT_MS) dropSocket(sock, false);
        return;
      }
      if (staleOpenSocket(sock)) {
        note("cws_stale", id.slice(0, 8));
        dropSocket(sock, false);
      }
    }, CHAT_STREAM_WATCHDOG_MS);

    // Back in the app or the network returned: the backoff timer may be a
    // couple of seconds away, and a thawed socket may be dead without any close event.
    const reconnectNow = (): void => {
      if (stopped) return;
      const sock = ws;
      if (!sock) {
        retryDelay = 1000;
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        connect();
        return;
      }
      if (sock.readyState === WS_OPEN) {
        if (staleOpenSocket(sock)) {
          note("cws_stale", id.slice(0, 8));
          dropSocket(sock, true);
        }
        return;
      }
      // A dial that just started is left to finish: resume and online often
      // land together.
      if (sock.readyState === WS_CONNECTING && Date.now() - connectStartedAt < 1000) return;
      dropSocket(sock, true);
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") reconnectNow();
    };
    const hasDoc = typeof document !== "undefined" && typeof document.addEventListener === "function";
    const hasWin = typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (hasDoc) document.addEventListener("visibilitychange", onVisibility);
    if (hasWin) window.addEventListener("online", reconnectNow);

    return () => {
      if (stopped) return;
      stopped = true;
      clearInterval(watchdog);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      if (hasDoc) document.removeEventListener("visibilitychange", onVisibility);
      if (hasWin) window.removeEventListener("online", reconnectNow);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    };
  }

  /** Stages `args.html` on the daemon and returns a same-origin iframe-src
   *  URL. The token rides the query string (an `<iframe src>` navigation
   *  can't set an Authorization header), same pattern as the WS `?token=`. */
  private async renderPreviewDoc<T>(args: Record<string, unknown>): Promise<T> {
    const res = await fetch("/api/preview-render", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ html: args.html }),
    });
    if (res.status === 401) handleAuthFailure();
    if (!res.ok) throw new Error(`render_preview_doc failed: ${res.status}`);
    const { id } = (await res.json()) as { id: string };
    const url = `/api/preview-render/${encodeURIComponent(id)}?token=${encodeURIComponent(remoteToken())}`;
    return url as unknown as T;
  }

  private async sendMessage<T>(args: Record<string, unknown>): Promise<T> {
    const sessionId = String(args.sessionId ?? args.session_id ?? "");
    const blocks =
      (args.blocks as { type: string; text?: string }[] | undefined) ?? [];
    // The daemon send endpoint takes plain text; image blocks have no remote
    // path yet (degrade to text-only, matching the desktop's disk-path flow).
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n")
      .trim();
    const rawId = args.clientMsgId ?? args.client_msg_id;
    const clientMsgId = typeof rawId === "string" && rawId ? rawId : undefined;
    const body = JSON.stringify(clientMsgId ? { text, client_msg_id: clientMsgId } : { text });
    await inSendLane(sessionId, async () => {
      // A flush clears the PC's held list and then sends it as one message. With the
      // clear still on its way, Claude is handed those items a second time mid-turn.
      await pendingHeldWrites(sessionId);
      await this.postMessage(sessionId, body, clientMsgId);
    });
    return sessionId as unknown as T;
  }

  /** Which of these `client_msg_id`s the PC delivered. Nobody waits on it, so a
   *  slow answer never raises the "Waiting for your PC" strip. */
  private async deliveredSends<T>(args: Record<string, unknown>): Promise<T> {
    const sessionId = String(args.sessionId ?? "");
    const stall = new StallTimer(SEND_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/delivered`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ ids: args.ids }),
        signal: stall.signal,
      });
    } catch (e) {
      throw linkError("delivered", e, stall);
    } finally {
      stall.clear();
    }
    if (res.status === 401) handleAuthFailure();
    if (!res.ok) throw new Error(`delivered_sends failed: ${res.status}`);
    return ((await res.json()) as { delivered: string[] }).delivered as T;
  }

  private async postMessage(sessionId: string, body: string, clientMsgId: string | undefined): Promise<void> {
    // A send is a write on the REST route, not rpc(), so it bumps the read
    // dedupe's write counter here.
    this.writes++;
    const post = async (): Promise<Response> => {
      const stall = new StallTimer(SEND_TIMEOUT_MS);
      try {
        return await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/send`, {
          method: "POST",
          headers: this.headers(clientMsgId !== undefined),
          body,
          signal: stall.signal,
        });
      } catch (e) {
        throw linkError("send", e, stall);
      } finally {
        stall.clear();
      }
    };
    let res: Response;
    try {
      res = await post();
    } catch (e) {
      // Retried once only when the message carries an id: the daemon delivers
      // an id once, so a first copy that did land is not sent twice. Without
      // an id (an older caller) a retry could run the message twice.
      if (!(e instanceof LinkError) || !clientMsgId) throw e;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      res = await post();
    }
    reportRequestSuccess();
    if (res.status === 401) handleAuthFailure();
    if (!res.ok) {
      // The body carries the daemon's own reason - notably the SESSION_BUSY
      // sentinel a 409 uses, which the held-queue re-stage keys off (todo 873).
      const detail = await res.text().catch(() => "");
      throw new Error(detail || `send failed: ${res.status}`);
    }
  }

  /** One chunk of a photo upload. Marked replayable: the daemon appends a chunk only
   *  at the offset it holds, so the tunnel sending it again after a redial (or this
   *  page sending it again after a timeout) lands it once. A chunk is small enough
   *  for the tunnel to keep whole (`REPLAY_BUFFER_CAP`). Not tracked as a request the
   *  user waits on: the attachment chip shows its own progress and failure, so a slow
   *  chunk never raises the "Waiting for your PC" strip. */
  private async uploadChunk<T>(args: Record<string, unknown>): Promise<T> {
    const sessionId = String(args.sessionId ?? args.session_id ?? "");
    const uploadId = String(args.uploadId ?? "");
    const query = new URLSearchParams({
      offset: String(args.offset ?? 0),
      size: String(args.size ?? 0),
      mime: String(args.mime ?? ""),
    });
    this.writes++;
    const stall = new StallTimer(CHUNK_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(uploadId)}?${query}`,
        {
          method: "PUT",
          headers: { ...this.headers(true), "Content-Type": "application/octet-stream" },
          body: args.bytes as Uint8Array<ArrayBuffer>,
          signal: stall.signal,
        },
      );
    } catch (e) {
      throw linkError("upload", e, stall);
    } finally {
      stall.clear();
    }
    reportRequestSuccess();
    if (res.status === 401) handleAuthFailure();
    if (res.status === 409) return { status: "mirrored" } as T;
    // A busy or briefly unreachable PC (or a gateway in front of it) is the link
    // failing, not a refusal: the chunk is sent again like any lost one.
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      throw linkError("upload", new Error(`HTTP ${res.status}`), stall);
    }
    if (!res.ok) {
      let message = `upload failed: ${res.status}`;
      try {
        message = ((await res.json()) as { error?: string }).error || message;
      } catch {
        /* not JSON: the status says enough */
      }
      throw new Error(message);
    }
    return (await res.json()) as T;
  }

  private async rpc<T>(method: string, params: unknown, opts?: CallOptions): Promise<T> {
    if (!isReadOnlyMethod(method)) {
      this.writes++;
      return this.rpcOnce<T>(method, params, MUTATION_TIMEOUT_MS);
    }
    // Identical reads fired together share one request: the tunnel queues
    // past 6 concurrent requests, and boot fires list_pending_prompts six
    // times at once. A read joins only if no write went out since it started,
    // so it never hands back a snapshot from before this client's own change.
    // A shared result is copied per caller, so one mutating it can't leak;
    // an unshared one (the common case, big history pages included) is not.
    // A background read keys apart: a read the user waits on must not join one
    // that is exempt from the slow strip and lose its own tracking.
    const background = opts?.background === true;
    const key = `${method}\u0000${JSON.stringify(params ?? null)}\u0000${background}`;
    const running = this.inflightReads.get(key);
    if (running && running.writes === this.writes) {
      running.joiners++;
      return structuredClone(await running.result) as T;
    }
    const result = this.readWithRetry<T>(method, params, background);
    const entry = { result: result as Promise<unknown>, writes: this.writes, joiners: 0 };
    this.inflightReads.set(key, entry);
    try {
      const value = await result;
      return entry.joiners > 0 ? structuredClone(value) : value;
    } finally {
      if (this.inflightReads.get(key) === entry) this.inflightReads.delete(key);
    }
  }

  private inflightReads = new Map<string, { result: Promise<unknown>; writes: number; joiners: number }>();
  /** Writes sent so far; an in-flight read started before the latest one is stale. */
  private writes = 0;

  private async readWithRetry<T>(method: string, params: unknown, background: boolean): Promise<T> {
    try {
      return await this.rpcOnce<T>(method, params, readTimeoutMs(), background);
    } catch (e) {
      // One retry, reads only: after a resume the first attempt often rides a
      // connection that died while the phone slept, and the retry gets a
      // fresh one. A write might already have landed, so it never retries.
      if (!(e instanceof LinkError)) throw e;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      return this.rpcOnce<T>(method, params, readTimeoutMs(), background);
    }
  }

  private async rpcOnce<T>(method: string, params: unknown, timeoutMs: number, background = false): Promise<T> {
    // Tracked so the phone's loading UI has a real denominator to show: the
    // body is drained through readTrackedJson, which reports bytes against the
    // response's Content-Length (see load-progress.ts). A failed request calls
    // `abandon` rather than `finish`, keeping its duration out of the median -
    // how long a 500 took says nothing about how long success takes.
    const tracker = beginLoad(method);
    const untrack = isReadOnlyMethod(method) && !background && !BACKGROUND_READS.has(method) ? trackRequest(method, tracker) : () => {};
    const stall = new StallTimer(timeoutMs);
    try {
      let res: Response;
      try {
        res = await fetch("/api/rpc", {
          method: "POST",
          headers: this.headers(isReadOnlyMethod(method)),
          body: JSON.stringify({ method, params }),
          signal: stall.signal,
        });
      } catch (e) {
        tracker.abandon();
        throw linkError(method, e, stall);
      }
      reportRequestSuccess();
      return await this.readRpcResponse<T>(method, res, tracker, stall);
    } finally {
      stall.clear();
      untrack();
    }
  }

  private async readRpcResponse<T>(method: string, res: Response, tracker: LoadTracker, stall: StallTimer): Promise<T> {
    if (res.status === 401) handleAuthFailure();
    if (!res.ok) {
      tracker.abandon();
      // Daemon RPC errors (e.g. request_live_usage_refresh's "desktop app is
      // not running") come back as a JSON-RPC error body - surface its
      // message instead of just the bare HTTP status so a caller can show the
      // dev something actionable. `try/catch` (not `.catch()` on the call)
      // because a non-JSON error page has no `.json` method at all, which
      // throws synchronously before a promise exists to attach `.catch` to.
      let message: string | undefined;
      try {
        const detail = (await res.json()) as { message?: string } | null;
        message = detail?.message;
      } catch {
        /* body isn't JSON (proxy error page, empty response, etc.) */
      }
      throw new Error(message || `rpc ${method} failed: ${res.status}`);
    }
    let parsed: T;
    try {
      parsed = await readTrackedJson<T>(res, tracker, () => stall.bump());
    } catch (e) {
      tracker.abandon();
      throw stall.fired ? linkError(method, e, stall) : e;
    }
    tracker.finish();
    return parsed;
  }

  private headers(replayable = false): Record<string, string> {
    return {
      Authorization: `Bearer ${remoteToken()}`,
      "Content-Type": "application/json",
      ...(replayable ? { [REPLAY_HEADER]: "1" } : {}),
    };
  }
}
