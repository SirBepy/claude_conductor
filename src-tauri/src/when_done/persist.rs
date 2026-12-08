//! The armed run on disk (`<data_dir>/when-done.json`), so it survives an app
//! restart or rebuild. Restoring is deliberately strict: a run that may be
//! stale is dropped, never fired.

use super::{ProtocolPhase, ProtocolState, WhenDoneInner};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

/// A restart or an update takes seconds to minutes. A longer silence means the
/// app was closed on purpose or the PC was off.
const MAX_GAP_MS: i64 = 15 * 60 * 1000;
const FILE: &str = "when-done.json";

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub(super) struct Saved {
    pub(super) last_night: Option<NaiveDate>,
    run: Option<ProtocolState>,
    /// When the app last wrote this, its sign of life.
    seen_unix_ms: i64,
}

fn snapshot(inner: &WhenDoneInner, now_ms: i64) -> Saved {
    let live = matches!(inner.state.phase, ProtocolPhase::Watching | ProtocolPhase::CountingDown);
    Saved {
        last_night: inner.last_night,
        run: (live && !inner.state.rehearsal).then(|| inner.state.clone()),
        seen_unix_ms: now_ms,
    }
}

/// Only the installed app owns the file. A debug build or a test instance on the
/// live data folder would restore the live run against its own, empty chat list
/// and shut the PC down over working chats.
fn disabled() -> bool {
    cfg!(any(test, debug_assertions)) || std::env::var("CC_DAEMON_INSTANCE").is_ok_and(|v| !v.is_empty())
}

pub(super) fn save(inner: &WhenDoneInner) {
    if disabled() {
        return;
    }
    let saved = snapshot(inner, super::snooze::unix_ms_now());
    let result = crate::settings::paths::data_dir().and_then(|dir| {
        let tmp = dir.join(format!("{FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec(&saved)?)?;
        std::fs::rename(tmp, dir.join(FILE))?;
        Ok(())
    });
    if let Err(e) = result {
        log::warn!("when_done: could not save {FILE}: {e}");
    }
}

/// An absent or unreadable file restores nothing.
pub(super) fn load() -> Saved {
    if disabled() {
        return Saved::default();
    }
    crate::settings::paths::data_dir()
        .ok()
        .and_then(|dir| std::fs::read(dir.join(FILE)).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// When this Windows session began. Fast Startup keeps `boot_time` counting
/// across a shutdown, but explorer starts again, so the later of the two wins.
pub(super) fn boot_unix_ms() -> i64 {
    let mut secs = sysinfo::System::boot_time();
    if cfg!(windows) {
        let mut sys = sysinfo::System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All);
        let shell = sys
            .processes()
            .values()
            .filter(|p| p.name().eq_ignore_ascii_case("explorer.exe"))
            .map(|p| p.start_time())
            .min();
        secs = secs.max(shell.unwrap_or(0));
    }
    secs as i64 * 1000
}

/// The run to start again, if it is still safe: the PC has not rebooted, the app
/// was gone only briefly, and the run's cutoff has not passed.
pub(super) fn restorable(saved: &Saved, now_ms: i64, boot_ms: i64) -> Option<ProtocolState> {
    let run = saved.run.as_ref()?;
    let gap = now_ms - saved.seen_unix_ms;
    // A "give up" cutoff moves past a postpone (the engine's grace), a strict one never does.
    let cutoff = run.off_by_unix_ms.map(|off_by| match run.snoozed_until_unix_ms {
        Some(until) if !run.strict => off_by.max(until + 10 * 60 * 1000),
        _ => off_by,
    });
    let stale = boot_ms > saved.seen_unix_ms
        || !(0..=MAX_GAP_MS).contains(&gap)
        || cutoff.is_some_and(|cutoff| now_ms >= cutoff);
    if stale {
        log::info!("when_done: dropped the saved run as stale (away {gap} ms)");
        return None;
    }
    Some(ProtocolState {
        phase: ProtocolPhase::Watching,
        countdown_remaining_secs: None,
        waiting_on: Vec::new(),
        forced: false,
        restored: true,
        ..run.clone()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::when_done::TerminalAction;

    const MIN: i64 = 60_000;

    fn saved(off_by: Option<i64>) -> Saved {
        let mut inner = WhenDoneInner::default();
        inner.state = ProtocolState {
            phase: ProtocolPhase::CountingDown,
            off_by_unix_ms: off_by,
            ..ProtocolState::watching(TerminalAction::Shutdown)
        };
        snapshot(&inner, 100 * MIN)
    }

    #[test]
    fn a_quick_restart_brings_the_run_back_watching() {
        let run = restorable(&saved(Some(200 * MIN)), 105 * MIN, 0).expect("restored");
        assert_eq!(run.phase, ProtocolPhase::Watching);
        assert!(run.restored);
    }

    #[test]
    fn a_stale_run_is_never_restored() {
        assert!(restorable(&saved(None), 116 * MIN, 0).is_none(), "app gone too long");
        assert!(restorable(&saved(None), 105 * MIN, 101 * MIN).is_none(), "PC rebooted");
        assert!(restorable(&saved(Some(104 * MIN)), 105 * MIN, 0).is_none(), "past its cutoff");
        assert!(restorable(&saved(None), 90 * MIN, 0).is_none(), "clock went backwards");
    }

    #[test]
    fn a_rehearsal_and_a_fired_run_are_not_saved() {
        let mut inner = WhenDoneInner::default();
        inner.state = ProtocolState { rehearsal: true, ..ProtocolState::watching(TerminalAction::Sleep) };
        assert!(snapshot(&inner, 0).run.is_none());
        inner.state = ProtocolState { phase: ProtocolPhase::Firing, ..ProtocolState::watching(TerminalAction::Sleep) };
        assert!(snapshot(&inner, 0).run.is_none());
    }
}
