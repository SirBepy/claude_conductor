//! The direct-path strike ladder (docs/architecture/bridge-v2-design.md,
//! section 5): how often a PC's direct path went deaf, how long it stays off
//! limits for that, and the probation that follows. Process memory only, keyed
//! by the PC's endpoint id: a tunnel restarted for the same PC keeps its
//! strikes, a restarted app starts clean.
//!
//! Time is passed in (the tunnel's wall clock) so a test never waits.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use iroh::EndpointId;

/// The quarantine per standing strike, first to fourth; a later one stays on the
/// last rung.
pub(crate) const LADDER: [Duration; 4] = [Duration::from_secs(10 * 60), Duration::from_secs(60 * 60), Duration::from_secs(6 * 60 * 60), Duration::from_secs(24 * 60 * 60)];

/// How long a connection on probation has to hold the direct path to clear a
/// strike (`quiet_watch.rs` counts it in watchdog ticks).
pub(crate) const PROBATION: Duration = Duration::from_secs(2 * 60);

/// How long after a strike a dial that reaches nothing still takes it back: the
/// redial follows the verdict at once and gives up within seconds.
const REDIAL_WINDOW: Duration = Duration::from_secs(30);

/// At most this many strikes are taken back within `EXCUSE_WINDOW`: a deaf path
/// whose relay redial is merely slow looks like a lost network every time, and
/// would otherwise be dialed direct for ever.
const MAX_EXCUSES: usize = 3;
const EXCUSE_WINDOW: Duration = Duration::from_secs(60 * 60);

/// A wall clock found set back further than this since the record was last read
/// ends its quarantine for good: a clock corrected by a day must not stretch it
/// by one, nor bring it back later.
const CLOCK_SLACK: Duration = Duration::from_secs(60);

/// What the ladder says about a PC's direct path now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Stage {
    /// Direct is allowed and judged by the normal limits.
    Clear,
    /// Connections are bound relay-only.
    Quarantined,
    /// The quarantine is over and direct has yet to prove itself.
    Probation,
}

/// One rung climbed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Strike {
    /// Strikes standing, this one included.
    pub strikes: usize,
    pub quarantine: Duration,
    pub failed_probation: bool,
}

struct Record {
    strikes: usize,
    until: SystemTime,
    /// The clock when the record was last read.
    seen: SystemTime,
    /// A clean window is still owed for the last quarantine.
    owed: bool,
    /// What the newest strike replaced, until a dial has said whether the PC can
    /// be reached at all.
    undo: Option<Undo>,
    /// When strikes were taken back, those within `EXCUSE_WINDOW` of the newest
    /// strike.
    excused: Vec<SystemTime>,
}

struct Undo {
    at: SystemTime,
    strikes: usize,
    until: SystemTime,
    owed: bool,
}

impl Record {
    fn stage(&mut self, now: SystemTime) -> Stage {
        if self.seen.duration_since(now).is_ok_and(|back| back > CLOCK_SLACK) {
            self.until = now;
        }
        self.seen = now;
        // With the first strike taken back nothing stands, so `until` says nothing
        // even when the clock reads earlier than it.
        if self.strikes > 0 && now < self.until {
            Stage::Quarantined
        } else if self.owed {
            Stage::Probation
        } else {
            Stage::Clear
        }
    }
}

pub(crate) struct PathStrikes {
    ladder: [Duration; 4],
    records: Mutex<HashMap<EndpointId, Record>>,
}

impl Default for PathStrikes {
    fn default() -> Self {
        Self::with_ladder(LADDER)
    }
}

impl PathStrikes {
    /// A ladder of other lengths, so a test need not wait the real ones.
    pub(crate) fn with_ladder(ladder: [Duration; 4]) -> Self {
        Self { ladder, records: Mutex::default() }
    }

    fn records(&self) -> std::sync::MutexGuard<'_, HashMap<EndpointId, Record>> {
        self.records.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub(crate) fn stage(&self, pc: &EndpointId, now: SystemTime) -> Stage {
        self.records().get_mut(pc).map_or(Stage::Clear, |record| record.stage(now))
    }

    #[cfg(test)]
    pub(crate) fn count(&self, pc: &EndpointId) -> usize {
        self.records().get(pc).map_or(0, |record| record.strikes)
    }

    /// The direct path to `pc` went deaf. `None` when its quarantine is already
    /// running: a second connection that saw the same deaf spell restarts the
    /// wait and climbs no rung.
    pub(crate) fn strike(&self, pc: &EndpointId, now: SystemTime) -> Option<Strike> {
        let mut records = self.records();
        let record = records.entry(*pc).or_insert(Record { strikes: 0, until: now, seen: now, owed: false, undo: None, excused: Vec::new() });
        let stage = record.stage(now);
        if stage != Stage::Quarantined {
            record.excused.retain(|at| now.duration_since(*at).is_ok_and(|since| since < EXCUSE_WINDOW));
            record.undo = (record.excused.len() < MAX_EXCUSES).then_some(Undo { at: now, strikes: record.strikes, until: record.until, owed: record.owed });
            record.strikes = (record.strikes + 1).min(self.ladder.len());
        }
        let quarantine = self.ladder[record.strikes - 1];
        record.until = now + quarantine;
        record.owed = true;
        (stage != Stage::Quarantined).then(|| Strike { strikes: record.strikes, quarantine, failed_probation: stage == Stage::Probation })
    }

    /// A dial reached `pc`, so its newest strike stands.
    pub(crate) fn reached(&self, pc: &EndpointId) {
        if let Some(record) = self.records().get_mut(pc) {
            record.undo = None;
        }
    }

    /// A relay-only dial reached nothing. Right after a strike that means the
    /// network was gone, not the direct path deaf (a deaf one still redials over
    /// the relay, in under half a second on 2026-12-01), so the strike is taken
    /// back.
    /// Returns how many stand after it, `None` when none was taken back.
    pub(crate) fn unreached(&self, pc: &EndpointId, now: SystemTime) -> Option<usize> {
        let mut records = self.records();
        let record = records.get_mut(pc)?;
        let undo = record.undo.take()?;
        if !now.duration_since(undo.at).is_ok_and(|since| since <= REDIAL_WINDOW) {
            return None;
        }
        record.strikes = undo.strikes;
        record.until = undo.until;
        record.owed = undo.owed;
        record.excused.push(now);
        Some(record.strikes)
    }

    /// A connection held the direct path through a probation: one strike clears.
    /// Returns how many stand after it, `None` when no probation was running.
    pub(crate) fn passed(&self, pc: &EndpointId, now: SystemTime) -> Option<usize> {
        let mut records = self.records();
        let record = records.get_mut(pc)?;
        if record.stage(now) != Stage::Probation {
            return None;
        }
        record.strikes -= 1;
        record.owed = false;
        let left = record.strikes;
        if left == 0 {
            records.remove(pc);
        }
        Some(left)
    }
}

/// One ladder per process.
pub(crate) fn global() -> Arc<PathStrikes> {
    static STRIKES: OnceLock<Arc<PathStrikes>> = OnceLock::new();
    STRIKES.get_or_init(Default::default).clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::id;

    const MIN: u64 = 60;
    const HOUR: u64 = 60 * MIN;

    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000 + secs)
    }

    #[test]
    fn strike_ladder_10m_1h_6h_24h() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        assert_eq!(strikes.stage(&pc, at(0)), Stage::Clear);
        let mut now = 0;
        for (n, secs) in [(1, 10 * MIN), (2, HOUR), (3, 6 * HOUR), (4, 24 * HOUR), (4, 24 * HOUR)] {
            let strike = strikes.strike(&pc, at(now)).expect("a rung");
            assert_eq!((strike.strikes, strike.quarantine), (n, Duration::from_secs(secs)));
            assert_eq!(strikes.stage(&pc, at(now + secs - 1)), Stage::Quarantined, "rung {n}");
            assert_eq!(strikes.stage(&pc, at(now + secs)), Stage::Probation, "rung {n}");
            now += secs;
        }
        assert_eq!(strikes.stage(&id(2), at(0)), Stage::Clear, "another PC has its own ladder");
    }

    #[test]
    fn a_second_verdict_in_a_running_quarantine_restarts_it_without_a_rung() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        strikes.strike(&pc, at(0)).expect("first");
        assert_eq!(strikes.strike(&pc, at(5 * MIN)), None);
        assert_eq!(strikes.count(&pc), 1);
        assert_eq!(strikes.stage(&pc, at(14 * MIN)), Stage::Quarantined);
        assert_eq!(strikes.stage(&pc, at(15 * MIN)), Stage::Probation);
    }

    #[test]
    fn a_clock_set_back_does_not_stretch_a_quarantine() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        let day = 24 * HOUR;
        strikes.strike(&pc, at(day)).expect("first");
        assert_eq!(strikes.stage(&pc, at(day - 5)), Stage::Quarantined, "a small correction changes nothing");
        assert_eq!(strikes.stage(&pc, at(0)), Stage::Probation, "a day back ends it");
        assert_eq!(strikes.stage(&pc, at(day)), Stage::Probation, "for good, wherever the clock goes next");
        assert_eq!(strikes.passed(&pc, at(day + 1)), Some(0));
    }

    #[test]
    fn a_strike_whose_redial_reaches_nothing_is_taken_back() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        assert_eq!(strikes.unreached(&pc, at(0)), None, "nothing to take back");
        strikes.strike(&pc, at(0)).expect("first");
        assert_eq!(strikes.unreached(&pc, at(3)), Some(0));
        assert_eq!(strikes.stage(&pc, at(3)), Stage::Clear);
        assert_eq!(strikes.unreached(&pc, at(4)), None, "once per strike");
    }

    #[test]
    fn a_failed_probation_taken_back_is_still_owed() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        strikes.strike(&pc, at(0)).expect("first");
        strikes.reached(&pc);
        strikes.strike(&pc, at(10 * MIN)).expect("failed probation");
        assert_eq!(strikes.unreached(&pc, at(10 * MIN + 3)), Some(1));
        assert_eq!(strikes.stage(&pc, at(10 * MIN + 3)), Stage::Probation);
    }

    #[test]
    fn a_strike_stands_once_the_pc_was_reached_or_the_redial_came_late() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        strikes.strike(&pc, at(0)).expect("first");
        strikes.reached(&pc);
        assert_eq!(strikes.unreached(&pc, at(3)), None, "the relay redial got through: the path was deaf");
        let later = id(2);
        strikes.strike(&later, at(0)).expect("first");
        assert_eq!(strikes.unreached(&later, at(MIN)), None, "too long after to say anything about the verdict");
        assert_eq!(strikes.stage(&later, at(MIN)), Stage::Quarantined);
    }

    /// Flaky Wi-Fi (Z Flip4, 2026-12-03): a second cut 55 s after the first
    /// one was excused is another network drop, not a loop.
    #[test]
    fn a_second_network_drop_a_minute_later_is_taken_back_too() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        strikes.strike(&pc, at(0)).expect("first");
        strikes.unreached(&pc, at(3)).expect("taken back");
        strikes.strike(&pc, at(58)).expect("again");
        assert_eq!(strikes.unreached(&pc, at(61)), Some(0));
    }

    /// A deaf path whose relay redial is merely slow must not be excused for
    /// ever, however far apart its verdicts fall: the ladder still climbs.
    #[test]
    fn only_three_strikes_are_taken_back_in_an_hour() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        for now in [0, 4 * MIN, 8 * MIN] {
            strikes.strike(&pc, at(now)).expect("a rung");
            assert_eq!(strikes.unreached(&pc, at(now + 3)), Some(0), "at {now}");
        }
        strikes.strike(&pc, at(12 * MIN)).expect("fourth");
        assert_eq!(strikes.unreached(&pc, at(12 * MIN + 3)), None);
        assert_eq!(strikes.count(&pc), 1);
        let free = 70 * MIN;
        strikes.strike(&pc, at(free)).expect("a later one");
        assert_eq!(strikes.unreached(&pc, at(free + 3)), Some(1), "long enough after, a network drop is excused again");
    }

    #[test]
    fn a_strike_after_a_withdrawal_survives_a_clock_nudged_back() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        strikes.strike(&pc, at(100)).expect("first");
        strikes.unreached(&pc, at(103)).expect("taken back");
        assert_eq!(strikes.stage(&pc, at(95)), Stage::Clear, "nothing stands, so nothing is quarantined");
        assert_eq!(strikes.strike(&pc, at(95)).expect("a rung").strikes, 1);
    }

    #[test]
    fn a_passed_probation_clears_one_strike_and_a_failed_one_climbs() {
        let strikes = PathStrikes::default();
        let pc = id(1);
        assert_eq!(strikes.passed(&pc, at(0)), None, "nothing to pass");
        strikes.strike(&pc, at(0)).expect("first");
        assert_eq!(strikes.passed(&pc, at(MIN)), None, "a quarantine is not a probation");
        let second = strikes.strike(&pc, at(10 * MIN)).expect("second");
        assert!(second.failed_probation);
        assert_eq!(second.strikes, 2);
        let free = 10 * MIN + HOUR;
        assert_eq!(strikes.passed(&pc, at(free)), Some(1));
        assert_eq!(strikes.stage(&pc, at(free)), Stage::Clear);
        assert_eq!(strikes.passed(&pc, at(free)), None, "one clear per quarantine");
        let next = strikes.strike(&pc, at(free + MIN)).expect("third verdict");
        assert_eq!((next.strikes, next.failed_probation), (2, false), "the rung above the strike that stands");
        assert_eq!(strikes.passed(&pc, at(free + MIN + HOUR)), Some(1));
        strikes.strike(&pc, at(free + 2 * HOUR)).expect("again");
        assert_eq!(strikes.passed(&pc, at(free + 3 * HOUR)), Some(1));
    }
}
