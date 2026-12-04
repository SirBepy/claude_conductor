//! Placing a read-only research or test sub on a paired machine without the main chat
//! naming one (`docs/cross-machine-subchats.md`, "Offloading research and test subs";
//! pc-1782).
//!
//! A sub is offloaded only when every one of these holds, and the spawn is a plain local
//! one in every other case, with no error and no wait beyond one short probe:
//! - Settings' offload switch is on (off by default),
//! - the brief is a reader (`writes` false), not a gate, not `plain`, not `continue_from`,
//!   not given a `machine_cwd` and not asked for a worktree,
//! - the main chat marked it itself (Joe, 2026-12-04): `kind` research with no project
//!   files named, or `kind` test with no `after` (a copy taken now would miss what it
//!   waits for) in a project that may be copied (`snapshot::source`),
//! - the caller is a main chat with Use subchats on,
//! - a paired machine is online and says it has at least [`scratch::MIN_FREE_BYTES`] free.
//!
//! The sub then runs in a scratch folder on that machine (`scratch`), empty for research
//! and holding a throwaway copy of the project for a test, never in a clone of the
//! project, so the other machine keeps nothing.

use super::{scratch, snapshot, spawn};
use crate::daemon::machines::{client_for, PeerMachine};
use crate::daemon::state::DaemonState;
use crate::daemon::subchats::SubchatArgs;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Settings key of the switch. Off until the Mac acceptance of pc-1782 has passed: a sub
/// there runs without this machine's installed dependencies and git-ignored files.
pub const SETTING_KEY: &str = "offloadReadOnlySubs";

/// How long the home waits for a machine's answer to the free-disk question. A machine that
/// is online but not answering costs the spawn this much once, then the spawn runs here.
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// Whether the switch is on.
pub fn enabled(state: &DaemonState) -> bool {
    state.settings.snapshot().extra.get(SETTING_KEY).and_then(Value::as_bool).unwrap_or(false)
}

/// What an offloaded sub gets on the other machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
    /// An empty folder: research that needs nothing from the project.
    Research,
    /// A throwaway copy of the project: a test run that changes nothing.
    Test,
}

/// Where this brief may go, from its arguments alone. `kind` has to be named by the main
/// chat: the kind the app derives for a plain reader is also "research", and most of those
/// read the project's code.
pub fn eligible(args: &SubchatArgs) -> Option<Placement> {
    let blank = |v: &Option<String>| v.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none();
    let stays = args.writes != Some(false)
        || args.gate == Some(true)
        || args.plain == Some(true)
        || args.worktree == Some(true)
        || !blank(&args.continue_from)
        || !blank(&args.machine_cwd);
    if stays {
        return None;
    }
    match args.kind.as_deref().and_then(crate::daemon::subchats::kind::normalize)? {
        // `files` names paths a sub means to read, so a brief that lists some wants the project.
        "research" if args.files.iter().flatten().all(|f| f.trim().is_empty()) => Some(Placement::Research),
        "test" if blank(&args.after) => Some(Placement::Test),
        _ => None,
    }
}

/// The online machine with the most free disk of those that report at least `min_free`, or
/// `None`. A machine that is offline, does not answer, or does not know the question (an
/// older build) is passed over, as is one whose build takes no copy when `copy` is needed.
pub async fn pick(state: &Arc<DaemonState>, min_free: u64, copy: bool) -> Option<PeerMachine> {
    let registry = state.machines.get()?;
    let mut best: Option<(u64, PeerMachine)> = None;
    for peer in registry.peers() {
        if !state.mirror.is_online(&peer.machine_id) {
            continue;
        }
        let Ok(client) = client_for(state, &peer).await else { continue };
        let Ok(reply) = client.call_with_timeout("sub_host_info", json!({}), PROBE_TIMEOUT).await else { continue };
        let says = |key: &str| reply.get(key).and_then(Value::as_bool) == Some(true);
        if !says("scratch") || (copy && !says("copy")) {
            continue;
        }
        let Some(free) = reply.get("free_bytes").and_then(Value::as_u64).filter(|f| *f >= min_free) else { continue };
        if best.as_ref().map_or(true, |(b, _)| free > *b) {
            best = Some((free, peer));
        }
    }
    best.map(|(_, peer)| peer)
}

/// What `spawn_chat` hands over: the call as the main chat made it, with no `machine`.
pub struct Call<'a> {
    pub caller: &'a str,
    /// The `cwd` the call named: the folder a test sub's copy is taken from.
    pub cwd: &'a str,
    pub prompt: Option<&'a str>,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub name: Option<&'a str>,
    pub args: &'a SubchatArgs,
}

/// The tool's body when the sub was placed on another machine (or failed in a way a local
/// spawn must not repeat), `None` when it should run here.
pub async fn try_offload(state: &Arc<DaemonState>, call: Call<'_>, accounts: &[crate::accounts::Account]) -> Option<Value> {
    if !enabled(state) {
        return None;
    }
    try_offload_with(state, call, accounts, free_disk_bar()).await
}

/// The free-disk bar of the real entry point. A test thread may lower it so the test does not
/// depend on how full the disk of the machine running it is.
fn free_disk_bar() -> u64 {
    #[cfg(test)]
    if let Some(bar) = TEST_BAR.with(std::cell::Cell::get) {
        return bar;
    }
    scratch::MIN_FREE_BYTES
}

#[cfg(test)]
thread_local! {
    static TEST_BAR: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

/// Sets the bar for `try_offload` on this thread (tests run one thread per test).
#[cfg(test)]
pub(crate) fn set_test_bar(bar: u64) {
    TEST_BAR.with(|b| b.set(Some(bar)));
}

/// [`try_offload`] with the switch taken as read and the free-disk bar passed in.
pub(crate) async fn try_offload_with(state: &Arc<DaemonState>, call: Call<'_>, accounts: &[crate::accounts::Account], min_free: u64) -> Option<Value> {
    let placement = eligible(call.args)?;
    if !crate::sessions::chat_config::get(call.caller).is_some_and(|c| c.subchats_on) {
        return None;
    }
    // Checked before any machine is asked: a project that stays here costs no probe.
    let folder = match placement {
        Placement::Research => spawn::Folder::Empty,
        Placement::Test => match copy_source(state, &call).await {
            Ok(top) => spawn::Folder::Copy(top),
            Err(why) => {
                log::info!("subchats: a test sub runs here, its project is not copied: {why}");
                return None;
            }
        },
    };
    let peer = pick(state, min_free, placement == Placement::Test).await?;
    let request = spawn::Request {
        caller: call.caller,
        cwd: call.cwd,
        prompt: call.prompt,
        model: call.model,
        effort: call.effort,
        name: call.name,
        args: call.args,
    };
    match spawn::spawn_remote_outcome(state, &peer, request, folder, accounts).await {
        spawn::Outcome::Done(body) => Some(body),
        spawn::Outcome::NotASub => None,
        spawn::Outcome::Failed(body) => {
            // The brief itself may be what is wrong (a thin one): the local spawn says so in its
            // own words. Anything else (a host that went to sleep between the probe and the
            // call) is the silent fall back this feature promises.
            log::info!("subchats: offloading a sub to {} failed, running it here: {}", peer.label, body["error"].as_str().unwrap_or("no reason given"));
            None
        }
    }
}

/// The checkout a test sub's copy is taken from: the folder the call names, under the same
/// guard a local sub has (its caller's project or a known one).
async fn copy_source(state: &Arc<DaemonState>, call: &Call<'_>) -> Result<PathBuf, String> {
    let caller_cwd = state.registry.get(call.caller).map(|i| i.cwd).ok_or("unknown caller session")?;
    let dir = crate::daemon::methods::spawn_chat::resolve_target_cwd(&caller_cwd, Path::new(call.cwd), &state.settings.snapshot().projects)?;
    tokio::task::spawn_blocking(move || snapshot::source(&dir)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reader(kind: &str) -> SubchatArgs {
        SubchatArgs { task: Some("t".into()), goal: Some("g".into()), done_when: Some("d".into()), writes: Some(false), kind: Some(kind.into()), ..Default::default() }
    }

    #[test]
    fn only_a_reader_the_main_chat_marked_research_or_test_may_leave() {
        assert_eq!(eligible(&reader("research")), Some(Placement::Research));
        assert_eq!(eligible(&reader(" Test ")), Some(Placement::Test));
        assert_eq!(eligible(&SubchatArgs { files: Some(vec!["  ".into()]), ..reader("research") }), Some(Placement::Research), "blank file names are no names");
        assert_eq!(eligible(&SubchatArgs { files: Some(vec!["src/lib.rs".into()]), ..reader("test") }), Some(Placement::Test), "a copy has the files");
        assert_eq!(eligible(&SubchatArgs { after: Some("build".into()), ..reader("research") }), Some(Placement::Research));
        let no = |a: SubchatArgs| assert_eq!(eligible(&a), None, "{a:?}");
        no(SubchatArgs { kind: None, ..reader("research") });
        no(reader("review"));
        no(reader("wizard"));
        no(SubchatArgs { files: Some(vec!["src/lib.rs".into()]), ..reader("research") });
        no(SubchatArgs { after: Some("build".into()), ..reader("test") });
        for kind in ["research", "test"] {
            no(SubchatArgs { writes: Some(true), files: Some(vec!["a.rs".into()]), ..reader(kind) });
            no(SubchatArgs { writes: None, ..reader(kind) });
            no(SubchatArgs { gate: Some(true), ..reader(kind) });
            no(SubchatArgs { plain: Some(true), ..reader(kind) });
            no(SubchatArgs { worktree: Some(true), ..reader(kind) });
            no(SubchatArgs { continue_from: Some("old".into()), ..reader(kind) });
            no(SubchatArgs { machine_cwd: Some("/x".into()), ..reader(kind) });
        }
    }

    #[test]
    fn the_switch_is_off_until_it_is_set() {
        use crate::daemon::session::new_session_map;
        use crate::daemon::settings_cache::SettingsCache;
        let off = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        assert!(!enabled(&off));
        let mut settings = crate::types::Settings::default();
        settings.extra.insert(SETTING_KEY.into(), json!(true));
        assert!(enabled(&DaemonState::new(new_session_map(), SettingsCache::new(settings))));
        let mut settings = crate::types::Settings::default();
        settings.extra.insert(SETTING_KEY.into(), json!("yes"));
        assert!(!enabled(&DaemonState::new(new_session_map(), SettingsCache::new(settings))), "only a real true counts");
    }
}
