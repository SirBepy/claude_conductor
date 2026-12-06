//! Per-session lifecycle: spawn / send_message / cancel_turn / end_session.
//! Owns the long-lived `claude -p --input-format stream-json` subprocess
//! per session and the stdout reader task that fans events into the
//! session's broadcast channel.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use thiserror::Error;

pub(crate) mod broker_env;
mod spawn;
mod stall;
mod teardown;
pub use spawn::*;
pub use stall::*;
pub use teardown::*;

const VALID_MODELS: &[&str] = &["haiku", "sonnet", "opus", "fable"];
const VALID_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// RPC code for [`LifecycleError::Busy`]. Distinct from `-32004` (NotFound),
/// which the desktop answers with a respawn-and-retry - a busy session must
/// not be retried, it must be held.
pub const SESSION_BUSY_CODE: i32 = -32006;

/// RPC code for [`LifecycleError::ApiCreditBlocked`]. Like `-32006` it must not
/// be retried or respawned: the account has no credit to spend until its cycle
/// resets or Joe raises the Console limit.
pub const API_CREDIT_BLOCKED_CODE: i32 = -32007;

/// Is this session mid-turn right now. The one predicate every busy-refusal
/// site shares (todo 886) - `refuse_if_busy` below and `schedule_fire.rs`'s
/// own guard used to carry byte-identical copies of this same registry read.
pub(crate) fn is_busy(state: &crate::daemon::state::DaemonState, session_id: &str) -> bool {
    state.registry.get(session_id).map(|i| i.busy).unwrap_or(false)
}

/// `Err` when the session is mid-turn (todo 873). The daemon has no turn
/// queue, so a second write into a live child re-opens the cancel-then-send
/// race that latched `busy`; frontends match `SESSION_BUSY:` on the message
/// and re-stage into the held queue. Mirrors `schedule_fire.rs`'s refusal.
pub fn refuse_if_busy(
    state: &crate::daemon::state::DaemonState,
    session_id: &str,
) -> Result<(), LifecycleError> {
    if is_busy(state, session_id) {
        // Todo 926: this used to log nothing, so the one occurrence that
        // matters - a `busy` that never clears - left no trail to learn from.
        log::warn!("daemon: refuse_if_busy refused a mid-turn send for session {session_id}");
        return Err(LifecycleError::Busy(session_id.to_string()));
    }
    Ok(())
}

/// Whether any card for `session_id` is open, durable or not. A durable question
/// card parks nothing (its turn ended when it posted and the answer arrives as an
/// ordinary message); a permission or secret card is the opposite, see
/// [`holds_live_call`].
pub(crate) async fn has_open_prompt(state: &crate::daemon::state::DaemonState, session_id: &str) -> bool {
    // A quiet card (the restart-lost stall card) parks nothing: the child is not waiting on it.
    state.list_prompts().await.iter()
        .any(|v| v["payload"]["session_id"].as_str() == Some(session_id) && !crate::daemon::state::is_quiet(v))
}

/// Whether a durable question card `session_id` asked is open. Its turn ended when it posted,
/// so `busy` says nothing about it. A daemon card is not one: it moves with the chat.
pub(crate) async fn has_open_question(state: &crate::daemon::state::DaemonState, session_id: &str) -> bool {
    state.list_prompts().await.iter().any(|v| {
        v["payload"]["session_id"].as_str() == Some(session_id)
            && v["durable"].as_bool() == Some(true)
            && v["payload"]["daemon_card"].as_bool() != Some(true)
            && !crate::daemon::state::is_quiet(v)
    })
}

/// Whether `session_id` has an open card that its child is blocked on: a permission
/// or secret card, or any other non-durable one. Killing the child expires such a
/// card (`expire_prompts_for_session`), so the idle freeze must leave the chat alone.
/// A durable question card holds no call, and a quiet card asks for nothing.
pub(crate) async fn holds_live_call(state: &crate::daemon::state::DaemonState, session_id: &str) -> bool {
    state.list_prompts().await.iter().any(|v| {
        v["payload"]["session_id"].as_str() == Some(session_id)
            && v["durable"].as_bool() != Some(true)
            && !crate::daemon::state::is_quiet(v)
    })
}

/// A plain chat (not a sub, Jarvis, a worker or a peer's) that is open but has no
/// child running: the shape of one the idle sweep stopped. An answer to its durable
/// question card has nothing to write into until the chat is woken, so the card must
/// outlive the answer until then (`permission::respond_question_as`,
/// `settle_answered_questions`).
pub(crate) fn plain_chat_without_child(state: &crate::daemon::state::DaemonState, session_id: &str) -> bool {
    state.sessions.get(session_id).is_none()
        && state.registry.get(session_id).is_some_and(|i| {
            i.ended_at.is_none()
                && matches!(i.kind, crate::sessions::kinds::InstanceKind::Interactive)
                && !i.jarvis
                && i.worker_of.is_none()
                && i.subchat_of.is_none()
                && i.machine.is_none()
        })
}

/// Starts the child of a chat that has none, waking an idle freeze first (the same
/// respawn a send's NotFound retry does). `Err` when the chat cannot be revived: a
/// usage-limit or manual freeze, an ended chat, a spawn that failed.
pub(crate) async fn wake_childless_chat(
    state: &std::sync::Arc<crate::daemon::state::DaemonState>,
    session_id: &str,
) -> Result<(), LifecycleError> {
    spawn::respawn_interactive(state, session_id).await.map(|_| ())
}

/// The model and effort a chat is spawned with when its registry row never
/// recorded either. One definition for every respawn path (`respawn_interactive`,
/// a scheduled message's respawn, the desktop's cold-cache send) AND for
/// [`launch_differs`]: if they disagreed, an unrecorded row would read as stale
/// on every send and respawn each time.
pub(crate) const SPAWN_DEFAULT_MODEL: &str = "opus";
pub(crate) const SPAWN_DEFAULT_EFFORT: &str = "high";

/// `inst`'s recorded model and effort, each falling back to the spawn default
/// when empty. The pair every respawn of a registry row launches with.
pub(crate) fn model_effort_or_default(inst: &crate::types::Instance) -> (String, String) {
    spawn_pair_or_default(&inst.model, &inst.effort)
}

/// The one place "empty means the spawn default" is spelled out.
fn spawn_pair_or_default(model: &str, effort: &str) -> (String, String) {
    let model = if model.is_empty() { SPAWN_DEFAULT_MODEL } else { model };
    let effort = if effort.is_empty() { SPAWN_DEFAULT_EFFORT } else { effort };
    (model.to_string(), effort.to_string())
}

/// Model and effort are launch-only CLI flags, so a live child keeps the pair it
/// was spawned with. Empty means the spawn default ([`SPAWN_DEFAULT_MODEL`] /
/// [`SPAWN_DEFAULT_EFFORT`]), so a registry row that never recorded either does
/// not read as a change.
fn launch_differs(live_model: &str, live_effort: &str, want_model: &str, want_effort: &str) -> bool {
    spawn_pair_or_default(live_model, live_effort) != spawn_pair_or_default(want_model, want_effort)
}

/// Would a respawn kill a turn that is running right now: the chat is mid-turn
/// and no question card is open. A card parks the child, which runs nothing, so
/// it is safe to respawn. The one rule behind both halves of the deferred
/// model/effort pick: `apply_launch_change` respawns exactly this chat at once
/// (and nudges it with "continue"), and [`refresh_stale_launch`] refuses to.
pub(crate) fn respawn_would_kill_a_turn(busy: bool, has_prompt: bool) -> bool {
    busy && !has_prompt
}

/// [`refresh_stale_launch`]'s decision: respawn only a chat whose child runs a
/// stale pair and is not in the middle of a turn.
fn stale_respawn_due(busy: bool, has_prompt: bool, stale: bool) -> bool {
    stale && !respawn_would_kill_a_turn(busy, has_prompt)
}

/// The account is launch-only too: it is the `CLAUDE_CONFIG_DIR` the child was
/// spawned under. A registry row with no account recorded is no change (the
/// next spawn would fall back to the default, which is what the child got).
fn account_differs(live_account: &str, want_account: Option<&str>) -> bool {
    want_account.is_some_and(|want| !want.is_empty() && want != live_account)
}

/// Does `session_id`'s live child run a different model, effort or account
/// than the registry now holds, i.e. a pick was made that only a respawn can
/// apply. Derived from the two records rather than stored as a flag, so picking
/// the original value back cancels the pending change and a daemon restart
/// cannot lose it. The account half matters most for a rate-limited chat: its
/// child stays alive on the exhausted account, so without a respawn every send
/// after an account switch is rejected again and the chat re-freezes.
pub(crate) fn launch_is_stale(state: &crate::daemon::state::DaemonState, session_id: &str) -> bool {
    let Some(live) = state.sessions.get(session_id) else { return false };
    let Some(inst) = state.registry.get(session_id) else { return false };
    launch_differs(&live.model, &live.effort, &inst.model, &inst.effort)
        || account_differs(&live.account_id, inst.account_id.as_deref())
}

/// Respawn `session_id` with the registry's model/effort if its live child is
/// stale (see [`launch_is_stale`]). Called BEFORE the write by a user send and by every daemon-originated
/// respawning send (`teardown.rs` `send_message_with_respawn*`), so
/// the picked model takes effect on that message without a "continue" turn.
/// Returns whether it respawned, which also means the child has a new broadcast
/// channel the caller's subscribers must re-attach to. A failed respawn is
/// logged and reported as `false`: the send then falls to its NotFound respawn.
///
/// The send right behind a respawn is not refused as busy: `restart_session`
/// returns after the old child leaves `state.sessions`, and the pump clears
/// `busy` in the same await-free stretch of `pump/exit.rs`, before the new
/// spawn's own awaits finish. A `busy` that outlives it is a gen mismatch the
/// registry logs (`set_busy_false_if_gen`), not something this respawn causes.
pub(crate) async fn refresh_stale_launch(
    state: &std::sync::Arc<crate::daemon::state::DaemonState>,
    session_id: &str,
) -> bool {
    // Each read is skipped once the answer no longer depends on it: this runs on
    // every user send, and most chats are not stale.
    let stale = launch_is_stale(state, session_id);
    let busy = stale && is_busy(state, session_id);
    let has_prompt = busy && has_open_prompt(state, session_id).await;
    // A turn running with no card open would be killed by this, and the send
    // behind it is about to be refused as busy anyway.
    if !stale_respawn_due(busy, has_prompt, stale) {
        return false;
    }
    // A switch to main chat waits behind this chat's background task, which a relaunch for its
    // new effort would kill. A moved account still relaunches: the old one may be exhausted.
    let moved_account = state.sessions.get(session_id).zip(state.registry.get(session_id))
        .is_some_and(|(live, i)| account_differs(&live.account_id, i.account_id.as_deref()));
    if !moved_account && crate::daemon::subchats::pending_main::holds_relaunch(state, session_id) {
        return false;
    }
    log::info!("daemon: {session_id} runs a stale model/effort/account, respawning before the next send");
    match restart_session(state, session_id).await {
        Ok(_) => true,
        Err(e) => {
            log::warn!("daemon: stale-launch respawn failed for {session_id}: {e}");
            false
        }
    }
}

/// `Err(ApiCreditBlocked)` when `account_id` is an API-credit account whose
/// cached Console status says it is out of credit or at its spend limit. An
/// account with no status (a subscription account, or one not polled yet)
/// passes: unknown never blocks.
pub fn refuse_account_if_api_credit_blocked(
    state: &crate::daemon::state::DaemonState,
    account_id: &str,
) -> Result<(), LifecycleError> {
    match state.api_credit.blocked_reason(account_id) {
        Some(reason) => {
            log::warn!("daemon: refused a turn on API-credit account {account_id}: {reason}");
            Err(LifecycleError::ApiCreditBlocked(reason))
        }
        None => Ok(()),
    }
}

/// [`refuse_account_if_api_credit_blocked`] for the account `session_id` will
/// run its next turn under: the registry's, else the live child's. The registry
/// leads because every send gate runs before `refresh_stale_launch`, and a child
/// still on the account Joe just moved the chat off would otherwise refuse the
/// send for a block that no longer applies, so the respawn onto the new account
/// never happened. An unknown session passes and is left to the caller's own
/// NotFound.
pub fn refuse_if_api_credit_blocked(
    state: &crate::daemon::state::DaemonState,
    session_id: &str,
) -> Result<(), LifecycleError> {
    let account_id = state
        .registry
        .get(session_id)
        .and_then(|i| i.account_id)
        .filter(|a| !a.is_empty())
        .or_else(|| state.sessions.get(session_id).map(|s| s.account_id.clone()));
    match account_id {
        Some(id) => refuse_account_if_api_credit_blocked(state, &id),
        None => Ok(()),
    }
}

/// Accept both bare family aliases (`opus`) and full model ids
/// (`claude-opus-4-8`). The session model picker is now data-driven from
/// `/v1/models`, which returns full ids; claude's `--model` flag accepts
/// either form, so validation only needs the family to be recognizable.
pub(crate) fn is_valid_model(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    VALID_MODELS.iter().any(|fam| m.contains(fam))
}

/// [`is_valid_model`] for the account the chat runs on: an `Endpoint` account
/// serves model ids no Claude family name appears in (`deepseek-v4-pro`), so it
/// takes any safe id, while every other kind keeps the family check.
pub(crate) fn is_valid_model_for(model: &str, account: &crate::accounts::Account) -> bool {
    if account.is_endpoint() {
        crate::accounts::is_valid_endpoint_model(model)
    } else {
        is_valid_model(model)
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct StartSessionParams {
    pub cwd: PathBuf,
    pub model: String,
    pub effort: String,
    /// If Some, resume an existing session JSONL; if None, generate a new UUID.
    pub resume_id: Option<String>,
    /// Registry account id to spawn under. `Some(id)` is a caller-picked
    /// account - the new-chat account picker (milestone 04) supplies this
    /// explicitly. `None` resolves to the daemon's cached
    /// `Settings.default_account_id`, which every other spawn path (and the
    /// picker itself when "default" is selected) relies on.
    #[serde(default)]
    pub account_id: Option<String>,
    /// Fork `resume_id`'s transcript into a fresh session id instead of
    /// resuming it in place. Used by `move_session_to_account` so a chat can
    /// continue on a different account without ever rebinding an existing
    /// session id, which would break the one-account-per-session invariant.
    /// Requires `resume_id`; ignored otherwise.
    #[serde(default)]
    pub fork: bool,
    /// Caller-supplied id for the "mint a new id" branch, so the caller can
    /// register the id's chat-config (auto-accept) before the child boots -
    /// see `move_session_to_account`. `None` falls back to a fresh UUID.
    #[serde(default)]
    pub new_session_id: Option<String>,
}

#[derive(Debug, Error)]
pub enum LifecycleError {
    #[error("invalid model or effort: model={0}, effort={1}")]
    InvalidConfig(String, String),
    #[error("metered billing detected: {0}")]
    MeteredBilling(String),
    #[error("session id {0} already exists in map")]
    AlreadyExists(String),
    /// A caller-supplied id reaches `turn_id`, which is joined into the mcp /
    /// hook-settings filenames AND string-formatted into the curl commands
    /// those hooks run through a shell. `start_session` is phone- and
    /// peer-machine-reachable, so an unchecked id is both a path traversal and
    /// a command injection that never touches Claude's own tool-permission
    /// prompt. Real ids are UUIDs.
    #[error("invalid session id: {0}")]
    InvalidSessionId(String),
    #[error("session id {0} not found")]
    NotFound(String),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    /// Distinct from `Io` on purpose: a GUI-launched app inherits no shell
    /// PATH, so this used to surface as a bare `os error 2` with nothing to
    /// act on. See `crate::util::claude_bin`.
    #[error("{0}")]
    ClaudeNotFound(String),
    // "On this machine" because the usual cause is a mirrored chat's folder, which
    // lives on the peer hosting it, being resumed here by mistake.
    #[error("cwd does not exist on this machine: {0} (a chat's folder lives on the machine hosting it)")]
    CwdMissing(PathBuf),
    #[error("no accounts registered - add an account before starting a chat")]
    NoAccounts,
    #[error("no default account set - pick one in Settings > Accounts")]
    NoDefault,
    #[error("account {0} not found in the registry")]
    AccountNotFound(String),
    #[error("account drift: {0}")]
    AccountDrift(String),
    #[error("account credentials: {0}")]
    AccountCredentials(String),
    #[error("session {0} is frozen - unfreeze it first")]
    Frozen(String),
    /// The session belongs to a put-away family (`subchats::put_away`): nothing of
    /// it starts, wakes or takes a message until its main chat is reopened. The
    /// payload is the whole refusal text, which starts with `PUT_AWAY:`.
    #[error("{0}")]
    PutAway(String),
    /// The `SESSION_BUSY:` prefix is load-bearing: it rides `ClientError::Rpc`'s
    /// Display all the way to the webview, where `isSessionBusyError` keys off it.
    #[error("SESSION_BUSY: session {0} is mid-turn - hold this message until the turn ends")]
    Busy(String),
    /// The `API_CREDIT_BLOCKED:` prefix is load-bearing like `SESSION_BUSY:`:
    /// it survives every transport as plain text, so a client can tell the
    /// refusal from a failure. The payload is the human reason, e.g. "Console
    /// spend limit $200 reached, resets 2026-11-01".
    #[error("API_CREDIT_BLOCKED: {0}")]
    ApiCreditBlocked(String),
    /// An endpoint account that cannot run as configured (no base URL). The
    /// payload is the whole text, which names what to change.
    #[error("{0}")]
    ProviderRefused(String),
}

/// A live `Session` for tests that need `state.sessions` to hold a child: a
/// `Session` owns a real `ChildStdin`, so this spawns a throwaway process.
/// Windows-only, like the other tests that spawn a probe child.
#[cfg(all(test, windows))]
pub(crate) mod probe;

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) mod provider_gate_tests;
