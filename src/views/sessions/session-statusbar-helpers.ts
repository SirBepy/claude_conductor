import { invoke } from "../../shared/ipc";
import { updateSettings } from "../../shared/settings-update";
import { isRemote } from "../../shared/transport";
import type { SessionMeta } from "../../shared/chat/chat-renderer";
import type { GitInfo, ContextStatus, ChatDrain } from "../../types/ipc.generated";
import type { GroupGitSpec } from "./group-git";
import { modelLabel } from "../../shared/model-name";
import {
  type ChipType, type StaticChipType, DEFAULT_ROWS, DEFAULT_MOBILE_ROWS, MAX_ROWS, MOBILE_MAX_ROWS,
  isKnownChip, isToolChip, STATIC_CHIPS, TOOL_CHIP_TOOLS,
} from "./statusline-catalog";
import { isMobileViewport } from "../../shared/mobile-viewport";

// ── Rows model (the builder) ────────────────────────────────────────────────
// statuslineRows supersedes the flat statuslineFields. statuslineHideZero is a
// single global toggle for count/tool chips. Legacy settings are migrated once.

/** Desktop and phone keep independent layouts (Joe, 2026-08-19: the phone
 *  inheriting the desktop set is what made it wrap and clip). `mobile` falls
 *  back to its own default, never to the desktop rows. */
export type StatuslineProfile = "desktop" | "mobile";

const PROFILE_KEY: Record<StatuslineProfile, string> = {
  desktop: "statuslineRows",
  mobile: "statuslineRowsMobile",
};

export function profileMaxRows(p: StatuslineProfile): number {
  return p === "mobile" ? MOBILE_MAX_ROWS : MAX_ROWS;
}

export function profileDefaultRows(p: StatuslineProfile): ChipType[][] {
  return (p === "mobile" ? DEFAULT_MOBILE_ROWS : DEFAULT_ROWS).map((r) => [...r]);
}

/** Which profile the CURRENT viewport renders. The builder overrides this to
 *  edit whichever profile the dev has selected. */
export function activeProfile(): StatuslineProfile {
  return isMobileViewport() ? "mobile" : "desktop";
}

// Legacy statuslineFields used "context"; the catalog splits it into
// context_pct / context_tokens. Everything else is a 1:1 id.
const LEGACY_FIELD_REMAP: Record<string, ChipType> = { context: "context_pct" };

/** Build a rows layout from the pre-builder flat settings. Row 1 = enabled
 *  fields (canonical order), row 2 = tool chips not hidden. Exported for tests. */
export function migrateLegacyFields(fields: string[], hiddenTools: string[]): ChipType[][] {
  const ORDER = ["model", "effort", "branch", "repo", "folder", "context", "thinking", "duration", "messages", "turns"];
  const row1 = ORDER
    .filter((f) => fields.includes(f))
    .map((f) => LEGACY_FIELD_REMAP[f] ?? (f as ChipType))
    .filter((c) => isKnownChip(c));
  const row2: ChipType[] = TOOL_CHIP_TOOLS
    .filter((t) => !hiddenTools.includes(t))
    .map((t) => `tool:${t}` as ChipType);
  const rows: ChipType[][] = [];
  if (row1.length) rows.push(row1);
  if (row2.length) rows.push(row2);
  return rows.length ? rows : DEFAULT_ROWS.map((r) => [...r]);
}

function sanitizeRows(raw: unknown, maxRows: number): ChipType[][] | null {
  if (!Array.isArray(raw)) return null;
  const rows = raw
    .filter((r): r is unknown[] => Array.isArray(r))
    .map((r) => r.filter((c): c is string => typeof c === "string" && isKnownChip(c)) as ChipType[])
    .slice(0, maxRows);
  const trimmed = rows.filter((r) => r.length > 0);
  return trimmed.length ? trimmed : null;
}

/** `[]` or `[[]]`: an array whose rows hold no entries whatsoever. */
function isSavedEmptyLayout(raw: unknown): boolean {
  return Array.isArray(raw) && raw.every((r) => Array.isArray(r) && r.length === 0);
}

/** Set once the saved rows have been replaced by the merged-chip layout. */
const V2_FLAG = "statuslineRowsV2Applied";

/**
 * Replaces both profiles' saved rows with the current defaults, once per
 * install: the merged `git` and `overflow` chips subsume six chips a saved
 * layout still lists individually. Lives here rather than in loadStatuslineRows
 * so that a load stays a pure read.
 */
export async function migrateStatuslineToV2(): Promise<void> {
  // The daemon deliberately refuses save_settings from the phone (remote_transport_table.rs:152-153),
  // so this write would reject and retry on every load, forever - never even get_settings first.
  if (isRemote()) return;
  try {
    const s = await invoke<Record<string, unknown>>("get_settings");
    if (s[V2_FLAG] === true) return;
    await updateSettings((fresh) => {
      // Re-check: `updateSettings` re-reads on a stale retry, and a
      // concurrent call could have already applied this one-time migration.
      if (fresh[V2_FLAG] === true) return fresh;
      return {
        ...fresh,
        statuslineRows: profileDefaultRows("desktop"),
        statuslineRowsMobile: profileDefaultRows("mobile"),
        [V2_FLAG]: true,
      };
    });
  } catch (e) {
    console.error("[statusbar] statusline v2 migration failed", e);
  }
}

export async function loadStatuslineRows(profile: StatuslineProfile = activeProfile()): Promise<ChipType[][]> {
  try {
    const s = await invoke<Record<string, unknown>>("get_settings");
    const fromRows = sanitizeRows(s[PROFILE_KEY[profile]], profileMaxRows(profile));
    if (fromRows) return fromRows;
    // A saved layout with no chip at all is Clear all, a deliberate choice the
    // live bar already showed. Only a missing key (never saved) or one holding
    // nothing but unknown chips falls through to the legacy fields / defaults.
    if (isSavedEmptyLayout(s[PROFILE_KEY[profile]])) return [[]];
    // One-time migration from the pre-builder settings. Desktop only: the
    // mobile profile postdates it, so there is nothing legacy to carry over.
    const legacyFields = profile === "desktop" && Array.isArray(s["statuslineFields"])
      ? (s["statuslineFields"] as string[])
      : null;
    if (legacyFields) {
      const hidden = Array.isArray(s["tallyHiddenTools"]) ? (s["tallyHiddenTools"] as string[]) : [];
      const migrated = migrateLegacyFields(legacyFields, hidden);
      await updateSettings((fresh) => ({ ...fresh, statuslineRows: migrated }));
      return migrated;
    }
  } catch { /* ignore */ }
  return profileDefaultRows(profile);
}

export async function saveStatuslineRows(
  rows: ChipType[][],
  profile: StatuslineProfile = activeProfile(),
): Promise<void> {
  try {
    const max = profileMaxRows(profile);
    const clean = (sanitizeRows(rows, max) ?? []).slice(0, max);
    await updateSettings((s) => ({ ...s, [PROFILE_KEY[profile]]: clean }));
  } catch (e) {
    console.error("[statusbar] save rows failed", e);
  }
}

export async function loadStatuslineHideZero(): Promise<boolean> {
  try {
    const s = await invoke<Record<string, unknown>>("get_settings");
    if (typeof s["statuslineHideZero"] === "boolean") return s["statuslineHideZero"] as boolean;
  } catch { /* ignore */ }
  return true; // default on
}

export async function saveStatuslineHideZero(hide: boolean): Promise<void> {
  try {
    await updateSettings((s) => ({ ...s, statuslineHideZero: hide }));
  } catch (e) {
    console.error("[statusbar] save hideZero failed", e);
  }
}

export const shortModelName = modelLabel;

export function formatDuration(startedAt: string): string {
  const ms = Math.max(0, Date.now() - new Date(startedAt).getTime());
  const totalSecs = Math.floor(ms / 1000);
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = totalSecs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function clockText(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Tick the duration/clock chip text in place, once a second - cheaper than a
 *  full render() for a value that changes every tick. */
export function tickTimer(container: HTMLElement, startedAt: string | null): void {
  if (startedAt) {
    const el = container.querySelector<HTMLElement>(".sb-duration .sb-duration-text");
    if (el) el.textContent = formatDuration(startedAt);
  }
  const clock = container.querySelector<HTMLElement>(".sb-clock .sb-clock-text");
  if (clock) clock.textContent = clockText();
}

const fadeObservers = new WeakMap<HTMLElement, ResizeObserver>();

/** Toggle scroll-edge fade classes per row (rows rebuild on every render(),
 *  so listeners are re-wired each time). sb-row-scroll gates the CSS fade on
 *  actual overflow; at-start/at-end suppress it at the ends of the scroll.
 *  A chip can change width with no render() and no scroll event (a web font
 *  swapping in after first paint, the duration/clock tick rewriting text in
 *  place), which moves the scroll end under a row parked there, so each row
 *  and chip is also size-observed. */
export function updateRowFades(container: HTMLElement): void {
  stopRowFades(container);
  const syncs = new Map<Element, () => void>();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
    new Set(entries.map((e) => e.target.closest(".sb-row"))).forEach((row) => { if (row) syncs.get(row)?.(); });
  });
  container.querySelectorAll<HTMLElement>(".sb-row").forEach((row) => {
    const sync = () => {
      row.classList.toggle("sb-row-scroll", row.scrollWidth > row.clientWidth + 1);
      row.classList.toggle("sb-row-at-start", row.scrollLeft <= 1);
      row.classList.toggle("sb-row-at-end", row.scrollLeft >= row.scrollWidth - row.clientWidth - 1);
    };
    syncs.set(row, sync);
    sync();
    row.addEventListener("scroll", sync, { passive: true });
    observer?.observe(row);
    for (const chip of Array.from(row.children)) observer?.observe(chip, { box: "border-box" });
  });
  if (observer) fadeObservers.set(container, observer);
}

export function stopRowFades(container: HTMLElement): void {
  fadeObservers.get(container)?.disconnect();
  fadeObservers.delete(container);
}

// ── Chip-row gates ──────────────────────────────────────────────────────────
// Whether a rows layout carries a given chip decides whether SessionStatusbar
// bothers fetching/polling the data behind it at all.

export function hasChip(rows: ChipType[][], type: ChipType | string): boolean {
  return rows.some((r) => r.includes(type as ChipType));
}

/** Forces the account chip to the front of the first row whenever 2+ accounts
 *  are cached, regardless of the user's saved layout - a past statuslineRows
 *  v2 migration silently dropped "account" from everyone's saved rows, and
 *  this doesn't rely on it being re-added to show back up. Leaves rows
 *  untouched if the chip is already placed somewhere, or there's only one
 *  account (the chip itself still renders "" in that case, same as before). */
export function withForcedAccountChip(rows: ChipType[][], accountCount: number): ChipType[][] {
  if (accountCount < 2 || hasChip(rows, "account")) return rows;
  const [first, ...rest] = rows;
  return [["account", ...(first ?? [])], ...rest];
}

/** Desktop's model and effort chip stands next to the account chip (else at the
 *  front of the first row) unless the saved layout already places a chip that
 *  says either, or was emptied on purpose (the account chip forced onto an empty
 *  bar does not count as a layout). The phone prints both in its header and its
 *  bottom sheet. */
export function withForcedModelEffortChip(rows: ChipType[][], profile: StatuslineProfile): ChipType[][] {
  if (profile !== "desktop" || ["model_effort", "model", "effort"].some((t) => hasChip(rows, t))) return rows;
  if (!rows.some((r) => r.some((t) => t !== "account"))) return rows;
  const at = Math.max(0, rows.findIndex((r) => r.includes("account")));
  const row = rows[at]!;
  const after = row.indexOf("account") + 1;
  const next: ChipType[] = [...row.slice(0, after), "model_effort", ...row.slice(after)];
  return rows.map((r, i) => (i === at ? next : r));
}

export function wantsCounts(rows: ChipType[][]): boolean {
  return hasChip(rows, "messages") || hasChip(rows, "turns") || hasChip(rows, "overflow");
}
export function wantsContext(rows: ChipType[][]): boolean {
  return hasChip(rows, "context_pct") || hasChip(rows, "context_tokens");
}
export function wantsTimer(rows: ChipType[][]): boolean {
  return hasChip(rows, "duration") || hasChip(rows, "clock");
}
export function wantsDrain(rows: ChipType[][]): boolean {
  return hasChip(rows, "drain") || hasChip(rows, "overflow");
}
/** True when any git-section chip is present, so it's worth resolving the
 *  live git cwd and fetching git info. */
export function wantsGit(rows: ChipType[][]): boolean {
  return rows.some((r) =>
    r.some((c) => !isToolChip(c) && STATIC_CHIPS[c as StaticChipType]?.section === "git"),
  );
}

// Switching between chats re-creates the statusbar each time. These caches
// avoid the visible "empty bar → chips pop in" flash by keeping the last
// known values around for re-use on the next mount, while still firing a
// background refresh (stale-while-revalidate for git).
export const gitInfoCache = new Map<string, GitInfo>();
const gitInflight = new Map<string, Promise<GitInfo>>();
export const metaCache = new Map<string, SessionMeta>();

/** messages (= user prompts sent) and agent turns, parsed from the session
 *  transcript by the `instance_token_stats` IPC - the SAME source Project
 *  Detail > Chats uses, so the numbers always match. */
export interface SessionCounts { prompts: number; turns: number; }
export const countsCache = new Map<string, SessionCounts>();

/** Last known daemon-computed context occupancy per session, fetched via the
 *  `context_status` IPC (the source of truth for the context chip). Cached so a
 *  re-mounted statusbar shows the last value instead of flashing the frontend
 *  fallback while the async refetch is in flight. */
export const ctxStatusCache = new Map<string, ContextStatus>();

/** The percent of the window a chat's context fills, or null when there is no
 *  status or its window is not known (an endpoint with no stated window). The one
 *  read every surface takes the number through, so none draws a percent of a
 *  window nobody stated. */
export function ctxPctOf(c: ContextStatus | null | undefined): number | null {
  return c && windowKnown(c) ? c.pct_used : null;
}

/** `=== false`, not falsy: a status from a source that predates the field (a paired
 *  machine on an older build, a stored fixture) has no `window_known` and its window is real. */
export function windowKnown(c: ContextStatus): boolean {
  return c.window_known !== false;
}

/** Last known per-chat token-drain breakdown (this chat's share of a 5h session
 *  + weekly, plus the per-message rundown), fetched via the `chat_drain` IPC.
 *  Cached so a re-mounted statusbar shows the last value instead of flashing the
 *  placeholder while the async refetch is in flight. */
export const drainCache = new Map<string, ChatDrain>();

/** `sessionId` is sent alongside `cwd` so a chat mirrored from a paired peer
 *  machine resolves against the OWNING peer's disk (G10 in
 *  docs/multi-machine.md) instead of this one's; absent/null for a chat
 *  hosted on this machine, the exact same call as before this param existed. */
export function fetchGitInfo(cwd: string, sessionId?: string | null): Promise<GitInfo> {
  let p = gitInflight.get(cwd);
  if (!p) {
    p = invoke<GitInfo>("get_git_info", { cwd, sessionId })
      .then((info) => { gitInfoCache.set(cwd, info); gitInflight.delete(cwd); return info; })
      .catch((e) => { gitInflight.delete(cwd); throw e; });
    gitInflight.set(cwd, p);
  }
  return p;
}

export interface StatusbarOptions {
  cwd?: string | null;
  effort?: string;
  sessionId?: string | null;
  readOnly?: boolean;
  sessionModel?: string | null;
  /** Global hide-at-zero for count/tool chips (statuslineHideZero). Default true. */
  hideZero?: boolean;
  /** Called instead of set_session_effort IPC when effort changes (e.g. pending sessions). */
  onEffortChange?: (effort: string) => void;
  /** When set, the model chip is editable (draft/pending sessions, before a real
   *  agent process is spawned) instead of showing the "locked" popover. */
  onModelChange?: (model: string) => void;
  /** Account this session is running under, for the `account` chip. */
  accountId?: string | null;
  /** Called when the `account` chip is clicked, to open the change-account picker. */
  onAccountClick?: () => void;
  /** Fired per render with the live model + effort. The statusbar owns both (the
   *  popovers commit into it), so pushing keeps the header from going stale.
   *  `effortEditable` is false for a read-only (external) session, so the header
   *  can print effort without offering to change it. */
  onConfig?: (model: string | null, effort: string, effortEditable: boolean) => void;
  /** True when this chat is hosted on a paired peer machine (multi-machine
   *  federation): git/dirty/folder-explorer all read THIS machine's disk at
   *  `cwd`, the wrong disk for a mirrored chat (G10, docs/multi-machine.md). */
  mirrored?: boolean;
  /** The paired machine hosting a mirrored chat (`Instance.machine.id`); its
   *  account list is what the account chip resolves `accountId` against. */
  machineId?: string | null;
  /** Offer in-place layout editing (right-click / chat menu). Off for the
   *  history viewer, whose fixed rows are not the user's layout. */
  layoutEditable?: boolean;
  /** Set for a repo group's main chat (`groupGitSpecFor`): the `git` chip sums the group's repos. */
  groupGit?: GroupGitSpec | null;
}
