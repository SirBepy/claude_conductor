mod bootstrap;
pub mod accounts;
pub mod api_keys;
pub mod ask;
pub mod characters;
pub mod claude_ai_publish;
pub mod context_status;
pub mod daemon;
pub mod daemon_client;
mod daemon_link;
pub mod env_file;
pub mod files;
pub mod chat;
pub mod auth;
pub mod hooks;
pub mod mcp;
pub mod people;
pub mod project_dashboard;
pub mod routing;
pub mod notifications;
pub mod history;
pub mod ipc;
pub mod logging;
pub mod meeting;
pub mod scheduler;
pub mod scraping;
pub mod sessions;
pub mod settings;
pub mod shutdown_guard;
pub mod skill_usage;
pub mod slash;
pub mod state;
pub mod storage;
pub mod system_control;
pub mod tokens;
pub mod tray;
pub mod types;
pub mod util;
pub mod voice;
pub mod when_done;
pub mod tickets;

use crate::settings::paths;
use crate::state::AppState;
use crate::types::AuthState;
use crate::auth::session;
use crate::logging::{init_daemon_file_logger, install_panic_hook};

pub use crate::logging::default_log_filter;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // One-shot recovery of pre-rename user data (claude-usage-tauri ->
    // claude-conductor). Runs before any data access in either mode so the
    // daemon and GUI both see migrated settings/history/characters.
    paths::migrate_legacy_data_dir();

    // Daemon mode: when launched as `<exe> --daemon`, run the daemon and exit
    // before constructing the Tauri app (no window, no single-instance plugin).
    if std::env::args().any(|a| a == "--daemon") {
        init_daemon_file_logger();
        log::info!("daemon process starting (--daemon mode)");
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .expect("daemon tokio runtime");
        if let Err(e) = rt.block_on(crate::daemon::run_daemon_main()) {
            log::error!("daemon exited with error: {e}");
            eprintln!("daemon exited with error: {e}");
            std::process::exit(1);
        }
        log::info!("daemon process exiting cleanly");
        return;
    }
    let _ = paths::ensure_data_dir();
    // `panic = "abort"` means ONE panic anywhere kills the app instantly, and
    // until now silently: the 2026-08-05 aborts left no log, only a WER record.
    install_panic_hook("crash.log", "app");
    match crate::characters::bundled::ensure_bundled() {
        Ok(n) if n > 0 => log::info!("characters: copied {n} bundled character(s) into app-data"),
        Ok(_) => {}
        Err(e) => log::warn!("characters: bundled copy failed: {e:#}"),
    }
    let settings_path = paths::settings_file().expect("settings path");
    let session_path = paths::session_file().expect("session path");
    let (loaded_settings, settings_load_notice) = settings::load_with_notice(&settings_path);
    let auth = if session::load(&session_path).is_some() {
        AuthState::LoggedIn
    } else {
        AuthState::NeedsLogin
    };

    // The companion SQLite store is critical (usage history lives there); a
    // failure to open it is unrecoverable, so surface it loudly and abort.
    let state = AppState::new(loaded_settings, auth)
        .expect("failed to open companion database (companion.db)");
    if let Some(notice) = settings_load_notice {
        *state.settings_load_notice.lock().unwrap() = Some(notice);
    }

    #[cfg_attr(debug_assertions, allow(unused_mut))]
    let mut builder = tauri::Builder::default();

    // Release-only: prevent a second instance from launching. In dev,
    // the predev script already kills any running instance, and we want
    // `cargo tauri dev` to proceed even if a prod build is installed.
    #[cfg(not(debug_assertions))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Surface the dashboard on a second launch, building it if the user
            // has not opened it yet this session (main is lazy - ai_todo 143).
            // Relaunching is the fallback when the tray is unreachable; no line
            // here means the handoff never fired.
            //
            // Never build a window inline here: on Windows this callback runs
            // inside the plugin's WM_COPYDATA window proc while the second
            // process is still blocked in SendMessageW, and building `main`'s
            // WebView2 from there never returns - the whole app freezes, only
            // killable. That froze the first run after every reboot: autostart
            // launches the app to the tray, then clicking its icon is a second
            // launch. A blocking-pool thread makes `build()` dispatch to the
            // event loop once this handler has returned, like the
            // `#[tauri::command(async)]` openers in `ipc::window`.
            log::info!("single-instance: second launch handed off, surfacing dashboard");
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || crate::ipc::open_dashboard(app));
        }));
    }

    builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .level_for("claude_conductor_lib", log::LevelFilter::Debug)
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_clipboard::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        // A dead WebView2 renderer reloads in place; a dead browser process
        // restarts this app (the 2026-10-08 hang: alive, window frozen). Safe
        // for live chats: they belong to the detached daemon, and nothing in
        // this process's exit path stops it. The JS heartbeat watchdog stays,
        // since a renderer can hang without WebView2 ever reporting it.
        .plugin(tauri_kit_webview_recovery::plugin())
        // A window's page never leaves the app's entry pages (a stray link, a file drop).
        .plugin(crate::ipc::navigation_guard::plugin())
        .plugin(
            // Restore position/size/maximized but never visibility: the default
            // flags include VISIBLE, which causes the window to appear before
            // WebView2 has loaded index.html (white screen on startup when the
            // previous session quit with the window open).
            //
            // `session-overlay` persists its own position via
            // settings.extra.overlayX/Y (see ipc::save_overlay_position), and
            // the ephemeral `session-<id>` detached-chat windows (opened/closed
            // constantly, one per session) have no geometry worth remembering -
            // both would just be redundant tracked-window churn. Exclude the
            // whole `session-` prefix EXCEPT `session-chats`, the persistent
            // Chats window, which relies on window-state to restore its size
            // before first paint (see `ipc::window::chats::build_chats_window`).
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                // `with_denylist(&["session-overlay"])` used to sit alongside
                // this filter, but the filter already rejects "session-overlay"
                // (fails both the "== session-chats" and "!starts_with(session-)"
                // arms) and both gates are checked at the same on_window_ready
                // call in tauri-plugin-window-state, which covers restore AND
                // the on_window_event listener that drives every later save -
                // so the denylist entry never excluded anything the filter
                // didn't already exclude (ai_todo 194).
                .with_filter(|label| label == "session-chats" || !label.starts_with("session-"))
                .build(),
        )
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            ipc::get_current_usage,
            ipc::get_usage_map,
            ipc::get_api_credit_status,
            ipc::refresh_api_credit_status,
            ipc::get_provider_usage,
            ipc::set_provider_usage_switch,
            ipc::set_console_session,
            ipc::add_api_credit_account,
            ipc::replace_api_credit_key,
            ipc::add_endpoint_account,
            ipc::update_endpoint_account,
            ipc::replace_endpoint_key,
            ipc::connect_console_login,
            ipc::get_auth_state_map,
            ipc::get_history,
            ipc::get_settings,
            ipc::get_settings_load_notice,
            ipc::save_settings,
            ipc::auth_status,
            ipc::window::open_dashboard,
            ipc::window::open_dashboard_project,
            ipc::window::open_dashboard_settings_accounts,
            ipc::save_overlay_position,
            ipc::window::open_dashboard_account,
            ipc::window::chats::open_chats_window,
            ipc::window::schedule::open_schedule_window,
            ipc::window::jarvis::open_jarvis_window,
            ipc::window::chats::open_chats_for_session,
            ipc::window::chats::take_pending_chat_open,
            ipc::window::chats::open_chats_new_chat,
            ipc::window::chats::take_pending_new_chat,
            ipc::get_session_config,
            ipc::list_auto_accept,
            ipc::list_subchats_on,
            ipc::get_chat_state,
            ipc::quit_app,
            ipc::logout,
            ipc::poll_now,
            ipc::start_login,
            ipc::read_log_file,
            ipc::get_token_history,
            ipc::get_active_sessions,
            ipc::backfill_transcripts,
            ipc::check_paths_exist,
            ipc::external_launchers::open_in_explorer,
            ipc::external_launchers::open_in_vscode,
            ipc::piper_status,
            ipc::piper_install_voice,
            ipc::piper_speak_preview,
            ipc::play_sound_preview,
            ipc::list_audio_output_devices,
            ipc::copy_logs,
            ipc::get_app_version,
            ipc::get_version_info,
            ipc::pick_folder,
            ipc::create_folder,
            ipc::open_external,
            ipc::check_for_updates,
            ipc::download_and_install_update,
            ipc::install_update,
            ipc::get_update_state,
            ipc::list_projects,
            ipc::list_repo_groups,
            ipc::create_repo_group,
            ipc::update_repo_group,
            ipc::delete_repo_group,
            ipc::get_project,
            ipc::resolve_project_account,
            ipc::ensure_project,
            ipc::update_project,
            ipc::delete_project,
            ipc::import_legacy_obsidian_config,
            ipc::confirm_legacy_obsidian_import,
            ipc::instances::list_instances,
            ipc::instances::list_put_away,
            ipc::instances::list_instances_for_project,
            ipc::instances::is_daemon_connected,
            ipc::instances::instance_token_stats,
            ipc::token_source::token_stats_by_source,
            ipc::chat_drain,
            ipc::chat_drains,
            ipc::hook_registration::get_hook_registration_state,
            ipc::hook_registration::register_hooks_globally,
            ipc::hook_registration::skip_hook_registration,
            ipc::repo_channel::list_channel_messages,
            ipc::list_project_groups,
            ipc::project_last_activity_at,
            ipc::list_worktree_details,
            ipc::create_worktree,
            ipc::remove_worktree,
            ipc::list_claude_md_scopes,
            ipc::get_project_tech,
            ipc::get_project_icon,
            ipc::list_characters,
            ipc::assign_character,
            ipc::play_character_slot,
            ipc::character_asset_url,
            ipc::preview_character_file,
            ipc::stop_character_preview,
            ipc::get_characters_dir,
            ipc::invalidate_characters_cache,
            ipc::ensure_session_character,
            ipc::set_session_character,
            ipc::reroll_session_character,
            ipc::list_session_characters,
            ipc::get_project_whitelist,
            ipc::set_project_whitelist,
            ipc::get_default_whitelist,
            ipc::set_default_whitelist,
            ipc::resolve_whitelist_characters,
            ipc::start_session,
            ipc::send_message,
            ipc::ensure_session_attached,
            ipc::set_session_effort,
            ipc::set_session_model,
            ipc::set_auto_accept,
            ipc::set_subchats_on,
            ipc::move_sub_to_sidebar,
            ipc::move_chat_into_main,
            ipc::former_main_chat,
            ipc::cancel_turn,
            ipc::clear_session,
            ipc::paste_image,
            ipc::paste_attachment,
            ipc::paste_attachment_from_path,
            ipc::read_attachment,
            ipc::tail_waiting_log,
            ipc::takeover_manual,
            ipc::move_session_to_account,
            ipc::restart_jarvis_session,
            ipc::clear_jarvis_context,
            ipc::freeze_session,
            ipc::unfreeze_session,
            ipc::simulate_rate_limit,
            ipc::debug_daemon_sleep,
            ipc::load_history,
            ipc::load_history_page,
            ipc::load_dashboard_digest,
            ipc::transcript_stats,
            ipc::load_event_detail,
            ipc::list_history,
            ipc::watch_session_transcript,
            ipc::unwatch_session_transcript,
            ipc::register_historical_session,
            ipc::detach_window,
            ipc::reattach_window,
            ipc::open_session_in_terminal,
            ipc::open_terminal_in_directory,
            ipc::open_in_editor,
            ipc::read_image_file,
            ipc::read_text_file,
            ipc::write_text_file,
            ipc::stat_text_file,
            ipc::write_temp_image,
            ipc::write_temp_html,
            ipc::reveal_file_in_explorer,
            ipc::copy_image_to_clipboard,
            ipc::local_file_exists,
            ipc::get_git_info,
            ipc::get_git_dirty,
            ipc::get_recent_branches,
            ipc::get_commit_sync,
            ipc::get_commit_history,
            ipc::push_commits,
            ipc::checkout_branch,
            ipc::pull_commits,
            ipc::get_range_files,
            ipc::get_file_diff,
            ipc::git_diff::get_file_at_rev,
            ipc::git_diff::list_branch_files,
            ipc::git_commit_refs::resolve_commit_refs,
            ipc::tickets::get_ticket_tracker,
            ipc::tickets::get_ticket_summary,
            ipc::api_keys::list_api_keys,
            ipc::api_keys::set_api_key,
            context_status::commands::session_live_cwd,
            context_status::commands::context_status,
            ipc::count_ai_todos,
            ipc::list_ai_todos,
            daemon::methods::todo_search::search_ai_todos,
            ipc::list_ai_backlog,
            ipc::read_ai_todo,
            ipc::ai_todo_archive,
            ipc::ai_todo_unarchive,
            ipc::ai_todo_plan_move,
            ipc::ai_todo_plan_reorder_groups,
            ipc::ai_todo_start_chat,
            ipc::list_project_servers,
            ipc::respond_permission,
            ipc::respond_question,
            ipc::correct_card_answer,
            ipc::respond_secret,
            ipc::respond_broker_card,
            ipc::confirm_question_rendered,
            ipc::get_skipped_question_marks,
            ipc::list_subchat_cards,
            ipc::list_pending_prompts,
            ipc::list_slash_commands,
            ipc::enable_skill_here,
            ipc::list_project_files,
            ipc::read_file_as_base64,
            ipc::get_skill_usage_week,
            ipc::get_skill_usage_detail,
            ipc::get_skill_runs_per_day,
            ipc::list_installed_skills,
            ipc::frontend_ready,
            ipc::take_pending_nav,
            ipc::frontend_ping,
            ipc::log_webview_perf,
            ipc::fetch_available_models,
            ipc::probe_models_availability,
            ipc::get_storage_info,
            ipc::set_retention_policy,
            ipc::clear_dataset,
            ipc::set_remote_access_enabled,
            ipc::remote_access_status,
            ipc::regenerate_remote_token,
            ipc::remote_access_qr,
            ipc::get_remote_access_token,
            ipc::list_remote_devices,
            ipc::revoke_remote_device,
            ipc::rename_remote_device,
            ipc::add_account_create,
            ipc::add_account_start_cli_login,
            ipc::add_account_check_login,
            ipc::add_account_capture_cookie,
            ipc::add_account_cancel,
            ipc::add_account_finalize,
            ipc::list_accounts,
            ipc::remove_account,
            ipc::logout_account,
            ipc::update_account,
            ipc::set_default_account,
            ipc::get_terminal_identity,
            ipc::get_account_identity,
            ipc::reauth_account,
            ipc::recapture_account_cookie,
            ipc::get_accounts_setup_prompt_state,
            ipc::dismiss_accounts_setup_prompt,
            ipc::schedule_list,
            ipc::schedule_create,
            ipc::schedule_update,
            ipc::schedule_delete,
            ipc::schedule_fire_now,
            ipc::schedule_set_paused,
            ipc::schedule_list_external,
            ipc::pair_machine,
            ipc::unpair_machine,
            ipc::set_machine_label,
            ipc::set_machine_can_drive,
            ipc::set_machine_sync_settings,
            ipc::rename_machine,
            ipc::set_machine_profile,
            ipc::browser_status,
            ipc::github_search_repos,
            ipc::github_clone_repo,
            ipc::list_machines,
            ipc::mcp_sign_in,
            ipc::mcp_signed_in,
            ipc::mcp_sign_out,
            ipc::list_machine_projects,
            ipc::list_machine_accounts,
            ipc::set_machine_project_account,
            ipc::push_preview,
            ipc::list_previews,
            ipc::get_preview,
            ipc::set_preview_state,
            ipc::message_shared_element,
            ipc::render_preview_doc,
            ipc::window::preview::open_preview_window,
            ipc::window::preview::close_preview_window,
            ipc::window::code::open_code_window,
            ipc::window::code::close_code_window,
            ipc::window::file::open_file_window,
            ipc::window::file::file_window_ready,
            ipc::window::code::focus_app_window,
            ipc::ask_list_threads,
            ipc::picks_state,
            ipc::picks_review,
            ipc::reopen_main_chat,
            ipc::put_away_paused,
            ipc::resume_paused,
            ipc::turn_main_preview,
            ipc::turn_into_main,
            ipc::promote_to_project,
            ipc::answers_state,
            ipc::answers_mark,
            ipc::feed_mark,
            ipc::feed_context,
            ipc::feed_recap,
            ipc::feed_recap_keep,
            ipc::chat_seen_mark,
            ipc::chat_seen_list,
            ipc::answers_rewrite_question,
            ipc::answers_thread_send,
            ipc::answers_thread_prewarm,
            ipc::list_session_images,
            ipc::list_chat_questions,
            ipc::list_done_history,
            ipc::get_sub_brief,
            ipc::set_sub_pinned,
            ipc::flag_shown_badly,
            ipc::start_queued_sub,
            ipc::drop_queued_sub,
            ipc::compact_now,
            ipc::chat_quick_view,
            ipc::publish_to_claude_ai,
            ipc::voice_clean_transcript,
            ipc::list_user_todos,
            ipc::set_user_todo_state,
            ipc::mark_todos_seen,
            ipc::set_todo_columns,
            ipc::clear_archived_todos,
            ipc::dashboard_group_upsert,
            ipc::dashboard_group_delete,
            ipc::dashboard_card_refresh,
            ipc::dashboard_card_set_enabled,
            ipc::dashboard_card_delete,
            ipc::dashboard_builtin_set_hidden,
            ipc::dashboard_todo_set_state,
            ipc::dashboard_list_targets,
            ipc::dashboard_snapshot,
            ipc::dashboard_history,
            ipc::dashboard_closed_chats,
            ipc::dashboard_gallery_image,
            ipc::dashboard_set_pinned_actions,
            ipc::get_hidden_chats,
            ipc::update_hidden_chats,
            ipc::get_gaming_mode,
            ipc::set_gaming_mode,
            ipc::get_mode,
            ipc::list_message_drafts,
            ipc::set_draft_body,
            ipc::set_draft_version,
            ipc::set_draft_state,
            ipc::get_session_drafts,
            ipc::set_composer_draft,
            ipc::clear_composer_draft,
            ipc::set_auq_draft,
            ipc::clear_auq_draft,
            ipc::add_held_message,
            ipc::update_held_message,
            ipc::remove_held_message,
            ipc::clear_held_messages,
            ipc::add_step_comment,
            when_done::arm_when_done,
            when_done::cancel_when_done,
            when_done::snooze_when_done,
            when_done::postpone_when_done_until,
            when_done::get_when_done_state,
            when_done::rehearse_when_done,
        ])
        .setup(bootstrap::setup_app)
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app_handle, _event| {});
}
