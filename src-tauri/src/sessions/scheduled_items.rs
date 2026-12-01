//! Durable store for scheduled messages / scheduled new-chats.
//!
//! Scheduling fires a stored prompt into an existing chat (`ScheduledKind::
//! Message`) or spawns a brand-new chat (`ScheduledKind::NewChat`) at a future
//! time, once or on a recurrence. The daemon's `daemon::schedule` tick loop
//! owns firing; this module is only the persisted record + the pure
//! recurrence math.
//!
//! File: `<app-data>/scheduled-items.json` -> `{ "<id>": ScheduledItem }`.
//! Sole writer is the daemon (the schedule tick loop + the `schedule_*` RPC
//! methods in `daemon::methods::schedule`); the main app only reads
//! (`schedule_list` IPC command mirrors `get_session_config` / `list_auto_
//! accept` in `ipc/misc.rs`, both of which read this same kind of daemon-
//! owned file directly). Writes are atomic (tmp + rename) so a concurrent
//! reader never sees a torn file.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// What a scheduled item does when it fires.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub enum ScheduledKind {
    /// Send `prompt` into an existing chat. `cwd` is carried alongside
    /// `session_id` because the daemon-internal resume-respawn path (mirrors
    /// the app-side -32004 retry in `ipc/chat/run.rs`) needs a cwd to spawn.
    Message { session_id: String, cwd: String },
    /// Spawn a brand-new chat and send `prompt` as its first turn.
    NewChat {
        cwd: String,
        model: String,
        effort: String,
        account_id: Option<String>,
        /// The originating draft's `placeholderId` (frontend sidebar state), so
        /// the sidebar can hide that draft row until this item fires (ai_todo
        /// 322 item 6). `#[serde(default)]` keeps NewChat items written before
        /// this field existed deserializable (they load as `None`).
        #[serde(default)]
        placeholder_id: Option<String>,
        /// The character picked in the new-chat modal at scheduling time, so
        /// `fire_new_chat` can assign it to the spawned session the same way
        /// `move_session_to_account` carries a fork's character (`daemon::
        /// methods::lifecycle::register_account_move`). `#[serde(default)]`
        /// keeps pre-existing items deserializable (they load as `None`).
        #[serde(default)]
        character_id: Option<String>,
        /// The auto-accept checkbox state from the new-chat modal at
        /// scheduling time. `#[serde(default)]` keeps pre-existing items
        /// deserializable (they load as `false`, matching the old behavior of
        /// never carrying it).
        #[serde(default)]
        auto_accept: bool,
        /// The draft's "Use subchats" switch at scheduling time, so the fired
        /// chat starts as a main chat like one sent now. `#[serde(default)]`
        /// keeps pre-existing items deserializable (they load as `false`).
        #[serde(default)]
        subchats_on: bool,
    },
    /// Send `prompt` into the Jarvis singleton (todo 272 memory-hygiene
    /// chunk). Deliberately carries NO session id, unlike `Message`: Jarvis's
    /// session id can change across a respawn
    /// (`daemon::methods::jarvis::ensure_jarvis_session`), so a value baked in
    /// at creation would silently orphan a recurring item the first time
    /// Jarvis respawns. The fire path (`daemon::schedule::
    /// fire_jarvis_hygiene`) resolves `Settings.jarvis_session_id` fresh every
    /// time this item fires instead, and delivers through the jarvis wake
    /// queue (`daemon::jarvis_wake`) rather than writing into stdin directly.
    JarvisHygiene,
    /// Send `prompt` into whichever chat is the project's main chat when it
    /// fires (`ProjectConfig.main_chat_id` for `cwd`), resolved at fire time like
    /// `JarvisHygiene` resolves Jarvis, so a repeating routine survives the main
    /// chat being closed and replaced. With no main chat at that moment it
    /// starts one (subchats on) from the picks below, which then holds the
    /// pointer for the next firing.
    MainChat {
        cwd: String,
        model: String,
        effort: String,
        account_id: Option<String>,
        #[serde(default)]
        auto_accept: bool,
    },
}

/// A recurrence rule: a local time-of-day plus a repeat pattern.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct Recurrence {
    /// Local "HH:MM" time of day the item recurs at.
    pub time: String,
    pub rule: RecurrenceRule,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub enum RecurrenceRule {
    Daily,
    /// `weekdays`: 0=Mon..6=Sun (matches `chrono::Weekday::num_days_from_monday`).
    Weekly { weekdays: Vec<u8> },
    EveryNDays { n: u32 },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub enum ScheduledStatus {
    Pending,
    /// Claimed by a fire path (tick loop or `schedule_fire_now`) and persisted
    /// BEFORE the send is attempted - see `claim_for_fire`/`finish_fire`. A
    /// item stuck here across a daemon restart is swept to `Failed` at boot
    /// (`sweep_firing_to_failed`), since whether the send actually went out
    /// is unknown.
    Firing,
    Sent,
    Failed { reason: String },
    Missed,
    /// A one-shot whose pre-fire guard said "skip" (`ScheduledItem::guard`).
    /// Terminal like `Missed`, but its own state so a deliberate skip never
    /// reads as a run that got lost. The reason lives in `last_skip`.
    Skipped,
}

/// The most recent firing a guard turned away. A recurring item goes back to
/// `Pending` after a skip, so without this record the panel would have nothing
/// to show for it; it stays until the item skips again.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct SkippedFire {
    /// UTC RFC3339, when the guard ran.
    pub at: String,
    /// First line of the guard's stdout, or a fixed fallback when it printed nothing.
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../src/types/ipc.generated.ts")]
pub struct ScheduledItem {
    pub id: String,
    pub kind: ScheduledKind,
    pub prompt: String,
    /// UTC RFC3339, the next (or, for a fired one-shot, the only) fire time.
    pub fire_at: String,
    pub recurrence: Option<Recurrence>,
    pub status: ScheduledStatus,
    pub created_at: String,
    pub last_fired_at: Option<String>,
    pub last_result: Option<String>,
    /// The session id spawned/targeted by the most recent fire, so the
    /// frontend can offer an "open that chat" click-through. `None` until
    /// the item has fired at least once (or the fire failed before a session
    /// id was known).
    pub last_session_id: Option<String>,
    /// Optional shell command run just before each firing creates its chat
    /// (`daemon::schedule_guard`): exit 0 skips that firing, anything else
    /// fires. Arbitrary code, so only a local desktop caller or an approved
    /// `schedule` MCP add may set it. `#[serde(default)]` keeps items written
    /// before this field existed deserializable.
    #[serde(default)]
    pub guard: Option<String>,
    #[serde(default)]
    pub last_skip: Option<SkippedFire>,
    /// `Some(true)` holds each due firing while a meeting is active
    /// (`daemon::meeting_monitor::holds_for_meeting`). An `Option` rather than a
    /// `bool` only because ts-rs can mark just an `Option` as an optional TS
    /// property, and this one must stay optional so items written before the
    /// field existed, and frontend code that builds an item, need no change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after_meeting: Option<bool>,
    /// `Some(true)` while Joe has switched a repeating item off: it keeps its
    /// recurrence and guard but the tick never fires it. Optional for the same
    /// ts-rs reason as `after_meeting`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paused: Option<bool>,
    /// UTC RFC3339: a pause that switches itself back on at this moment. Absent
    /// on a pause that waits for Joe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paused_until: Option<String>,
}

/// The one rule for what counts as a guard command: trimmed and non-empty, so a
/// blank string means "no guard". Every writer and reader of `guard` goes through
/// it, otherwise a stored `Some("")` would read as guarded in one place and
/// unguarded in another.
pub fn normalize_guard(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|g| !g.is_empty())
}

impl ScheduledItem {
    /// The guard command to run, or `None` when the item has no real guard.
    pub fn guard_command(&self) -> Option<&str> {
        normalize_guard(self.guard.as_deref())
    }

    /// Builds a fresh Pending item: generates the id (uuid, matching the
    /// codebase's session-id convention in `daemon::lifecycle::spawn_session`)
    /// and `created_at`, leaving `last_fired_at`/`last_result` unset.
    pub fn new(kind: ScheduledKind, prompt: String, fire_at: String, recurrence: Option<Recurrence>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            prompt,
            fire_at,
            recurrence,
            status: ScheduledStatus::Pending,
            created_at: chrono::Utc::now().to_rfc3339(),
            last_fired_at: None,
            last_result: None,
            last_session_id: None,
            guard: None,
            last_skip: None,
            after_meeting: None,
            paused: None,
            paused_until: None,
        }
    }

    /// Whether a due firing waits for the current meeting to end.
    pub fn waits_for_meeting(&self) -> bool {
        self.after_meeting == Some(true)
    }

    pub fn is_paused(&self) -> bool {
        self.paused == Some(true)
    }

    /// Switches a repeating item off (optionally until `until`) or back on.
    /// Coming back on moves a `fire_at` that passed while it was off to the next
    /// occurrence after `now`, so a resume never fires a stale day at once or
    /// lets the grace window mark it Missed. A one-shot is refused: it has no
    /// later occurrence to hold, so pausing it is the same as deleting it.
    pub fn set_paused(&mut self, paused: bool, until: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Result<(), String> {
        let Some(rec) = self.recurrence.clone() else {
            return Err("only a repeating item can be switched off; delete a one-shot instead".to_string());
        };
        if paused {
            // The fire's outcome rewrites the whole item when it settles, which
            // would drop a pause set mid-fire; switch it off once it has settled.
            if self.status == ScheduledStatus::Firing {
                return Err("this item is firing right now; switch it off once it has finished".to_string());
            }
            self.paused = Some(true);
            self.paused_until = until.map(|t| t.to_rfc3339());
            return Ok(());
        }
        self.paused = None;
        self.paused_until = None;
        let stale = DateTime::parse_from_rfc3339(&self.fire_at).map_or(true, |at| at <= now);
        if stale {
            self.fire_at = next_occurrence(now, &rec).to_rfc3339();
        }
        Ok(())
    }

    /// Whether a timed pause has run out at `now` (an untimed one never does).
    pub fn pause_expired(&self, now: DateTime<Utc>) -> bool {
        self.is_paused()
            && self
                .paused_until
                .as_deref()
                .and_then(|u| DateTime::parse_from_rfc3339(u).ok())
                .is_some_and(|u| u <= now)
    }
}

/// Serialize read-modify-write within a process. Cross-process integrity comes
/// from the atomic rename, not this lock.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

fn config_path() -> Option<PathBuf> {
    config_path_for(&crate::daemon::instance::instance_suffix())
}

/// Instance-scoped store path, like `paths::interactive_sessions_file()` and
/// the daemon lockfile/pipe/hook-port. Empty `suffix` is the production
/// instance (`scheduled-items.json`, unchanged).
///
/// `WRITE_LOCK` only serializes writers *within* one process, and every write
/// is a whole-map read-modify-write, so two daemons sharing this file
/// silently clobber each other's items. Production has exactly one daemon
/// (the lockfile singleton) and the app only reads, so scoping costs nothing
/// there - but an unscoped file let a test daemon and the user's real daemon
/// race, up to and including the real daemon claiming a test item and firing
/// its prompt into a live chat.
pub fn config_path_for(suffix: &str) -> Option<PathBuf> {
    crate::settings::paths::data_dir()
        .ok()
        .map(|d| d.join(format!("scheduled-items{suffix}.json")))
}

fn load_map(path: &Path) -> HashMap<String, ScheduledItem> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_atomic(path: &Path, map: &HashMap<String, ScheduledItem>) {
    let json = match serde_json::to_string_pretty(map) {
        Ok(s) => s,
        Err(e) => {
            log::warn!("scheduled-items: serialize failed: {e}");
            return;
        }
    };
    if let Err(e) = crate::util::write_json_atomic(path, &json) {
        log::warn!("scheduled-items: write failed: {e}");
    }
}

/// All scheduled items, in no particular order (the frontend sorts for display).
pub fn list() -> Vec<ScheduledItem> {
    let Some(path) = config_path() else { return Vec::new() };
    list_at(&path)
}

fn list_at(path: &Path) -> Vec<ScheduledItem> {
    load_map(path).into_values().collect()
}

/// The pending scheduled resume queued for `session_id`, if any: a `Pending`
/// `Message` item whose `session_id` matches. Shared query behind both
/// `daemon::lifecycle::handle_rate_limit_rejection`'s defensive dedupe (delete
/// any stray pending resume before queuing a fresh one - callers loop this
/// until it returns `None` to reproduce "delete every match", since normally
/// at most one exists) and `move_session_to_account`'s "reclaim the one
/// pending resume for this session" lookup.
pub fn find_pending_message_for_session(session_id: &str) -> Option<ScheduledItem> {
    list().into_iter().find(|item| {
        matches!(item.status, ScheduledStatus::Pending)
            && matches!(
                &item.kind,
                ScheduledKind::Message { session_id: sid, .. } if sid == session_id
            )
    })
}

pub fn get(id: &str) -> Option<ScheduledItem> {
    let path = config_path()?;
    get_at(&path, id)
}

pub fn get_at(path: &Path, id: &str) -> Option<ScheduledItem> {
    load_map(path).get(id).cloned()
}

/// Insert or overwrite an item by id. Used for both create and update -
/// the caller (RPC handler / scheduler tick) always has the full record.
/// Best-effort, never panics; a no-op if `item.id` is empty.
pub fn upsert(item: ScheduledItem) {
    let Some(path) = config_path() else { return };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    upsert_at(&path, item);
}

fn upsert_at(path: &Path, item: ScheduledItem) {
    if item.id.is_empty() {
        return;
    }
    let mut map = load_map(path);
    map.insert(item.id.clone(), item);
    write_atomic(path, &map);
}

/// Removes an item by id. Returns true if it existed.
pub fn delete(id: &str) -> bool {
    let Some(path) = config_path() else { return false };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    delete_at(&path, id)
}

pub fn delete_at(path: &Path, id: &str) -> bool {
    let mut map = load_map(path);
    let existed = map.remove(id).is_some();
    if existed {
        write_atomic(path, &map);
    }
    existed
}

/// Switches item `id` off or on under the write lock (`ScheduledItem::set_paused`).
pub fn set_paused(id: &str, paused: bool, until: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Result<ScheduledItem, String> {
    let path = config_path().ok_or("no data dir")?;
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    set_paused_at(&path, id, paused, until, now)
}

fn set_paused_at(path: &Path, id: &str, paused: bool, until: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Result<ScheduledItem, String> {
    let mut map = load_map(path);
    let entry = map.get_mut(id).ok_or_else(|| format!("scheduled item {id} not found"))?;
    entry.set_paused(paused, until, now)?;
    let updated = entry.clone();
    write_atomic(path, &map);
    Ok(updated)
}

/// Switches back on every item whose timed pause ran out by `now`. Run by the
/// tick before it looks for due items; returns whether anything changed.
pub fn expire_pauses(now: DateTime<Utc>) -> bool {
    let Some(path) = config_path() else { return false };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    expire_pauses_at(&path, now)
}

fn expire_pauses_at(path: &Path, now: DateTime<Utc>) -> bool {
    let mut map = load_map(path);
    let mut changed = false;
    for entry in map.values_mut().filter(|e| e.pause_expired(now)) {
        changed |= entry.set_paused(false, None, now).is_ok();
    }
    if changed {
        write_atomic(path, &map);
    }
    changed
}

/// Atomically claims a Pending item for firing: flips its status to `Firing`
/// and persists that BEFORE any fire is attempted (the write-before-send
/// guard), then returns the claimed item. Returns `None` if the item doesn't
/// exist or isn't `Pending` - which is exactly how the tick loop and
/// `schedule_fire_now` avoid double-firing the same item when they race:
/// whichever calls this first wins, the other sees `None` and skips.
pub fn claim_for_fire(id: &str) -> Option<ScheduledItem> {
    let path = config_path()?;
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    claim_for_fire_at(&path, id)
}

fn claim_for_fire_at(path: &Path, id: &str) -> Option<ScheduledItem> {
    let mut map = load_map(path);
    let entry = map.get_mut(id)?;
    if !matches!(entry.status, ScheduledStatus::Pending) {
        return None;
    }
    entry.status = ScheduledStatus::Firing;
    let claimed = entry.clone();
    write_atomic(path, &map);
    Some(claimed)
}

/// Persists the outcome of a fire attempt, but ONLY if the item is still the
/// same `Firing` record this process claimed. If a concurrent delete or
/// update raced in while the fire was in flight, the map either no longer has
/// `item.id` or that entry has moved off `Firing` - in both cases this drops
/// the stale write-back and returns `false` instead of resurrecting a record
/// the user already deleted/edited. Returns `true` if the write happened.
pub fn finish_fire(item: ScheduledItem) -> bool {
    let Some(path) = config_path() else { return false };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    finish_fire_at(&path, item)
}

fn finish_fire_at(path: &Path, item: ScheduledItem) -> bool {
    let mut map = load_map(path);
    match map.get(&item.id) {
        Some(existing) if matches!(existing.status, ScheduledStatus::Firing) => {
            map.insert(item.id.clone(), item);
            write_atomic(path, &map);
            true
        }
        _ => false,
    }
}

/// Startup recovery: any item left in `Firing` status (the daemon crashed or
/// was killed mid-fire on a previous run, so `finish_fire` never ran) is
/// converted to `Failed`, since whether the send actually went out is
/// unknown. Called once before the scheduler's first tick
/// (`daemon::schedule::spawn`). Returns whether anything changed, so the
/// caller only publishes `scheduled_items_changed` when it did.
pub fn sweep_firing_to_failed() -> bool {
    let Some(path) = config_path() else { return false };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    sweep_firing_to_failed_at(&path)
}

fn sweep_firing_to_failed_at(path: &Path) -> bool {
    let mut map = load_map(path);
    let mut changed = false;
    for entry in map.values_mut() {
        if matches!(entry.status, ScheduledStatus::Firing) {
            entry.status = ScheduledStatus::Failed {
                reason: "daemon restarted mid-fire; it may or may not have gone out".to_string(),
            };
            changed = true;
        }
    }
    if changed {
        write_atomic(path, &map);
    }
    changed
}

/// Recurrence date-math (`next_occurrence` and friends) lives in
/// `sessions::recurrence` - re-exported here so existing `scheduled_items::
/// next_occurrence` call sites (`daemon::schedule`) are unaffected.
pub use super::recurrence::next_occurrence;

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: ScheduledKind) -> ScheduledItem {
        ScheduledItem::new(kind, "hi".into(), "2026-01-01T00:00:00Z".into(), None)
    }

    fn message_kind() -> ScheduledKind {
        ScheduledKind::Message { session_id: "sess-1".into(), cwd: "C:/proj".into() }
    }

    #[test]
    fn a_guard_is_trimmed_and_a_blank_one_is_no_guard() {
        assert_eq!(normalize_guard(Some("  python check.py \n")), Some("python check.py"));
        assert_eq!(normalize_guard(Some("")), None);
        assert_eq!(normalize_guard(Some(" \t\r\n")), None);
        assert_eq!(normalize_guard(None), None);
        let mut it = item(message_kind());
        assert_eq!(it.guard_command(), None);
        it.guard = Some("   ".into());
        assert_eq!(it.guard_command(), None, "a stored blank guard reads as unguarded");
        it.guard = Some(" exit 0 ".into());
        assert_eq!(it.guard_command(), Some("exit 0"));
    }

    // --- store round-trip ---

    #[test]
    fn round_trips_create_and_get() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it.clone());
        let got = get_at(&path, &id).expect("recorded");
        assert_eq!(got, it);
        assert!(get_at(&path, "missing").is_none());
    }

    #[test]
    fn upsert_overwrites_existing_id() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let mut it = item(message_kind());
        upsert_at(&path, it.clone());
        it.status = ScheduledStatus::Sent;
        upsert_at(&path, it.clone());
        assert_eq!(get_at(&path, &it.id).unwrap().status, ScheduledStatus::Sent);
        assert_eq!(list_at(&path).len(), 1, "overwrite must not duplicate");
    }

    #[test]
    fn delete_removes_and_reports_existence() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        upsert_at(&path, it.clone());
        assert!(delete_at(&path, &it.id));
        assert!(get_at(&path, &it.id).is_none());
        assert!(!delete_at(&path, &it.id), "second delete is a no-op false");
    }

    #[test]
    fn empty_id_upsert_is_noop() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let mut it = item(message_kind());
        it.id = String::new();
        upsert_at(&path, it);
        assert!(!path.exists(), "no file written for empty id");
    }

    // --- atomic claim / finish / startup sweep ---

    #[test]
    fn claim_for_fire_on_pending_flips_to_firing_and_persists() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it);
        let claimed = claim_for_fire_at(&path, &id).expect("pending item claims");
        assert_eq!(claimed.status, ScheduledStatus::Firing);
        assert_eq!(get_at(&path, &id).unwrap().status, ScheduledStatus::Firing, "claim must persist immediately");
    }

    #[test]
    fn claim_for_fire_on_already_firing_returns_none() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it);
        assert!(claim_for_fire_at(&path, &id).is_some(), "first claim wins");
        assert!(claim_for_fire_at(&path, &id).is_none(), "second concurrent claim loses");
    }

    #[test]
    fn claim_for_fire_on_missing_id_returns_none() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        assert!(claim_for_fire_at(&path, "no-such-id").is_none());
    }

    #[test]
    fn finish_fire_writes_back_when_still_firing() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it);
        let mut claimed = claim_for_fire_at(&path, &id).unwrap();
        claimed.status = ScheduledStatus::Sent;
        assert!(finish_fire_at(&path, claimed));
        assert_eq!(get_at(&path, &id).unwrap().status, ScheduledStatus::Sent);
    }

    #[test]
    fn finish_fire_drops_write_when_item_deleted_after_claim() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it);
        let mut claimed = claim_for_fire_at(&path, &id).unwrap();
        // Concurrent delete races in while the fire is in flight.
        assert!(delete_at(&path, &id));
        claimed.status = ScheduledStatus::Sent;
        assert!(!finish_fire_at(&path, claimed), "delete-after-claim must win over the stale write-back");
        assert!(get_at(&path, &id).is_none(), "deleted item must not be resurrected");
    }

    #[test]
    fn finish_fire_drops_write_when_item_edited_after_claim() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it.clone());
        let mut claimed = claim_for_fire_at(&path, &id).unwrap();
        // Concurrent edit (e.g. schedule_update) races in and resets it to Pending.
        let mut edited = it;
        edited.status = ScheduledStatus::Pending;
        edited.prompt = "edited mid-fire".into();
        upsert_at(&path, edited.clone());
        claimed.status = ScheduledStatus::Sent;
        assert!(!finish_fire_at(&path, claimed), "concurrent edit must win over the stale fire write-back");
        assert_eq!(get_at(&path, &id).unwrap().prompt, "edited mid-fire");
    }

    #[test]
    fn sweep_firing_to_failed_converts_stuck_firing_items() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = item(message_kind());
        let id = it.id.clone();
        upsert_at(&path, it);
        claim_for_fire_at(&path, &id).expect("claim leaves it Firing"); // simulates a crash before finish_fire
        assert!(sweep_firing_to_failed_at(&path));
        assert!(matches!(get_at(&path, &id).unwrap().status, ScheduledStatus::Failed { .. }));
    }

    #[test]
    fn sweep_firing_to_failed_is_noop_when_nothing_stuck() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        upsert_at(&path, item(message_kind())); // stays Pending
        assert!(!sweep_firing_to_failed_at(&path), "no Firing items means no write");
    }

    // --- pause / resume ---

    fn utc(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    fn daily(fire_at: &str) -> ScheduledItem {
        ScheduledItem::new(
            message_kind(),
            "hi".into(),
            fire_at.into(),
            Some(Recurrence { time: "14:00".into(), rule: RecurrenceRule::Daily }),
        )
    }

    #[test]
    fn a_one_shot_cannot_be_switched_off() {
        let mut it = item(message_kind());
        let err = it.set_paused(true, None, utc("2026-01-01T00:00:00Z")).unwrap_err();
        assert!(err.contains("repeating"), "{err}");
        assert!(!it.is_paused());
    }

    #[test]
    fn an_item_that_is_firing_cannot_be_switched_off() {
        let mut it = daily("2026-01-01T13:00:00Z");
        it.status = ScheduledStatus::Firing;
        let err = it.set_paused(true, None, utc("2026-01-01T00:00:00Z")).unwrap_err();
        assert!(err.contains("firing"), "{err}");
        assert!(!it.is_paused());
    }

    #[test]
    fn resuming_after_the_fire_time_passed_moves_to_the_next_occurrence() {
        let mut it = daily("2026-01-01T13:00:00Z");
        let now = utc("2026-01-03T20:00:00Z");
        it.set_paused(true, None, now).unwrap();
        assert!(it.is_paused());
        it.set_paused(false, None, now).unwrap();
        assert!(!it.is_paused() && it.paused_until.is_none());
        let next = utc(&it.fire_at);
        assert!(next > now, "a stale day is not fired on resume: {next}");
        assert_eq!(next, next_occurrence(now, it.recurrence.as_ref().unwrap()));
    }

    #[test]
    fn resuming_before_the_fire_time_keeps_it() {
        let mut it = daily("2026-01-05T13:00:00Z");
        it.set_paused(true, None, utc("2026-01-01T00:00:00Z")).unwrap();
        it.set_paused(false, None, utc("2026-01-02T00:00:00Z")).unwrap();
        assert_eq!(it.fire_at, "2026-01-05T13:00:00Z");
    }

    #[test]
    fn a_timed_pause_expires_and_an_untimed_one_never_does() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let (timed, forever) = (daily("2026-01-01T13:00:00Z"), daily("2026-01-01T13:00:00Z"));
        upsert_at(&path, timed.clone());
        upsert_at(&path, forever.clone());
        let at = utc("2026-01-01T00:00:00Z");
        set_paused_at(&path, &timed.id, true, Some(utc("2026-01-04T00:00:00Z")), at).unwrap();
        set_paused_at(&path, &forever.id, true, None, at).unwrap();

        assert!(!expire_pauses_at(&path, utc("2026-01-03T00:00:00Z")), "not yet");
        assert!(get_at(&path, &timed.id).unwrap().is_paused());

        let now = utc("2026-01-04T00:00:01Z");
        assert!(expire_pauses_at(&path, now));
        let back = get_at(&path, &timed.id).unwrap();
        assert!(!back.is_paused());
        assert!(utc(&back.fire_at) > now);
        assert!(get_at(&path, &forever.id).unwrap().is_paused(), "an untimed pause waits for Joe");
    }

    #[test]
    fn the_pause_survives_a_reload_and_an_item_from_before_the_field_loads_unpaused() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        let it = daily("2026-01-01T13:00:00Z");
        upsert_at(&path, it.clone());
        set_paused_at(&path, &it.id, true, None, utc("2026-01-01T00:00:00Z")).unwrap();
        assert!(get_at(&path, &it.id).unwrap().is_paused());
        let old = r#"{"id":"x","kind":{"type":"jarvis_hygiene"},"prompt":"p","fire_at":"2026-01-01T00:00:00Z","recurrence":null,"status":{"type":"pending"},"created_at":"c","last_fired_at":null,"last_result":null,"last_session_id":null}"#;
        let parsed: ScheduledItem = serde_json::from_str(old).unwrap();
        assert!(!parsed.is_paused());
    }

    #[test]
    fn a_main_chat_item_from_before_auto_accept_loads() {
        let raw = r#"{"type":"main_chat","cwd":"C:/p","model":"opus","effort":"high","account_id":null}"#;
        assert!(matches!(serde_json::from_str::<ScheduledKind>(raw).unwrap(), ScheduledKind::MainChat { auto_accept: false, .. }));
    }

    #[test]
    fn list_returns_all_items() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("scheduled-items.json");
        upsert_at(&path, item(message_kind()));
        upsert_at(&path, item(ScheduledKind::NewChat {
            cwd: "C:/proj2".into(), model: "opus".into(), effort: "high".into(), account_id: None,
            placeholder_id: None, character_id: None, auto_accept: false,
            subchats_on: false,
        }));
        assert_eq!(list_at(&path).len(), 2);
    }
}
