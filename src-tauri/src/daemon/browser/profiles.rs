//! Which of Joe's browser profiles is which. The extension cannot name the
//! profile it runs in, but it keeps its `installId` in that profile's own
//! extension storage, so the folder whose store holds a connection's install id
//! is the one that answered. The browser's `Local State` gives that folder the
//! name Joe knows it by. Nothing else in a profile is read.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::bridge::EXTENSION_ID;
use super::target::App;

/// Store files are a few KB; anything far past that is not our one-key store.
const MAX_STORE_FILE: u64 = 8 * 1024 * 1024;

/// One browser profile that has the bridge extension.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Profile {
    /// The profile directory ("Default", "Profile 8").
    pub folder: String,
    /// What the browser's own profile menu calls it.
    pub label: String,
}

/// Where `app` keeps its profiles for this user.
pub fn user_data_dir(app: App) -> Option<PathBuf> {
    // Tests never read this PC's real browsers.
    #[cfg(test)]
    return tests::USER_DATA.lock().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|(a, _)| *a == app).map(|(_, dir)| dir.clone());
    #[cfg(not(test))]
    real_user_data_dir(app)
}

#[cfg_attr(test, allow(dead_code))]
fn real_user_data_dir(app: App) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let rel = match app {
            App::Chrome => r"Google\Chrome\User Data",
            App::Edge => r"Microsoft\Edge\User Data",
            App::Brave => r"BraveSoftware\Brave-Browser\User Data",
        };
        std::env::var_os("LOCALAPPDATA").map(|base| PathBuf::from(base).join(rel))
    }
    #[cfg(not(windows))]
    {
        let (base, rel) = if cfg!(target_os = "macos") {
            let rel = match app {
                App::Chrome => "Google/Chrome",
                App::Edge => "Microsoft Edge",
                App::Brave => "BraveSoftware/Brave-Browser",
            };
            ("Library/Application Support", rel)
        } else {
            let rel = match app {
                App::Chrome => "google-chrome",
                App::Edge => "microsoft-edge",
                App::Brave => "BraveSoftware/Brave-Browser",
            };
            (".config", rel)
        };
        std::env::var_os("HOME").map(|home| PathBuf::from(home).join(base).join(rel))
    }
}

/// Every profile folder the browser lists, with the name it shows for it.
fn listed(root: &Path) -> Vec<Profile> {
    let Ok(text) = std::fs::read_to_string(root.join("Local State")) else { return Vec::new() };
    let Ok(state) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    let Some(cache) = state["profile"]["info_cache"].as_object() else { return Vec::new() };
    cache
        .iter()
        .map(|(folder, info)| {
            let label = info["name"].as_str().map(str::trim).filter(|n| !n.is_empty()).unwrap_or(folder);
            Profile { folder: folder.clone(), label: label.to_string() }
        })
        .collect()
}

fn store_dir(root: &Path, folder: &str) -> PathBuf {
    root.join(folder).join("Local Extension Settings").join(EXTENSION_ID)
}

/// Whether the bridge extension has ever run in `folder`.
pub fn has_bridge_in(root: &Path, folder: &str) -> bool {
    store_dir(root, folder).is_dir()
}

/// The profiles under `root` that have the bridge extension.
pub fn with_bridge_in(root: &Path) -> Vec<Profile> {
    let mut found: Vec<Profile> = listed(root).into_iter().filter(|p| has_bridge_in(root, &p.folder)).collect();
    found.sort_by(|a, b| a.folder.cmp(&b.folder));
    found
}

/// The profile folder under `root` whose extension store holds `install_id`.
pub fn folder_of_install_in(root: &Path, install_id: &str) -> Option<String> {
    // A short or empty id would match anything.
    if install_id.len() < 16 {
        return None;
    }
    let mut holding = with_bridge_in(root).into_iter().map(|p| p.folder).filter(|folder| {
        let Ok(files) = std::fs::read_dir(store_dir(root, folder)) else { return false };
        files.flatten().any(|f| {
            // The store's LOCK file cannot be read while the browser runs.
            f.metadata().is_ok_and(|m| m.is_file() && m.len() <= MAX_STORE_FILE)
                && std::fs::read(f.path()).is_ok_and(|bytes| contains(&bytes, install_id.as_bytes()))
        })
    });
    // A copied profile carries the id with it: two holders name neither, so no chat drives the wrong one.
    match (holding.next(), holding.next()) {
        (Some(only), None) => Some(only),
        _ => None,
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

pub fn folder_of_install(app: App, install_id: &str) -> Option<String> {
    folder_of_install_in(&user_data_dir(app)?, install_id)
}

/// The name a profile goes by until Joe renames it: "Brave Tecnomon".
pub fn default_name_in(root: Option<&Path>, app: App, folder: &str) -> String {
    let label = root.map(listed).unwrap_or_default().into_iter().find(|p| p.folder == folder).map(|p| p.label);
    format!("{} {}", app.label(), label.as_deref().unwrap_or(folder))
}

pub fn default_name(app: App, folder: &str) -> String {
    default_name_in(user_data_dir(app).as_deref(), app, folder)
}

/// Why waiting for `folder` is pointless, when it is: the browser has no such
/// profile (starting it would create one), or the extension was never loaded
/// there. A browser whose files are not where we look passes, so an unusual
/// install still gets its chance to connect.
pub fn cannot_connect_in(root: &Path, folder: &str) -> Option<Unconnectable> {
    let profiles = listed(root);
    if profiles.is_empty() {
        return None;
    }
    if !profiles.iter().any(|p| p.folder == folder) {
        return Some(Unconnectable::NoSuchProfile);
    }
    (!has_bridge_in(root, folder)).then_some(Unconnectable::NoExtension)
}

pub fn cannot_connect(app: App, folder: &str) -> Option<Unconnectable> {
    cannot_connect_in(&user_data_dir(app)?, folder)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unconnectable {
    NoSuchProfile,
    NoExtension,
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// What `user_data_dir` answers in tests; set only under `SINGLETON_TEST_LOCK`.
    pub(crate) static USER_DATA: std::sync::Mutex<Option<(App, PathBuf)>> = std::sync::Mutex::new(None);
    pub(crate) const INSTALL_A: &str = "c85b2e5b-5da0-41c5-98ac-bc88f87d5a03";
    const INSTALL_B: &str = "a464f9c7-2129-4acc-aa82-05be2556c4d8";

    /// A browser's user data folder with Joe's shape: two profiles with the
    /// extension and one without.
    pub(crate) fn fake_user_data() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let state = r#"{"profile":{"info_cache":{"Profile 1":{"name":"Tecnomon"},"Profile 8":{"name":"Work"},"Profile 2":{"name":"TabsLabs"}}}}"#;
        std::fs::write(dir.path().join("Local State"), state).unwrap();
        for (folder, install) in [("Profile 1", INSTALL_A), ("Profile 8", INSTALL_B)] {
            let store = store_dir(dir.path(), folder);
            std::fs::create_dir_all(&store).unwrap();
            std::fs::write(store.join("000003.log"), format!("\x00\x01installId\x26\"{install}\"\x00")).unwrap();
            std::fs::write(store.join("CURRENT"), "MANIFEST-000001\n").unwrap();
        }
        dir
    }

    #[test]
    fn an_install_id_names_the_profile_it_runs_in() {
        let data = fake_user_data();
        assert_eq!(folder_of_install_in(data.path(), INSTALL_A).as_deref(), Some("Profile 1"));
        assert_eq!(folder_of_install_in(data.path(), INSTALL_B).as_deref(), Some("Profile 8"));
        assert_eq!(folder_of_install_in(data.path(), "00000000-0000-0000-0000-000000000000"), None);
        assert_eq!(folder_of_install_in(data.path(), ""), None, "an old extension sends no id");
    }

    #[test]
    fn an_install_id_held_by_two_profiles_names_neither() {
        let data = fake_user_data();
        std::fs::write(store_dir(data.path(), "Profile 8").join("000009.log"), INSTALL_A).unwrap();
        assert_eq!(folder_of_install_in(data.path(), INSTALL_A), None);
    }

    #[test]
    fn only_profiles_with_the_extension_are_listed_under_the_browsers_own_names() {
        let data = fake_user_data();
        let found: Vec<(String, String)> = with_bridge_in(data.path()).into_iter().map(|p| (p.folder, p.label)).collect();
        assert_eq!(found, [("Profile 1".into(), "Tecnomon".into()), ("Profile 8".into(), "Work".into())]);
        assert_eq!(default_name_in(Some(data.path()), App::Brave, "Profile 8"), "Brave Work");
        assert_eq!(default_name_in(None, App::Brave, "Profile 8"), "Brave Profile 8");
    }

    #[test]
    fn a_profile_that_cannot_connect_says_why() {
        let data = fake_user_data();
        assert_eq!(cannot_connect_in(data.path(), "Profile 2"), Some(Unconnectable::NoExtension));
        assert_eq!(cannot_connect_in(data.path(), "Profile 99"), Some(Unconnectable::NoSuchProfile));
        assert_eq!(cannot_connect_in(data.path(), "Profile 1"), None);
        let nowhere = tempfile::tempdir().unwrap();
        assert_eq!(cannot_connect_in(nowhere.path(), "Profile 1"), None, "files we cannot find rule nothing out");
    }
}
