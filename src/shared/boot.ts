/**
 * Boot-time wiring extracted from the legacy src/dashboard.js.
 *
 * Owns:
 *  - initial data fetch (usage history, token history with live merge, settings)
 *  - refreshDashboardView + dead-path check once all three land
 *  - live subscriptions (onHistoryUpdated, onTokenHistoryUpdated, onInstancesChanged)
 *  - hook-registration consent modal wiring
 *  - legacy obsidian_claude_remote import banner wiring
 *
 * All state goes through src/shared/state.ts. DOM-level static templates live
 * in src/index.html; this module only wires button handlers.
 */

import {
  getSettings,
  setSettings,
  setTokenHistory,
  setUsageHistory,
  getTokenHistory,
} from "./state";
import type { SettingsShape } from "./state";
import type { TokenRecord, AliasMap } from "./tokens";
import { doMerge } from "./merges";
import { showToast } from "./toast";
import { api } from "./api";
import { updateSettings } from "./settings-update";
import type { HookRegistrationState } from "./api";
import { curateLatestPerFamily, setApiModels } from "./effort-presets";
import { refreshDashboardView } from "../views/dashboard/dashboard";
import * as shortcuts from "./shortcuts";
import { triggerNewSessionGlobal, triggerNewSessionFavoriteGlobal } from "../views/sessions/sessions";
import { toggleCommandPalette } from "../views/command-palette";
import { showFavoritesStrip, hideFavoritesStrip } from "../views/sessions/favorites-strip";
import { showView } from "./navigation";
import { isRemote } from "./transport";
import { isChatsWindow, ownsAppToasts } from "./window-roles";
import { wireDaemonStatusToasts, wireRamWarningToasts } from "./daemon-status-toast";
import { wireWhenDoneCards } from "./when-done-cards";
import { wireInitialFetches } from "./initial-render-gate";
import { mountBootProgress } from "./boot-progress";
import { mountReconnectStrip } from "./reconnect-strip";
import { mountLinkJournal } from "./link-journal";
import { mountBuildCheck } from "./build-check";
import { applyAppearance, followAppearanceChanges } from "./theme-sync";
import { warmNewSessionCache } from "../views/sessions/new-session-cache";
import { loadTokenHistory, mergeLiveSessions } from "./token-history";
import { enableUsageHistoryPersistence } from "./usage-history";
import { indexedDbUsageHistoryStore } from "./usage-history-store";

// ── Live token history merge ───────────────────────────────────────────────
/** Only the Dashboard reads this, and the phone lands on Chats, so it is not
 *  fetched there at boot - `renderDashboard` loads it on mount instead. */
async function fetchTokenHistoryWithLive(): Promise<TokenRecord[]> {
  if (isRemote()) return [];
  return loadTokenHistory();
}

// ── Dead-path reconciliation ──────────────────────────────────────────────

async function runDeadPathCheck(): Promise<void> {
  const tokenHistory = getTokenHistory();
  if (!tokenHistory || !tokenHistory.length) return;
  const settings = getSettings();
  const aliases: AliasMap = (settings.projectAliases as AliasMap) || {};

  const cwds = [
    ...new Set(tokenHistory.map((r) => r.cwd).filter((c): c is string => !!c)),
  ].filter((c) => !aliases[c]?.mergedInto);
  if (!cwds.length) return;

  const allPathsToCheck = new Set<string>(cwds);
  for (const c of cwds) {
    const merged = aliases[c]?.mergedPaths || [];
    for (const m of merged) allPathsToCheck.add(m);
  }

  const existsMap = await api.checkPathsExist([...allPathsToCheck]);

  const isProjectAlive = (c: string): boolean => {
    if (existsMap[c]) return true;
    const merged = aliases[c]?.mergedPaths || [];
    return merged.some((m) => existsMap[m]);
  };

  const dead = cwds.filter((c) => !isProjectAlive(c));
  if (!dead.length) return;
  const live = cwds.filter(isProjectAlive);

  let anyMerged = false;
  for (const deadCwd of dead) {
    const deadName =
      deadCwd.split(/[/\\]/).filter(Boolean).pop()?.toLowerCase() || "";
    const matches = live.filter(
      (lc) =>
        (lc.split(/[/\\]/).filter(Boolean).pop()?.toLowerCase() || "") ===
        deadName,
    );
    if (matches.length === 1 && matches[0]) {
      doMerge(aliases, deadCwd, matches[0]);
      anyMerged = true;
    }
  }
  if (anyMerged) {
    // One save for the whole batch (was one fire-and-forget save per merged
    // pair, racing each other) built from a FRESH read so a concurrent
    // daemon-owned write (project auto-registration, etc.) isn't reverted by
    // this frontend-only aliases update.
    try {
      await updateSettings((fresh) => ({ ...fresh, projectAliases: aliases }));
    } catch (e) {
      console.error("[boot] failed to persist merged project aliases", e);
    }
    refreshDashboardView();
  }
}

// ── Hook-registration consent modal ────────────────────────────────────────
async function renderHookModalPreview(): Promise<void> {
  let port: number | string | null = "?";
  try {
    const state = await api.getHookRegistrationState();
    port = state?.port ?? "?";
  } catch (e) {
    console.error("get_hook_registration_state failed", e);
  }
  const preview = [
    `"hooks": {`,
    `  "SessionStart": [{`,
    `    "matcher": "aiusage-taskbar",`,
    `    "hooks": [{ "type": "command",`,
    `      "command": "curl -sS -X POST … :${port}/hooks/session-start" }]`,
    `  }],`,
    `  "SessionEnd": [{ ... similarly … }]`,
    `}`,
  ].join("\n");
  const el = document.getElementById("hookModalPreview");
  if (el) el.textContent = preview;
}

function hideHookModal(): void {
  const b = document.getElementById("hookModalBackdrop");
  const m = document.getElementById("hookModal");
  if (b) b.style.display = "none";
  if (m) m.style.display = "none";
}

function showHookModal(): void {
  const b = document.getElementById("hookModalBackdrop");
  const m = document.getElementById("hookModal");
  if (b) b.style.display = "block";
  if (m) m.style.display = "block";
  void renderHookModalPreview();
}

export async function maybeShowHookModal(): Promise<void> {
  // Hook registration installs a SessionStart hook on THIS machine so local
  // `claude` instances surface in the app. It is meaningless on the remote
  // phone browser (which has no local machine to instrument) and the RPC isn't
  // served there, so the desktop-only check below keeps the modal from popping
  // on the phone home screen. The phone mirrors the desktop's state instead.
  if (isRemote()) return;
  let state: HookRegistrationState;
  try {
    state = await api.getHookRegistrationState();
  } catch (e) {
    // A failed read must not decide the nag's visibility, so it stays hidden.
    console.error("get_hook_registration_state failed", e);
    return;
  }
  if (!state || state.registered || state.declined) return;
  showHookModal();
}

function wireHookModal(): void {
  const accept = document.getElementById("hookModalAccept");
  const skip = document.getElementById("hookModalSkip");
  const never = document.getElementById("hookModalNever");

  if (accept) {
    (accept as HTMLButtonElement).onclick = async () => {
      try {
        await api.registerHooksGlobally();
        hideHookModal();
        showToast("Hooks enabled. Running instances will now show up.");
      } catch (e) {
        showToast(`Hook install failed: ${String(e)}`);
      }
    };
  }
  if (skip) {
    (skip as HTMLButtonElement).onclick = () => {
      hideHookModal();
    };
  }
  if (never) {
    (never as HTMLButtonElement).onclick = async () => {
      await api.skipHookRegistration();
      hideHookModal();
    };
  }
}

// ── Legacy obsidian_claude_remote import banner ────────────────────────────
async function maybeOfferLegacyImport(): Promise<void> {
  let preview: unknown;
  try {
    preview = await api.importLegacyObsidianConfig();
  } catch {
    return;
  }
  if (!preview) return;
  try {
    await api.confirmLegacyObsidianImport(true);
    showToast("Imported Obsidian channel from old tray app. See Projects.");
  } catch (e) {
    console.error("confirm_legacy_obsidian_import failed", e);
  }
}

// ── Settings salvage/reset notice ──────────────────────────────────────────
/** One-shot: the Rust side `take()`s the notice, so this cannot double-toast. */
async function maybeShowSettingsLoadNotice(): Promise<void> {
  if (isRemote()) return;
  try {
    const notice = await api.getSettingsLoadNotice();
    if (notice) showToast(notice, { ttlMs: 10000 });
  } catch (e) {
    console.warn("[settings] load-notice check failed", e);
  }
}

function coerceSettings(s: SettingsShape): SettingsShape {
  const colorApplyTo = (s.colorApplyTo as Record<string, boolean | undefined> | undefined) || {};
  s.colorApplyTo = {
    icon: colorApplyTo.icon !== false,
    number: colorApplyTo.number !== false,
    dashboard: colorApplyTo.dashboard !== false,
    tooltip: colorApplyTo.tooltip !== false,
    overlay: colorApplyTo.overlay !== false,
  };
  return s;
}

/** Coerce, store, and paint one settings fetch: theme + animated background.
 *  Shared by initBoot()'s live-subscription path and any window that skips
 *  initBoot() but still needs a one-shot settings apply (e.g. detached
 *  single-session windows - see main.ts's detachedSessionId branch). */
export function applySettingsToDocument(s: SettingsShape): SettingsShape {
  const coerced = coerceSettings(s);
  setSettings(coerced);
  applyAppearance(coerced);
  return coerced;
}

/** Starts the usage-history load without holding the boot gate on it. Resolves
 *  null so the gate settles at once; a failed load is retried by the dashboard,
 *  which fetches whenever it finds no history in state. */
function publishUsageAfterBoot(): Promise<null> {
  void api.getUsageHistory()
    .then((h) => {
      setUsageHistory(h);
      refreshDashboardView();
    })
    .catch(() => {});
  return Promise.resolve(null);
}

// ── Public entrypoint ──────────────────────────────────────────────────────
export function initBoot(): void {
  // Phone-only cold-boot overlay. Torn down from onReady, which the gate fires
  // once all three fetches SETTLE, so a rejected fetch cannot strand it on
  // screen - the same guarantee that keeps the render gate itself from wedging.
  const bootProgress = mountBootProgress();
  // Phone-only: lives for the whole app lifetime, so the disposer is dropped.
  mountReconnectStrip();
  // Phone-only too; also for the app's lifetime.
  mountLinkJournal();
  // Phone-only (the stamp it reads exists only on a daemon-served page).
  mountBuildCheck();

  // Initial data fetches: render once all three settle (success OR failure, so
  // a failed fetch can't wedge the gate - see wireInitialFetches).
  // Phone: the usage history is not what the first screen is waiting for, so
  // the gate takes a null at once and the real rows publish when they land.
  // It keeps the last 15 days on the device and downloads only what is newer.
  const remote = isRemote();
  if (remote) enableUsageHistoryPersistence(indexedDbUsageHistoryStore());
  wireInitialFetches({
    fetchUsage: () => (remote ? publishUsageAfterBoot() : api.getUsageHistory()),
    fetchTokens: () => fetchTokenHistoryWithLive(),
    fetchSettings: () => api.getSettings(),
    onUsage: (h) => setUsageHistory(h),
    onTokens: (t) => setTokenHistory(t),
    onSettings: (s) => {
      if (s) applySettingsToDocument(s);
    },
    onReady: () => {
      bootProgress.done();
      refreshDashboardView();
      void runDeadPathCheck();
    },
  });

  // Live subscriptions.
  // Lives for the whole window lifetime, so the unlisten is dropped.
  followAppearanceChanges();
  api.onHistoryUpdated((h) => {
    setUsageHistory(h);
    refreshDashboardView();
  });
  api.onTokenHistoryUpdated(async (th) => {
    let active: TokenRecord[] = [];
    try {
      active = (await api.getActiveSessions()) ?? [];
    } catch {
      /* ignore */
    }
    const merged = mergeLiveSessions(th, active);
    setTokenHistory(merged);
    refreshDashboardView();
  });
  // daemon-status-changed is an app-wide event, so one window owns its toasts
  // (see ownsAppToasts) or a single reconnect would toast over and over.
  const ownsToasts = ownsAppToasts(isChatsWindow(), isRemote());
  wireDaemonStatusToasts(ownsToasts);
  wireRamWarningToasts(ownsToasts);
  void wireWhenDoneCards(ownsToasts);

  // Discover available models from the API and update the model picker base.
  // Silent on failure (offline, expired token, missing credentials).
  void api.fetchAvailableModels().then((models) => {
    if (models && models.length > 0) setApiModels(curateLatestPerFamily(models));
  }).catch(() => {});

  // Warm the new-session popup's data cache so the first "+ New session" tap
  // of the session is already instant (see new-session-cache.ts). The phone
  // warms with one bundled request, not the desktop's per-project fan-out.
  warmNewSessionCache();

  // Modal + banner wiring (idempotent; safe to call on boot).
  wireHookModal();
  void maybeOfferLegacyImport();
  void maybeShowHookModal();
  // One owning window only: the notice is take()n once, so a second window
  // could win the race and swallow the one toast.
  if (ownsToasts) void maybeShowSettingsLoadNotice();

  shortcuts.register("new-chat", triggerNewSessionGlobal);
  for (let slot = 1; slot <= 9; slot++) {
    shortcuts.register(`new-chat-favorite-${slot}`, () => triggerNewSessionFavoriteGlobal(slot));
  }
  // Global like the shortcuts above: the strip must show on every screen, not
  // only while the Chats view is mounted.
  shortcuts.onModifierHint((hint) => {
    if (hint.favorites) showFavoritesStrip(triggerNewSessionFavoriteGlobal);
    else hideFavoritesStrip();
  });
  shortcuts.register("go-home", () => showView("dashboard"));
  shortcuts.register("go-chats", () => showView("sessions"));
  shortcuts.register("command-palette", toggleCommandPalette);
}
