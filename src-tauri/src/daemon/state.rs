//! Daemon-side shared state container. Owns the registry, session map,
//! settings cache, notifier, and pending request map. One `Arc<DaemonState>`
//! is constructed in `bin/cc_conductor_daemon.rs` and injected into the hook
//! server, RPC handlers, and detector loop.

use crate::daemon::draft_store::DraftStore;
use crate::daemon::notifier::Notifier;
use crate::daemon::session::SessionMap;
use crate::daemon::settings_cache::SettingsCache;
use crate::sessions::registry::Registry;
use crate::daemon::push::PushManager;
use crate::storage::StorageManager;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::sync::{oneshot, Mutex, Notify};

mod commit_lock;
mod pending_questions;
mod prompts;
pub(crate) use prompts::is_quiet;
mod step_comments;
pub mod subagents;

use commit_lock::CommitLock;
use subagents::LiveSubagent;

pub type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;

/// Distinct from `PendingMap` (resolves only on a real user answer): this
/// resolves the instant a client commits to a question's fate, shown or
/// parked (todo 735).
pub type RenderConfirmMap = Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>;

pub struct DaemonState {
    pub sessions: SessionMap,
    pub registry: Arc<Registry>,
    pub settings: SettingsCache,
    pub notifier: Notifier,
    pub pending: PendingMap,
    /// Reliable-delivery store for prompts the app must surface (question cards).
    /// The lossy `notifier` broadcast can silently drop a frame under pipe
    /// backpressure, which left AskUserQuestion turns hung forever. Instead the
    /// daemon records each open prompt here (keyed by request id) and the app
    /// POLLS `list_pending_prompts` over the reliable RPC channel. Each value is
    /// `{ "id", "event", "payload" }` - `event` is the Tauri event the app emits,
    /// `payload` is its body. Inserted when the prompt opens, removed when it is
    /// answered or times out.
    pub pending_prompts: Arc<Mutex<HashMap<String, Value>>>,
    /// See [`RenderConfirmMap`]'s doc for why this can't reuse `pending`.
    pub render_confirm: RenderConfirmMap,
    /// Signalled by the `shutdown_daemon` RPC so the main loop exits the
    /// process. `run_daemon_main` selects on `shutdown.notified()`.
    pub shutdown: Arc<Notify>,
    /// The daemon's OWN connection to the shared `companion.db`. The app owns
    /// the one-time JSONL->DB migration; the daemon only WRITES new rows (token
    /// records from `/refresh`, skill events from `/hooks/stop`). WAL +
    /// busy_timeout (set in `storage::db::open_db`) lets both processes touch the
    /// file concurrently. `None` if the DB failed to open at daemon startup, in
    /// which case the write paths fall back to a warn-and-skip (never a panic).
    /// A `std::sync::Mutex` because `rusqlite::Connection` is `!Sync`; every
    /// write locks briefly for a single synchronous INSERT and never holds the
    /// guard across an await.
    pub db: Option<Arc<std::sync::Mutex<StorageManager>>>,
    /// Web Push manager (ai_todo 119), set once at daemon startup via
    /// [`DaemonState::init_push`]. `None` in tests and until init runs, so every
    /// push path no-ops gracefully when absent.
    pub push: OnceLock<Arc<PushManager>>,
    /// Per-project commit mutex (keyed by `project_id`), enforced by the
    /// `PreToolUse`/`PostToolUse` Bash hooks in `hooks_server::commit_lock` so
    /// two concurrent `claude -p` sessions in the same project repo never run
    /// `git commit` at the same time - hit live 2026-07-21 as a patch-apply
    /// collision during partial-staging surgery. A plain `std::sync::Mutex`:
    /// every access is a quick check-and-set with no await held across it,
    /// same shape as `db` above.
    commit_locks: std::sync::Mutex<HashMap<String, CommitLock>>,
    /// In-flight `Agent` calls per session, and the ones an interrupt killed
    /// before they could report back - see `state::subagents`. Plain
    /// `std::sync::Mutex` for the same reason as `commit_locks`: every access
    /// is a short check-and-set with no await held across it.
    live_subagents: std::sync::Mutex<HashMap<String, Vec<LiveSubagent>>>,
    killed_subagents: std::sync::Mutex<HashMap<String, Vec<LiveSubagent>>>,
    /// Per-Jarvis-session wake queue (todo 272 chunk 3) - see
    /// `daemon::jarvis_wake` for the enqueue/drain contract. Public (not a
    /// `DaemonState` method wrapper) because the module's free functions read
    /// and write it directly, the same shape `sessions`/`registry` above use
    /// for their own daemon-wide consumers.
    pub jarvis_wakes: crate::daemon::jarvis_wake::WakeQueue,
    /// Per-session wake queue for the inter-agent repo coordination channel -
    /// see `daemon::repo_channel_wake` for the enqueue/drain contract. Its own
    /// `WakeQueue` type (todo 743): each queued line carries a sender id
    /// alongside the text, which `jarvis_wakes`'s plain-`String` queue doesn't
    /// need.
    pub repo_channel_wakes: crate::daemon::repo_channel_wake::WakeQueue,
    /// Where the daemon-built notices in `repo_channel_wakes` are kept so a
    /// killed daemon still delivers them. Unset until
    /// `repo_channel_wake::restore_at_boot` runs, so tests never write a file.
    pub repo_channel_wake_file: OnceLock<std::path::PathBuf>,
    /// Cross-surface draft sync (composer text, AUQ partial answers, held
    /// messages) - see `draft_store.rs` module doc. In-memory only, never
    /// persisted; `held_count` on `Instance` is the separate broadcast signal.
    pub draft_store: DraftStore,
    /// Idempotency keys for `start_session` - see `daemon::start_tokens`. A
    /// dropped connection doesn't cancel a spawn, so a retry under the same
    /// placeholder id must resolve to the child that already booted.
    pub start_tokens: crate::daemon::start_tokens::StartTokens,
    /// Monotonic source for `question-requested` payloads' `seq` field.
    /// `pending_prompts` is a `HashMap` - iteration order isn't chronological,
    /// so this lets callers tell a genuinely newer question apart from a
    /// stale/ghost one for the same session.
    prompt_seq: AtomicU64,
    /// Where durable question cards are persisted (`state::pending_questions`).
    /// Unset until `init_pending_questions` runs, so tests and the app-side
    /// state never write a file.
    pending_questions_path: OnceLock<std::path::PathBuf>,
    /// Version stamped on each save's snapshot and the last one written, so a
    /// save that lost a race never overwrites a newer file.
    pending_questions_version: AtomicU64,
    pending_questions_written: std::sync::Mutex<u64>,
    /// This daemon's machine identity + paired peers (multi-machine
    /// federation). `None` until [`DaemonState::init_machines`] runs at
    /// daemon startup (needs `app_data`, unknown at construction) - mirrors
    /// `push`'s OnceLock above.
    pub machines: OnceLock<Arc<crate::daemon::machines::MachineRegistry>>,
    /// Cached instance lists mirrored in from every paired peer machine,
    /// kept current by `daemon::machines::peer_link` - see `all_instances`.
    /// Always constructed (unlike `machines` above): a daemon with no peers
    /// yet still needs an empty cache to merge against.
    pub mirror: Arc<crate::daemon::machines::MirrorState>,
    /// Owns the live per-peer link tasks (`daemon::machines::peer_link`),
    /// keyed by `machine_id` - see `MachineHub::sync_links`.
    pub hub: Arc<crate::daemon::machines::MachineHub>,
    /// Live desktop-pipe relay tasks forwarding a mirrored session's chat
    /// events in from its owning peer (`machines::relay`), keyed by
    /// `(ConnectionContext::conn_id, session_id)`. Distinct from
    /// `ConnectionContext::subscriptions` (a bare local `AbortHandle`): a
    /// relay's real cleanup unit is two nested tasks wrapped by
    /// `machines::relay::AbortOnDrop`, and `detach_session` needs `state` to
    /// reach it, which the per-connection subscriptions map doesn't carry.
    pub relays: Arc<Mutex<HashMap<(u64, String), tokio::task::JoinHandle<()>>>>,
    /// Lazily-bound iroh dial endpoint (`daemon::machines::iroh_dial`), used
    /// by `peer_client::reach_url` to proxy an iroh-only peer as a loopback
    /// URL. A `tokio::sync::OnceCell` rather than a plain field constructed
    /// up front: a daemon with only `direct_url` peers (or none at all)
    /// should never bind the extra endpoint. Access via
    /// [`DaemonState::iroh_dialer`], never this field directly.
    iroh_dialer: tokio::sync::OnceCell<Arc<crate::daemon::machines::IrohDialer>>,
    /// Comments Joe leaves on a still-`pending` `write_plan` step (todo 898),
    /// keyed by `session_id` -> step `text` (the same identity key
    /// `plan.rs::validate_steps` and the checklist renderer's row map use) ->
    /// the comment. `hooks_server::plan::on_write_plan` takes (removes) one
    /// the moment that call sees the step go `active`, so the comment rides
    /// back in THAT call's own tool response and never touches the session's
    /// stdin (todo 743). See `state::step_comments` for the full lifecycle.
    pub step_comments: Arc<Mutex<HashMap<String, HashMap<String, String>>>>,
    /// Console-derived credit figures per `ApiCredit` account, and the block
    /// flag the send/spawn gate reads - see `daemon::api_credit`.
    pub api_credit: crate::daemon::api_credit::ApiCreditHub,
    /// What each Endpoint account has left at its provider (balance, key cap,
    /// plan window); informational, never a gate - see `daemon::provider_usage`.
    pub provider_usage: crate::daemon::provider_usage::ProviderUsageHub,
    /// Live "is Joe in a meeting" for the `in_meeting` tool and the schedule's
    /// `after_meeting` gate. Idle (no thread, no OS calls) until one of them
    /// asks - see `daemon::meeting_monitor`.
    pub meeting: Arc<crate::daemon::meeting_monitor::MeetingMonitor>,
    /// Refuses a job end once while the chat's plan has open steps - see
    /// `daemon::plan_close`.
    pub plan_close: crate::daemon::plan_close::PlanCloseGate,
    /// Mints and checks each chat's `CC_BROKER_TOKEN`; closing a chat revokes it
    /// (the ended hook below) - see `daemon::broker::session`.
    pub broker_sessions: crate::daemon::broker::session::BrokerSessions,
    /// The one broker engine, built on the first call (see [`DaemonState::broker_engine`]).
    broker_engine: OnceLock<Arc<crate::daemon::broker::engine::Engine>>,
    /// Every chat sound and phone push goes through it - see `daemon::notify_gate`.
    pub notify_gate: crate::daemon::notify_gate::NotifyGate,
    /// Set by boot until the session snapshot is back in the registry, and left set
    /// when it could not be read (`daemon::chat_restore`).
    rows_unrestored: AtomicBool,
}

impl DaemonState {
    /// Whether a chat missing from the registry may only be one that was never read
    /// back, so no pass may drop what it holds for it as for a chat that is gone.
    pub fn rows_unrestored(&self) -> bool {
        self.rows_unrestored.load(Ordering::SeqCst)
    }

    pub(crate) fn mark_rows_unrestored(&self) {
        self.rows_unrestored.store(true, Ordering::SeqCst);
    }

    pub(crate) fn mark_rows_restored(&self) {
        self.rows_unrestored.store(false, Ordering::SeqCst);
    }

    pub fn new(
        sessions: SessionMap,
        settings: SettingsCache,
    ) -> Arc<Self> {
        Self::with_db(sessions, settings, None)
    }

    /// Constructor that threads in the daemon's `companion.db` handle.
    /// `run_daemon_main` opens the store once and passes it here; tests use
    /// [`DaemonState::new`] (no DB).
    pub fn with_db(
        sessions: SessionMap,
        settings: SettingsCache,
        db: Option<Arc<std::sync::Mutex<StorageManager>>>,
    ) -> Arc<Self> {
        let state = Arc::new(Self {
            sessions,
            registry: Arc::new(Registry::new()),
            settings,
            notifier: Notifier::new(),
            pending: Arc::new(Mutex::new(HashMap::new())),
            pending_prompts: Arc::new(Mutex::new(HashMap::new())),
            render_confirm: Arc::new(Mutex::new(HashMap::new())),
            shutdown: Arc::new(Notify::new()),
            db,
            push: OnceLock::new(),
            commit_locks: std::sync::Mutex::new(HashMap::new()),
            live_subagents: std::sync::Mutex::new(HashMap::new()),
            killed_subagents: std::sync::Mutex::new(HashMap::new()),
            jarvis_wakes: crate::daemon::jarvis_wake::new_queue(),
            repo_channel_wakes: crate::daemon::repo_channel_wake::new_queue(),
            repo_channel_wake_file: OnceLock::new(),
            draft_store: DraftStore::new(),
            start_tokens: crate::daemon::start_tokens::StartTokens::new(),
            prompt_seq: AtomicU64::new(0),
            pending_questions_path: OnceLock::new(),
            pending_questions_version: AtomicU64::new(0),
            pending_questions_written: std::sync::Mutex::new(0),
            machines: OnceLock::new(),
            mirror: Arc::new(crate::daemon::machines::MirrorState::new()),
            hub: Arc::new(crate::daemon::machines::MachineHub::new()),
            relays: Arc::new(Mutex::new(HashMap::new())),
            iroh_dialer: tokio::sync::OnceCell::new(),
            step_comments: Arc::new(Mutex::new(HashMap::new())),
            api_credit: crate::daemon::api_credit::ApiCreditHub::new(),
            provider_usage: crate::daemon::provider_usage::ProviderUsageHub::new(),
            meeting: Arc::new(crate::daemon::meeting_monitor::MeetingMonitor::new()),
            notify_gate: crate::daemon::notify_gate::NotifyGate::new(),
            plan_close: crate::daemon::plan_close::PlanCloseGate::new(),
            broker_sessions: crate::daemon::broker::session::BrokerSessions::new(),
            broker_engine: OnceLock::new(),
            rows_unrestored: AtomicBool::new(false),
        });
        // Weak, because the registry lives inside the state it would point back at.
        let weak = Arc::downgrade(&state);
        state.registry.set_ended_hook(Arc::new(move |sid| {
            if let Some(state) = weak.upgrade() {
                // Per-chat maps that would otherwise keep one entry per chat until restart.
                state.notify_gate.forget(sid);
                state.plan_close.forget(sid);
                // Every close path ends in `mark_ended`, so this is the one place
                // a closed chat's broker token dies.
                state.broker_sessions.revoke(sid);
                crate::daemon::hooks_server::forget_riders(sid);
                crate::daemon::subchats::on_chat_ended(&state, sid);
                state.drop_prompts_of_ended_chat(sid);
            }
        }));
        state
    }

    /// Loads (or mints) this daemon's machine registry from `app_data`.
    /// Idempotent: a second call is ignored, same contract as `init_push`.
    pub fn init_machines(&self, app_data: std::path::PathBuf) {
        let registry = Arc::new(crate::daemon::machines::MachineRegistry::load(&app_data));
        // Only on the first call, like `machines.set` below: a repeat would
        // reload the record over whatever the live links already wrote.
        if self.machines.get().is_none() {
            self.mirror.attach_ownership_store(&app_data, |id| registry.peer(id).is_some());
        }
        let _ = self.machines.set(registry);
    }

    /// The daemon's one broker engine (`broker::front::daemon_engine`): built on the first
    /// call so a daemon that never serves an `api_read` opens no policy file, and it needs the
    /// data dir, which a test points at its own folder. It refuses an unscoped request, so
    /// only a front that went through `SessionClaims::request` can reach it.
    pub fn broker_engine(&self) -> Result<Arc<crate::daemon::broker::engine::Engine>, String> {
        if let Some(e) = self.broker_engine.get() {
            return Ok(e.clone());
        }
        let dir = crate::settings::paths::data_dir().map_err(|e| format!("the broker cannot find its data folder: {e}"))?;
        let built = Arc::new(crate::daemon::broker::front::daemon_engine(&dir)?);
        // A racing first call may have set it already; either engine is equivalent, keep the winner.
        let _ = self.broker_engine.set(built);
        self.broker_engine.get().cloned().ok_or_else(|| "the broker engine did not initialise".to_string())
    }

    /// The engine when something already built it. The add/replace card clears the engine's
    /// per-token caches, and an engine nobody built has none to clear.
    pub fn broker_engine_if_built(&self) -> Option<Arc<crate::daemon::broker::engine::Engine>> {
        self.broker_engine.get().cloned()
    }

    /// Puts `engine` in place of the lazily built one, before its first use. Tests aim the
    /// engine at a mock server and a private data folder; a no-op once an engine exists. Test-only,
    /// so no production path can install an engine built without `require_scope`.
    #[cfg(test)]
    pub fn install_broker_engine(&self, engine: Arc<crate::daemon::broker::engine::Engine>) {
        let _ = self.broker_engine.set(engine);
    }

    /// Next value in the `question-requested` ordering sequence (see `prompt_seq`).
    pub fn next_prompt_seq(&self) -> u64 {
        self.prompt_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Lazily binds and returns the shared iroh dial endpoint (see
    /// `iroh_dialer`'s field doc). Fails only if the bind itself fails; a
    /// caller that never needs iroh (no peer lacks a `direct_url`) never
    /// triggers this at all.
    pub async fn iroh_dialer(&self) -> Result<Arc<crate::daemon::machines::IrohDialer>, String> {
        self.iroh_dialer
            .get_or_try_init(|| async { crate::daemon::machines::IrohDialer::new().await.map(Arc::new) })
            .await
            .cloned()
    }

    /// Test seam: pre-seeds the dialer so `peer_client::reach_url`'s iroh
    /// branch can be exercised against an offline `presets::Minimal` endpoint
    /// instead of `iroh_dialer()`'s real (network-touching) `presets::N0` one.
    #[cfg(test)]
    pub fn set_iroh_dialer_for_test(&self, dialer: Arc<crate::daemon::machines::IrohDialer>) {
        let _ = self.iroh_dialer.set(dialer);
    }

    /// Register a fresh render-confirmation waiter `on_question_request` holds
    /// across its timeout race. A redundant re-register just replaces the sender.
    pub async fn register_render_confirm(&self, id: &str) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        self.render_confirm.lock().await.insert(id.to_string(), tx);
        rx
    }

    /// Resolve `id`'s waiter, if still open - called from BOTH frontend
    /// branches (shown or parked). No-op past the timeout or for an unknown id.
    pub async fn confirm_question_rendered(&self, id: &str) {
        if let Some(tx) = self.render_confirm.lock().await.remove(id) {
            let _ = tx.send(());
        }
    }

    /// Drop a still-open waiter once its timeout elapses, so an unconfirmed
    /// question (no client attached) doesn't leak an entry forever.
    pub async fn cancel_render_confirm(&self, id: &str) {
        self.render_confirm.lock().await.remove(id);
    }

    /// Load the Web Push manager (VAPID key + persisted phone subscriptions
    /// under `app_data`) and install it. Idempotent: a second call is ignored.
    pub fn init_push(&self, app_data: std::path::PathBuf) {
        let pm = PushManager::load(app_data);
        if crate::daemon::on_shared_data() {
            log::info!("[push] test/dev daemon on the shared data dir: outgoing pushes disabled");
            pm.disable_outbound();
        }
        let _ = self.push.set(pm);
    }

    /// The ended hook's prompt sweep (`drop_prompts_for_ended_session`), detached
    /// because `mark_ended` is called from sync code too. A chat taken over by
    /// another process (`EndReason::Moved`) is left alone, as before the sweep existed.
    fn drop_prompts_of_ended_chat(self: &Arc<Self>, session_id: &str) {
        if self.registry.get(session_id).is_some_and(|i| i.end_reason == Some(crate::types::EndReason::Moved)) {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        let (state, sid) = (self.clone(), session_id.to_string());
        handle.spawn(async move {
            let dropped = state.drop_prompts_for_ended_session(&sid).await;
            if dropped > 0 {
                log::info!("daemon: chat {sid} ended with {dropped} open prompt(s); dropped");
                crate::daemon::machines::publish_instances_changed(&state);
            }
        });
    }

    /// `session_id` has no open prompt left: clear the phone's banner for it.
    /// The chat no longer waits on Joe, so the notify gate counts its next
    /// request as a change. The clear is spawned so no prompt path waits on the relay.
    pub fn fire_prompts_resolved(&self, session_id: &str) {
        self.notify_gate.reset(session_id);
        self.clear_resolved_banner(session_id);
    }

    /// The banner half of [`Self::fire_prompts_resolved`], for a caller that
    /// already reset the notify gate under the prompts lock.
    pub(crate) fn clear_resolved_banner(&self, session_id: &str) {
        let Some(pm) = self.push.get().cloned() else { return };
        let sid = session_id.to_string();
        tokio::spawn(async move {
            pm.notify_resolved(sid).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::types::Settings;

    #[test]
    fn ending_a_chat_prunes_its_notify_gate_and_plan_close_entries() {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        st.registry.upsert_interactive("c1", std::path::Path::new("."), "proj", "2026-11-12T00:00:00Z");
        st.notify_gate.turn_started("c1");
        st.plan_close.record("c1", 1, &[crate::types::PlanStepSnapshot { text: "a".into(), status: "pending".into() }]);
        st.registry.mark_ended("c1", crate::types::EndReason::Manual, "2026-11-12T00:01:00Z");
        assert_eq!(st.notify_gate.turn("c1"), 0, "turn count dropped");
        assert!(st.plan_close.check_end("c1", 1, "x").is_none(), "plan track dropped");
    }

    #[tokio::test]
    async fn state_constructs_with_empty_registry_and_pending() {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        assert_eq!(st.registry.list().len(), 0);
        assert_eq!(st.pending.lock().await.len(), 0);
    }

    #[tokio::test]
    async fn next_prompt_seq_is_monotonic() {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let a = st.next_prompt_seq();
        let b = st.next_prompt_seq();
        let c = st.next_prompt_seq();
        assert!(a < b && b < c);
    }

    #[tokio::test]
    async fn confirm_question_rendered_resolves_a_registered_waiter() {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let rx = st.register_render_confirm("q1").await;
        st.confirm_question_rendered("q1").await;
        assert!(rx.await.is_ok(), "the waiter must resolve once confirmed");
        assert!(st.render_confirm.lock().await.get("q1").is_none(), "confirming must remove the entry");
    }

    #[tokio::test]
    async fn confirm_question_rendered_is_a_noop_for_an_unregistered_id() {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        // Must not panic - a duplicate/late confirm for an id nobody (or no
        // longer) has a waiter for is a normal race, not a bug.
        st.confirm_question_rendered("never-registered").await;
    }

    #[tokio::test]
    async fn cancel_render_confirm_drops_the_waiter_without_resolving_it() {
        let st = DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()));
        let rx = st.register_render_confirm("q1").await;
        st.cancel_render_confirm("q1").await;
        assert!(rx.await.is_err(), "a cancelled waiter's sender is dropped, never resolved");
        assert!(st.render_confirm.lock().await.get("q1").is_none());
    }
}
