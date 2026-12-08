//! Nightly auto-arm: once a night, at the user's chosen local time, arm the
//! protocol in `ArmMode::Nightly`. Config lives in the settings extra bag under
//! `nightlyWhenDone` (`{ enabled, action, time: "HH:MM" }`), written by the
//! Settings > System view; read fresh every tick so a save applies at once.

use super::snooze::unix_ms_now;
use super::{persist, start, OverdueAction, ProtocolPhase, ProtocolState, TerminalAction};
use crate::state::AppState;
use chrono::{Local, NaiveDate, NaiveDateTime, NaiveTime};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// A longer window would make two nights due at once, re-arming a cancelled run.
const MAX_OVERDUE_HOURS: f64 = 20.0;
const TICK: Duration = Duration::from_secs(30);
/// The run arms this long before the set time, holding until it: that hour is
/// when the reminder card is up and the run can be postponed or cancelled.
const LEAD_MINS: i64 = 60;
/// How late past the set time an arm still happens, for a PC that was asleep or
/// an app that was closed at that exact minute. A strict cutoff replaces this
/// with the cutoff itself. Past it, booting the PC never arms a shutdown.
const GRACE_MINS: i64 = 60;
/// An app started this recently when the arm falls due means the PC was just
/// switched on, so someone is about to use it: the run is postponed instead of
/// shutting it down right after boot. Keyed on the app's own uptime, not the
/// system's: Windows Fast Startup keeps the system uptime counting across a
/// shutdown, so it cannot tell a cold start from an always-on PC.
const RECENT_START: Duration = Duration::from_secs(30 * 60);
/// How long a fresh start postpones the nightly run.
const START_POSTPONE_MINS: i64 = 30;
/// How long a restored run waits before its engine looks at the chats.
const RESTORE_DELAY: Duration = Duration::from_secs(90);

#[derive(Deserialize, Debug, PartialEq)]
#[serde(default)]
struct NightlyConfig {
    enabled: bool,
    action: TerminalAction,
    time: String,
    /// Hours after the arm time before an unfired arm is considered overdue.
    /// Default (3) lands at 05:00 for the default 02:00 arm time.
    #[serde(rename = "overdueHours")]
    overdue_hours: f64,
    /// What to do once overdue: give up (back to normal) or force the action
    /// regardless of busy chats / the user still being at the PC.
    #[serde(rename = "overdueAction")]
    overdue_action: OverdueAction,
}

impl Default for NightlyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            action: TerminalAction::Shutdown,
            time: "02:00".into(),
            overdue_hours: 3.0,
            overdue_action: OverdueAction::Cancel,
        }
    }
}

/// The enabled config's action, time, and overdue plan, or `None` when off,
/// absent, or malformed (a bad value must never arm anything).
fn parse_config(raw: Option<&serde_json::Value>) -> Option<(TerminalAction, NaiveTime, Duration, OverdueAction)> {
    let cfg: NightlyConfig = serde_json::from_value(raw?.clone()).ok()?;
    if !cfg.enabled {
        return None;
    }
    let at = NaiveTime::parse_from_str(&cfg.time, "%H:%M").ok()?;
    let overdue_after = Duration::from_secs_f64(cfg.overdue_hours.clamp(0.0, MAX_OVERDUE_HOURS) * 3600.0);
    Some((cfg.action, at, overdue_after, cfg.overdue_action))
}

/// The night (the date its set time falls on) that is due to arm at `now`, if
/// any. Checks the neighbouring days too, so a time near midnight works.
fn due_night(
    now: NaiveDateTime,
    at: NaiveTime,
    late: chrono::Duration,
    last_armed: Option<NaiveDate>,
) -> Option<NaiveDate> {
    let today = now.date();
    [today.succ_opt(), Some(today), today.pred_opt()].into_iter().flatten().find(|day| {
        let target = day.and_time(at);
        Some(*day) != last_armed && now >= target - chrono::Duration::minutes(LEAD_MINS) && now < target + late
    })
}

fn late_window(overdue_after: Duration, action: OverdueAction) -> chrono::Duration {
    match action {
        OverdueAction::Cancel => chrono::Duration::minutes(GRACE_MINS),
        // At least two ticks, or a zero cutoff could be stepped over.
        OverdueAction::Force => chrono::Duration::seconds(overdue_after.as_secs().max(60) as i64),
    }
}

/// The run a due night starts: held until the set time (`start_ms`), longer if
/// the app has only just started, and never past a strict cutoff.
fn nightly_state(
    action: TerminalAction,
    start_ms: i64,
    off_by_ms: i64,
    strict: bool,
    app_uptime: Duration,
    now_ms: i64,
) -> ProtocolState {
    let mut hold = start_ms;
    if app_uptime < RECENT_START {
        hold = hold.max(now_ms + START_POSTPONE_MINS * 60_000);
    }
    if strict {
        hold = hold.min(off_by_ms);
    }
    ProtocolState {
        nightly: true,
        strict,
        off_by_unix_ms: Some(off_by_ms),
        snoozed_until_unix_ms: (hold > now_ms).then_some(hold),
        ..ProtocolState::watching(action)
    }
}

fn is_live(s: &ProtocolState) -> bool {
    !s.rehearsal && matches!(s.phase, ProtocolPhase::Watching | ProtocolPhase::CountingDown)
}

fn read_config(app: &AppHandle) -> Option<(TerminalAction, NaiveTime, Duration, OverdueAction)> {
    let raw = app.state::<AppState>().settings.lock().unwrap().extra.get("nightlyWhenDone").cloned();
    parse_config(raw.as_ref())
}

fn arm_if_due(app: &AppHandle, app_uptime: Duration) {
    let Some((action, at, overdue_after, overdue_action)) = read_config(app) else {
        // Switched off while a nightly run is up: that run goes too.
        let state = app.state::<AppState>();
        let mut inner = state.when_done.lock().unwrap();
        if inner.state.nightly && is_live(&inner.state) {
            super::disarm(app, &mut inner);
            inner.last_night = None;
        }
        return;
    };
    let now = Local::now().naive_local();
    let strict = overdue_action == OverdueAction::Force;
    let night = {
        let state = app.state::<AppState>();
        let mut inner = state.when_done.lock().unwrap();
        let late = late_window(overdue_after, overdue_action);
        let Some(night) = due_night(now, at, late, inner.last_night) else { return };
        // A strict cutoff takes over a manual run. Otherwise the manual run
        // stands, and only uses the night up once the set time has come.
        if !strict && is_live(&inner.state) {
            if now >= night.and_time(at) {
                inner.last_night = Some(night);
                log::info!("when_done: nightly arm skipped, a when-done run is already armed");
            }
            return;
        }
        inner.last_night = Some(night);
        night
    };
    let now_ms = unix_ms_now();
    let start_ms = now_ms + (night.and_time(at) - now).num_milliseconds();
    let off_by_ms = start_ms + overdue_after.as_millis() as i64;
    log::info!("when_done: nightly arm ({action:?}, {overdue_action:?} {overdue_after:?} after the set time)");
    start(app, nightly_state(action, start_ms, off_by_ms, strict, app_uptime, now_ms), Duration::ZERO);
}

/// See `rehearse_when_done`.
pub(super) fn rehearse(app: &AppHandle) -> Result<ProtocolState, String> {
    if is_live(&app.state::<AppState>().when_done.lock().unwrap().state) {
        return Err("A sleep or shutdown is already armed. Cancel it first.".into());
    }
    let (action, strict) = read_config(app)
        .map_or((TerminalAction::Shutdown, false), |c| (c.0, c.3 == OverdueAction::Force));
    let now_ms = unix_ms_now();
    let state = ProtocolState {
        nightly: true,
        rehearsal: true,
        strict,
        off_by_unix_ms: Some(now_ms + 3 * 60_000),
        snoozed_until_unix_ms: Some(now_ms + 60_000),
        ..ProtocolState::watching(action)
    };
    Ok(start(app, state, Duration::ZERO))
}

/// Start the scheduler loop. Restores what the last app run left, then keeps
/// the saved file fresh. The nightly arm is Windows only: the away gate reads
/// `daemon::idle::idle_secs`, which is 0 elsewhere, so it could never fire.
pub fn spawn(app: AppHandle) {
    let started = Instant::now();
    let saved = persist::load();
    app.state::<AppState>().when_done.lock().unwrap().last_night = saved.last_night;
    if let Some(run) = persist::restorable(&saved, unix_ms_now(), persist::boot_unix_ms()) {
        log::info!("when_done: restored the run armed before the restart");
        start(&app, run, RESTORE_DELAY);
    }
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            if cfg!(windows) {
                arm_if_due(&app, started.elapsed());
            }
            persist::save(&app.state::<AppState>().when_done.lock().unwrap());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn dt(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }

    fn two_am() -> NaiveTime {
        NaiveTime::from_hms_opt(2, 0, 0).unwrap()
    }

    fn hours(h: i64) -> chrono::Duration {
        chrono::Duration::hours(h)
    }

    #[test]
    fn arms_an_hour_early_and_within_the_grace_window() {
        let night = Some(dt("2026-09-30 00:00").date());
        assert_eq!(due_night(dt("2026-09-30 01:00"), two_am(), hours(1), None), night);
        assert_eq!(due_night(dt("2026-09-30 02:59"), two_am(), hours(1), None), night);
        assert_eq!(due_night(dt("2026-09-30 00:59"), two_am(), hours(1), None), None);
        // Booting the PC in the morning must not arm a shutdown.
        assert_eq!(due_night(dt("2026-09-30 09:00"), two_am(), hours(1), None), None);
    }

    #[test]
    fn a_strict_cutoff_still_arms_hours_late_but_never_past_it() {
        let late = late_window(Duration::from_secs(3 * 3600), OverdueAction::Force);
        assert!(due_night(dt("2026-09-30 04:30"), two_am(), late, None).is_some());
        assert_eq!(due_night(dt("2026-09-30 05:00"), two_am(), late, None), None);
    }

    #[test]
    fn arms_once_per_night() {
        let night = dt("2026-09-30 00:00").date();
        assert_eq!(due_night(dt("2026-09-30 02:30"), two_am(), hours(1), Some(night)), None);
        assert_eq!(
            due_night(dt("2026-10-01 01:00"), two_am(), hours(1), Some(night)),
            Some(dt("2026-10-01 00:00").date())
        );
    }

    #[test]
    fn times_near_midnight_work_from_both_sides() {
        let late_at = NaiveTime::from_hms_opt(23, 30, 0).unwrap();
        assert_eq!(due_night(dt("2026-10-01 00:10"), late_at, hours(1), None), Some(dt("2026-09-30 00:00").date()));
        let early_at = NaiveTime::from_hms_opt(0, 30, 0).unwrap();
        assert_eq!(due_night(dt("2026-09-30 23:40"), early_at, hours(1), None), Some(dt("2026-10-01 00:00").date()));
    }

    const MIN: i64 = 60_000;

    #[test]
    fn the_run_holds_until_the_set_time() {
        let up = Duration::from_secs(8 * 3600);
        let s = nightly_state(TerminalAction::Shutdown, 60 * MIN, 240 * MIN, true, up, 0);
        assert_eq!(s.snoozed_until_unix_ms, Some(60 * MIN));
        assert!(s.nightly && s.strict);
    }

    #[test]
    fn a_fresh_start_postpones_a_late_run_but_not_past_a_strict_cutoff() {
        let fresh = Duration::from_secs(60);
        let s = nightly_state(TerminalAction::Shutdown, -MIN, 240 * MIN, false, fresh, 0);
        assert_eq!(s.snoozed_until_unix_ms, Some(30 * MIN));
        let s = nightly_state(TerminalAction::Shutdown, -MIN, 10 * MIN, true, fresh, 0);
        assert_eq!(s.snoozed_until_unix_ms, Some(10 * MIN));
    }

    #[test]
    fn parses_only_an_enabled_well_formed_config() {
        assert_eq!(
            parse_config(Some(&json!({ "enabled": true, "action": "sleep", "time": "01:15" }))),
            Some((
                TerminalAction::Sleep,
                NaiveTime::from_hms_opt(1, 15, 0).unwrap(),
                Duration::from_secs(3 * 3600),
                OverdueAction::Cancel,
            ))
        );
        assert_eq!(
            parse_config(Some(&json!({ "enabled": true }))),
            Some((TerminalAction::Shutdown, two_am(), Duration::from_secs(3 * 3600), OverdueAction::Cancel))
        );
        assert_eq!(parse_config(Some(&json!({ "enabled": false, "time": "02:00" }))), None);
        assert_eq!(parse_config(Some(&json!({ "enabled": true, "time": "2am" }))), None);
        assert_eq!(parse_config(None), None);
    }

    #[test]
    fn parses_overdue_hours_and_action() {
        assert_eq!(
            parse_config(Some(&json!({
                "enabled": true,
                "overdueHours": 1.5,
                "overdueAction": "force",
            }))),
            Some((TerminalAction::Shutdown, two_am(), Duration::from_secs_f64(1.5 * 3600.0), OverdueAction::Force))
        );
        // A negative overdueHours never parses into a negative Duration (which
        // would panic): it floors at zero, meaning "overdue immediately".
        assert_eq!(
            parse_config(Some(&json!({ "enabled": true, "overdueHours": -5 })))
                .map(|(_, _, overdue_after, _)| overdue_after),
            Some(Duration::ZERO)
        );
    }
}
