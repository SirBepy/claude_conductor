//! The host's half of an offloaded sub (`docs/cross-machine-subchats.md`,
//! "Offloading research and test subs"): a read-only sub the home placed here without a
//! project runs in a scratch folder under THIS machine's own home, so the
//! machine never holds a clone of a project just to host a sub. A research sub's folder
//! is empty; a test sub's holds a throwaway copy in `tree` (`snapshot`) and its package
//! caches in `cache` ([`child_env`]), both emptied once it finished ([`wipe`]).
//!
//! The folder is `<home>/conductor-scratch/<sub id>` for the production daemon; any other
//! instance or data folder has a root of its own ([`root_in`]). The sub id is a uuid the
//! daemon parses and re-prints before it is joined to a path, so a peer cannot steer
//! the folder anywhere else, and a path never travels in either direction. The
//! folder goes when its sub ends (`host_actions`) and, for anything a crash or an
//! ended-by-itself sub left, on the watchdog tick ([`sweep`]).
//!
//! Also here: `sub_host_info`, the one question the home asks before it picks this
//! machine (how much disk is free), so a nearly full Mac is never chosen.

use crate::daemon::rpc::{ConnectionContext, Router, RpcError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

const GIB: u64 = 1024 * 1024 * 1024;

/// The free disk the home asks for before it offloads a sub here. A research sub
/// writes next to nothing, but its transcript, a browser profile and a tool's cache
/// do, and the Mac this was built for has 46 GB free in all.
pub const MIN_FREE_BYTES: u64 = 15 * GIB;

/// The least this machine keeps for itself whatever the home asks: `sub_spawn`
/// refuses below it, so a home that skipped or lied in the probe cannot fill the disk.
const HOST_FLOOR_BYTES: u64 = GIB;

/// A folder younger than this is never swept: `sub_spawn` makes it a moment before
/// the sub's row exists, and the sweep must not take it in that gap.
const SWEEP_MIN_AGE: Duration = Duration::from_secs(10 * 60);

const FOLDER: &str = "conductor-scratch";
/// Inside a test sub's folder: the copy of the project, and the sub's working folder.
const TREE: &str = "tree";
/// Inside a test sub's folder: where its package managers keep what they download.
const CACHE: &str = "cache";

/// Env names pointed into a test sub's own folder. Each would otherwise grow this machine's
/// disk for good with every run.
const CACHE_ENVS: [(&str, &str); 15] = [
    ("npm_config_cache", "npm"),
    ("npm_config_store_dir", "pnpm-store"),
    ("pnpm_config_store_dir", "pnpm-store"),
    ("YARN_CACHE_FOLDER", "yarn"),
    ("BUN_INSTALL_CACHE_DIR", "bun"),
    ("PIP_CACHE_DIR", "pip"),
    ("PUB_CACHE", "pub"),
    ("GRADLE_USER_HOME", "gradle"),
    ("CARGO_TARGET_DIR", "cargo-target"),
    ("PLAYWRIGHT_BROWSERS_PATH", "playwright"),
    ("UV_CACHE_DIR", "uv"),
    ("GOCACHE", "go-build"),
    ("COREPACK_HOME", "corepack"),
    ("DENO_DIR", "deno"),
    ("XDG_CACHE_HOME", "xdg"),
];

/// The folder every scratch folder sits in: this daemon's own ([`root_in`]), never a path
/// a peer chose. A test gets one temp folder for the whole process, whatever its environment
/// says, so nothing a test does reaches the real home.
fn root() -> Option<PathBuf> {
    #[cfg(test)]
    {
        static TEST_HOME: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
        Some(TEST_HOME.get_or_init(|| tempfile::tempdir().expect("a temp home")).path().join(FOLDER))
    }
    #[cfg(not(test))]
    {
        let (suffix, data_dir) = (crate::daemon::instance::instance_suffix(), crate::daemon::data_dir_override());
        dirs::home_dir().map(|h| root_in(&h, &suffix, data_dir.as_deref()))
    }
}

/// [`root`] with this daemon's identity passed in, so a test can say what it is. Only the
/// production daemon (no instance suffix, no `CC_DATA_DIR`) gets `<home>/conductor-scratch`:
/// the sweep judges a folder by its own daemon's rows and held list, so a daemon sharing a
/// root with another would delete the other's live folders. A data folder of its own holds its
/// root, and the suffix names it, a debug build's implicit `-dev` included (that daemon keeps
/// its own rows).
fn root_in(home: &Path, suffix: &str, data_dir_override: Option<&str>) -> PathBuf {
    let own_data = data_dir_override.filter(|dir| crate::daemon::names_own_data_dir(Some(dir)));
    own_data.map_or(home, Path::new).join(format!("{FOLDER}{suffix}"))
}

/// `sub_id` itself when it is a uuid in the lowercase hyphenated spelling, else `None`: the
/// only form that is ever joined to a path here. Another spelling of the same uuid would
/// name the same folder while the registry and the held list key the sub by the spelling it
/// was sent in, so the sweep could not tell the folder was live and two subs would share it.
fn canonical(sub_id: &str) -> Option<String> {
    let parsed = uuid::Uuid::parse_str(sub_id).ok()?.hyphenated().to_string();
    (parsed == sub_id).then_some(parsed)
}

/// The scratch folder of `sub_id`, whether or not it exists.
pub fn dir_for(sub_id: &str) -> Option<PathBuf> {
    Some(root()?.join(canonical(sub_id)?))
}

/// Where the copy of a test sub goes inside its scratch folder `dir`.
pub fn tree_in(dir: &Path) -> PathBuf {
    dir.join(TREE)
}

/// Whether `cwd` is the folder of a test sub's copy.
pub fn is_copy(cwd: &Path) -> bool {
    !child_env(cwd).is_empty()
}

/// The extra env of a chat whose folder is a test sub's copy; empty for every other chat.
pub fn child_env(cwd: &Path) -> Vec<(&'static str, PathBuf)> {
    let Some(root) = root() else { return Vec::new() };
    let Some(dir) = cwd.parent() else { return Vec::new() };
    let ours = cwd.file_name().is_some_and(|n| n == TREE)
        && dir.parent() == Some(root.as_path())
        && dir.file_name().and_then(|n| n.to_str()).is_some_and(|n| canonical(n).is_some());
    if !ours {
        return Vec::new();
    }
    CACHE_ENVS.iter().map(|(name, sub)| (*name, dir.join(CACHE).join(sub))).collect()
}

/// Deletes the copy, its build output and its caches from a test sub's folder, leaving an
/// empty `tree`. Returns whether it deleted all there was. A folder with neither (a research sub)
/// is left as it is. The sub cannot be continued afterwards (`resume::prepare_continue`).
pub fn wipe(sub_id: &str) -> bool {
    let Some(dir) = dir_for(sub_id) else { return false };
    // `symlink_metadata` throughout: a link put in place of a folder is removed, never followed.
    if !std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
        return false;
    }
    let (tree, cache) = (dir.join(TREE), dir.join(CACHE));
    let filled = match std::fs::symlink_metadata(&tree) {
        Ok(m) if m.is_dir() => std::fs::read_dir(&tree).is_ok_and(|mut entries| entries.next().is_some()),
        Ok(_) => true,
        Err(_) => false,
    };
    if !filled && std::fs::symlink_metadata(&cache).is_err() {
        return false;
    }
    let mut all = true;
    for path in [&tree, &cache] {
        let Ok(meta) = std::fs::symlink_metadata(path) else { continue };
        let gone = if meta.is_dir() {
            std::fs::remove_dir_all(path)
        } else {
            // A Windows directory link is removed as a directory, any other as a file.
            std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path))
        };
        if let Err(e) = gone {
            // Something of the sub's still holds a file; the next tick tries again.
            log::warn!("subchats: could not empty the copy of {sub_id}: {e}");
            all = false;
        }
    }
    // Not `create_dir_all`: an end or a drop may have removed the sub's whole folder meanwhile.
    match std::fs::create_dir(&tree) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => log::warn!("subchats: could not remake the empty folder of {sub_id}: {e}"),
        _ => {}
    }
    all
}

/// Free bytes on the disk this machine's scratch folders sit on, or `None` when the
/// disk list names none of the folder's parents (the home then counts as unknown, and
/// an unknown figure never offloads).
pub fn free_bytes() -> Option<u64> {
    let probe = root()?;
    free_bytes_at(&probe)
}

fn free_bytes_at(path: &Path) -> Option<u64> {
    let want = norm(path);
    let disks = sysinfo::Disks::new_with_refreshed_list();
    // The disk with the longest mount point that is a prefix of the path: `C:\` and a
    // volume mounted at `C:\data` both match a path under the second, and the second is right.
    disks
        .list()
        .iter()
        .filter(|d| {
            let m = norm(d.mount_point());
            want == m || want.starts_with(&format!("{}/", m.trim_end_matches('/')))
        })
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| d.available_space())
}

/// A path as one lower-case string with `/` separators, so a Windows drive letter's case
/// and the two separators never decide a prefix match.
fn norm(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/").to_lowercase()
}

/// Makes the folder for `sub_id`, or says why not. Refuses when the disk is below
/// [`HOST_FLOOR_BYTES`] (an unknown figure passes: the home's probe already asked).
pub fn create(sub_id: &str) -> Result<PathBuf, String> {
    let dir = dir_for(sub_id).ok_or("a scratch sub needs a session id that is a lowercase hyphenated uuid")?;
    if free_bytes().is_some_and(|free| free < HOST_FLOOR_BYTES) {
        return Err("this machine is nearly out of disk space, so it takes no new sub".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not make the scratch folder: {e}"))?;
    Ok(dir)
}

/// Removes the folder of `sub_id`. A link in its place is taken away without being followed;
/// a folder that is not there is already done. Returns whether anything is left.
pub fn remove(sub_id: &str) -> bool {
    match root() {
        Some(root) => remove_in(&root, sub_id),
        None => false,
    }
}

fn remove_in(root: &Path, sub_id: &str) -> bool {
    let Some(name) = canonical(sub_id) else { return false };
    let dir = root.join(name);
    let Ok(meta) = std::fs::symlink_metadata(&dir) else { return false };
    let gone = if meta.is_dir() { std::fs::remove_dir_all(&dir) } else { std::fs::remove_file(&dir) };
    match gone {
        Ok(()) => false,
        Err(e) => {
            // A child of the sub can still hold the folder open (Windows); the next sweep retries.
            log::warn!("subchats: could not remove the scratch folder of {sub_id}: {e}");
            true
        }
    }
}

/// Removes every scratch folder older than `min_age` whose sub `live` does not name. Returns
/// the ids removed. A name that is not a canonical uuid is not ours and is left alone.
pub fn sweep_with(live: impl Fn(&str) -> bool, min_age: Duration) -> Vec<String> {
    let Some(root) = root() else { return Vec::new() };
    sweep_in(&root, live, min_age)
}

fn sweep_in(root: &Path, live: impl Fn(&str) -> bool, min_age: Duration) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let now = SystemTime::now();
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if canonical(&name).as_deref() != Some(name.as_str()) || live(&name) {
            continue;
        }
        let old_enough = entry
            .metadata()
            .and_then(|m| m.modified())
            .map(|t| now.duration_since(t).map_or(false, |age| age >= min_age))
            .unwrap_or(false);
        if old_enough && !remove_in(root, &name) {
            removed.push(name);
        }
    }
    removed
}

/// [`sweep`] off the async threads (deleting installed dependencies takes a while), one at a
/// time: a tick that finds the last one still deleting does nothing.
pub fn sweep_in_background(state: &std::sync::Arc<crate::daemon::state::DaemonState>) {
    static RUNNING: AtomicBool = AtomicBool::new(false);
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) {
            RUNNING.store(false, Ordering::SeqCst);
        }
    }
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let (state, done) = (state.clone(), Done);
    let run = move || {
        let _done = done;
        sweep(&state);
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => drop(handle.spawn_blocking(run)),
        Err(_) => run(),
    }
}

/// The watchdog tick: a scratch folder whose sub is neither a live row nor waiting in the
/// held list is a leftover and goes, and the copy of a test sub that finished is emptied.
pub fn sweep(state: &crate::daemon::state::DaemonState) -> Vec<String> {
    wipe_finished(state);
    sweep_with(|id| is_live(state, id), SWEEP_MIN_AGE)
}

fn wipe_finished(state: &crate::daemon::state::DaemonState) {
    let Some(root) = root() else { return };
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if is_done(state, &id) && wipe(&id) {
            log::info!("subchats: emptied the copy of the finished sub {id}");
        }
    }
}

/// Finished, with nothing of it left running: no child, no background task, no held start.
fn is_done(state: &crate::daemon::state::DaemonState, sub_id: &str) -> bool {
    state.registry.get(sub_id).is_some_and(|i| i.subchat_finished && !i.busy && !i.local_task_running)
        && !state.sessions.contains_key(sub_id)
        && !crate::daemon::subchats::held::is_held(sub_id)
}

fn is_live(state: &crate::daemon::state::DaemonState, sub_id: &str) -> bool {
    // `chat_live`, not `ended_at` alone: a row can keep its end stamp while a wake runs the chat again.
    crate::daemon::subchats::held::chat_live(state, sub_id) || crate::daemon::subchats::held::is_held(sub_id)
}

/// What the sub is told about where it runs, appended to its first message. The folder is a
/// path on this machine; the home's words about the job stay as they were written.
pub fn first_message_note(dir: &Path) -> String {
    format!(
        "\n\nWhere you run: you were started on another machine to research, in an empty scratch folder at {}. The project's files are not here and nothing in this folder is worth keeping, so work from the brief above (web search and reading pages are what this is for). If the job turns out to need the project's own files, finish and say so in your report instead of guessing.",
        dir.display()
    )
}

/// Registers `sub_host_info` (`M`): this machine's free disk, for a home that is choosing
/// where to run a sub.
pub fn register(router: &mut Router) {
    router.register("sub_host_info", |_params, ctx| async move { info(&ctx).await });
}

async fn info(ctx: &ConnectionContext) -> Result<Value, RpcError> {
    super::host::peer_of(ctx, "sub_host_info")?;
    let free = tokio::task::spawn_blocking(free_bytes).await.map_err(|e| RpcError::internal(e.to_string()))?;
    // `copy`: this build also takes a test sub with a throwaway copy of the project.
    Ok(json!({ "ok": true, "scratch": true, "copy": true, "free_bytes": free }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "11111111-2222-4333-8444-555555555555";

    #[test]
    fn the_folder_is_under_the_root_and_only_for_a_uuid() {
        let dir = dir_for(ID).unwrap();
        assert_eq!(dir.parent().unwrap(), root().unwrap());
        assert!(dir_for("../../etc").is_none());
        assert!(dir_for("").is_none());
        assert!(dir_for("not a uuid").is_none());
        // Another spelling of the same uuid names no folder: the registry keys the sub by the
        // spelling it was sent in, so a folder under a different one could not be matched to it.
        let lettered = "abcdefab-2222-4333-8444-abcdefabcdef";
        assert!(dir_for(lettered).is_some());
        assert!(dir_for(&lettered.to_uppercase()).is_none());
        assert!(dir_for(&format!("{{{lettered}}}")).is_none());
        assert!(dir_for(&lettered.replace('-', "")).is_none());
        assert!(create(&lettered.to_uppercase()).is_err());
    }

    #[test]
    fn create_and_remove_leave_nothing() {
        let id = uuid::Uuid::new_v4().to_string();
        let dir = create(&id).unwrap();
        assert!(dir.is_dir());
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        assert!(!remove(&id), "nothing left");
        assert!(!dir.exists());
        assert!(!remove(&id), "a folder that is not there is already done");
    }

    #[test]
    fn a_sweep_takes_a_dead_subs_folder_and_keeps_a_live_one_and_a_young_one() {
        // A root of its own: the shared test root holds the folders other tests are asserting on.
        let own = tempfile::tempdir().unwrap();
        let root = own.path();
        let (dead, alive, young) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
        let dirs: Vec<PathBuf> = [&dead, &alive, &young].iter().map(|id| root.join(id)).collect();
        for d in &dirs {
            std::fs::create_dir_all(d).unwrap();
        }
        let stray = root.join("not-a-sub-folder");
        std::fs::create_dir_all(&stray).unwrap();
        // Age zero: every folder is old enough, so only `live` decides.
        let removed = sweep_in(root, |id| id == alive, Duration::ZERO);
        assert!(removed.contains(&dead) && removed.contains(&young), "{removed:?}");
        assert!(!dirs[0].exists() && !dirs[2].exists() && dirs[1].is_dir());
        assert!(stray.is_dir(), "a folder that is not a sub's is not ours");
        // With the real minimum age a fresh folder is untouched.
        let fresh = uuid::Uuid::new_v4().to_string();
        std::fs::create_dir_all(root.join(&fresh)).unwrap();
        assert!(sweep_in(root, |_| false, SWEEP_MIN_AGE).iter().all(|id| id != &fresh));
        assert!(root.join(&fresh).is_dir());
    }

    #[test]
    fn another_instance_or_data_folder_never_sweeps_the_production_scratch_folder() {
        let own = tempfile::tempdir().unwrap();
        let (home, data) = (own.path().join("home"), own.path().join("data"));
        let data_dir = data.to_str().unwrap();
        let live = root_in(&home, "", None);
        assert_eq!(live, home.join("conductor-scratch"));
        assert_eq!(root_in(&home, "", Some("")), live, "an empty CC_DATA_DIR is unset");
        assert_eq!(root_in(&home, "-dev", None), home.join("conductor-scratch-dev"));
        assert_eq!(root_in(&home, "", Some(data_dir)), data.join("conductor-scratch"));
        assert_eq!(root_in(&home, "-wdio", Some(data_dir)), data.join("conductor-scratch-wdio"));
        let running = live.join(ID);
        std::fs::create_dir_all(&running).unwrap();
        // Another daemon knows nothing of the production daemon's subs: to it every one is dead.
        for (suffix, dir) in [("-dev", None), ("-wdio", None), ("", Some(data_dir))] {
            sweep_in(&root_in(&home, suffix, dir), |_| false, Duration::ZERO);
            assert!(running.is_dir(), "swept by suffix {suffix:?}, data folder {dir:?}");
        }
    }

    #[test]
    fn only_a_test_subs_copy_gets_its_caches_moved_into_its_folder() {
        let id = uuid::Uuid::new_v4().to_string();
        let dir = dir_for(&id).unwrap();
        let env = child_env(&tree_in(&dir));
        assert_eq!(env.len(), CACHE_ENVS.len());
        assert!(env.iter().all(|(_, path)| path.starts_with(dir.join("cache"))), "{env:?}");
        assert!(child_env(&dir).is_empty(), "a research sub's folder");
        assert!(child_env(Path::new("/somewhere/else/tree")).is_empty(), "a project that happens to be called tree");
        assert!(child_env(&root().unwrap().join("not-a-uuid").join("tree")).is_empty());
    }

    #[test]
    fn a_wipe_leaves_an_empty_tree_and_no_cache_and_spares_a_research_folder() {
        let id = uuid::Uuid::new_v4().to_string();
        let dir = create(&id).unwrap();
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        assert!(!wipe(&id), "no copy: a research sub keeps its folder");
        assert!(dir.join("notes.txt").is_file());
        std::fs::create_dir_all(tree_in(&dir).join("target/debug")).unwrap();
        std::fs::write(tree_in(&dir).join("target/debug/out"), "build").unwrap();
        std::fs::create_dir_all(dir.join("cache/npm")).unwrap();
        assert!(wipe(&id));
        assert!(tree_in(&dir).is_dir() && std::fs::read_dir(tree_in(&dir)).unwrap().next().is_none());
        assert!(!dir.join("cache").exists());
        assert!(!wipe(&id), "nothing left to delete");
        // A sub that deleted its own copy still has its caches taken.
        std::fs::remove_dir_all(tree_in(&dir)).unwrap();
        std::fs::create_dir_all(dir.join("cache/pip")).unwrap();
        assert!(wipe(&id));
        assert!(!dir.join("cache").exists() && tree_in(&dir).is_dir());
        remove(&id);
    }

    #[test]
    fn free_space_is_read_from_the_disk_the_folder_is_on() {
        // The root is a temp folder, which sits on a disk the OS lists.
        assert!(free_bytes().is_some_and(|b| b > 0));
        assert!(free_bytes_at(Path::new("/definitely/not/a/mounted/path/zz")).is_none() || cfg!(unix));
    }

    #[test]
    fn the_note_names_the_folder_and_says_the_project_is_absent() {
        let note = first_message_note(Path::new("/home/x/conductor-scratch/abc"));
        assert!(note.contains("/home/x/conductor-scratch/abc") && note.contains("project's files are not here"), "{note}");
    }
}
