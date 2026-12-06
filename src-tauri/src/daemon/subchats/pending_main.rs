//! A "Turn into main chat" Joe confirmed while the chat still worked (Joe, 2026-12-06: it
//! reads as a main chat at once, and the switch happens after the turn). The chat's mode is on
//! from the click and `Instance::turning_main` holds what is left to do: a move into another
//! folder (`promote.rs`), a hand-off (`turn_main.rs`), or only waiting so that no relaunch for
//! the new effort kills a background task ([`holds_relaunch`]). It runs when the chat is free
//! ([`must_wait`]): at a turn end, when its child goes away, or on the watchdog tick, which
//! never acts on a guess about a live child. The mark rides the registry snapshot, so it
//! survives a daemon restart; a switch that fails keeps its reason there and asks Joe on a card.

use super::cards::{self, CardAnswer, CardOption, RaisedCard};
use super::promote::{self, Flight, Switched};
use crate::daemon::state::DaemonState;
use crate::sessions::registry_turn::TurnActivity;
use crate::types::{Instance, TurningMain};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

pub(crate) const CARD_KIND: &str = "turn_main_failed";
pub(crate) const TRY_AGAIN: &str = "Try again";
pub(crate) const LEAVE_IT: &str = "Leave it";

/// The switch `inst` is still waiting for. A failed one waits for nothing.
pub(crate) fn waiting(inst: &Instance) -> Option<&TurningMain> {
    inst.turning_main.as_ref().filter(|t| t.failed.is_none())
}

/// Whether a switch cannot run on `inst` yet: a turn is running, a background task of one is
/// still alive (ending or relaunching the child would kill it), or a question the chat asked is
/// open (its card would be lost with the chat).
pub(crate) async fn must_wait(state: &DaemonState, inst: &Instance) -> bool {
    inst.busy || inst.local_task_running || crate::daemon::lifecycle::has_open_question(state, &inst.session_id).await
}

/// A send must not relaunch this chat's child for the switch's new effort or prompt yet: the
/// relaunch would cut its turn (a permission card lets one through) or kill its background task.
pub(crate) fn holds_relaunch(state: &DaemonState, chat_id: &str) -> bool {
    state.registry.get(chat_id).is_some_and(|i| (i.busy || i.local_task_running) && waiting(&i).is_some())
}

/// A closing or put-away chat starts nothing; a cancelled close or a reopen leaves it waiting.
pub(super) fn set_aside(state: &DaemonState, inst: &Instance) -> bool {
    inst.closing
        || super::put_away::is_gated(state, &inst.session_id)
        || crate::daemon::resume_interrupted::is_queued(&inst.session_id)
}

fn store(state: &DaemonState, chat_id: &str, value: Option<TurningMain>) {
    state.registry.set_turning_main(chat_id, value);
    crate::daemon::machines::publish_instances_changed(state);
    crate::sessions::persistence::save_snapshot_default(&state.registry);
}

/// Records the switch `chat_id` now waits for; every client reads it off the row.
pub(super) fn begin(state: &DaemonState, chat_id: &str, switch: TurningMain) {
    log::info!("subchats: {chat_id} turns into a main chat once its current work ends");
    store(state, chat_id, Some(switch));
}

/// Forgets whatever `chat_id` was waiting for: Joe turned the mode off, or the switch is done.
pub(crate) fn call_off(state: &DaemonState, chat_id: &str) {
    if state.registry.get(chat_id).is_some_and(|i| i.turning_main.is_some()) {
        store(state, chat_id, None);
    }
}

/// Takes the mode back off a chat that was no main chat before the confirm.
fn restore_mode(state: &DaemonState, chat_id: &str, switch: &TurningMain) {
    if !switch.was_main {
        crate::sessions::chat_config::set_subchats_on(chat_id, false);
        restore_launch(state, chat_id);
        super::publish_mode_changed(state);
    }
}

/// Gives the chat back the pair its live child runs, when the only difference is the raise for a
/// main chat: left raised, the next send would relaunch the child and kill its background task.
fn restore_launch(state: &DaemonState, chat_id: &str) {
    let Some(live) = state.sessions.get(chat_id) else { return };
    let Some(inst) = state.registry.get(chat_id) else { return };
    let recorded = (inst.model, inst.effort);
    if super::main_launch(&live.model, &live.effort) == recorded && (&live.model, &live.effort) != (&recorded.0, &recorded.1) {
        state.registry.set_model_effort(chat_id, &live.model, &live.effort);
        crate::sessions::chat_config::record(chat_id, &live.model, &live.effort);
    }
}

/// Joe turned the mode off: a switch still waiting is called off and the chat stays as it was.
pub(super) fn mode_turned_off(state: &DaemonState, chat_id: &str) {
    if state.registry.get(chat_id).is_some_and(|i| waiting(&i).is_some_and(|t| !t.was_main)) {
        restore_launch(state, chat_id);
    }
    call_off(state, chat_id);
}

/// A new attempt replaces an earlier failure: its record goes, and so does its card.
pub(super) async fn forget_failure(state: &Arc<DaemonState>, chat_id: &str) {
    if state.registry.get(chat_id).and_then(|i| i.turning_main).is_some_and(|t| t.failed.is_some()) {
        call_off(state, chat_id);
    }
    if let Some(card) = cards::open_card_for(state, CARD_KIND, chat_id).await {
        cards::withdraw_card(state, &card).await;
    }
}

/// A `respawn` of a chat that still waits to move: the fresh chat carries the move on.
pub(super) fn carry(state: &DaemonState, predecessor: &str, successor: &str) {
    let Some(switch) = state.registry.get(predecessor).and_then(|i| i.turning_main) else { return };
    call_off(state, predecessor);
    if switch.folder.is_some() {
        begin(state, successor, switch);
    }
}

/// Something suggests `chat_id` may be free. A plain `fn` that detaches: the switch spawns a
/// child whose pump leads back to the callers of this (`jarvis_wake::spawn_drain` documents the
/// cycle). A no-op for a chat that waits for nothing.
pub(crate) fn nudge(state: &Arc<DaemonState>, chat_id: &str) {
    if !state.registry.get(chat_id).is_some_and(|i| waiting(&i).is_some()) {
        return;
    }
    let (state, id) = (state.clone(), chat_id.to_string());
    tokio::spawn(async move { run(&state, &id).await });
}

/// The child of `chat_id` is gone, and its background tasks died with it.
pub(super) fn on_child_gone(state: &Arc<DaemonState>, chat_id: &str) {
    if state.registry.get(chat_id).is_some_and(|i| waiting(&i).is_some()) {
        state.registry.set_turn_activity(chat_id, TurnActivity::Unknown);
        nudge(state, chat_id);
    }
}

/// Carries the switch out if nothing is in its way, else leaves it waiting.
pub(crate) async fn run(state: &Arc<DaemonState>, chat_id: &str) {
    let Some(_flight) = Flight::take(&format!("pending:{chat_id}")) else { return };
    let Some(inst) = state.registry.get(chat_id) else { return };
    let Some(switch) = waiting(&inst).cloned() else { return };
    // Ended, or made a sub meanwhile: there is no main chat left to make.
    if inst.ended_at.is_some() || inst.end_reason.is_some() || inst.subchat_of.is_some() {
        call_off(state, chat_id);
        restore_mode(state, chat_id, &switch);
        return;
    }
    if set_aside(state, &inst) || must_wait(state, &inst).await {
        return;
    }
    let Some(folder) = switch.folder.clone() else {
        call_off(state, chat_id);
        if switch.hand_off {
            super::turn_main::start_hand_off(state, chat_id);
        }
        return;
    };
    match promote::carry_out(state, chat_id, Path::new(&folder), switch.hand_off).await {
        Ok(Switched::Busy) => {}
        Ok(Switched::Done(_)) => {
            call_off(state, chat_id);
            restore_mode(state, chat_id, &switch);
        }
        // Called off while it ran: Joe changed his mind, so there is nothing to tell him.
        Err(_) if !state.registry.get(chat_id).is_some_and(|i| waiting(&i).is_some()) => {}
        Err(e) => fail(state, chat_id, switch, e.to_string()).await,
    }
}

async fn fail(state: &Arc<DaemonState>, chat_id: &str, switch: TurningMain, reason: String) {
    log::warn!("subchats: the switch of {chat_id} to a main chat failed: {reason}");
    restore_mode(state, chat_id, &switch);
    store(state, chat_id, Some(TurningMain { failed: Some(reason), ..switch }));
    ask(state, chat_id).await;
}

fn question(switch: &TurningMain, reason: &str) -> String {
    format!(
        "Claude could not turn this chat into the main chat of **{}**.\n\n{reason}\n\nNothing was moved, and this chat carries on as before.\n\nTry the switch again?",
        switch.project_name
    )
}

/// Puts the failure in front of Joe unless its card is already up. The card is not saved, so
/// the tick raises it again after a restart. Boxed: "Try again" can fail and ask again, and
/// rustc cannot prove that cycle of futures `Send` on its own.
fn ask<'a>(state: &'a Arc<DaemonState>, chat_id: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
    Box::pin(raise(state, chat_id))
}

async fn raise(state: &Arc<DaemonState>, chat_id: &str) {
    if cards::open_card_for(state, CARD_KIND, chat_id).await.is_some() {
        return;
    }
    let Some(switch) = state.registry.get(chat_id).and_then(|i| i.turning_main) else { return };
    let Some(reason) = switch.failed.clone() else { return };
    let card = RaisedCard {
        kind: CARD_KIND,
        display_session_id: chat_id.to_string(),
        sub_id: Some(chat_id.to_string()),
        header: "Switch failed".to_string(),
        question: question(&switch, &reason),
        options: vec![
            CardOption::new(TRY_AGAIN, "Turn it into the main chat now, or once its current work ends"),
            CardOption::new(LEAVE_IT, "Keep this chat as it is"),
        ],
        domain: None,
    };
    match cards::raise_card(state, card).await {
        Ok(handle) => {
            let (state, id) = (state.clone(), chat_id.to_string());
            handle.on_answer(move |answer| async move { apply_answer(&state, &id, answer, &crate::accounts::load_registry()).await });
        }
        Err(e) => log::warn!("subchats: could not tell Joe the switch of {chat_id} failed: {e}"),
    }
}

pub(crate) async fn apply_answer(state: &Arc<DaemonState>, chat_id: &str, answer: CardAnswer, accounts: &[crate::accounts::Account]) {
    let Some(switch) = state.registry.get(chat_id).and_then(|i| i.turning_main).filter(|t| t.failed.is_some()) else { return };
    match answer {
        CardAnswer::Picked(choice) if choice == TRY_AGAIN => {
            if let Err(e) = super::set_mode(state, chat_id, true, accounts) {
                return fail(state, chat_id, switch, e.message).await;
            }
            begin(state, chat_id, TurningMain { failed: None, ..switch });
            nudge(state, chat_id);
        }
        CardAnswer::Withdrawn => {}
        _ => call_off(state, chat_id),
    }
}

/// The watchdog's pass, for what no turn end will notice: a restart, a child that went away,
/// a question Joe skipped, and a failure whose card a restart dropped. A live child counts as
/// free only on its own Stop hook's word, never on the watchdog's cleared flags.
pub(crate) async fn tick(state: &Arc<DaemonState>) {
    if crate::daemon::boot::is_shutting_down() {
        return;
    }
    for row in state.registry.list() {
        let Some(switch) = &row.turning_main else { continue };
        let id = &row.session_id;
        if switch.failed.is_some() {
            if row.ended_at.is_some() {
                call_off(state, id);
            } else {
                ask(state, id).await;
            }
        } else if row.ended_at.is_some() {
            nudge(state, id);
        } else if !state.sessions.contains_key(id) {
            // A cut-off turn waiting to be continued keeps its persisted busy flag.
            if !crate::sessions::chat_state::get(id).is_some_and(|c| c.busy) {
                on_child_gone(state, id);
            }
        } else if state.registry.turn_activity(id) == TurnActivity::Idle {
            nudge(state, id);
        }
    }
}

#[cfg(test)]
mod tests;
