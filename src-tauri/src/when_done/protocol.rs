use serde::{Deserialize, Serialize};
use std::time::Instant;
use tauri::async_runtime::JoinHandle;

/// The terminal action to perform once every session is idle.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = "../../../src/types/ipc.generated.ts")]
pub enum TerminalAction {
    Sleep,
    Shutdown,
}

/// How the protocol was armed. `Nightly` is the unattended scheduled arm: it
/// never auto-answers prompts, never gives up on a long turn, and also waits
/// for the user to have stepped away from the PC.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmMode {
    Manual,
    Nightly,
    /// Settings' Rehearse button: the whole flow, never the terminal action.
    Rehearsal,
}

/// Nightly only: what to do once the overdue cutoff passes without the arm
/// having fired (chats still busy, or the user still at the PC). Read from the
/// `nightlyWhenDone.overdueAction` settings key - never used for a manual arm,
/// which has no cutoff.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OverdueAction {
    Cancel,
    Force,
}

/// Where the protocol currently is in its lifecycle.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "../../../src/types/ipc.generated.ts")]
pub enum ProtocolPhase {
    Disarmed,
    Watching,
    CountingDown,
    Firing,
    /// Aborted without firing: the Watching no-progress guard gave up (todo
    /// 894). Distinct from `Disarmed` so the UI can tell "it tried and gave
    /// up" from "it was never armed" - the two used to be byte-identical.
    GaveUp,
}

/// Snapshot of the protocol, emitted to the frontend each tick.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[ts(export_to = "../../../src/types/ipc.generated.ts")]
pub struct ProtocolState {
    pub action: Option<TerminalAction>,
    pub phase: ProtocolPhase,
    pub countdown_remaining_secs: Option<u32>,
    /// Session ids not yet idle. In the `GaveUp` phase, this is instead
    /// the set of session ids that were still blocking progress when the
    /// Watching loop gave up.
    pub waiting_on: Vec<String>,
    /// Why the protocol gave up, set only when `phase == GaveUp`. `None` for
    /// every other phase.
    #[serde(default)]
    pub gave_up_reason: Option<String>,
    /// Wall-clock end (unix ms) of a manual postpone, for display only; the
    /// engine decides on `WhenDoneInner::snooze_until`. `None` when not snoozed.
    #[serde(default)]
    #[ts(type = "number | null")]
    pub snoozed_until_unix_ms: Option<i64>,
    /// A nightly arm (or a rehearsal of one).
    #[serde(default)]
    pub nightly: bool,
    #[serde(default)]
    pub rehearsal: bool,
    /// Brought back from disk after an app restart.
    #[serde(default)]
    pub restored: bool,
    /// `off_by_unix_ms` is a hard cutoff: the action runs then and a postpone
    /// cannot move it. Only a cancel stops it.
    #[serde(default)]
    pub strict: bool,
    /// The running countdown was forced by the hard cutoff.
    #[serde(default)]
    pub forced: bool,
    /// Nightly cutoff, wall-clock unix ms.
    #[serde(default)]
    #[ts(type = "number | null")]
    pub off_by_unix_ms: Option<i64>,
}

impl ProtocolState {
    pub fn disarmed() -> Self {
        Self {
            action: None,
            phase: ProtocolPhase::Disarmed,
            countdown_remaining_secs: None,
            waiting_on: Vec::new(),
            gave_up_reason: None,
            snoozed_until_unix_ms: None,
            nightly: false,
            rehearsal: false,
            restored: false,
            strict: false,
            forced: false,
            off_by_unix_ms: None,
        }
    }

    /// A fresh Watching state for `action`: no countdown, nobody blocking yet.
    pub fn watching(action: TerminalAction) -> Self {
        Self { action: Some(action), phase: ProtocolPhase::Watching, ..Self::disarmed() }
    }

    /// Aborted without firing: carries the action that was armed (so the UI
    /// can still name it), why it gave up, and which session ids were still
    /// blocking progress.
    pub fn gave_up(action: TerminalAction, reason: impl Into<String>, blocking: Vec<String>) -> Self {
        Self {
            action: Some(action),
            phase: ProtocolPhase::GaveUp,
            countdown_remaining_secs: None,
            waiting_on: blocking,
            gave_up_reason: Some(reason.into()),
            ..Self::disarmed()
        }
    }
}

/// AppState-held protocol state plus a handle to the running engine task.
pub struct WhenDoneInner {
    pub state: ProtocolState,
    pub task: Option<JoinHandle<()>>,
    /// Manual postpone: the engine neither fires nor keeps counting down before
    /// this instant. An `Instant` (not the wall-clock copy in `state`) so a
    /// clock change or a sleep/wake cannot stretch or cut the postpone.
    pub snooze_until: Option<Instant>,
    /// The last night the scheduler used up, persisted so a restart cannot
    /// re-arm a night that was cancelled.
    pub last_night: Option<chrono::NaiveDate>,
}

impl Default for WhenDoneInner {
    fn default() -> Self {
        Self {
            state: ProtocolState::disarmed(),
            task: None,
            snooze_until: None,
            last_night: None,
        }
    }
}
