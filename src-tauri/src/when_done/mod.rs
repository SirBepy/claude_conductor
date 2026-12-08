//! "Do-X-when-all-sessions-idle" protocol engine.
//!
//! Lives in the Tauri MAIN process (not the daemon). One armed protocol at a
//! time. When armed, a background tokio task:
//!   1. Watches every live session and auto-resolves any blocking prompt
//!      (permission -> allow as-is, question -> first/default option).
//!   2. Once all sessions are idle, counts down 30s, then fires the terminal
//!      action (sleep / shutdown). Chats are never closed.
//!
//! A nightly arm (`nightly.rs`, `ArmMode::Nightly`) skips the prompt
//! auto-resolve, and also waits for the user to be away.
//!
//! Cancellation and a no-progress runaway guard keep the task from spinning
//! forever. Every tick emits the current `ProtocolState` to
//! all windows on the `when-done-state` event.

mod protocol;
mod actions;
mod deps;
mod engine;
mod idle;
mod nightly;
mod persist;
mod scope;
mod snooze;

pub use protocol::{ArmMode, TerminalAction, ProtocolPhase, ProtocolState, WhenDoneInner, OverdueAction};
pub use nightly::spawn as spawn_nightly_scheduler;
use engine::{run_engine, update_and_emit};
pub(crate) use engine::Overdue;

use crate::state::AppState;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// Arm the protocol: set the action, spawn the engine task (aborting any
/// existing one first), and return the new state.
#[tauri::command]
pub async fn arm_when_done(
    action: TerminalAction,
    app: AppHandle,
) -> Result<ProtocolState, String> {
    Ok(start(&app, ProtocolState::watching(action), Duration::ZERO))
}

/// The one way a run starts (manual, nightly, rehearsal, restored): `initial`
/// says everything about it. `delay` keeps the engine off a restored run until
/// the chat list has had time to load.
pub(crate) fn start(app: &AppHandle, initial: ProtocolState, delay: Duration) -> ProtocolState {
    let state = app.state::<AppState>();
    let mode = if initial.rehearsal {
        ArmMode::Rehearsal
    } else if initial.nightly {
        ArmMode::Nightly
    } else {
        ArmMode::Manual
    };
    let now_ms = snooze::unix_ms_now();
    let overdue = initial.off_by_unix_ms.map(|off_by| Overdue {
        deadline: Instant::now() + Duration::from_millis(u64::try_from(off_by - now_ms).unwrap_or(0)),
        action: if initial.strict { OverdueAction::Force } else { OverdueAction::Cancel },
    });
    let (action, restored) = (initial.action, initial.restored);
    let new_state = {
        let mut inner = state.when_done.lock().unwrap();
        if let Some(handle) = inner.task.take() {
            handle.abort();
        }
        let until = initial.snoozed_until_unix_ms.unwrap_or(0);
        inner.state = initial;
        snooze::hold_until(&mut inner, Instant::now(), now_ms, until);
        persist::save(&inner);
        if let Some(action) = action {
            let app_for_task = app.clone();
            inner.task = Some(tauri::async_runtime::spawn(async move {
                let before = snooze::unix_ms_now();
                tokio::time::sleep(delay).await;
                // The engine's own sleep check only starts once it runs.
                if snooze::unix_ms_now() - before > delay.as_millis() as i64 + engine::STALE_GAP_MS {
                    update_and_emit(&app_for_task, |s| *s = ProtocolState::disarmed());
                    return;
                }
                run_engine(app_for_task, action, mode, overdue, restored).await;
            }));
        }
        inner.state.clone()
    };

    let _ = app.emit("when-done-state", new_state.clone());
    new_state
}

/// Cancel the protocol: abort the engine task, reset to Disarmed, emit, return.
#[tauri::command]
pub async fn cancel_when_done(
    state: tauri::State<'_, AppState>,
    app: AppHandle,
) -> Result<ProtocolState, String> {
    Ok(disarm(&app, &mut state.when_done.lock().unwrap()))
}

/// Abort the engine, reset to Disarmed, save and emit.
pub(crate) fn disarm(app: &AppHandle, inner: &mut WhenDoneInner) -> ProtocolState {
    if let Some(handle) = inner.task.take() {
        handle.abort();
    }
    inner.state = ProtocolState::disarmed();
    inner.snooze_until = None;
    persist::save(inner);
    let _ = app.emit("when-done-state", inner.state.clone());
    inner.state.clone()
}

/// Postpone the armed run by `minutes` more: it stays armed but will not fire,
/// and an under-way countdown drops back to Watching, until the postpone ends.
/// A strict cutoff is never moved.
#[tauri::command]
pub async fn snooze_when_done(
    minutes: u32,
    state: tauri::State<'_, AppState>,
    app: AppHandle,
) -> Result<ProtocolState, String> {
    let new_state = snooze::snooze_in_state(&state, minutes);
    let _ = app.emit("when-done-state", new_state.clone());
    Ok(new_state)
}

/// `snooze_when_done` to a picked time instead of by a length.
#[tauri::command]
pub async fn postpone_when_done_until(
    until_ms: i64,
    state: tauri::State<'_, AppState>,
    app: AppHandle,
) -> Result<ProtocolState, String> {
    let new_state = snooze::until_in_state(&state, until_ms);
    let _ = app.emit("when-done-state", new_state.clone());
    Ok(new_state)
}

/// Run the whole nightly flow in a couple of minutes without ever sleeping or
/// shutting down. Refused while a real run is armed, which it would replace.
#[tauri::command]
pub async fn rehearse_when_done(app: AppHandle) -> Result<ProtocolState, String> {
    nightly::rehearse(&app)
}

/// Read the current protocol state.
#[tauri::command]
pub async fn get_when_done_state(
    state: tauri::State<'_, AppState>,
) -> Result<ProtocolState, String> {
    let inner = state.when_done.lock().unwrap();
    Ok(inner.state.clone())
}
