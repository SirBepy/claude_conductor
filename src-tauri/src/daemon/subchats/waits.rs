//! A running sub's declared wait (`siblings wait`). A sub that needs another sub's
//! work used to sit in a shell loop, which the app could not tell from working (the
//! release gate, 2026-12-04). It says what it waits for instead and ends its turn:
//! its row is drawn queued, ending that turn is not "unfinished", and when the sub
//! it named is done the daemon sends it a message ([`sweep`]). A new message from
//! Joe or the main chat ends the wait ([`forget`]), and so does the writer slot.
//!
//! A wait on something the app cannot see (`for`) is only words on the row, gone
//! with the sub's next turn: its own background command is what opens that turn.
//!
//! Waits on a sub live in `<data_dir>/subchats/waits.json` (one file per daemon
//! instance, as `held.json`), so a restart loses none. The row's mark is in memory
//! and re-stamped at boot ([`restamp`]).

use super::held::{self, AfterState, Held};
use super::plumbing::{self, Problem};
use super::tool::label;
use super::{asks, is_sub, siblings, writers};
use crate::daemon::lifecycle::LifecycleError;
use crate::daemon::state::DaemonState;
use crate::util::text::flat_clip;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const WORDS_CAP: usize = 80;

/// One sub's declared wait on a sibling. Every field but the sub id has a default,
/// so an entry written by an older build still loads.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Wait {
    pub sub_id: String,
    /// The sub it waits for.
    #[serde(default)]
    pub target: String,
    /// That sub's name.
    #[serde(default)]
    pub what: String,
    /// How the wait ended, once it has. Kept while the waiter is not yet told
    /// (mid-turn, paused, put away, a send that failed), so what the target does
    /// next changes nothing.
    #[serde(default)]
    pub over: Option<Outcome>,
    /// The wake is being sent. The entry stays until it went, so a restart in between
    /// sends it again.
    #[serde(default)]
    pub sending: bool,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The target finished cleanly and its work is in.
    Landed,
    Blocked,
    /// Joe made the target his own chat.
    TakenOver,
}

static FILE_LOCK: Mutex<()> = Mutex::new(());

fn file_path() -> Option<PathBuf> {
    let suffix = crate::daemon::instance::instance_suffix();
    crate::settings::paths::data_dir().ok().map(|d| d.join("subchats").join(format!("waits{suffix}.json")))
}

fn read_unlocked() -> std::io::Result<Vec<Wait>> {
    let Some(path) = file_path() else { return Ok(Vec::new()) };
    super::jsonfile::read_list_guarded(&path)
}

/// Read, change, write under the lock. An unreadable file is left as it is.
fn edit<T>(change: impl FnOnce(&mut Vec<Wait>) -> T) -> std::io::Result<T> {
    let _g = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = read_unlocked()?;
    let before = all.clone();
    let out = change(&mut all);
    if all != before {
        let path = file_path().ok_or_else(super::jsonfile::no_data_dir)?;
        super::jsonfile::write_json(&path, all.as_slice())?;
    }
    Ok(out)
}

pub fn all() -> Vec<Wait> {
    let _g = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    read_unlocked().unwrap_or_default()
}

/// Whether any sub waits for another, so a finish has someone to look at.
pub(crate) fn any() -> bool {
    !all().is_empty()
}

/// The name of the sub `sub_id` said it waits for. The Stop hook, the nudge and the
/// stall card read it: the daemon wakes that sub, so its quiet is a wait. A wake
/// still being sent counts, since the sub's turn has not started yet.
pub fn waiting_on_sub(sub_id: &str) -> Option<String> {
    all().into_iter().find(|w| w.sub_id == sub_id).map(|w| w.what)
}

fn mark(state: &DaemonState, wait: &Wait) {
    state.registry.set_declared_wait(&wait.sub_id, Some((wait.what.clone(), Some(wait.target.clone()))));
}

/// Drops `sub_id`'s wait: it finished, ended, became Joe's own chat, got the writer
/// slot, or got a new message from Joe or its main chat.
pub fn forget(state: &DaemonState, sub_id: &str) {
    let removed = edit(|all| {
        let n = all.len();
        all.retain(|w| w.sub_id != sub_id);
        n != all.len()
    });
    match removed {
        // No wake is owed any more, so one that could not be sent is no problem now.
        Ok(true) if could_not_wake(sub_id) => plumbing::clear(sub_id),
        Ok(_) => {}
        Err(e) => log::warn!("subchats: could not drop the wait of {sub_id}: {e}"),
    }
    if state.registry.set_declared_wait(sub_id, None) {
        crate::daemon::machines::publish_instances_changed(state);
    }
}

fn could_not_wake(sub_id: &str) -> bool {
    plumbing::current(sub_id).is_some_and(|r| r.problem == Problem::CouldNotWake)
}

/// Boot: marks every waiting row again, and a wake the restart cut off is due again.
pub(crate) fn restamp(state: &DaemonState) {
    if let Err(e) = edit(|all| all.iter_mut().for_each(|w| w.sending = false)) {
        log::warn!("subchats: could not reopen the cut-off wakes: {e}");
    }
    for w in all() {
        mark(state, &w);
    }
}

/// Whether `from` already waits for `to`, directly or through others: by a declared
/// wait or a start held with `after`.
fn waits_for(declared: &[Wait], queued: &[Held], from: &str, to: &str) -> bool {
    let mut seen = HashSet::new();
    let mut next = vec![from.to_string()];
    while let Some(id) = next.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let mut targets: Vec<String> = declared.iter().filter(|w| w.sub_id == id && w.over.is_none()).map(|w| w.target.clone()).collect();
        targets.extend(queued.iter().filter(|h| h.sub_id == id).flat_map(|h| h.target_ids()).map(str::to_string));
        if targets.iter().any(|t| t == to) {
            return true;
        }
        next.extend(targets);
    }
    false
}

/// [`held::after_state`] for a wait: a target whose merge is still running has not
/// landed yet.
fn target_state(state: &DaemonState, target: &str) -> AfterState {
    match held::after_state(state, target) {
        AfterState::Clean if super::merge_followup::landing_in_flight(target) => AfterState::Pending,
        other => other,
    }
}

/// `siblings wait`: the caller says what it waits for, a sibling (`sub`) or
/// something else (`for`).
pub async fn declare(state: &Arc<DaemonState>, me: &str, sub: &str, words: &str) -> Value {
    let transcript = crate::context_status::resolve_transcript(&state.registry, me);
    declare_with(state, me, sub, words, transcript).await
}

pub(crate) async fn declare_with(state: &Arc<DaemonState>, me: &str, sub: &str, words: &str, transcript: Option<PathBuf>) -> Value {
    if !state.registry.get(me).is_some_and(|i| is_sub(&i)) {
        return asks::refusal(siblings::NOT_A_SUB);
    }
    let words = flat_clip(words.trim(), WORDS_CAP);
    if sub.trim().is_empty() {
        if words.is_empty() {
            return asks::refusal("wait needs sub (another sub of your main chat) or for (something else, in a few words).");
        }
        forget(state, me);
        state.registry.set_declared_wait(me, Some((words, None)));
        crate::daemon::machines::publish_instances_changed(state);
        return json!({"ok": true, "waiting": true, "note": "Noted on Joe's card until your next turn starts. The app cannot see that thing, so it does not wake you: keep a background command running that ends when it happens, then end your turn. Call wait again if you still wait after that."});
    }
    let target = match siblings::find(state, me, sub) {
        Ok(t) => t,
        Err(e) => return asks::refusal(e),
    };
    let (id, name) = (target.session_id.clone(), label(&target));
    match target_state(state, &id) {
        AfterState::Clean => {
            forget(state, me);
            return json!({"ok": true, "waiting": false, "note": format!("\"{name}\" has already finished, so there is nothing to wait for: go on.")});
        }
        AfterState::Blocked(why) => return asks::refusal(format!("\"{name}\" ended blocked ({why}), so waiting for it would not get you its work. Go on without it, or ask Joe.")),
        AfterState::Pending => {}
    }
    let cycle = || asks::refusal(format!("\"{name}\" already waits for you, so neither of you would ever be woken."));
    // A refused wait must not cost the caller the writer slot.
    if waits_for(&all(), &held::all(), &id, me) {
        return cycle();
    }
    // A waiting writer with its work committed lets the slot go, as one waiting on Joe does.
    writers::on_waiting_on_joe_with(state, me, transcript).await;
    // A holder that waits could be waiting for someone queued behind it, at any depth.
    if writers::holds_slot(me) {
        return asks::refusal("You hold the writer slot, which you keep while your own edits are uncommitted, and a sub you wait for could end up queued behind you. Commit your files, then call wait again.");
    }
    let wait = Wait { sub_id: me.to_string(), target: id.clone(), what: name.clone(), ..Wait::default() };
    let queued = held::all();
    // Checked and stored under one lock, so two subs cannot each pass and wait for the other.
    let stored = edit(|all| {
        if waits_for(all, &queued, &id, me) {
            return false;
        }
        all.retain(|w| w.sub_id != me);
        all.push(wait.clone());
        true
    });
    match stored {
        Ok(true) => {
            mark(state, &wait);
            crate::daemon::machines::publish_instances_changed(state);
            json!({"ok": true, "waiting": true, "note": format!("Noted: Joe's Plan card shows you waiting for \"{name}\". End your turn now without finish_subchat and start no loop or timer to watch for it: you are sent a message when it has finished and its work has landed. A new message from Joe or your main chat ends the wait: call wait again if you still wait then.")})
        }
        Ok(false) => cycle(),
        Err(e) => asks::refusal(format!("could not store the wait: {e}")),
    }
}

/// Goes out as a daemon message, so it takes fixed words and a plain-character
/// name, never a sub's own text such as its verdict.
fn wake_text(what: &str, target: &str, over: Outcome) -> String {
    let (_, what) = super::wake::short_and_shown(what, target);
    let why = match over {
        Outcome::Landed => return format!("What you waited for is done: \"{what}\" finished and its work has landed. Go on with your job. If you work in your own worktree, rebase onto the main branch before you rely on its commits."),
        Outcome::Blocked => "ended blocked (read why with siblings action report)",
        Outcome::TakenOver => "is Joe's own chat now",
    };
    format!("The wait is over without a result: \"{what}\" {why}. Go on without its work, or ask Joe on a card if that is his call.")
}

/// The waits that are over, marked as being sent, each with the message its sub is
/// owed. A sub that is mid-turn, frozen, parked, put away or without a main chat
/// keeps its wait until it can be told.
pub(crate) fn take_due(state: &DaemonState) -> Vec<(Wait, String)> {
    let mut due = Vec::new();
    for wait in all().into_iter().filter(|w| !w.sending) {
        let Some(inst) = state.registry.get(&wait.sub_id) else {
            if !state.rows_unrestored() {
                forget(state, &wait.sub_id);
            }
            continue;
        };
        if inst.ended_at.is_some() || inst.subchat_finished || !is_sub(&inst) {
            forget(state, &wait.sub_id);
            continue;
        }
        let taken_over = state.registry.get(&wait.target).is_some_and(|t| t.ended_at.is_none() && t.end_reason.is_none() && !is_sub(&t));
        let over = match wait.over {
            Some(over) => over,
            None if taken_over => Outcome::TakenOver,
            None => match target_state(state, &wait.target) {
                AfterState::Pending => continue,
                AfterState::Clean => Outcome::Landed,
                AfterState::Blocked(_) => Outcome::Blocked,
            },
        };
        // A message queued behind a running turn can be dropped unseen, so it waits for the turn to end.
        let mid_turn = inst.busy && state.sessions.contains_key(&wait.sub_id);
        let held_back = mid_turn
            || inst.frozen
            || held::orphaned(state, &wait.sub_id)
            || super::pause::held_back(state, &wait.sub_id)
            || crate::daemon::gaming_mode::is_parked(&wait.sub_id);
        // Whoever marks the entry sends the message: two passes can run at once.
        let taken = edit(|all| {
            let Some(w) = all.iter_mut().find(|w| w.sub_id == wait.sub_id && w.target == wait.target && !w.sending) else { return false };
            w.over = Some(over);
            w.sending = !held_back;
            !held_back
        });
        if !matches!(taken, Ok(true)) {
            continue;
        }
        state.registry.set_declared_wait(&wait.sub_id, None);
        crate::daemon::machines::publish_instances_changed(state);
        let text = wake_text(&wait.what, &wait.target, over);
        due.push((Wait { over: Some(over), sending: true, ..wait }, text));
    }
    due
}

/// The wake went: its entry goes. A newer wait of the same sub is not `sending`.
fn sent(wait: &Wait) {
    if let Err(e) = edit(|all| all.retain(|w| !(w.sub_id == wait.sub_id && w.sending))) {
        log::warn!("subchats: could not drop the told wait of {}: {e}", wait.sub_id);
    }
}

/// The wake did not go: the wait is back for the next pass, unless something has
/// dropped or replaced it meanwhile.
fn unsent(state: &DaemonState, wait: &Wait) {
    let back = edit(|all| {
        let Some(w) = all.iter_mut().find(|w| w.sub_id == wait.sub_id && w.sending) else { return false };
        w.sending = false;
        true
    });
    match back {
        Ok(true) => {
            mark(state, wait);
            crate::daemon::machines::publish_instances_changed(state);
        }
        Ok(false) => {}
        Err(e) => log::warn!("subchats: could not keep the wait of {}: {e}", wait.sub_id),
    }
}

/// Wakes every sub whose wait is over. Run by [`held::sweep`]: on a finish or an end,
/// at boot and on the tick. Each send is its own task, because it may respawn a child.
pub fn sweep(state: &Arc<DaemonState>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
    for (wait, text) in take_due(state) {
        let state = state.clone();
        handle.spawn(async move { deliver(&state, &wait, &text).await });
    }
}

async fn deliver(state: &Arc<DaemonState>, wait: &Wait, text: &str) {
    // The claim a follow-up takes: while one respawns the sub, the row cannot show it
    // is mid-turn, and two messages written at once can lose the second.
    let Some(_claim) = super::runtime::runtime().begin_continue(&wait.sub_id) else { return unsent(state, wait) };
    // Something ended the wait since this pass took it.
    if !all().iter().any(|w| w.sub_id == wait.sub_id && w.sending) {
        return;
    }
    log::info!("subchats: {} waited for \"{}\", telling it the wait is over", wait.sub_id, wait.what);
    match super::resume::nudge(state, &wait.sub_id, text).await {
        Ok(()) => {
            sent(wait);
            // `resolved`, so the home of a visiting sub hears the problem is over.
            if could_not_wake(&wait.sub_id) {
                plumbing::resolved(state, &wait.sub_id);
            }
        }
        Err(e) => {
            log::warn!("subchats: could not tell {} its wait is over: {e}", wait.sub_id);
            unsent(state, wait);
            // A sub frozen or put away since the pass is only held back. Anything else
            // would retry unseen forever, so its main chat hears of it once.
            if !matches!(e, LifecycleError::NotFound(_)) && !super::pause::held_back(state, &wait.sub_id) {
                plumbing::report(state, &wait.sub_id, Problem::CouldNotWake, e.to_string(), Vec::new());
            }
        }
    }
}

#[cfg(test)]
mod tests;
