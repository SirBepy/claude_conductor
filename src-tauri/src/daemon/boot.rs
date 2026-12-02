//! Daemon boot sequence: binds the lockfile, builds the RPC router with
//! every registered method group, starts the background tasks (detector,
//! schedule, busy watchdog, remote/iroh servers, STT idle shutdown), restores
//! persisted session state, then runs the platform accept loop until
//! shutdown. Kept apart from `mod.rs` so that file stays a plain module
//! re-export list.

use crate::daemon::lockfile::LockGuard;
use crate::daemon::rpc::Router;
use crate::daemon::session::new_session_map;
use crate::daemon::settings_cache::SettingsCache;
use crate::daemon::state::DaemonState;
use crate::daemon::{
    api_credit, browser, busy_watchdog, claude_config, detector_task, external_adopt, health, hooks_server,
    instance, iroh_tunnel, machines, methods, modes, provider_usage, remote_server, resume_interrupted, schedule,
};
#[cfg(unix)]
use crate::daemon::transport_unix;
#[cfg(windows)]
use crate::daemon::transport_windows;
use crate::types::Settings;

fn load_initial_settings() -> Settings {
    // Best-effort load. If settings.json is missing / unparseable, the daemon
    // starts with Settings::default(); the app pushes its authoritative copy on
    // connect via `set_settings`.
    let Ok(path) = crate::settings::paths::settings_file() else { return Settings::default() };
    crate::settings::load(&path)
}

/// Set once the daemon starts killing its children to exit. A child killed then
/// was cut off, not dead: its exit handler keeps the turn for the next boot's
/// `resume_interrupted` and raises no card (`subchats::turn_end::is_shutdown_exit`).
static SHUTTING_DOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn is_shutting_down() -> bool {
    SHUTTING_DOWN.load(std::sync::atomic::Ordering::SeqCst)
}

/// Kill every live session's process tree. Shared by the two shutdown paths
/// that both need to reap in-flight chat children: the main loop's Ctrl-C /
/// `shutdown_daemon`-notify exit below, and the `shutdown_daemon` RPC handler
/// (`daemon/methods/lifecycle.rs`). Without this, a session with a turn still
/// in flight leaves its `claude` child (and subprocess tree) orphaned - there
/// is no pump task left to reap it once the daemon process is gone.
pub fn kill_all_sessions(state: &DaemonState) {
    // Before the kills, so each pump's exit handler sees the daemon going down.
    // Not in unit tests: the flag is process-wide, and `shutdown_daemon_returns_ok`
    // would make every death-card test running beside it read as a shutdown.
    #[cfg(not(test))]
    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
    for entry in state.sessions.iter() {
        crate::util::kill::kill_tree(entry.pid);
    }
    // The Answers card's warm Ask processes too: a live one keeps the runtime
    // from shutting down (ask/warm.rs).
    crate::ask::warm::shutdown();
}

/// Daemon process entry. Called by the standalone `cc-conductor-daemon` bin
/// (used by the daemon e2e tests) and by the app binary when launched with
/// `--daemon`. Assumes a Tokio multi-thread runtime is already active.
pub async fn run_daemon_main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let app_data = super::app_data_dir();
    std::fs::create_dir_all(&app_data)?;
    // Instance-suffixed lockfile so a test daemon (CC_DAEMON_INSTANCE set)
    // never reclaims the production daemon's lock (ai_todo 71).
    let lock_path = app_data.join(format!("daemon{}.lock", instance::instance_suffix()));
    let _lock = LockGuard::acquire(lock_path)?;
    // ai_todo 228 diagnostics: if a duplicate daemon process is momentarily
    // alive (ai_todo 151's crash-loop scenario) and both write to the same
    // log file, this pid lets the next investigation tell the lines apart.
    log::info!("daemon: started, pid={}", std::process::id());

    // Holding the lock means no other daemon owns the leftover list, so a
    // temporary secret a crashed run never got to sweep is removed now.
    crate::daemon::secret_target::init_persistence(&app_data, &instance::instance_suffix());

    let initial_settings = load_initial_settings();
    let settings_cache = SettingsCache::new(initial_settings);

    // The daemon opens its OWN connection to the shared companion.db (the app
    // owns the one-time JSONL->DB migration; the daemon only writes new rows).
    // WAL + busy_timeout in storage::db::open_db let both processes coordinate.
    // Best-effort: a failure to open must not abort the daemon (hooks, chat,
    // channels all still work), so log and run without DB-backed token/skill
    // persistence rather than exiting.
    let db = match crate::settings::paths::companion_db()
        .map_err(|e| e.into())
        .and_then(|p| crate::storage::StorageManager::open(&p))
    {
        Ok(mgr) => {
            log::info!("daemon: opened companion.db for token/skill writes");
            Some(std::sync::Arc::new(std::sync::Mutex::new(mgr)))
        }
        Err(e) => {
            log::error!("daemon: failed to open companion.db (token/skill writes disabled): {e:#}");
            None
        }
    };

    let state = DaemonState::with_db(new_session_map(), settings_cache.clone(), db);

    // Web Push manager (ai_todo 119): loaded before the hook server so the
    // blocked-prompt fire path can reach it. Owns VAPID keys + phone
    // subscriptions persisted under app_data.
    state.init_push(app_data.clone());

    // Before anything can revive or card a sub, so the record of deaths already
    // announced is read before it is first used (`subchats::announced`).
    crate::daemon::subchats::announced::init();

    // Durable question cards come back before the hooks server or any RPC
    // serves, so the first `list_pending_prompts` poll already sees them. The
    // registry is not restored yet; `reconcile_pending_questions` (run once
    // every registry source has loaded) drops the cards of sessions that did
    // not survive.
    state.init_pending_questions(&app_data).await;

    let mut router = Router::new();
    health::register(&mut router);
    methods::register(&mut router, state.clone());
    methods::register_notifier(&mut router, state.notifier.clone());
    methods::register_settings(&mut router, settings_cache, state.notifier.clone(), {
        let state = state.clone();
        move || crate::daemon::machines::settings_sync::on_app_push(&state)
    });
    methods::register_responders(&mut router, state.clone());
    methods::register_secret(&mut router, state.clone());
    methods::register_broker_card(&mut router, state.clone());
    methods::register_broker_friction(&mut router);
    methods::register_chat_registry(&mut router, state.clone());
    methods::register_usage(&mut router, state.clone());
    methods::register_context(&mut router, state.clone());
    methods::register_history(&mut router, state.clone());
    methods::register_preview(&mut router, state.clone());
    methods::register_schedule(&mut router, state.clone());
    methods::register_jarvis(&mut router, state.clone());
    methods::register_worktrees(&mut router, state.clone());
    methods::register_pr_review(&mut router, state.clone());
    methods::register_statusbar(&mut router, state.clone());
    methods::register_drain(&mut router, state.clone());
    methods::register_files(&mut router, state.clone());
    methods::register_create_project(&mut router, state.clone());
    methods::register_github_repos(&mut router, state.clone());
    methods::register_drafts(&mut router, state.clone());
    methods::register_step_comments(&mut router, state.clone());
    methods::register_user_todos(&mut router, state.clone());
    methods::register_project_dashboard(&mut router, state.clone());
    methods::register_hidden_chats(&mut router, state.clone());
    methods::register_push(&mut router, state.clone());
    methods::register_chat_heads_order(&mut router, state.clone());
    methods::register_skill_scope(&mut router, state.clone());
    methods::register_gaming_mode(&mut router, state.clone());
    methods::register_drafts_store(&mut router, state.clone());
    methods::register_ask(&mut router, state.clone());
    methods::register_answers(&mut router, state.clone());
    methods::register_picks(&mut router, state.clone());
    methods::register_put_away(&mut router, state.clone());
    methods::register_promote(&mut router, state.clone());
    methods::register_sub_view(&mut router, state.clone());
    methods::register_quick_views(&mut router, state.clone());
    methods::register_claude_ai_publish(&mut router, state.clone());
    methods::register_voice(&mut router, state.clone());
    methods::register_machines(&mut router, state.clone());
    methods::register_link_journal(&mut router);
    super::voice_upload::register_voice_upload(&mut router, app_data.clone());
    super::voice_transcribe::install(app_data.clone());
    super::voice_triage::register_voice_triage(&mut router, state.clone(), app_data.clone());
    methods::register_mcp_servers(&mut router, state.clone());
    methods::register_api_credit(&mut router, state.clone());
    methods::register_provider_usage(&mut router, state.clone());
    // Peer-facing halves of `spawn_chat`'s `machine` and `post_message`'s
    // `to` (multi-machine chat parity): reached only via a paired peer's
    // forwarded call, gated `M`-only in `remote_transport_table::TRANSPORT_TABLE`.
    methods::spawn_chat::register_spawn_chat_rpc(&mut router, state.clone());
    // Desktop-pipe-only: the Backlog panel's "Start a chat on it".
    methods::spawn_chat::register_todo_chat_rpc(&mut router, state.clone());
    methods::channel::register_channel_rpc(&mut router, state.clone());
    // Mirrored-session forwarding seam (multi-machine federation): must run
    // after every register_* call above so it can consult the fully-built
    // TRANSPORT_TABLE-backed `allowed` check, though ordering doesn't
    // actually matter here (it only sets a field, doesn't read the map).
    machines::forward::install(state.clone(), &mut router);

    // Bind hook server BEFORE the RPC accept loop so in-flight claude
    // processes can re-discover the port the moment we're up.
    let _hook_port = match hooks_server::spawn(state.clone()).await {
        Ok(port) => Some(port),
        // Another process answers the HTTP port. This is normally a healthy
        // duplicate-spawn race (two apps calling ensure_daemon at once), but
        // ai_todo 151: the HTTP health check alone can't tell that apart from
        // a wedged old daemon whose named-pipe accept loop died while its HTTP
        // server kept answering - in that case exiting here strands every
        // future launch on a dead pipe forever (the app's ensure_daemon only
        // ever retries the pipe, never the HTTP port). Probe the pipe too
        // before trusting the "healthy" verdict.
        Err(hooks_server::HookBindError::HealthyDaemonExists(port)) => {
            let pipe_addr = crate::daemon_client::daemon_addr_for_current_user();
            let pipe_alive = tokio::time::timeout(
                std::time::Duration::from_millis(500),
                crate::daemon_client::PersistentClient::connect(&pipe_addr),
            )
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false);
            if pipe_alive {
                log::info!("daemon: a healthy daemon already serves port {port}; exiting (duplicate-spawn race)");
                return Ok(());
            }
            log::warn!(
                "daemon: port {port} answers /health but the named pipe is not accepting \
                 connections (ai_todo 151) - a previous daemon is likely wedged; continuing \
                 startup without re-binding the hook HTTP port so pipe-based IPC can recover"
            );
            None
        }
        Err(e) => return Err(e.into()),
    };
    detector_task::spawn(state.clone());
    // Scheduled messages / scheduled new-chats (scheduling feature, Phase 1).
    schedule::spawn(state.clone());
    // Busy-flag backstop (todo 525) - see its module doc for the threshold
    // and why a legitimate long-running turn can't trip it.
    busy_watchdog::spawn(state.clone());
    // Warns (never kills) when system RAM crosses 90%, naming the heaviest chat.
    crate::daemon::ram_guard::spawn(state.clone());
    // Adopts a gaming record from before modes existed and ends a mode whose
    // end time passed (docs/architecture/daemon-messages.md, Modes).
    modes::spawn(state.clone());
    // Keeps every API-credit account's Console balance fresh for the send gate.
    api_credit::spawn_poller(state.clone());
    // Keeps every DeepSeek / OpenRouter account's balance and key cap fresh for the Accounts page.
    provider_usage::spawn_poller(state.clone());

    // Startup + periodic (every 24h) GC of leaked per-turn mcp-temp files
    // (`.mcp.json` / hook `.settings.json`) - see `claude_config::gc_temp_files`.
    tokio::spawn(async {
        loop {
            claude_config::gc_temp_files();
            tokio::time::sleep(std::time::Duration::from_secs(24 * 3600)).await;
        }
    });

    // Remote-access server (phone cockpit, Phase 1). Localhost-bound + token-
    // authed; reached from outside only through the iroh tunnel below.
    // Best-effort: never fails daemon startup. See daemon/remote_server.rs for the security
    // boundary.
    let stt = remote_server::spawn(state.clone(), app_data.clone(), router.clone());

    // iroh tunnel to that same server: how phones and paired
    // machines reach this daemon. Binds and closes live with the remote-access
    // switch. Same best-effort contract.
    let iroh = iroh_tunnel::spawn(app_data.clone(), state.settings.clone());

    // Idle-shutdown tick for the STT voice sidecar: every 60s, kill it if it has
    // been idle (zero active /ws/transcribe connections) past the 5-min timeout,
    // so the GPU model frees VRAM when voice mode is unused.
    {
        let stt_tick = stt.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                stt_tick.maybe_idle_shutdown().await;
            }
        });
    }

    // Claude's own browser: registered after the remote server took its
    // router clone, so these window controls stay desktop-pipe only. Same 60s
    // tick ends idle per-chat drivers, then Chrome itself, and forgets the
    // pinned browser of chats gone from the registry.
    browser::rpc::register(&mut router);
    // The bridge listens from the start, not on first use: Joe's browser
    // connects whenever it runs, so a chat's first call finds it ready.
    browser::bridge::get().start().await;
    // Only the default instance owns the browsers' native-host registration;
    // a dev or test daemon pointing it at its own exe would break Joe's pairing.
    if crate::daemon::instance::instance_suffix().is_empty() {
        let registered = std::env::current_exe()
            .map_err(|e| e.to_string())
            .and_then(|exe| crate::settings::paths::data_dir().map_err(|e| e.to_string()).map(|dir| (exe, dir)))
            .and_then(|(exe, dir)| browser::bridge::native_host::register(&exe, &dir));
        if let Err(e) = registered {
            log::warn!("browser bridge: native host registration failed: {e}");
        }
    }
    let browser_registry = state.registry.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            browser::get().sweep_idle().await;
            browser::get().prune_targets(&browser_registry.known_session_ids().into_iter().collect()).await;
        }
    });

    // Restore Interactive (in-app) chats persisted before the last shutdown.
    // The registry is in-memory only; without this, every daemon restart (reboot,
    // crash, kill-orphans) drops every in-app chat from the sidebar. Must run
    // BEFORE the adopt_* scans so restored ids are already in known_session_ids()
    // and a live terminal session for the same id isn't clobbered Interactive
    // -> External (or vice versa).
    {
        let path = crate::settings::paths::interactive_sessions_file().unwrap_or_default();
        let snapshot = crate::sessions::persistence::load_snapshot(&path);
        let interrupted = resume_interrupted::interrupted_sessions(
            &snapshot,
            crate::sessions::chat_state::get,
            chrono::Utc::now().timestamp_millis(),
        );
        let restored = crate::sessions::persistence::populate_registry(&state.registry, snapshot);
        // A put-away main chat's record and its row flag are written one after the
        // other; a crash between them is repaired here, before the resumes below and
        // any wake path ask.
        crate::daemon::subchats::put_away::restore(&state);
        if restored > 0 {
            log::info!("restored {restored} interactive session(s) from snapshot");
            crate::daemon::machines::publish_instances_changed(&state);
        }
        // populate_registry skips a chat whose project folder is gone.
        let interrupted = interrupted.into_iter().filter(|id| state.registry.get(id).is_some()).collect();
        resume_interrupted::spawn_resumes(state.clone(), interrupted);
        // A main chat that ended while the daemon was down is not in the snapshot,
        // so its subs come back pointing at nothing. Settle them now rather than
        // hide them until the first tick.
        crate::daemon::subchats::closing::heal_orphans(&state).await;
        // Subs held for their project's writer slot when the daemon stopped:
        // their rows are back, so the queue is too, and its head starts.
        crate::daemon::subchats::writers::restore(&state);
        // Text Joe's follow-ups left for busy subs was written to disk before
        // "Passed to" showed; give each a way to reach its sub again.
        crate::daemon::subchats::followup::restore(&state).await;
        // External terminal sessions are adopted below, after this prune starts;
        // that is safe because a transcript lookup also scans the projects tree,
        // so an adopted chat's transcript is found without the registry.
        // Off the boot path: it scans the transcript tree once per file.
        let prune_state = state.clone();
        tokio::task::spawn_blocking(move || {
            let n = crate::context_status::prune_gone_cursors(&prune_state.registry);
            if n > 0 {
                log::info!("pruned {n} transcript cursor file(s) of chats whose transcript is gone");
            }
        });
    }

    // Re-track any external `claude` terminal sessions that were already
    // running when the daemon (re)started.
    external_adopt::adopt_external_sessions(state.clone());

    // After every registry source (snapshot restore and the adoption): the
    // reconcile drops the durable question cards of sessions the registry does
    // not know, so running it earlier would drop a card whose session only
    // enters the registry on adoption.
    state.reconcile_pending_questions().await;

    // Sub-finished wakes a killed daemon had not delivered; needs the restored
    // registry to tell a live target from a gone one.
    crate::daemon::repo_channel_wake::restore_at_boot(&state, &app_data);

    // Subs held behind another sub: re-mark them as waiting and start any whose
    // earlier sub finished while the daemon was down. After the snapshot restore,
    // which is what brings their rows back.
    crate::daemon::subchats::held::on_boot(&state);
    // After the resumes above are queued: a move into a main chat that waits for a
    // turn nobody will continue completes now.
    crate::daemon::subchats::adopt::on_boot(&state);
    // Scratch refs and bundle files a crash left in a repo a remote sub is
    // recorded for (this daemon is its home) or a visiting sub works in (this
    // daemon hosts it); nothing is making or importing a bundle yet.
    crate::daemon::subchats::remote::sweep_at_start();
    // A remote sub's finish the daemon recorded but went down before acting on.
    crate::daemon::subchats::remote::recover_finish_steps(&state);

    #[cfg(windows)]
    {
        let pipe_name = transport_windows::pipe_name_for_user();
        log::info!("daemon listening on {pipe_name}");
        let shutdown = state.shutdown.clone();
        let accept = tokio::spawn(async move {
            transport_windows::accept_loop(&pipe_name, router).await
        });
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                log::info!("daemon: ctrl-c received, shutting down");
            }
            _ = shutdown.notified() => {
                log::info!("daemon: shutdown_daemon RPC received, exiting");
            }
            r = accept => {
                match r {
                    Ok(Ok(())) => log::error!("daemon: accept loop exited unexpectedly (no error)"),
                    Ok(Err(e)) => log::error!("daemon: accept loop failed: {e}"),
                    Err(e) => log::error!("daemon: accept loop task error: {e}"),
                }
            }
        }
        log::info!("daemon: main loop exiting");
    }
    #[cfg(unix)]
    {
        let socket_path = transport_unix::socket_path_for_user();
        log::info!("daemon listening on {}", socket_path.display());
        let shutdown = state.shutdown.clone();
        let accept = tokio::spawn(async move {
            transport_unix::accept_loop(&socket_path, router).await
        });
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                log::info!("daemon: ctrl-c received, shutting down");
            }
            _ = shutdown.notified() => {
                log::info!("daemon: shutdown_daemon RPC received, exiting");
            }
            r = accept => {
                match r {
                    Ok(Ok(())) => log::error!("daemon: accept loop exited unexpectedly (no error)"),
                    Ok(Err(e)) => log::error!("daemon: accept loop failed: {e}"),
                    Err(e) => log::error!("daemon: accept loop task error: {e}"),
                }
            }
        }
        log::info!("daemon: main loop exiting");
    }
    // Orphan-prevention: a chat session's `claude -p --input-format
    // stream-json` process is long-lived (it survives across turns), so a
    // bare Ctrl-C would otherwise leave any in-flight session's `claude`
    // child (and its subprocess tree) running with no pump task left to
    // reap it. Kill every live session's tree before exiting.
    kill_all_sessions(&state);
    // Connected phones and peers get a close frame now instead of finding a dead
    // link by their own idle timeout.
    iroh.close().await;
    // Graceful teardown: never let the Python STT sidecar outlive the daemon.
    stt.kill().await;
    browser::get().shutdown().await;
    Ok(())
}
