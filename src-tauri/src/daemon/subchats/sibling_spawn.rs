//! A sub acting for Joe among its siblings: starting a new sub under its own main
//! chat, or passing Joe's message to one that already runs. Joe 2026-12-05: subs
//! start siblings that sit flat under the main chat, only when he asks them to.
//!
//! The new sub is the main chat's in every way (list, Plan card, worktree, writer
//! slot, tiers, cap of running subs): the plan is made as if the main chat had
//! asked, so no second set of rules exists. What differs is here: the proof that
//! Joe asked (`joe_unlock`), his words put on the brief by the daemon and never
//! retyped by a model, what a sub may not ask for, and one line telling the main
//! chat, which did none of it.

use super::brief::compose_first_message;
use super::tool::{deliver, label, status_word, with_writes_note, writes_note_due, Delivery};
use super::{back, joe_log, joe_unlock, siblings, ContinueError, StartedBy, SubchatArgs, SubchatBrief};
use crate::daemon::state::DaemonState;
use crate::types::Instance;
use serde_json::{json, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const GATE_CALLER: &str = "Refused: a gate sub starts no chat and passes no message. It runs its gate; if the job needs another chat, say so when you finish.";
const VISITING_CALLER: &str = "Refused: this sub is visiting from a main chat on another machine, so it cannot start or message that chat's subs from here. Say what is needed when you finish.";
const FINISHED_CALLER: &str = "Refused: this sub has finished. Nothing may start from a finished job.";
const NO_GATE: &str = "Refused: only the main chat starts a push gate. A sub cannot push, release or start gates.";
const SIBLING_ONLY: &str = "Refused: a sub starts only a sibling sub on this machine, under its own main chat. Leave out plain, machine, machine_cwd and continue_from; a visible chat, another machine or carrying on an old sub's work are the main chat's to do.";
const NO_MAIN: &str = "Refused: your main chat is gone or no longer uses subchats, so a sibling would belong to nobody.";

/// What a sibling's starter is told with the spawn result.
const STARTED_NOTE: &str = "A sibling under your main chat, not under you: it reports there and wakes nobody here. The app put Joe's message on its brief word for word, and told your main chat. Do not do its job too: carry on with your own.";

/// Whether the permission relay lets this call through with no card. Joe picked
/// "your message unlocks it, no extra click" (2026-12-05), and every sub's
/// `spawn_chat` is decided here by the daemon anyway: with no message of his, or
/// for anything but a sibling, it is refused whatever a card would have said.
pub(crate) fn needs_no_card(state: &DaemonState, session_id: &str, tool_name: &str) -> bool {
    tool_name == "mcp__cc_conductor__spawn_chat" && state.registry.get(session_id).is_some_and(|i| super::is_sub(&i))
}

/// The sub's main chat, once the caller is one that may act for Joe at all.
fn main_chat_of(state: &DaemonState, caller: &Instance) -> Result<String, &'static str> {
    let id = &caller.session_id;
    if super::is_gate(id) {
        return Err(GATE_CALLER);
    }
    if super::is_visiting(id) {
        return Err(VISITING_CALLER);
    }
    if caller.subchat_finished || caller.ended_at.is_some() {
        return Err(FINISHED_CALLER);
    }
    let main = caller.subchat_of.clone().ok_or(siblings::NOT_A_SUB)?;
    let there = state.registry.get(&main).is_some_and(|m| m.ended_at.is_none() && m.end_reason.is_none());
    let on = crate::sessions::chat_config::get(&main).is_some_and(|c| c.subchats_on);
    if there && on {
        Ok(main)
    } else {
        Err(NO_MAIN)
    }
}

fn shown_name(inst: &Instance) -> String {
    super::wake::short_and_shown(&label(inst), &inst.session_id).1
}

/// The folder the sibling is planned in. A sub in a worktree names its own tree
/// when it means "this project", and a sibling must never run inside it, so a path
/// in that tree is read as the same path in the main checkout.
fn target_folder(requested: &str, main_cwd: &Path, own: Option<&super::WorktreeInfo>) -> PathBuf {
    let requested = requested.trim();
    if requested.is_empty() {
        return main_cwd.to_path_buf();
    }
    let path = Path::new(requested);
    if let Some(info) = own.filter(|i| !i.path.is_empty() && !i.repo.is_empty()) {
        // Compared as the disk spells them first, so another casing or a `..` does not
        // slip the sibling into the tree, then as written, for a folder the tree lacks.
        let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let on_disk = real(path).strip_prefix(real(Path::new(&info.path))).map(Path::to_path_buf);
        // Never as written with a `..`: that may leave the tree, and the same walk
        // taken from the checkout ends somewhere else.
        let as_written = path.strip_prefix(&info.path).ok().filter(|r| !r.components().any(|c| c.as_os_str() == ".."));
        if let Some(rel) = on_disk.ok().or_else(|| as_written.map(Path::to_path_buf)) {
            let repo = PathBuf::from(&info.repo);
            return if rel.as_os_str().is_empty() { repo } else { repo.join(rel) };
        }
    }
    path.to_path_buf()
}

/// The arguments of a sub's `spawn_chat`, as the main chat's route hands them over.
pub(crate) struct Call<'a> {
    pub caller: &'a Instance,
    pub cwd: &'a str,
    pub prompt: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub name: Option<&'a str>,
    pub machine: Option<&'a str>,
    pub args: &'a SubchatArgs,
}

/// A sibling that may be spawned: the plan, and what the caller's result needs.
pub(crate) struct Planned {
    pub main: String,
    pub cwd: String,
    pub plan: super::spawn::SubPlan,
    ticket: joe_unlock::Ticket,
    from: String,
    caller: String,
    name: String,
}

/// Checks a sub's `spawn_chat` and plans the sibling. Takes one of the spawns Joe's
/// message allows; the caller ends with [`started`] or [`not_started`].
pub(crate) fn plan(state: &DaemonState, call: &Call<'_>, accounts: &[crate::accounts::Account]) -> Result<Planned, String> {
    let main = main_chat_of(state, call.caller)?;
    let args = call.args;
    if args.gate == Some(true) {
        return Err(NO_GATE.to_string());
    }
    let named = |v: Option<&str>| v.is_some_and(|v| !v.trim().is_empty());
    if args.plain == Some(true) || named(call.machine) || named(args.machine_cwd.as_deref()) || named(args.continue_from.as_deref()) {
        return Err(SIBLING_ONLY.to_string());
    }
    let caller = call.caller.session_id.clone();
    let main_row = state.registry.get(&main).ok_or(NO_MAIN)?;
    let own: Option<SubchatBrief> = crate::sessions::chat_config::get(&caller).and_then(|c| c.subchat);
    let cwd = target_folder(call.cwd, &main_row.cwd, own.as_ref().and_then(|b| b.worktree_at.as_ref()))
        .to_string_lossy()
        .into_owned();
    // A finish that wakes the main chat is the main chat's own to ask for.
    let args = SubchatArgs { report_back: Some(false), ..args.clone() };
    let prompt = Some(call.prompt).filter(|p| !p.trim().is_empty());
    let ticket = joe_unlock::take_spawn(&caller)?;
    let inherited = crate::sessions::chat_config::get(&main).unwrap_or_default();
    let planned = super::spawn::plan(state, &main, &inherited, &cwd, prompt, call.model, call.effort, call.name, &args, accounts)
        .and_then(|p| p.ok_or_else(|| NO_MAIN.to_string()));
    let mut plan = match planned {
        Ok(p) => p,
        Err(e) => {
            joe_unlock::refund_spawn(&caller, &ticket);
            return Err(e);
        }
    };
    let from = shown_name(call.caller);
    plan.brief.started_by = Some(StartedBy { sub: from.clone(), joe: ticket.words.clone(), card: ticket.card });
    plan.first_message = compose_first_message(&plan.brief, prompt);
    let name = call.name.unwrap_or_default().to_string();
    Ok(Planned { main, cwd, plan, ticket, from, caller, name })
}

/// What is left of a [`Planned`] once its plan went to the spawn.
pub(crate) struct Pending {
    main: String,
    ticket: joe_unlock::Ticket,
    from: String,
    caller: String,
    name: String,
}

impl Planned {
    pub(crate) fn split(self) -> (String, String, super::spawn::SubPlan, Pending) {
        let Planned { main, cwd, plan, ticket, from, caller, name } = self;
        let pending = Pending { main: main.clone(), ticket, from, caller, name };
        (main, cwd, plan, pending)
    }
}

/// The sibling exists: the main chat hears of it, and the result says what it is.
pub(crate) fn started(pending: Pending, sibling_id: &str, body: &mut Value) {
    let to = super::wake::short_and_shown(&pending.name, sibling_id).1;
    back::queue_sibling(&pending.main, &pending.from, &to, sibling_id, false);
    log::info!("subchats: sub {} started sibling {sibling_id} under {}", pending.caller, pending.main);
    body["sibling_note"] = json!(STARTED_NOTE);
}

/// No sibling came of it, so it does not count against Joe's message.
pub(crate) fn not_started(pending: Pending) {
    joe_unlock::refund_spawn(&pending.caller, &pending.ticket);
}

/// `siblings pass`: the app gives Joe's message, word for word, to a running sibling.
/// The caller names the target and nothing else.
pub(crate) async fn pass_live(state: &Arc<DaemonState>, caller: &str, query: &str) -> Value {
    let owner = state.clone();
    let has = |id: &str| crate::context_status::resolve_transcript(&state.registry, id).is_some();
    let resume = move |id: String, text: String| {
        let state = owner.clone();
        async move { super::continue_sub(&state, &id, &text).await }
    };
    pass(state, caller, query, resume, &has).await
}

fn refusal(why: impl Into<String>) -> Value {
    json!({"ok": false, "error": why.into()})
}

/// Why `target` cannot be given a passed message.
fn target_refusal(state: &DaemonState, target: &Instance) -> Option<String> {
    let name = shown_name(target);
    if super::is_gate(&target.session_id) {
        return Some(format!("{name} is a push gate: only Joe and the main chat message it."));
    }
    if matches!(status_word(target), "ended" | "finished") {
        return Some(format!("{name} is done. Passing a message would start it again, which is the main chat's call: say so to Joe, or start a new sibling if he asked for one."));
    }
    // A message resumes a frozen sub, and only Joe or the main chat lifts a pause.
    if target.frozen {
        return Some(format!("{name} is paused, and a message would unpause it. Tell Joe."));
    }
    super::ceiling::heavy_send_refusal(&name, super::ceiling::context_pct(state, &target.session_id), false, target.subchat_finished)
}

async fn pass<F, Fut>(
    state: &Arc<DaemonState>,
    caller_id: &str,
    query: &str,
    resume: F,
    has_transcript: &(dyn Fn(&str) -> bool + Sync),
) -> Value
where
    F: Fn(String, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<(), ContinueError>> + Send + 'static,
{
    let Some(caller) = state.registry.get(caller_id).filter(super::is_sub) else { return refusal(siblings::NOT_A_SUB) };
    let main = match main_chat_of(state, &caller) {
        Ok(m) => m,
        Err(e) => return refusal(e),
    };
    if super::put_away::is_gated(state, &main) {
        return refusal(super::put_away::refusal(&main));
    }
    // `find` reads the caller's own main chat's subs only, and never the caller.
    let target = match siblings::find(state, caller_id, query) {
        Ok(t) => t,
        Err(e) => return refusal(e),
    };
    if let Some(why) = target_refusal(state, &target) {
        return refusal(why);
    }
    let id = target.session_id.clone();
    let ticket = match joe_unlock::claim_pass(caller_id, &id) {
        Ok(t) => t,
        Err(e) => return refusal(e),
    };
    let from = shown_name(&caller);
    let note = if ticket.card { format!(" {}", joe_unlock::CARD_NOTE) } else { String::new() };
    let mut text = format!(
        "Joe's message to the sub \"{from}\", passed to you by that sub because Joe asked it to. Word for word (attached by the app):{note}\n\n{}",
        ticket.words
    );
    if writes_note_due(&id) {
        text = with_writes_note(&text);
    }
    match deliver(state, &target, &text, &resume, has_transcript).await {
        Ok(delivery) => {
            joe_log::record(&id, &ticket.words, joe_log::SOURCE_PASSED);
            let to = shown_name(&target);
            back::queue_sibling(&main, &from, &to, &id, true);
            let when = match delivery {
                Delivery::Passed => "it has it now",
                Delivery::Held => "it is mid-turn and gets it at its next step",
                Delivery::NotStarted => "it has not started: it gets it at its first step",
                Delivery::Stranded => "it never started and nothing will start it by itself: tell Joe",
            };
            json!({"ok": true, "passed_to": to, "when": when, "note": "Joe's message went word for word, and your main chat was told. Do not send it again or retype it."})
        }
        Err(e) => {
            joe_unlock::unclaim_pass(caller_id, &id, &ticket);
            refusal(e)
        }
    }
}

#[cfg(test)]
#[path = "sibling_spawn_tests.rs"]
mod tests;
