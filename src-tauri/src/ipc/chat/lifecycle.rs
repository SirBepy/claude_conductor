//! Chat-hub lifecycle + AppHandle / process-tree side IPC. Distinct from
//! `run.rs` (which owns the per-turn IO loop).

use super::attachments::validate_session_id;
use crate::state::AppState;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

/// Background GC for chat-attachments older than 30 days. Scheduled once
/// on app startup; re-runs every 24h.
pub async fn gc_attachments() {
    let root = match crate::settings::paths::data_dir() {
        Ok(d) => d.join("chat-attachments"),
        Err(_) => return,
    };
    crate::util::sweep_dir_older_than(
        &root,
        std::time::Duration::from_secs(30 * 24 * 60 * 60),
        |_| true,
        true,
    );
}

/// The first window label for `session_id` that `taken` does not report: the
/// plain `session-<id>` (the one `reattach_window` closes), then `:2`, `:3`, and so
/// on. Every call opens a window of its own, so one chat can sit in as many windows
/// as Joe asks for. The `session-` prefix is what the capability pattern and the
/// window filters match on; the page reads its chat from the URL, never the label.
/// The counter is joined with `:` (a legal label character that `validate_session_id`
/// refuses in an id) because a session id may itself end in `-<digits>`: with a dash,
/// `session-abc-2` would be both chat `abc`'s second window and chat `abc-2`'s only one.
fn free_window_label(session_id: &str, taken: impl Fn(&str) -> bool) -> String {
    let base = format!("session-{session_id}");
    if !taken(&base) {
        return base;
    }
    (2u32..)
        .map(|n| format!("{base}:{n}"))
        .find(|label| !taken(label))
        .expect("an unbounded range always yields a free label")
}

/// Open the given chat session in a new Tauri webview window, every time:
/// a chat already in a window gets another one. The first is labeled
/// `session-<session_id>`, later ones `session-<session_id>:<n>`. Closing a
/// window does NOT kill the session - it stays in the registry and can be
/// reopened from the sidebar.
#[tauri::command]
pub async fn detach_window(session_id: String, app: AppHandle) -> Result<(), String> {
    validate_session_id(&session_id)?;
    let label = free_window_label(&session_id, |l| app.get_webview_window(l).is_some());
    let url = format!("index.html#detached?session={}", session_id);
    // Built hidden so it doesn't flash white while WebView2 loads the page.
    // Shown + focused only once the frontend reports it's actually alive
    // (`ipc::ready`) - a finished page load alone can be WebView2's own
    // error page.
    let window = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App(url.clone().into()),
    )
    .title(crate::ipc::window::test_title(&format!(
        "Session {}",
        &session_id[..session_id.len().min(8)]
    )))
    .inner_size(800.0, 600.0)
    .visible(false)
    .build()
    .map_err(|e| e.to_string())?;
    crate::ipc::window::apply_dev_window_icon(&window);
    crate::ipc::ready::watch(&app, &label, &url);
    Ok(())
}

/// Whether `label` is one of `session_id`'s detached windows: the plain
/// `session-<id>` or a `session-<id>:<n>` that `free_window_label` hands out for
/// a second, third, ... window. Only digits may follow the colon, so a label of a
/// different chat that merely starts with this id (`abc-2` vs `abc`) is left alone.
fn is_window_of_session(label: &str, session_id: &str) -> bool {
    let base = format!("session-{session_id}");
    match label.strip_prefix(&base) {
        Some("") => true,
        Some(rest) => rest
            .strip_prefix(':')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())),
        None => false,
    }
}

/// Close every detached window of `session_id` (each Detach opens its own), if
/// any. Does not kill the session itself.
#[tauri::command]
pub async fn reattach_window(session_id: String, app: AppHandle) -> Result<(), String> {
    validate_session_id(&session_id)?;
    let windows = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| is_window_of_session(label, &session_id))
        .map(|(_, win)| win);
    close_all(windows, |win| win.close().map_err(|e| e.to_string()))
}

/// Runs `close` on every window, then returns the first error. A failure on one
/// window must not leave the chat's remaining windows open.
fn close_all<W>(windows: impl IntoIterator<Item = W>, close: impl Fn(&W) -> Result<(), String>) -> Result<(), String> {
    let mut first_err = Ok(());
    for w in windows {
        if let Err(e) = close(&w) {
            if first_err.is_ok() {
                first_err = Err(e);
            }
        }
    }
    first_err
}

/// Promote a Manual (External) session to Interactive. Kills the external
/// claude process so this app's per-turn `--resume` calls don't race the
/// external one for JSONL writes. Returns the session_id of the now-Interactive
/// entry; the frontend switches the chat pane to bind to it.
///
/// `account_id` is the account the user picked in the takeover confirmation
/// (the manual session was spawned outside this app, so there is no account
/// already on record for it - see `chat::takeover::takeover`).
#[tauri::command]
pub async fn takeover_manual(
    manual_pid: u32,
    account_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (model, effort) = resolve_takeover_model_effort(manual_pid, &state);
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.takeover_manual(manual_pid, &model, &effort, &account_id).await.map_err(|e| e.to_string())
}

/// Move a chat session to a different account: forks its transcript onto a
/// fresh session id spawned under `target_account_id`, replays the pending
/// rate-limit resume (or a generic continuation prompt) into it, then retires
/// the old session. Returns the new session_id; the frontend rebinds the chat
/// pane to it.
#[tauri::command]
pub async fn move_session_to_account(
    session_id: String,
    target_account_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .move_session_to_account(&session_id, &target_account_id)
        .await
        .map_err(|e| e.to_string())
}

/// Kebab menu's "Restart Jarvis" (Jarvis window only, gated in the frontend
/// on the session's `jarvis` flag): force-kills the daemon's live child for
/// `session_id` and respawns it resuming the SAME id - never a fork, never
/// marked ended. Returns the (unchanged) session id; the frontend re-selects
/// the pane in place (see `active-session.ts`'s `changeAccountForSession` for
/// the same "rebind the pane" precedent, used there because the id changes).
#[tauri::command]
pub async fn restart_jarvis_session(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.restart_jarvis_session(&session_id).await.map_err(|e| e.to_string())
}

/// Kebab menu's "Clear context" (Jarvis window only, same gating as Restart
/// above): force-ends the daemon's live child, discards its transcript, and
/// spawns a genuinely fresh singleton. Returns the NEW session id - unlike
/// Restart, the frontend must re-mount against a different id.
#[tauri::command]
pub async fn clear_jarvis_context(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.clear_jarvis_context(&session_id).await.map_err(|e| e.to_string())
}

/// Chat menu's "Freeze chat": cancels any in-flight turn, marks the session
/// frozen (blocks silent respawn), shown after in the sidebar's Frozen segment.
#[tauri::command]
pub async fn freeze_session(session_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.freeze_session(&session_id).await.map_err(|e| e.to_string())
}

/// Chat menu's "Unfreeze chat" - counterpart to `freeze_session`; auto-
/// continues a cancelled turn, otherwise a no-op resume. `skip_continue` is the
/// composer's unfreeze ahead of a message it sends next.
#[tauri::command]
pub async fn unfreeze_session(
    session_id: String,
    skip_continue: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.unfreeze_session(&session_id, skip_continue.unwrap_or(false)).await.map_err(|e| e.to_string())
}

/// Debug builds only: fake a usage-limit rejection on `session_id` so the
/// blocked banner, the red chat state, and the staggered scheduled resume can
/// all be exercised without waiting for a real window to run out. Everything
/// downstream of the injection runs through the production path.
///
/// From the webview devtools console:
/// `__TAURI__.core.invoke("simulate_rate_limit", { sessionId: "<id>", resetsInSecs: 120 })`
#[tauri::command]
pub async fn simulate_rate_limit(
    session_id: String,
    resets_in_secs: Option<i64>,
    kind: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .simulate_rate_limit(
            &session_id,
            resets_in_secs.unwrap_or(120),
            kind.as_deref().unwrap_or("five_hour"),
        )
        .await
        .map_err(|e| e.to_string())
}

/// Debug builds only: clones the client via `AppState::client()` and drops
/// the `daemon_client` lock before a controllable server-side sleep, per
/// todo 1006's fix. This is the AFTER measurement subject for that todo's
/// before/after lock-contention number - the daemon rejects `debug_sleep` in
/// release builds, so this errors there too.
#[tauri::command]
pub async fn debug_daemon_sleep(
    ms: u64,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.debug_sleep(ms).await.map_err(|e| e.to_string())
}

/// Resolve model+effort for takeover, the same chain a new chat uses
/// (`src/shared/effort-presets.ts`): the project's last choice, else each half
/// from the project's own default, then Settings' `defaultModel`/`defaultEffort`,
/// then sonnet/high.
fn resolve_takeover_model_effort(manual_pid: u32, state: &AppState) -> (String, String) {
    let entry = state
        .cached_instances
        .lock()
        .unwrap()
        .iter()
        .find(|i| i.pid == manual_pid)
        .cloned();
    let cwd_key = entry
        .map(|e| e.cwd.to_string_lossy().to_string())
        .unwrap_or_default();

    let settings = state.settings.lock().unwrap();
    takeover_choice(&settings.extra, &settings.projects, &cwd_key)
}

const FALLBACK_MODEL: &str = "sonnet";
const FALLBACK_EFFORT: &str = "high";

fn takeover_choice(
    extra: &serde_json::Map<String, Value>,
    projects: &[crate::types::ProjectConfig],
    cwd_key: &str,
) -> (String, String) {
    if !cwd_key.is_empty() {
        if let Some(choice) = extra
            .get("projectLastChoice")
            .and_then(|v| v.as_object())
            .and_then(|map| map.get(cwd_key))
            .and_then(|v| v.as_object())
        {
            let model = choice.get("model").and_then(|v| v.as_str()).unwrap_or("");
            let effort = choice.get("effort").and_then(|v| v.as_str()).unwrap_or("");
            if !model.is_empty() && !effort.is_empty() {
                return (model.to_string(), effort.to_string());
            }
        }
    }

    let (model, effort) = crate::settings::identity::resolve_default_chat_choice(
        extra,
        // An unknown cwd has no project to match; skip the project lookup.
        if cwd_key.is_empty() { &[] } else { projects },
        std::path::Path::new(cwd_key),
    );
    (
        model.unwrap_or_else(|| FALLBACK_MODEL.to_string()),
        effort.unwrap_or_else(|| FALLBACK_EFFORT.to_string()),
    )
}

/// Respond to a pending permission request from the MCP server.
/// Looks up the oneshot sender in the shared pending map and resolves it.
///
/// Per Claude Code's `--permission-prompt-tool` contract, the resolved JSON
/// MUST match one of:
///   - `{"behavior": "allow", "updatedInput": <object>}` — updatedInput is
///     the (possibly modified) tool input. Claude rejects `null` here.
///   - `{"behavior": "deny", "message": <string>}` — message is shown to
///     claude as the rejection reason; required (validation error if missing).
///
/// For question-shaped permissions (AskUserQuestion / ask_user_question) the
/// frontend uses `behavior: "deny"` + `message` to relay the user's chosen
/// answer back to claude as text, since headless `claude -p` has no native
/// way to receive structured answers from the built-in tool.
#[tauri::command]
pub async fn respond_permission(
    id: String,
    behavior: String,
    updated_input: Option<Value>,
    message: Option<String>,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let allow = match behavior.as_str() {
        "allow" => true,
        "deny" => false,
        _ => return Err(format!("invalid behavior: {behavior:?} (must be 'allow' or 'deny')")),
    };
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .respond_permission(
            &id,
            allow,
            if allow { Some(updated_input.unwrap_or_else(|| serde_json::json!({}))) } else { None },
            if allow { None } else { Some(message.unwrap_or_else(|| "Denied by user.".to_string())) },
            session_id.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())
}

/// Respond to a pending question request from the MCP server. Returns whether
/// a live blocking waiter was resolved - the frontend uses this to skip its
/// own redundant "answer as a chat message" send when the answer already went
/// back in-band as the tool's result (see PersistentClient::respond_question).
#[tauri::command]
pub async fn respond_question(
    id: String,
    answers: Value,
    skipped: bool,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .respond_question(&id, answers, skipped, session_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

/// Resolves a pending `request_secret` prompt from the masked secret card:
/// `value` on save, or `cancelled: true` on Cancel (mutually exclusive, same
/// shape the daemon's `respond_secret` RPC expects). Never derives `Debug` on
/// anything holding `value`, never logs it, never puts it in the `Err` path -
/// the daemon's own error text (a refused target or a write failure) is the
/// only thing that can surface here, and it never echoes the typed value.
#[tauri::command]
pub async fn respond_secret(
    request_id: String,
    value: Option<String>,
    cancelled: bool,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .respond_secret(&request_id, value, cancelled)
        .await
        .map_err(|e| e.to_string())
}

/// Answers a broker card (import, add/replace, policy edit) from Joe's own click.
/// `action` is `approve` or `decline`; `value` is the pasted token of a replace card
/// and nothing else. Like `respond_secret`, nothing here derives `Debug` over `value`,
/// logs it or puts it in an `Err`: the daemon's refusal text names no value.
#[tauri::command]
pub async fn respond_broker_card(
    request_id: String,
    action: String,
    value: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .respond_broker_card(&request_id, &action, value)
        .await
        .map_err(|e| e.to_string())
}

/// Fire-and-forget from both AUQ delivery branches (a mounted card and a parked
/// prompt), so `on_question_request` can stop acking a question no client ever
/// saw (todo 735). Without this command registered the frontend's invoke
/// rejects, every ask times out and acks false, so it is load-bearing.
#[tauri::command]
pub async fn confirm_question_rendered(
    id: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .confirm_question_rendered(&id, session_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

/// Durable Skip marks for `session_id` (unix ms, oldest first, todo 661) -
/// fetched once per session attach/hydrate and folded into scrollback
/// client-side, since a Skip never reaches Claude's transcript JSONL.
#[tauri::command]
pub async fn get_skipped_question_marks(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<i64>, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .get_skipped_question_marks(&session_id)
        .await
        .map_err(|e| e.to_string())
}

/// A main chat's sub cards (`daemon::subchats::card_log`), fetched once per
/// session attach and merged into the transcript client-side by timestamp.
#[tauri::command]
pub async fn list_subchat_cards(session_id: String, state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client.list_subchat_cards(&session_id).await.map_err(|e| e.to_string())
}

/// Every prompt the daemon still has open (`{ id, event, payload }` records).
/// `spawn_pending_prompt_poll` pushes each id once, so a webview that lost its
/// in-memory park needs this pull side to rebuild the card.
#[tauri::command]
pub async fn list_pending_prompts(state: State<'_, AppState>) -> Result<Value, String> {
    let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
    client
        .list_pending_prompts()
        .await
        .map_err(|e| e.to_string())
}

/// Read a previously-pasted attachment as `{mime, base64}` for inline
/// rendering in the chat view. Session-aware counterpart of
/// `attachments::read_attachment` (reused here for the local branch): that
/// fn is frozen at a 1-arg signature because the daemon's own
/// `read_attachment` RPC handler calls it directly, with no `session_id`/
/// `State` to give it, so this wrapper - the one actually registered as the
/// Tauri `read_attachment` command - carries the routing decision instead.
///
/// `session_id` is `None` for every call site that predates mirroring (the
/// AUQ card's attachment hydrate, the composer's own re-read on restore) -
/// those fall straight through to the local read, unchanged from before.
///
/// `machine_id` is a pending new-chat pane's target machine: its placeholder
/// session id is in no chat list, so the pane's attachments (saved on that
/// machine's disk) can only be re-read by naming the machine.
#[tauri::command]
pub async fn read_attachment(
    path: String,
    session_id: Option<String>,
    machine_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<super::attachments::AttachmentData, String> {
    let mirrored = session_id
        .as_deref()
        .is_some_and(|sid| super::history::is_mirrored(&state.cached_instances.lock().unwrap(), sid));
    if mirrored || machine_id.as_deref().is_some_and(|m| !m.is_empty()) {
        let client = state.client().await.ok_or_else(|| "daemon client not connected".to_string())?;
        return client
            .read_attachment(&path, session_id.as_deref(), machine_id.as_deref())
            .await
            .map_err(|e| e.to_string());
    }
    super::attachments::read_attachment(path).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn each_detach_gets_its_own_window_label_so_a_chat_can_have_many_windows() {
        let open = std::cell::RefCell::new(Vec::<String>::new());
        let mut labels = Vec::new();
        for _ in 0..3 {
            let label = free_window_label("abc", |l| open.borrow().iter().any(|o| o == l));
            open.borrow_mut().push(label.clone());
            labels.push(label);
        }
        assert_eq!(labels, ["session-abc", "session-abc:2", "session-abc:3"]);
        // A closed first window frees its label for the next one.
        open.borrow_mut().retain(|l| l != "session-abc");
        assert_eq!(free_window_label("abc", |l| open.borrow().iter().any(|o| o == l)), "session-abc");
    }

    #[test]
    fn reattach_matches_every_window_of_the_chat_and_no_other() {
        assert!(is_window_of_session("session-abc", "abc"));
        assert!(is_window_of_session("session-abc:2", "abc"));
        assert!(is_window_of_session("session-abc:13", "abc"));
        assert!(!is_window_of_session("session-abcd", "abc"), "another chat whose id starts the same");
        assert!(!is_window_of_session("session-abc:x", "abc"));
        assert!(!is_window_of_session("session-abc:", "abc"));
        assert!(!is_window_of_session("main", "abc"));
        assert!(!is_window_of_session("session-xyz:2", "abc"));
    }

    /// A custom id may itself end in `-<digits>`, so chat `abc-2`'s only window
    /// (`session-abc-2`) must never read as a second window of chat `abc`.
    #[test]
    fn reattach_does_not_close_the_window_of_a_chat_whose_id_is_another_id_plus_a_number() {
        assert!(!is_window_of_session("session-abc-2", "abc"), "abc-2's own window is not abc's");
        assert!(is_window_of_session("session-abc-2", "abc-2"));
        assert!(!is_window_of_session("session-abc-2:2", "abc"), "abc-2's second window is not abc's");
        assert!(is_window_of_session("session-abc-2:2", "abc-2"));
        assert!(!is_window_of_session("session-abc:2", "abc-2"));
    }

    /// The labels `free_window_label` hands out for one chat are all matched by
    /// that chat and by no other chat in a set of look-alike ids.
    #[test]
    fn every_generated_window_label_belongs_to_exactly_its_own_chat() {
        let ids = ["abc", "abc-2", "abc-2-3", "abc_2", "ab"];
        for owner in ids {
            let open = std::cell::RefCell::new(Vec::<String>::new());
            for _ in 0..4 {
                let label = free_window_label(owner, |l| open.borrow().iter().any(|o| o == l));
                open.borrow_mut().push(label);
            }
            for label in open.borrow().iter() {
                for other in ids {
                    assert_eq!(
                        is_window_of_session(label, other),
                        other == owner,
                        "label {label} vs chat {other} (opened for {owner})"
                    );
                }
            }
        }
    }

    #[test]
    fn closing_visits_every_window_and_reports_the_first_error() {
        let seen = std::cell::RefCell::new(Vec::<&str>::new());
        let result = close_all(["a", "b", "c", "d"], |w| {
            seen.borrow_mut().push(*w);
            match *w {
                "b" => Err("b failed".to_string()),
                "c" => Err("c failed".to_string()),
                _ => Ok(()),
            }
        });
        assert_eq!(result, Err("b failed".to_string()));
        assert_eq!(*seen.borrow(), ["a", "b", "c", "d"], "an error on one window must not skip the rest");
        assert_eq!(close_all(["a"], |_| Ok(())), Ok(()));
        assert_eq!(close_all(Vec::<&str>::new(), |_| Ok(())), Ok(()));
    }

    const CWD: &str = "/nonexistent/takeover-proj";

    fn extra(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn project(model: Option<&str>, effort: Option<&str>) -> Vec<crate::types::ProjectConfig> {
        vec![crate::types::ProjectConfig {
            id: "p".into(),
            path: std::path::PathBuf::from(CWD),
            name: "proj".into(),
            avatar: crate::types::Avatar::None,
            created_at: "2026-04-21T00:00:00Z".into(),
            last_active_at: None,
            whitelist: crate::types::CharacterWhitelist::default(),
            preferred_account_id: None,
            last_worktree_path: None,
            last_start_folder_rel: None,
            claude_ai_connectors: false,
            mcp_servers: Vec::new(),
            tracker: None,
            default_model: model.map(str::to_string),
            default_effort: effort.map(str::to_string),
            subchat_check: Default::default(),
            subchat_writers: Default::default(),
            main_chat_id: None,
            broker_services: None,
            browser: None,
            payment_group: None,
            routing_overrides: Default::default(),
        }]
    }

    fn pick(extra_json: Value, projects: &[crate::types::ProjectConfig]) -> (String, String) {
        takeover_choice(&extra(extra_json), projects, CWD)
    }

    #[test]
    fn resolve_takeover_the_last_choice_wins_over_every_default() {
        let got = pick(
            json!({
                "projectLastChoice": { CWD: { "model": "haiku", "effort": "low" } },
                "defaultModel": "opus", "defaultEffort": "max",
            }),
            &project(Some("fable"), Some("xhigh")),
        );
        assert_eq!(got, ("haiku".to_string(), "low".to_string()));
    }

    #[test]
    fn resolve_takeover_the_project_default_beats_the_global_default_when_there_is_no_last_choice() {
        let got = pick(json!({ "defaultModel": "opus", "defaultEffort": "max" }), &project(Some("claude-fable-5"), Some("xhigh")));
        assert_eq!(got, ("fable".to_string(), "xhigh".to_string()));
    }

    #[test]
    fn resolve_takeover_the_global_default_is_used_when_the_project_sets_none() {
        let got = pick(json!({ "defaultModel": "claude-opus-4-8", "defaultEffort": "medium" }), &project(None, Some("  ")));
        assert_eq!(got, ("opus".to_string(), "medium".to_string()));
    }

    #[test]
    fn resolve_takeover_each_half_falls_back_on_its_own() {
        let got = pick(json!({ "defaultEffort": "low" }), &project(Some("haiku"), None));
        assert_eq!(got, ("haiku".to_string(), "low".to_string()));
    }

    #[test]
    fn resolve_takeover_nothing_set_falls_to_sonnet_high_and_an_invalid_effort_is_ignored() {
        assert_eq!(pick(json!({}), &[]), ("sonnet".to_string(), "high".to_string()));
        let got = pick(json!({ "defaultEffort": "ludicrous", "projectLastChoice": { CWD: { "model": "opus" } } }), &[]);
        assert_eq!(got, ("sonnet".to_string(), "high".to_string()));
    }
}
