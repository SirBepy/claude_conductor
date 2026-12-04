//! Machine identity registry, persisted at `<app_data>/machines[suffix].json`.
//! Distinct from `device_registry.rs` (bearer tokens WE issue to callers): a
//! paired peer both presents a token to us (a `device_registry` entry there)
//! and holds one we present to it (`PeerMachine::token` here).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::daemon::subchats::jsonfile;
use crate::util::secret_store;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SelfMachine {
    pub machine_id: String,
    pub label: String,
    #[serde(default)]
    pub os: String,
    /// Phosphor class like `ph-desktop`; `None` means the UI picks one itself.
    #[serde(default)]
    pub icon: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PeerMachine {
    pub machine_id: String,
    pub label: String,
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub iroh_id: Option<String>,
    /// e.g. `http://127.0.0.1:27291`; used instead of iroh when present.
    #[serde(default)]
    pub direct_url: Option<String>,
    /// Bearer we present to THEM.
    pub token: String,
    /// Our `DeviceRegistry` entry that THEY present to us; revoked on unpair.
    #[serde(default)]
    pub reverse_device_id: Option<String>,
    #[serde(default)]
    pub added_at: u64,
    /// The peer's own chosen icon, cached from its health/profile pushes.
    #[serde(default)]
    pub icon: Option<String>,
}

/// `PeerMachine` with the bearer token stripped, for IPC/RPC responses.
#[derive(Serialize, Clone, Debug)]
pub struct PeerMachineView {
    pub machine_id: String,
    pub label: String,
    pub os: String,
    pub icon: Option<String>,
    pub iroh_id: Option<String>,
    pub direct_url: Option<String>,
    pub reverse_device_id: Option<String>,
    pub added_at: u64,
    /// Whether this peer may drive chats it didn't start here
    /// (`MachineRegistry::can_drive`).
    pub can_drive: bool,
    /// Whether personal settings sync with this peer (`MachineRegistry::sync_settings`).
    pub sync_settings: bool,
    /// Why settings are not flowing with this peer right now (a clock difference the
    /// merge refuses), for the machines list to show beside its switch. Filled in by
    /// `list_machines` from the sync bookkeeping; absent when nothing is wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_note: Option<String>,
    /// How `peer_client::reach_url` would resolve this peer right now, for
    /// the machines list UI to show at a glance: `"direct"` (has a
    /// `direct_url`), `"iroh"` (no direct url but a known iroh id, so the
    /// dial-and-proxy path applies), or `"none"` (neither - unreachable).
    pub reach: &'static str,
}

/// Accepts `ph-<name>` (Phosphor class, lowercase/digits/dashes, name 1..=40
/// chars) or nothing. The value ends up in a CSS class on every device, so
/// anything else is refused rather than sanitised.
pub fn normalize_icon(icon: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = icon.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let ok = raw.strip_prefix("ph-").is_some_and(|name| {
        (1..=40).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    });
    if ok {
        Ok(Some(raw.to_string()))
    } else {
        Err("icon must look like ph-desktop".to_string())
    }
}

/// Pure mirror of `peer_client::reach_url`'s branch order (direct wins,
/// iroh is the fallback), kept here rather than in `peer_client` so this view
/// type doesn't need to depend on the async, `DaemonState`-threading module.
pub fn reach_kind(peer: &PeerMachine) -> &'static str {
    if peer.direct_url.is_some() {
        "direct"
    } else if peer.iroh_id.is_some() {
        "iroh"
    } else {
        "none"
    }
}

impl PeerMachineView {
    /// Built through the registry, not a bare `From<&PeerMachine>`, because
    /// `can_drive` and `sync_settings` live on `MachinesFile` beside the peer list.
    fn new(p: &PeerMachine, can_drive: bool, sync_settings: bool) -> Self {
        Self {
            machine_id: p.machine_id.clone(),
            label: p.label.clone(),
            os: p.os.clone(),
            icon: p.icon.clone(),
            iroh_id: p.iroh_id.clone(),
            direct_url: p.direct_url.clone(),
            reverse_device_id: p.reverse_device_id.clone(),
            added_at: p.added_at,
            can_drive,
            sync_settings,
            settings_note: None,
            reach: reach_kind(p),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct MachinesFile {
    #[serde(rename = "self", default)]
    pub self_: Option<SelfMachine>,
    #[serde(default)]
    pub peers: Vec<PeerMachine>,
    /// Peers whose "can drive this PC's chats" switch is off: they still see
    /// every chat, but may only drive the ones they started here
    /// (`machines::peer_scope`). Kept apart from `PeerMachine` so absence
    /// means the default (on), and a re-pair keeps the owner's choice.
    #[serde(default)]
    pub view_only_peers: Vec<String>,
    /// Peers whose "Sync settings" switch is on (todo pc-1455): personal settings
    /// flow both ways with them (`machines::settings_sync`). Default off, so
    /// absence means off; kept apart from `PeerMachine` like `view_only_peers`, so
    /// a re-pair keeps the owner's choice.
    #[serde(default)]
    pub sync_settings_peers: Vec<String>,
    /// Owner-set names for peers, keyed by machine id, overriding the label
    /// each peer gives itself. Kept apart from `PeerMachine` for the same
    /// reason as `view_only_peers`: a re-pair rewrites the peer entry with
    /// the peer's own label, and must not lose the owner's name for it.
    #[serde(default)]
    pub peer_nicknames: std::collections::BTreeMap<String, String>,
    /// When (unix seconds) a damaged registry file was set aside and this one
    /// started empty in its place. Persisted, so a restart still knows the peer
    /// list may be missing pairings (`MachineRegistry::loaded_clean`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub damaged_at: Option<u64>,
}

fn registry_path(app_data: &Path) -> PathBuf {
    let suffix = crate::daemon::instance::instance_suffix();
    app_data.join(format!("machines{suffix}.json"))
}

/// This machine's id as the registry file under `app_data` stores it, for a
/// reader in the app process (settings-sync stamps) that has no registry. None
/// until the daemon has minted one.
pub(crate) fn self_machine_id(app_data: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(registry_path(app_data)).ok()?;
    parse(&raw).ok()?.self_.map(|m| m.machine_id)
}

/// A BOM is what an editor adds on save, not damage.
fn parse(raw: &str) -> serde_json::Result<MachinesFile> {
    serde_json::from_str(raw.trim_start_matches('\u{feff}'))
}

/// The file `MachineRegistry::load` starts from, and whether it must be left alone.
/// A damaged file is copied to `.bad` before anything can replace it; one that
/// cannot be read now, or cannot be copied, is `true`: never saved over.
fn read_registry(path: &Path) -> (MachinesFile, bool) {
    let set_aside = || MachinesFile { damaged_at: Some(now_secs()), ..Default::default() };
    match jsonfile::read_text_guarded(path) {
        // Not there, or not UTF-8 text (its bytes are already kept).
        Ok(None) if path.exists() => (set_aside(), false),
        Ok(None) => (MachinesFile::default(), false),
        Ok(Some(raw)) => match parse(&raw) {
            Ok(file) => (file, false),
            Err(e) => match jsonfile::keep_bad_copy(path, &raw, &e.to_string()) {
                Ok(()) => (set_aside(), false),
                Err(_) => (MachinesFile::default(), true),
            },
        },
        Err(_) => (MachinesFile::default(), true),
    }
}

/// Used by the pairing flow (`daemon::methods::machines`) to stamp
/// `PeerMachine::added_at`, and by the `mk_peer` test fixture below.
pub(crate) fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn hostname_label() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "this machine".to_string())
}

/// Owns this daemon's machine identity plus its paired peers, backed by one
/// JSON file. Never panics on a missing/corrupt file: falls back to Default,
/// keeping what a corrupt one held (`read_registry`).
pub struct MachineRegistry {
    app_data: PathBuf,
    inner: Mutex<MachinesFile>,
    /// `self_` holds a throwaway identity because the endpoint key file was locked
    /// at boot (`ensure_self`). `save` leaves it off disk, so the real identity is
    /// found again on the next boot instead of being replaced by this one.
    self_transient: std::sync::atomic::AtomicBool,
    /// The file held something at boot that was neither read nor copied aside, so
    /// nothing is written over it this boot.
    unread: bool,
}

impl MachineRegistry {
    pub fn load(app_data: &Path) -> Self {
        let (mut inner, unread) = read_registry(&registry_path(app_data));
        let mut legacy_plaintext = false;
        for peer in inner.peers.iter_mut().filter(|p| !p.token.is_empty()) {
            legacy_plaintext |= secret_store::needs_migration(&peer.token);
            match secret_store::unprotect(&peer.token) {
                Ok(plain) => peer.token = plain,
                // Left in its wrapped form: it authenticates nothing, the peer
                // just needs re-pairing, and `save` will not wrap it twice.
                Err(e) => log::warn!("machines: token for peer {} unreadable: {e}", peer.machine_id),
            }
        }
        let reg = Self { app_data: app_data.to_path_buf(), inner: Mutex::new(inner), self_transient: Default::default(), unread };
        if legacy_plaintext {
            let guard = reg.inner.lock().unwrap_or_else(|e| e.into_inner());
            reg.save(&guard);
        }
        reg
    }

    /// Peer tokens are wrapped on the way to disk (`util::secret_store`); the
    /// in-memory file always holds them plain.
    fn save(&self, file: &MachinesFile) {
        if self.unread {
            log::error!("machines: not persisting the registry: its file could not be read at start, so it is left as it is");
            return;
        }
        let mut on_disk = file.clone();
        if self.self_transient.load(std::sync::atomic::Ordering::SeqCst) {
            // Whatever identity the file held before this boot stays on disk too:
            // keep it rather than writing a hole over it.
            on_disk.self_ = std::fs::read_to_string(registry_path(&self.app_data))
                .ok()
                .and_then(|raw| parse(&raw).ok())
                .and_then(|f| f.self_);
        }
        for peer in on_disk.peers.iter_mut().filter(|p| !p.token.is_empty()) {
            match secret_store::protect(&peer.token) {
                Ok(wrapped) => peer.token = wrapped,
                Err(e) => {
                    log::error!("machines: not persisting registry, could not protect a peer token: {e}");
                    return;
                }
            }
        }
        let Ok(body) = serde_json::to_string_pretty(&on_disk) else { return };
        if let Err(e) = crate::util::write_json_atomic(&registry_path(&self.app_data), &body) {
            log::warn!("machines: failed to persist registry: {e}");
        }
    }

    /// Mints and persists this daemon's identity (endpoint id + hostname) on
    /// first call; idempotent after that.
    pub fn ensure_self(&self) -> SelfMachine {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = &guard.self_ {
            return existing.clone();
        }
        let secret = crate::daemon::iroh_tunnel::load_or_create_secret(&self.app_data);
        // No readable key (it exists but is locked): the machine id IS its public
        // half, so persisting a throwaway one would strand every paired phone and
        // machine. Run on a throwaway id for this boot and leave the disk alone.
        let transient = secret.is_none();
        self.self_transient.store(transient, std::sync::atomic::Ordering::SeqCst);
        let secret = secret.unwrap_or_else(iroh::SecretKey::generate);
        let mine = SelfMachine {
            machine_id: secret.public().to_string(),
            label: hostname_label(),
            os: std::env::consts::OS.to_string(),
            icon: None,
        };
        guard.self_ = Some(mine.clone());
        if !transient {
            self.save(&guard);
        }
        mine
    }

    /// This machine's identity for a pairing, which hands it to the other side to
    /// store. Refused while the identity is the throwaway one from a locked key
    /// file: the other machine would keep an id this one never has again.
    pub fn self_for_pairing(&self) -> Result<SelfMachine, String> {
        let mine = self.self_machine().unwrap_or_else(|| self.ensure_self());
        if self.self_transient.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("this machine's endpoint key file is locked (antivirus or a sync tool?), so it has no stable identity to pair with yet; restart the app once the file is free".into());
        }
        if self.unread {
            return Err("this machine's list of paired machines could not be read at start, so a new pairing would not be saved; restart the app once machines.json is readable".into());
        }
        Ok(mine)
    }

    /// False while the peer list may be missing pairings the file once held: it
    /// could not be read at boot, or a damaged one was set aside recently. A
    /// machine absent from such a list is not proven unpaired.
    pub fn loaded_clean(&self) -> bool {
        let remembered = crate::daemon::subchats::remote::outbox::MAX_UNVERIFIED_AGE_DAYS as u64 * 86_400;
        let damaged_at = self.inner.lock().unwrap_or_else(|e| e.into_inner()).damaged_at;
        !self.unread && damaged_at.map_or(true, |at| now_secs().saturating_sub(at) > remembered)
    }

    pub fn self_machine(&self) -> Option<SelfMachine> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).self_.clone()
    }

    /// The `app_data` dir this registry was loaded from, so a pairing RPC
    /// handler can reach `DeviceRegistry` without threading a second
    /// `app_data` param through every `register_*` call site.
    pub fn app_data(&self) -> &Path {
        &self.app_data
    }

    pub fn set_label(&self, label: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(m) = guard.self_.as_mut() {
            m.label = label.to_string();
        }
        self.save(&guard);
    }

    pub fn set_icon(&self, icon: Option<String>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(m) = guard.self_.as_mut() {
            m.icon = icon;
        }
        self.save(&guard);
    }

    pub fn peers(&self) -> Vec<PeerMachine> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).peers.clone()
    }

    pub fn peer(&self, machine_id: &str) -> Option<PeerMachine> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .peers
            .iter()
            .find(|p| p.machine_id == machine_id)
            .cloned()
    }

    /// Exact id match first, then a case-insensitive label match. A label
    /// matching more than one peer resolves to `None` (ambiguous).
    pub fn find_peer(&self, label_or_id: &str) -> Option<PeerMachine> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = guard.peers.iter().find(|p| p.machine_id == label_or_id) {
            return Some(p.clone());
        }
        let mut matches = guard.peers.iter().filter(|p| p.label.eq_ignore_ascii_case(label_or_id));
        let first = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(first.clone())
    }

    pub fn upsert_peer(&self, mut peer: PeerMachine) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(nickname) = guard.peer_nicknames.get(&peer.machine_id) {
            peer.label = nickname.clone();
        }
        if let Some(existing) = guard.peers.iter_mut().find(|p| p.machine_id == peer.machine_id) {
            *existing = peer;
        } else {
            guard.peers.push(peer);
        }
        self.save(&guard);
    }

    pub fn remove_peer(&self, machine_id: &str) -> Option<PeerMachine> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let idx = guard.peers.iter().position(|p| p.machine_id == machine_id)?;
        let removed = guard.peers.remove(idx);
        guard.view_only_peers.retain(|id| id != machine_id);
        guard.sync_settings_peers.retain(|id| id != machine_id);
        guard.peer_nicknames.remove(machine_id);
        self.save(&guard);
        Some(removed)
    }

    /// What this machine calls `machine_id`: the owner-set name if there is
    /// one, else `own_label` (the name the peer gave itself). For a re-pair,
    /// whose device-registry entry is minted before `upsert_peer` runs.
    pub fn display_label(&self, machine_id: &str, own_label: &str) -> String {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.peer_nicknames.get(machine_id).cloned().unwrap_or_else(|| own_label.to_string())
    }

    /// Gives a paired peer an owner-set name on this machine only; the peer
    /// keeps calling itself whatever it likes. Returns false (and stores
    /// nothing) for an id that isn't a paired peer.
    pub fn rename_peer(&self, machine_id: &str, label: &str) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(peer) = guard.peers.iter_mut().find(|p| p.machine_id == machine_id) else {
            return false;
        };
        peer.label = label.to_string();
        guard.peer_nicknames.insert(machine_id.to_string(), label.to_string());
        self.save(&guard);
        true
    }

    /// Caches a peer's own icon. Returns false for an id that isn't a paired peer.
    pub fn set_peer_icon(&self, machine_id: &str, icon: Option<String>) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(peer) = guard.peers.iter_mut().find(|p| p.machine_id == machine_id) else {
            return false;
        };
        peer.icon = icon;
        self.save(&guard);
        true
    }

    /// `peer` as the token-free view list/pair responses carry.
    pub fn view(&self, peer: &PeerMachine) -> PeerMachineView {
        PeerMachineView::new(peer, self.can_drive(&peer.machine_id), self.sync_settings(&peer.machine_id))
    }

    /// Whether `machine_id` may drive chats it did not start here. True for
    /// every peer unless the owner switched it off.
    pub fn can_drive(&self, machine_id: &str) -> bool {
        !self.inner.lock().unwrap_or_else(|e| e.into_inner()).view_only_peers.iter().any(|id| id == machine_id)
    }

    /// Whether personal settings sync with `machine_id`. False until the owner
    /// switches it on.
    pub fn sync_settings(&self, machine_id: &str) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).sync_settings_peers.iter().any(|id| id == machine_id)
    }

    /// Flips a paired peer's "Sync settings" switch. Returns false (and stores
    /// nothing) for an id that isn't a paired peer.
    pub fn set_sync_settings(&self, machine_id: &str, value: bool) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.peers.iter().any(|p| p.machine_id == machine_id) {
            return false;
        }
        guard.sync_settings_peers.retain(|id| id != machine_id);
        if value {
            guard.sync_settings_peers.push(machine_id.to_string());
        }
        self.save(&guard);
        true
    }

    /// Flips a paired peer's "can drive this PC's chats" switch. Returns
    /// false (and stores nothing) for an id that isn't a paired peer.
    pub fn set_can_drive(&self, machine_id: &str, value: bool) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.peers.iter().any(|p| p.machine_id == machine_id) {
            return false;
        }
        guard.view_only_peers.retain(|id| id != machine_id);
        if !value {
            guard.view_only_peers.push(machine_id.to_string());
        }
        self.save(&guard);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn mk_peer(id: &str, label: &str) -> PeerMachine {
        PeerMachine {
            machine_id: id.into(),
            label: label.into(),
            os: "test".into(),
            iroh_id: None,
            direct_url: None,
            token: "tok".into(),
            reverse_device_id: None,
            added_at: now_secs(),
            icon: None,
        }
    }

    fn raw_file(dir: &Path) -> String {
        std::fs::read_to_string(registry_path(dir)).unwrap()
    }

    #[test]
    fn peer_token_is_not_plaintext_on_disk_where_wrapping_exists() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        let mut peer = mk_peer("peer1", "Mac Mini");
        peer.token = "dummy-bearer-value".into();
        reg.upsert_peer(peer);
        assert_eq!(raw_file(dir.path()).contains("dummy-bearer-value"), !secret_store::WRAPS_AT_REST);
        let reloaded = MachineRegistry::load(dir.path());
        assert_eq!(reloaded.peer("peer1").unwrap().token, "dummy-bearer-value");
    }

    #[test]
    fn legacy_plaintext_peer_token_loads_and_is_rewritten_wrapped() {
        let dir = tempdir().unwrap();
        let legacy = serde_json::json!({
            "peers": [{ "machine_id": "p1", "label": "Old", "token": "legacy-bearer" }]
        });
        std::fs::write(registry_path(dir.path()), legacy.to_string()).unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert_eq!(reg.peer("p1").unwrap().token, "legacy-bearer");
        assert_eq!(raw_file(dir.path()).contains("legacy-bearer"), !secret_store::WRAPS_AT_REST);
        assert_eq!(MachineRegistry::load(dir.path()).peer("p1").unwrap().token, "legacy-bearer");
    }

    #[test]
    fn undecryptable_peer_token_does_not_panic_or_get_double_wrapped() {
        let dir = tempdir().unwrap();
        let broken = format!("{}AAAAAAAAAAAAAAAA", secret_store::PREFIX);
        let file = serde_json::json!({ "peers": [{ "machine_id": "p1", "label": "X", "token": broken }] });
        std::fs::write(registry_path(dir.path()), file.to_string()).unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert_eq!(reg.peer("p1").unwrap().token, broken, "kept verbatim so a later save cannot destroy it");
        reg.set_can_drive("p1", false);
        assert!(raw_file(dir.path()).contains(&broken));
    }

    #[test]
    fn peer_nickname_survives_repair_and_reload_but_not_unpair() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        reg.upsert_peer(mk_peer("p1", "DESKTOP-ABC"));
        assert!(reg.rename_peer("p1", "Office PC"));
        reg.upsert_peer(mk_peer("p1", "DESKTOP-ABC"));
        assert_eq!(reg.peer("p1").unwrap().label, "Office PC");
        assert_eq!(MachineRegistry::load(dir.path()).peer("p1").unwrap().label, "Office PC");

        reg.remove_peer("p1");
        reg.upsert_peer(mk_peer("p1", "DESKTOP-ABC"));
        assert_eq!(reg.peer("p1").unwrap().label, "DESKTOP-ABC");
    }

    #[test]
    fn normalize_icon_accepts_phosphor_names_only() {
        assert_eq!(normalize_icon(Some("ph-desktop")).unwrap().as_deref(), Some("ph-desktop"));
        assert_eq!(normalize_icon(None).unwrap(), None);
        assert_eq!(normalize_icon(Some("  ")).unwrap(), None);
        for bad in ["desktop", "ph-", "ph-Desktop", "ph-a b", "ph-x\"y", &format!("ph-{}", "a".repeat(41))] {
            assert!(normalize_icon(Some(bad)).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn legacy_file_without_icon_loads_and_icons_round_trip() {
        let dir = tempdir().unwrap();
        let legacy = serde_json::json!({
            "self": { "machine_id": "me", "label": "Me", "os": "windows" },
            "peers": [{ "machine_id": "p1", "label": "Old", "token": "t" }]
        });
        std::fs::write(registry_path(dir.path()), legacy.to_string()).unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert_eq!(reg.self_machine().unwrap().icon, None);
        assert_eq!(reg.peer("p1").unwrap().icon, None);
        reg.set_icon(Some("ph-desktop".into()));
        assert!(reg.set_peer_icon("p1", Some("ph-laptop".into())));
        assert!(!reg.set_peer_icon("ghost", None));
        let reloaded = MachineRegistry::load(dir.path());
        assert_eq!(reloaded.self_machine().unwrap().icon.as_deref(), Some("ph-desktop"));
        assert_eq!(reloaded.peer("p1").unwrap().icon.as_deref(), Some("ph-laptop"));
        assert_eq!(reloaded.view(&reloaded.peer("p1").unwrap()).icon.as_deref(), Some("ph-laptop"));
    }

    #[test]
    fn rename_peer_refuses_an_unknown_id() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert!(!reg.rename_peer("nope", "X"));
    }

    #[test]
    fn ensure_self_is_idempotent() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        let a = reg.ensure_self();
        let b = reg.ensure_self();
        assert_eq!(a.machine_id, b.machine_id);
    }

    /// The endpoint key file exists but is locked at boot: the machine id is that
    /// key's public half, so a throwaway id must never reach machines.json, even
    /// when something else (a rename) saves the registry afterwards.
    #[test]
    fn a_locked_key_file_never_persists_a_throwaway_machine_id() {
        let dir = tempdir().unwrap();
        // A directory at the key path fails the open like a sharing violation does.
        std::fs::create_dir(crate::daemon::iroh_tunnel::key_file(dir.path())).unwrap();
        let reg = MachineRegistry::load(dir.path());
        let mine = reg.ensure_self();
        assert_eq!(reg.ensure_self().machine_id, mine.machine_id, "one id for the whole boot");
        reg.set_label("Renamed");
        reg.upsert_peer(mk_peer("peer1", "Mac Mini"));
        let on_disk = std::fs::read_to_string(registry_path(dir.path())).unwrap();
        let file: MachinesFile = serde_json::from_str(&on_disk).unwrap();
        assert!(file.self_.is_none(), "no identity may be written: {on_disk}");
        assert_eq!(file.peers.len(), 1, "peers are still saved");
        assert!(crate::daemon::iroh_tunnel::key_file(dir.path()).is_dir(), "the key file is untouched");
        assert!(reg.self_for_pairing().is_err(), "a pairing must not hand the throwaway id to the other machine");
    }

    #[test]
    fn round_trip_persists_across_loads() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        let mine = reg.ensure_self();
        reg.upsert_peer(mk_peer("peer1", "Mac Mini"));

        let reg2 = MachineRegistry::load(dir.path());
        assert_eq!(reg2.self_machine().unwrap().machine_id, mine.machine_id);
        assert_eq!(reg2.peers().len(), 1);
        assert_eq!(reg2.peer("peer1").unwrap().label, "Mac Mini");
    }

    #[test]
    fn find_peer_by_id_or_case_insensitive_label() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        reg.upsert_peer(mk_peer("id1", "Mac Mini"));
        assert!(reg.find_peer("id1").is_some());
        assert!(reg.find_peer("mac mini").is_some());
        assert!(reg.find_peer("nope").is_none());
    }

    #[test]
    fn find_peer_ambiguous_label_returns_none() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        reg.upsert_peer(mk_peer("id1", "Mac"));
        reg.upsert_peer(mk_peer("id2", "mac"));
        assert!(reg.find_peer("mac").is_none());
    }

    #[test]
    fn remove_peer_deletes_and_returns_it() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        reg.upsert_peer(mk_peer("id1", "Mac"));
        let removed = reg.remove_peer("id1").unwrap();
        assert_eq!(removed.machine_id, "id1");
        assert!(reg.peers().is_empty());
        assert!(reg.remove_peer("id1").is_none());
    }

    #[test]
    fn the_sync_settings_switch_defaults_off_survives_a_reload_and_an_unpair_clears_it() {
        let dir = tempdir().unwrap();
        let reg = MachineRegistry::load(dir.path());
        reg.upsert_peer(mk_peer("id1", "Mac"));
        assert!(!reg.sync_settings("id1"), "off until the owner turns it on");
        assert!(!reg.set_sync_settings("stranger", true), "only a paired peer can be switched");
        assert!(!reg.sync_settings("stranger"));
        assert!(reg.set_sync_settings("id1", true));
        assert!(MachineRegistry::load(dir.path()).sync_settings("id1"));
        // A re-pair rewrites the peer entry and keeps the owner's choice.
        reg.upsert_peer(mk_peer("id1", "Mac"));
        assert!(reg.sync_settings("id1"));
        assert!(reg.set_sync_settings("id1", false));
        assert!(!reg.sync_settings("id1"));
        reg.set_sync_settings("id1", true);
        reg.remove_peer("id1");
        assert!(!reg.sync_settings("id1"), "an unpaired machine must not stay switched on for a later re-pair");
    }

    #[test]
    fn a_machines_file_from_before_the_switch_existed_still_loads() {
        let dir = tempdir().unwrap();
        std::fs::write(registry_path(dir.path()), r#"{"peers": [], "view_only_peers": ["x"]}"#).unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert!(!reg.can_drive("x"));
        assert!(!reg.sync_settings("x"));
    }

    #[test]
    fn reach_kind_prefers_direct_over_iroh() {
        let mut p = mk_peer("id1", "Mac");
        p.direct_url = Some("http://127.0.0.1:9999".into());
        p.iroh_id = Some("deadbeef".into());
        assert_eq!(reach_kind(&p), "direct");
    }

    #[test]
    fn reach_kind_falls_back_to_iroh() {
        let mut p = mk_peer("id1", "Mac");
        p.direct_url = None;
        p.iroh_id = Some("deadbeef".into());
        assert_eq!(reach_kind(&p), "iroh");
    }

    #[test]
    fn reach_kind_none_when_neither_is_set() {
        let p = mk_peer("id1", "Mac");
        assert_eq!(reach_kind(&p), "none");
    }

    #[test]
    fn a_damaged_file_is_kept_before_a_save_replaces_it_and_stays_unclean_after_a_reload() {
        for damaged in [&br#"{"peers": [{"machine_id": "p1", "label": "no token"}]}"#[..], &[0xff, 0xfe, 0x00][..]] {
            let dir = tempdir().unwrap();
            std::fs::write(registry_path(dir.path()), damaged).unwrap();
            let reg = MachineRegistry::load(dir.path());
            assert!(!reg.loaded_clean());
            reg.upsert_peer(mk_peer("p2", "Mac"));
            let mut bad = registry_path(dir.path()).into_os_string();
            bad.push(".bad");
            assert_eq!(std::fs::read(bad).unwrap(), damaged);
            let reloaded = MachineRegistry::load(dir.path());
            assert_eq!(reloaded.peers().len(), 1);
            assert!(!reloaded.loaded_clean(), "the rewritten file still may be missing pairings");
        }
    }

    #[test]
    fn a_clean_a_missing_and_a_long_ago_damaged_file_all_read_as_clean() {
        let dir = tempdir().unwrap();
        assert!(MachineRegistry::load(dir.path()).loaded_clean(), "no file yet");
        std::fs::write(registry_path(dir.path()), r#"{"peers": [], "damaged_at": 1}"#).unwrap();
        assert!(MachineRegistry::load(dir.path()).loaded_clean());
    }

    #[test]
    fn a_file_with_a_byte_order_mark_keeps_its_pairings() {
        let dir = tempdir().unwrap();
        let text = "\u{feff}{\"peers\": [{\"machine_id\": \"p1\", \"label\": \"Mac\", \"token\": \"t\"}]}";
        std::fs::write(registry_path(dir.path()), text).unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert!(reg.peer("p1").is_some() && reg.loaded_clean());
    }

    #[test]
    fn a_file_that_could_not_be_read_at_start_is_never_saved_over() {
        let dir = tempdir().unwrap();
        let path = registry_path(dir.path());
        // A directory at the path fails the read like a sharing violation does.
        std::fs::create_dir(&path).unwrap();
        let reg = MachineRegistry::load(dir.path());
        std::fs::remove_dir(&path).unwrap();
        let held = r#"{"peers": [{"machine_id": "p1", "label": "Mac", "token": "t"}]}"#;
        std::fs::write(&path, held).unwrap();
        reg.upsert_peer(mk_peer("p2", "Other"));
        assert_eq!(raw_file(dir.path()), held);
        assert!(!reg.loaded_clean());
        assert!(reg.self_for_pairing().is_err());
    }

    #[test]
    fn corrupt_file_loads_as_default() {
        let dir = tempdir().unwrap();
        std::fs::write(registry_path(dir.path()), "not json").unwrap();
        let reg = MachineRegistry::load(dir.path());
        assert!(reg.self_machine().is_none());
        assert!(reg.peers().is_empty());
    }
}
