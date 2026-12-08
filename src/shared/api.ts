// Typed bridge to the Rust backend. Replaces the deleted
// src/electron-api-shim.js. Every method here wraps a Tauri `invoke`
// call (via shared/ipc.ts) or an event subscription.
//
// Methods backing dropped MVP features (sync, piper-install, no-op update
// callbacks) are kept as stubs so callers don't crash.

import { invoke } from "./ipc";
import { getTransport, isTauri } from "./transport";
import { showToast } from "./toast";
import {
  loadUsageHistory,
  resetUsageHistoryCache,
  toUsageRecord,
  type UsageRecord,
  type UsageSnapshot,
} from "./usage-history";
import type { TokenRecord, AliasMap } from "./tokens";
import type { SettingsShape } from "./state";
import type { BrowserRow } from "./browsers";
import type {
  CharacterWhitelist,
  DatasetInfo,
  DatasetId,
  RetentionPolicy,
  Account,
  AccountIdentity,
  AccountsSetupPromptState,
  AddAccountSession,
  LoginCheckOutcome,
  OauthAccountInfo,
  AuthState,
  ApiKeyStatus,
  ApiCreditStatus,
  ProviderUsage,
  ProviderUsageView,
  EndpointAuth,
  EndpointPreset,
  GamingModeView,
  GroupDefaults,
  RepoGroup,
  RepoGroupPatch,
} from "../types/ipc.generated";

export type { GamingModeView };

export type { Account, AccountIdentity, AddAccountSession, LoginCheckOutcome, OauthAccountInfo, AuthState, ApiKeyStatus, ApiCreditStatus };

/** Payload of the `api-credit-status-changed` event. */
export interface ApiCreditStatusChange {
  account_id: string;
  status: ApiCreditStatus;
}

/** Payload of the `provider-usage-changed` event. */
export interface ProviderUsageChange {
  account_id: string;
  usage: ProviderUsage;
}

export type { UsageRecord };

// Per-model availability, from the count_tokens probe (probe_models_availability).
// `message` carries the API's reason when a model is disabled (else null).
// `authExpired` is true when a 401 survived a CLI-driven token-refresh retry
// on the backend - the account is genuinely logged out, not just "this model
// is disabled"; `available` is false in that case too (never fail-open).
export interface ModelAvailability {
  id: string;
  available: boolean;
  message: string | null;
  authExpired: boolean;
}

function usageSnapshotMapToRecordMap(
  raw: Record<string, UsageSnapshot>,
): Record<string, UsageRecord> {
  const out: Record<string, UsageRecord> = {};
  for (const [accountId, snap] of Object.entries(raw)) {
    const rec = toUsageRecord(snap);
    if (rec) out[accountId] = rec;
  }
  return out;
}

// ── Event subscription helper ─────────────────────────────────────────────

type Unlisten = () => void;

function listenEvent<T>(name: string, cb: (payload: T) => void): Unlisten {
  const ev = window.__TAURI__?.event;
  if (!ev?.listen) return () => { /* no runtime */ };
  const p = ev.listen<T>(name, (e) => cb(e.payload));
  return () => { void p.then((u) => u()); };
}

// ── Typed payloads ────────────────────────────────────────────────────────

export interface UpdateState {
  state: "idle" | "checking" | "available" | "downloading" | "downloaded" | "error" | string;
  version?: string;
  [k: string]: unknown;
}

export interface AudioOutputDevice {
  name: string;
  is_default: boolean;
}

export interface HookRegistrationState {
  registered?: boolean;
  declined?: boolean;
  port?: number | null;
}

export interface BackfillResult {
  processed: number;
  skipped: number;
  subProcessed: number;
  subSkipped: number;
}

export interface InstanceTokenStats {
  tokens: number;
  turns: number;
  prompts?: number;
}

/** One row of `token_stats_by_source` - `kind` is "unknown" for history rows
 * written before session-kind tracking existed, never guessed. */
export interface TokenSourceBucket {
  kind: "interactive" | "automated" | "external" | "unknown";
  sessions: number;
  tokens: number;
  turns: number;
  avgTokensPerTurn: number;
}

export type CharacterSlot =
  | "work_finished"
  | "question_asked"
  | "ready"
  | "select"
  | "annoyed"
  | "death";

/** `get_project_icon`'s answer: the icon, or `unchanged` when the caller's `ifHash` still matches. */
export type ProjectIconAnswer =
  | { mime: string; base64: string; hash?: string; unchanged?: undefined }
  | { unchanged: true; hash: string; mime?: undefined; base64?: undefined };

export interface Character {
  id: string;
  label: string;
  version: number;
  icon: string;
  game?: string;
  game_label?: string;
  slots: { [key: string]: string[] };
}
export interface PiperStatus { [k: string]: unknown; }
export interface ProjectConfig { id: string; path: string; [k: string]: unknown; }
export interface ProjectGroup {
  id: string | null;
  path: string;
  name: string;
  parent_segment: string | null;
  avatar: { kind: string; value?: unknown };
  tokens_7d: number;
  live: number;
  any_automated: boolean;
  last_active_at: string | null;
}
/** One project's todo count and last activity, as measured on the machine that owns it. */
export interface MachineProjectStat { mtime: number; todoCount: number; }
/** `list_machine_projects`: the project groups a paired machine built plus a
 * stat per project path (the same two pieces the local picker reads). */
export interface MachineProjectList {
  groups: import("../types/ipc.generated").ProjectGroup[];
  stats: Record<string, MachineProjectStat>;
}
/** One account of a paired machine, as `list_machine_accounts` returns it: the
 * display fields only. No config dir, profile dir or org id ever crosses. */
export interface MachineAccount {
  id: string;
  label: string;
  colour: string;
  icon: string;
  email: string;
  subscription_tier: string;
  /** Absent from a peer that predates API-credit accounts: a subscription. */
  kind?: "subscription" | "api_credit" | "endpoint";
}
/** `list_machine_accounts`: that machine's accounts, its default account id and
 * its own binding for the project asked about (null when it has none). */
export interface MachineAccountList {
  accounts: MachineAccount[];
  default_account_id: string | null;
  project_account_id: string | null;
}
export interface InstanceInfo { [k: string]: unknown; }
export interface AuthStatus { state?: string; [k: string]: unknown; }

// Remote-access (Settings > Remote access). Loose local interface, mirroring the
// app-process command's return shape; not a ts-rs generated type.
export interface RemoteAccessStatus {
  enabled: boolean;
}

export interface PairingQrResult {
  svg: string;
  url: string;
  iroh: string | null;
}

export interface RemoteDevice {
  id: string;
  name: string;
  created_at: number; // unix timestamp seconds
  last_used?: number | null; // unix seconds; null until the first auth after upgrade
  /** "machine" = a paired Conductor's reverse entry; its name follows the
   *  Paired machines nickname, so it is renamed there, not here. */
  kind?: "phone" | "machine";
}

// Machine federation (Settings > Remote access > Paired machines). Loose local
// interfaces mirroring the app-process commands' return shapes, like
// RemoteAccessStatus above - not ts-rs generated types.
export interface SelfMachine {
  machine_id: string;
  label: string;
  os: string;
  /** Chosen Phosphor class; null (or absent from an older daemon) = automatic. */
  icon: string | null;
}

export interface PeerMachineView {
  machine_id: string;
  label: string;
  os: string;
  icon: string | null;
  iroh_id: string | null;
  direct_url: string | null;
  reverse_device_id: string | null;
  added_at: number;
  /** Whether this peer may drive chats it didn't start here. Off: it still
   *  sees every chat, but only drives the ones it started. */
  can_drive: boolean;
  /** Whether personal settings sync with this peer (default off). */
  sync_settings?: boolean;
  /** Why settings are not flowing with this peer right now (a clock difference the
   *  merge refuses); absent when nothing is wrong. */
  settings_note?: string | null;
  /** Absent until the parallel Rust builder lands live reachability; treat
   *  a missing value as "unknown", never as offline. */
  reach?: "direct" | "iroh" | "none";
}

export interface ListMachinesResult {
  self: SelfMachine | null;
  peers: PeerMachineView[];
}

// ── Public API ────────────────────────────────────────────────────────────

export const api = {
  // --- Usage + history ---
  getUsageHistory: (): Promise<UsageRecord[]> => loadUsageHistory(),
  /** `accountId: null` (or omitted) is every account's rows, used before any
   * account is registered (multi-account milestone 05). */
  getHistory: (opts: { limit?: number; accountId?: string | null; fromMs?: number } = {}): Promise<UsageRecord[]> =>
    loadUsageHistory(opts),
  pollNow: (): Promise<unknown> => invoke("poll_now"),

  // --- Per-account usage (multi-account milestone 03/05) ---
  getUsageMap: async (): Promise<Record<string, UsageRecord>> => {
    try {
      const raw = (await invoke<Record<string, UsageSnapshot>>("get_usage_map")) || {};
      return usageSnapshotMapToRecordMap(raw);
    } catch (e) { console.error("get_usage_map failed", e); return {}; }
  },

  /** Click-to-refresh for the usage dials: a REAL claude.ai poll (not a cached
   * re-read), scoped to one account when `accountId` is given. On desktop
   * (Tauri) this calls the existing `poll_now` command directly, then re-reads
   * the map. On the remote/phone PWA there is no direct route to the app
   * process, so it goes through the daemon's `request_live_usage_refresh` RPC
   * instead, which forwards the request to the connected desktop app and
   * waits for a fresh snapshot to land (see daemon/methods/usage.rs). Throws
   * if the desktop app isn't reachable (remote) or the poll itself fails
   * (desktop) - callers show that as a failed-refresh state, not a silent
   * no-op. */
  refreshUsageLive: async (accountId?: string | null): Promise<Record<string, UsageRecord>> => {
    if (isTauri()) {
      await invoke("poll_now", { accountId: accountId ?? null });
      return api.getUsageMap();
    }
    const raw = await invoke<Record<string, UsageSnapshot>>("request_live_usage_refresh", {
      accountId: accountId ?? null,
    });
    return usageSnapshotMapToRecordMap(raw || {});
  },
  getAuthStateMap: async (): Promise<Record<string, AuthState>> => {
    try { return (await invoke<Record<string, AuthState>>("get_auth_state_map")) || {}; }
    catch (e) { console.error("get_auth_state_map failed", e); return {}; }
  },

  // --- Settings ---
  getSettings: (): Promise<SettingsShape | null> => invoke("get_settings"),
  /** One-shot: a message the first call after a startup that had to salvage
   * or reset settings.json, `null` otherwise (see `get_settings_load_notice`). */
  getSettingsLoadNotice: (): Promise<string | null> => invoke("get_settings_load_notice"),
  /** Persist the floating overlay's parked position (physical px) so it
   * reopens where the user last dragged/flicked it. */
  saveOverlayPosition: (x: number, y: number): Promise<unknown> =>
    invoke("save_overlay_position", { x, y }),
  /** Surface the main dashboard window focused on a specific account (from an
   * overlay card click). */
  openDashboardAccount: (accountId: string): Promise<unknown> =>
    invoke("open_dashboard_account", { accountId }),
  fetchAvailableModels: (): Promise<string[]> => invoke("fetch_available_models"),
  /** `accountId` picks which registered account to probe under; omit it to
   * use the default account. */
  probeModelsAvailability: (models: string[], accountId?: string | null): Promise<ModelAvailability[]> =>
    invoke("probe_models_availability", { models, accountId: accountId ?? null }),

  // --- Audio ---
  listAudioOutputDevices: async (): Promise<AudioOutputDevice[]> => {
    try { return (await invoke<AudioOutputDevice[]>("list_audio_output_devices")) || []; }
    catch (e) { console.error("list_audio_output_devices failed", e); return []; }
  },

  // --- Update state ---
  getUpdateState: (): Promise<UpdateState> => invoke("get_update_state"),
  downloadUpdate: (): void => { /* no-op stub for legacy callers */ },
  downloadAndInstall: (): Promise<unknown> => invoke("download_and_install_update"),
  installUpdate: (): Promise<unknown> => invoke("install_update"),
  checkForUpdates: (): Promise<unknown> => invoke("check_for_updates"),
  copyLogs: (): Promise<unknown> => invoke("copy_logs"),
  getAppVersion: (): Promise<string> => invoke("get_app_version"),
  getVersionInfo: (): Promise<{ version: string; build_date: string; installed_at: string | null }> =>
    invoke("get_version_info"),
  openExternal: (url: string): Promise<unknown> => invoke("open_external", { url }),

  // --- Chats window ---
  takePendingChatOpen: async (): Promise<[string, string] | null> => {
    try { return (await invoke<[string, string] | null>("take_pending_chat_open")) ?? null; }
    catch (e) { console.error("take_pending_chat_open failed", e); return null; }
  },
  // Rejects on failure: null means "no config recorded", so a swallowed error
  // would be indistinguishable from it.
  getSessionConfig: (sessionId: string): Promise<{ model: string; effort: string } | null> =>
    invoke<{ model: string; effort: string } | null>("get_session_config", { sessionId }).then((r) => r ?? null),

  // --- File system ---
  checkPathsExist: async (paths: string[]): Promise<Record<string, boolean>> => {
    try { return (await invoke<Record<string, boolean>>("check_paths_exist", { paths })) || {}; }
    catch (e) { console.error("check_paths_exist failed", e); return {}; }
  },
  // Toasts here (not per-caller) since every caller (project-detail,
  // characters) would otherwise silently no-op - a click that opens nothing
  // with no console visible looks broken, not merely unlucky.
  openInExplorer: async (p: string): Promise<void> => {
    try { await invoke("open_in_explorer", { path: p }); }
    catch (e) {
      console.error("open_in_explorer failed", e);
      showToast("Couldn't open that folder.");
    }
  },
  openInVSCode: async (p: string): Promise<void> => {
    try { await invoke("open_in_vscode", { path: p }); }
    catch (e) {
      console.error("open_in_vscode failed", e);
      showToast("Couldn't open in VS Code.");
    }
  },

  // --- Sync (cut from MVP — stubs) ---
  syncRegister: async (): Promise<never> => { throw new Error("sync disabled in MVP"); },
  syncLink: async (): Promise<never> => { throw new Error("sync disabled in MVP"); },
  syncGenerateLinkCode: async (): Promise<never> => { throw new Error("sync disabled in MVP"); },
  syncListDevices: async (): Promise<unknown[]> => [],
  syncPull: async (): Promise<null> => null,
  syncPush: async (): Promise<null> => null,

  // --- Token stats ---
  /** `since` is a unix-SECONDS floor on `recordedAt`; omit for all history.
   *  Callers should pass the window they actually draw - the table holds one
   *  row per session ever run, so "all" grows without bound. */
  getTokenHistory: async (since?: number): Promise<TokenRecord[]> => {
    try { return (await invoke<TokenRecord[]>("get_token_history", { since })) || []; }
    catch (e) { console.error("get_token_history failed", e); return []; }
  },
  getActiveSessions: async (): Promise<TokenRecord[]> => {
    try { return (await invoke<TokenRecord[]>("get_active_sessions")) || []; }
    catch (e) { console.error("get_active_sessions failed", e); return []; }
  },
  // Throws on failure rather than swallowing to a zeroed result - a real
  // no-op run and a failed run both look like {processed: 0, skipped: 0},
  // so the caller (src/views/settings/subviews/data/data.ts::rebuildTokenHistory) needs the
  // rejection to tell them apart; it already has its own try/catch.
  backfillTranscripts: (): Promise<BackfillResult> => invoke<BackfillResult>("backfill_transcripts"),

  // --- Characters ---
  listCharacters: (): Promise<Character[]> => invoke("list_characters"),
  assignCharacter: (projectId: string, characterId: string | null): Promise<void> =>
    invoke("assign_character", { projectId, characterId }),
  playCharacterSlot: (characterId: string, slot: CharacterSlot): Promise<void> =>
    invoke("play_character_slot", { characterId, slot }),
  characterAssetUrl: (characterId: string, file: string): Promise<string | null> =>
    invoke("character_asset_url", { characterId, file }),
  previewCharacterFile: (characterId: string, file: string): Promise<void> =>
    invoke("preview_character_file", { characterId, file }),
  stopCharacterPreview: (): Promise<void> => invoke("stop_character_preview"),
  onCharacterPreviewEnded: (cb: () => void): Unlisten =>
    listenEvent("character-preview-ended", cb),
  getCharactersDir: (): Promise<string> => invoke("get_characters_dir"),
  invalidateCharactersCache: (): Promise<void> => invoke("invalidate_characters_cache"),

  // --- Session characters ---
  ensureSessionCharacter: (sessionId: string): Promise<string | null> =>
    invoke("ensure_session_character", { sessionId }),
  setSessionCharacter: (sessionId: string, characterId: string | null): Promise<void> =>
    invoke("set_session_character", { sessionId, characterId }),
  rerollSessionCharacter: (sessionId: string): Promise<string | null> =>
    invoke("reroll_session_character", { sessionId }),
  listSessionCharacters: (): Promise<Record<string, string>> =>
    invoke("list_session_characters"),

  // --- Whitelist ---
  getProjectWhitelist: (projectId: string): Promise<CharacterWhitelist> =>
    invoke("get_project_whitelist", { projectId }),
  setProjectWhitelist: (projectId: string, whitelist: CharacterWhitelist): Promise<void> =>
    invoke("set_project_whitelist", { projectId, whitelist }),
  getDefaultWhitelist: (): Promise<CharacterWhitelist> =>
    invoke("get_default_whitelist"),
  setDefaultWhitelist: (whitelist: CharacterWhitelist): Promise<void> =>
    invoke("set_default_whitelist", { whitelist }),
  resolveWhitelistCharacters: (projectId: string): Promise<Character[]> =>
    invoke("resolve_whitelist_characters", { projectId }),

  // --- Piper TTS ---
  piperStatus: (): Promise<PiperStatus> => invoke("piper_status"),
  piperInstallVoice: (id: string): Promise<unknown> =>
    invoke("piper_install_voice", { id }),
  speakPreview: ({ text, voiceName }: { text: string; voiceName: string | null }): Promise<unknown> =>
    invoke("piper_speak_preview", { text, voiceName }),
  playSoundPreview: (filename: string): Promise<unknown> =>
    invoke("play_sound_preview", { filename }),
  piperInstallBinary: async (): Promise<{ ok: boolean; reason: string }> =>
    ({ ok: false, reason: "disabled in MVP" }),
  onPiperProgress: (_cb: (p: unknown) => void): Unlisten => () => { /* no-op */ },

  // --- Storage (Settings > Data) ---
  getStorageInfo: async (): Promise<DatasetInfo[]> => {
    try { return (await invoke<DatasetInfo[]>("get_storage_info")) || []; }
    catch (e) { console.error("get_storage_info failed", e); return []; }
  },
  setRetentionPolicy: async (dataset: DatasetId, policy: RetentionPolicy): Promise<void> => {
    try { await invoke("set_retention_policy", { dataset, policy }); }
    catch (e) { console.error("set_retention_policy failed", e); throw e; }
  },
  clearDataset: async (dataset: DatasetId): Promise<void> => {
    try { await invoke("clear_dataset", { dataset }); }
    catch (e) { console.error("clear_dataset failed", e); throw e; }
    if (dataset === "UsageSnapshots") resetUsageHistoryCache();
  },

  // --- API keys (Settings > API keys, the ticket hover card's missing-token
  // action) - the value itself never comes back from either call. ---
  listApiKeys: async (): Promise<ApiKeyStatus[]> => {
    try { return (await invoke<ApiKeyStatus[]>("list_api_keys")) || []; }
    catch (e) { console.error("list_api_keys failed", e); return []; }
  },
  // Throws (not swallowed) so the modal can show the backend's error text.
  setApiKey: (name: string, value: string): Promise<ApiKeyStatus> =>
    invoke<ApiKeyStatus>("set_api_key", { name, value }),

  // --- Projects ---
  listProjects: (): Promise<ProjectConfig[]> => invoke("list_projects"),
  // Project-face fallback detection (ai_todo 99): a project's own icon file, or
  // its detected tech-stack key. Both fail soft (null) so the list never breaks.
  // `machineId` names a paired peer to ask instead of this daemon's own
  // filesystem (multi-machine federation) - omitted/null means local, unchanged.
  getProjectTech: (root: string, machineId?: string | null): Promise<string | null> =>
    invoke("get_project_tech", { root, machineId: machineId ?? null }),
  // `ifHash` (phone only) is the hash of the icon the caller already holds: an icon with that
  // hash comes back as `{ unchanged: true, hash }` instead of its body.
  getProjectIcon: (root: string, machineId?: string | null, ifHash?: string | null): Promise<ProjectIconAnswer | null> =>
    invoke("get_project_icon", { root, machineId: machineId ?? null, ...(ifHash ? { ifHash } : {}) }),
  getProject: (id: string): Promise<ProjectConfig | null> =>
    invoke("get_project", { id }),
  // Backend-normalized account binding for `cwd` (repo-root + worktree-aware,
  // see settings::identity::resolve_effective_preferred_account_id). No remote
  // mirror yet - callers must catch and fall back for the remote transport.
  resolveProjectAccount: (cwd: string): Promise<string | null> =>
    invoke("resolve_project_account", { cwd }),
  ensureProject: (cwd: string): Promise<ProjectConfig> =>
    invoke("ensure_project", { cwd }),
  updateProject: async (id: string, patch: Partial<ProjectConfig>): Promise<void> => {
    try { await invoke("update_project", { id, patch }); }
    catch (e) { console.error("update_project failed", e); throw e; }
  },
  deleteProject: async (id: string): Promise<void> => {
    try { await invoke("delete_project", { id }); }
    catch (e) { console.error("delete_project failed", e); throw e; }
  },

  // --- Repo groups (several repos worked on as one product). The daemon allows
  // the phone to read (`list_repo_groups`, not yet mapped in http-transport.ts);
  // the three writers are desktop-pipe-only, so callers on a remote transport
  // must not offer them. Writers throw the daemon's refusal text
  // ("repo_in_other_group: ...") so the form can show it. ---
  listRepoGroups: (): Promise<RepoGroup[]> => invoke("list_repo_groups"),
  createRepoGroup: (input: {
    name: string;
    repos: string[];
    homeRepoId?: string | null;
    defaults?: GroupDefaults;
  }): Promise<RepoGroup> =>
    invoke("create_repo_group", {
      name: input.name,
      repos: input.repos,
      homeRepoId: input.homeRepoId ?? null,
      ...(input.defaults ? { defaults: input.defaults } : {}),
    }),
  updateRepoGroup: (id: string, patch: RepoGroupPatch): Promise<RepoGroup> =>
    invoke("update_repo_group", { id, patch }),
  deleteRepoGroup: (id: string): Promise<boolean> => invoke("delete_repo_group", { id }),

  importLegacyObsidianConfig: (): Promise<unknown> =>
    invoke("import_legacy_obsidian_config"),
  confirmLegacyObsidianImport: (accept: boolean): Promise<unknown> =>
    invoke("confirm_legacy_obsidian_import", { accept }),

  // --- Gaming mode (desktop-pipe only; never reaches the remote/phone transport) ---
  getGamingMode: (): Promise<GamingModeView> => invoke("get_gaming_mode"),
  setGamingMode: (on: boolean): Promise<GamingModeView> => invoke("set_gaming_mode", { on }),
  onGamingModeChanged: (cb: (v: GamingModeView) => void): Unlisten =>
    listenEvent<GamingModeView>("gaming-mode-changed", cb),

  // --- Instances ---
  listInstances: async (): Promise<InstanceInfo[]> => {
    try { return (await invoke<InstanceInfo[]>("list_instances")) || []; }
    catch (e) { console.error("list_instances failed", e); return []; }
  },
  tokenStatsBySource: async (): Promise<TokenSourceBucket[]> => {
    try {
      const r = await invoke<{ buckets: TokenSourceBucket[] }>("token_stats_by_source");
      return r.buckets;
    } catch (e) { console.error("token_stats_by_source failed", e); return []; }
  },
  /** Forks a rate-limited session's transcript onto a different (non-exhausted)
   * account, sends its pending resume prompt immediately, ends the old session,
   * and drops its scheduled resume. Resolves with the NEW session id. */
  moveSessionToAccount: (sessionId: string, targetAccountId: string): Promise<string> =>
    invoke<string>("move_session_to_account", { sessionId, targetAccountId }),

  // --- Remote access (Settings > Remote access) ---
  setRemoteAccessEnabled: (enabled: boolean): Promise<void> =>
    invoke("set_remote_access_enabled", { enabled }),
  remoteAccessStatus: (): Promise<RemoteAccessStatus> =>
    invoke("remote_access_status"),
  remoteAccessQr: (): Promise<PairingQrResult> => invoke("remote_access_qr"),
  getRemoteAccessToken: (): Promise<string> => invoke("get_remote_access_token"),
  listRemoteDevices: (): Promise<RemoteDevice[]> => invoke("list_remote_devices"),
  revokeRemoteDevice: (id: string): Promise<boolean> =>
    invoke("revoke_remote_device", { id }),
  renameRemoteDevice: (id: string, name: string): Promise<boolean> =>
    invoke("rename_remote_device", { id, name }),

  // --- Project MCP servers (project settings): desktop pipe only ---
  mcpSignIn: (url: string): Promise<{ auth_url: string }> => invoke("mcp_sign_in", { url }),
  mcpSignedIn: (urls: string[]): Promise<Record<string, boolean>> => invoke("mcp_signed_in", { urls }),
  /** Deletes the stored sign-in of each url no project lists any more (call after saving the list). */
  mcpSignOut: (urls: string[]): Promise<{ signed_out: string[] }> => invoke("mcp_sign_out", { urls }),

  // --- Machines (multi-machine federation, Settings > Remote access) ---
  // The mutators are desktop-pipe only; HttpTransport (phone) rejects them
  // with RemoteUnavailableError. listMachines/listMachineProjects reach the
  // phone too, for its new-chat machine picker.
  listMachines: (): Promise<ListMachinesResult> => invoke("list_machines"),
  pairMachine: (url: string, myUrl: string | null): Promise<PeerMachineView> =>
    invoke("pair_machine", { url, myUrl }),
  unpairMachine: (machineId: string): Promise<{ removed: boolean }> =>
    invoke("unpair_machine", { machineId }),
  setMachineLabel: (label: string): Promise<SelfMachine> =>
    invoke("set_machine_label", { label }),
  setMachineCanDrive: (machineId: string, value: boolean): Promise<{ ok: boolean }> =>
    invoke("set_machine_can_drive", { machineId, value }),
  setMachineSyncSettings: (machineId: string, value: boolean): Promise<{ ok: boolean }> =>
    invoke("set_machine_sync_settings", { machineId, value }),
  /** A name for a paired peer on this machine only, overriding its own label. */
  renameMachine: (machineId: string, label: string): Promise<{ ok: boolean }> =>
    invoke("rename_machine", { machineId, label }),
  /** Sets a machine's name and/or icon; `null` machineId = this daemon. The
   *  owner of that machine applies it and pushes it to its peers. */
  setMachineProfile: (
    machineId: string | null,
    patch: { label?: string; icon?: string | null },
  ): Promise<{ ok: boolean }> =>
    invoke("set_machine_profile", {
      machineId,
      label: patch.label,
      // Tauri reads an omitted and a null Option the same, so "automatic" is a flag.
      ...(patch.icon === null ? { clearIcon: true } : { icon: patch.icon }),
    }),

  // --- Claude's own browser (Settings > Chat defaults). Desktop-pipe only. ---
  browserStatus: (): Promise<{ running: boolean; browsers?: BrowserRow[]; extensionDir?: string | null }> =>
    invoke("browser_status"),
  listMachineProjects: (machineId: string): Promise<MachineProjectList> =>
    invoke("list_machine_projects", { machineId }),
  // New-chat account step for a chat aimed at a paired machine: THAT machine's
  // accounts (ids are per machine) plus its binding for `cwd`.
  listMachineAccounts: (machineId: string, cwd: string): Promise<MachineAccountList> =>
    invoke("list_machine_accounts", { machineId, cwd }),
  // Saves a pick as the paired machine's own binding for `cwd`. Rejects when
  // that machine's owner limited this one to viewing.
  setMachineProjectAccount: (machineId: string, cwd: string, accountId: string): Promise<{ ok: boolean }> =>
    invoke("set_machine_project_account", { machineId, cwd, accountId }),

  // --- Hook registration ---
  // Rejects on failure: any fallback value would read as a real "registered /
  // declined" answer and flip the onboarding nag.
  getHookRegistrationState: (): Promise<HookRegistrationState> =>
    invoke<HookRegistrationState>("get_hook_registration_state"),
  registerHooksGlobally: async (): Promise<void> => {
    try { await invoke("register_hooks_globally"); }
    catch (e) { console.error("register_hooks_globally failed", e); throw e; }
  },
  skipHookRegistration: async (): Promise<void> => {
    try { await invoke("skip_hook_registration"); }
    catch (e) { console.error("skip_hook_registration failed", e); throw e; }
  },

  // --- Event subscriptions ---
  onUpdateStateChange: (cb: (s: UpdateState) => void): Unlisten =>
    listenEvent("update-state", cb),
  onHistoryUpdated: (cb: (h: UsageRecord[]) => void): Unlisten =>
    listenEvent("usage-updated", async () => {
      try { cb(await loadUsageHistory()); }
      catch (e) { console.error("onHistoryUpdated refetch failed", e); }
    }),
  onTokenHistoryUpdated: (cb: (th: TokenRecord[]) => void): Unlisten =>
    listenEvent<TokenRecord[]>("token-history-updated", (payload) => {
      try { cb(payload || []); }
      catch (err) { console.error("onTokenHistoryUpdated handler threw", err); }
    }),
  onInstancesChanged: (cb: (list: unknown) => void): Unlisten =>
    listenEvent("instances-changed", (payload) => {
      try { cb(payload || []); }
      catch (err) { console.error("onInstancesChanged handler threw", err); }
    }),

  // --- Skill usage ---
  getSkillUsageWeek: async (): Promise<import("../types/ipc.generated").SkillUsageWeek> => {
    try { return await invoke<import("../types/ipc.generated").SkillUsageWeek>("get_skill_usage_week"); }
    catch (e) { console.error("get_skill_usage_week failed", e); return { entries: [], total_sessions: 0 }; }
  },
  getSkillUsageDetail: async (
    skill: string,
  ): Promise<import("../types/ipc.generated").SkillDetail> => {
    try { return await invoke<import("../types/ipc.generated").SkillDetail>("get_skill_usage_detail", { skill }); }
    catch (e) {
      console.error("get_skill_usage_detail failed", e);
      return { skill, invocations: { total: 0, manual: 0, skill: 0, auto: 0 }, events: [] };
    }
  },
  /** Per-local-day run counts summed over the given skills, one read. Throws on
   * failure so the Home chart reads it as a failed load, not zero runs. */
  getSkillRunsPerDay: (skills: string[]): Promise<import("../types/ipc.generated").DayRuns[]> =>
    invoke("get_skill_runs_per_day", { skills }),
  // Throws on backend failure (no call site swallowed this yet) so a list view
  // can render a distinct error/retry state instead of a false empty list -
  // see src/views/skills/skills.ts.
  listInstalledSkills: (): Promise<import("../types/ipc.generated").InstalledSkill[]> =>
    invoke("list_installed_skills"),
  onSkillUsageChanged: (cb: () => void): Unlisten =>
    listenEvent("skill-usage-changed", () => cb()),
  onDaemonStatus: (cb: (status: { connected: boolean }) => void): Unlisten =>
    listenEvent<{ connected: boolean }>("daemon-status-changed", cb),

  // --- Accounts (multi-account milestone 01: add-account wizard) ---
  addAccountCreate: (label: string, slug: string | null): Promise<AddAccountSession> =>
    invoke("add_account_create", { label, slug }),
  /** Spawns the /login terminal for the wizard session; resolves with the
   * terminal window title. Browser-first flow: only called when the profile
   * dir has no credentials yet (or the user skipped the browser step). */
  addAccountStartCliLogin: (sessionId: string): Promise<string> =>
    invoke("add_account_start_cli_login", { sessionId }),
  addAccountCheckLogin: (sessionId: string): Promise<LoginCheckOutcome> =>
    invoke("add_account_check_login", { sessionId }),
  /** Browser-login step: captures the cookie AND derives the account identity
   * from it (GET /api/account). Resolves with that identity. */
  addAccountCaptureCookie: (sessionId: string): Promise<OauthAccountInfo> =>
    invoke("add_account_capture_cookie", { sessionId }),
  addAccountCancel: (sessionId: string): Promise<void> =>
    invoke("add_account_cancel", { sessionId }),
  addAccountFinalize: async (
    sessionId: string,
    label: string,
    colour: string,
    icon: string,
  ): Promise<Account> => {
    const account = await invoke<Account>("add_account_finalize", { sessionId, label, colour, icon });
    // Finalize can re-key legacy usage rows to the new account in place.
    resetUsageHistoryCache();
    return account;
  },
  listAccounts: async (): Promise<Account[]> => {
    try { return (await invoke<Account[]>("list_accounts")) || []; }
    catch (e) { console.error("list_accounts failed", e); return []; }
  },
  removeAccount: (accountId: string): Promise<void> =>
    invoke("remove_account", { accountId }),
  logoutAccount: (accountId: string): Promise<void> =>
    invoke("logout_account", { accountId }),
  setDefaultAccount: (accountId: string | null): Promise<void> =>
    invoke("set_default_account", { accountId }),
  /** Rename/recolour/re-icon an existing account. Omitted fields are left
   * untouched (all three are optional so the edit panel can send only what
   * changed). */
  updateAccount: (
    accountId: string,
    updates: { label?: string; colour?: string; icon?: string },
  ): Promise<Account> =>
    invoke("update_account", {
      accountId,
      label: updates.label ?? null,
      colour: updates.colour ?? null,
      icon: updates.icon ?? null,
    }),
  getTerminalIdentity: async (): Promise<OauthAccountInfo | null> => {
    try { return (await invoke<OauthAccountInfo | null>("get_terminal_identity")) ?? null; }
    catch (e) { console.error("get_terminal_identity failed", e); return null; }
  },

  // --- Accounts (multi-account milestone 07: settings identity surface) ---
  // Rejects on failure: null means "no identity resolved", which gates the
  // reauth CTA - a swallowed error would be indistinguishable from that (the
  // caller's existing Promise.all try/catch already shows the error card).
  getAccountIdentity: (accountId: string): Promise<AccountIdentity | null> =>
    invoke<AccountIdentity>("get_account_identity", { accountId }),
  reauthAccount: (accountId: string): Promise<void> =>
    invoke("reauth_account", { accountId }),
  recaptureAccountCookie: (accountId: string): Promise<void> =>
    invoke("recapture_account_cookie", { accountId }),

  // --- Accounts (API-credit kind: chats bill the Max plan's monthly API credit) ---
  /** Rejects with a user-readable message (bad key, duplicate label, ...). */
  addApiCreditAccount: (label: string, apiKey: string): Promise<Account> =>
    invoke("add_api_credit_account", { label, apiKey }),
  /** Swaps an API-credit account's stored key for one that Anthropic accepts;
   * rejects with a user-readable message and keeps the old key when it doesn't.
   * Desktop-pipe only, like the other account mutators: HttpTransport (phone)
   * rejects it with RemoteUnavailableError. */
  replaceApiCreditKey: (accountId: string, apiKey: string): Promise<void> =>
    invoke("replace_api_credit_key", { accountId, apiKey }),
  // --- Accounts (Endpoint kind: a third-party provider the claude CLI runs against) ---
  // Desktop-pipe only like the API-credit mutators: the key never crosses the
  // phone transport. Each rejects with a user-readable message.
  addEndpointAccount: (a: {
    label: string; preset: EndpointPreset; baseUrl: string; authStyle: EndpointAuth; models: string[]; apiKey: string;
  }): Promise<Account> => invoke("add_endpoint_account", a),
  /** A field left undefined stays as it is; the key is `replaceEndpointKey`'s. */
  updateEndpointAccount: (a: {
    accountId: string; label?: string; preset?: EndpointPreset; baseUrl?: string; authStyle?: EndpointAuth; models?: string[];
  }): Promise<Account> => invoke("update_endpoint_account", a),
  replaceEndpointKey: (accountId: string, apiKey: string): Promise<void> =>
    invoke("replace_endpoint_key", { accountId, apiKey }),
  /** Opens a browser login on platform.claude.com and resolves with the
   * balance read through the captured session; the figures' `error` says so
   * when the login did not take. */
  connectConsoleLogin: (accountId: string): Promise<ApiCreditStatus> =>
    invoke("connect_console_login", { accountId }),
  /** Last figures per API-credit account id; empty when none exist or the
   * daemon is unreachable, so the meter degrades to "no figures yet". */
  getApiCreditStatus: async (): Promise<Record<string, ApiCreditStatus>> => {
    try { return (await invoke<Record<string, ApiCreditStatus>>("get_api_credit_status")) || {}; }
    catch (e) { console.error("get_api_credit_status failed", e); return {}; }
  },
  refreshApiCreditStatus: (accountId: string): Promise<ApiCreditStatus> =>
    invoke("refresh_api_credit_status", { accountId }),
  /** The meter and the settings rows re-read a single account's figures from
   * this. Goes through the transport (not the Tauri-only listenEvent) because
   * the phone gets it over the global stream. */
  onApiCreditStatusChanged: (cb: (change: ApiCreditStatusChange) => void): Unlisten => {
    let stopped = false;
    let unlisten: Unlisten | null = null;
    getTransport()
      .listen<ApiCreditStatusChange>("api-credit-status-changed", cb)
      .then((u) => { if (stopped) u(); else unlisten = u; })
      .catch((e) => console.error("api-credit-status-changed listen failed", e));
    return () => { stopped = true; unlisten?.(); };
  },

  /** Provider figures (balance, key cap, plan window) and the token sums Conductor
   * counted, per Endpoint account; empty when the daemon is unreachable so a row
   * degrades to "Usage unknown". */
  getProviderUsage: async (): Promise<ProviderUsageView> => {
    try { return (await invoke<ProviderUsageView>("get_provider_usage")) || { usage: {}, tokens: {}, plan_usage: {} }; }
    catch (e) { console.error("get_provider_usage failed", e); return { usage: {}, tokens: {}, plan_usage: {} }; }
  },
  /** Turns an account's "Show plan usage" on or off (Kimi Code: its usage route is not in the
   * provider's published docs, so it is only asked once on). Desktop only. Rejects with the
   * daemon's reason when nothing changed. */
  setProviderUsageSwitch: (accountId: string, on: boolean): Promise<void> =>
    invoke("set_provider_usage_switch", { accountId, on }),
  /** One account's provider figures changed. Through the transport for the same
   * reason as `onApiCreditStatusChanged`. */
  onProviderUsageChanged: (cb: (change: ProviderUsageChange) => void): Unlisten => {
    let stopped = false;
    let unlisten: Unlisten | null = null;
    getTransport()
      .listen<ProviderUsageChange>("provider-usage-changed", cb)
      .then((u) => { if (stopped) u(); else unlisten = u; })
      .catch((e) => console.error("provider-usage-changed listen failed", e));
    return () => { stopped = true; unlisten?.(); };
  },

  /** System RAM crossed 90% (daemon `ram_guard`); `message` names the heaviest chat. */
  onRamWarning: (cb: (w: { used_pct: number; message: string }) => void): Unlisten => {
    let stopped = false;
    let unlisten: Unlisten | null = null;
    getTransport()
      .listen<{ used_pct: number; message: string }>("ram-warning", cb)
      .then((u) => { if (stopped) u(); else unlisten = u; })
      .catch((e) => console.error("ram-warning listen failed", e));
    return () => { stopped = true; unlisten?.(); };
  },

  // --- Accounts (multi-account milestone 08: legacy migration prompt) ---
  getAccountsSetupPromptState: async (): Promise<AccountsSetupPromptState> => {
    try { return await invoke<AccountsSetupPromptState>("get_accounts_setup_prompt_state"); }
    catch (e) { console.error("get_accounts_setup_prompt_state failed", e); return { shouldShow: false }; }
  },
  dismissAccountsSetupPrompt: (): Promise<void> =>
    invoke("dismiss_accounts_setup_prompt"),
};

export type Api = typeof api;

// Avoid `AliasMap` becoming a removed-import warning if a downstream view
// later imports it via re-export.
export type { AliasMap };
