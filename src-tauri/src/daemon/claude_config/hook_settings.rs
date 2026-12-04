//! Hook settings writing: the per-session `.settings.json` handed to `claude`
//! via `--settings`, plus the hook server's own port lookup those hook
//! commands `curl` against.

use std::path::PathBuf;

/// Most characters of a successful shell command's output the CLI hands the model inline.
/// Past it the CLI saves the output to a file and returns a short preview plus the path, so
/// a long `sed -n`, `git show` or test log is read in a second call only when it is needed
/// instead of being re-sent with every later call (3,749 outputs over 10K chars were
/// re-sent 1.75B char-calls in a week; plan 2026-11-25 step 10). The CLI's own default is
/// 30000 and it clamps to 4000-128000. Read from the 2.1.325 bundle's `bashOutputMaxChars`
/// setting, whose text says the `BASH_MAX_OUTPUT_LENGTH` env var on its own only sizes the
/// read-back window: the env var is NOT this lever.
pub(crate) const BASH_OUTPUT_CAP_CHARS: u64 = 12_000;

/// Write a per-session settings.json that registers: a `UserPromptSubmit` hook
/// injecting this project's open "Your Todos" cards into every turn (todo 692,
/// `hooks_server::user_todos`), a `PreToolUse` hook for
/// the builtin `AskUserQuestion` tool, a `PreToolUse`/`PostToolUse` pair on
/// `Bash` enforcing the cross-session commit mutex (`hooks_server::commit_lock`
/// - two concurrent sessions in the same project must never `git commit` at
/// the same time), a `PostToolBatch` hook delivering held messages into a
/// still-running turn (`hooks_server::nudge`, the alternative to interrupting
/// the turn and killing its subagents), and a `SubagentStart`/`SubagentStop`
/// pair tracking in-flight `Agent` calls so an interrupt that does happen can
/// report what it killed (`hooks_server::subagents`). The hooks `curl` their
/// payload to the daemon. Returns None
/// if the app-data dir is unavailable (non-fatal; the affected hooks just
/// won't fire this session).
///
/// Why a hook and not the permission relay: current `claude` no longer routes
/// the builtin `AskUserQuestion` through `--permission-prompt-tool`, so the
/// approval-prompt relay never fires and the turn hangs. A `PreToolUse` hook
/// still fires for it; the daemon endpoint surfaces the question through the
/// existing question relay and returns the answer as a `deny` reason claude
/// reads as feedback. We use `curl` (not the app exe) because the GUI-subsystem
/// exe cannot reliably do short-lived hook stdin/stdout - this mirrors the
/// existing Stop hook. Scoped via `--settings` so it never touches the project's
/// own `.claude/settings.json`; `--permission-prompt-tool` stays for real
/// permission gates (Bash/Edit/etc.).
///
/// The commit-lock hooks use the `if` field (permission-rule syntax, e.g.
/// `"Bash(git *)"`) to filter on command content BEFORE Claude Code even runs
/// the hook command - `matcher` alone only keys on tool name, but `if` matches
/// tool name + arguments together. So a non-git Bash call (the overwhelming
/// majority: edits, npm/cargo, ls, etc.) never spawns curl or reaches the
/// daemon at all. Anything starting with `git` still does (status, add, the
/// project's own `git -C <path> commit` form, ...) - `commit_lock::is_git_commit`
/// is the precise "is this actually `commit`" check once inside the daemon,
/// since `if`'s prefix matching alone can't safely narrow past the `-C <path>`
/// form. The 2-minute poll budget only ever applies to an actual `git commit`.
///
/// `skills` holds this chat's per-project `skillOverrides` / `enabledPlugins`
/// (`slash::scope::chat_settings`), merged in beside `hooks`. `answer_only` is a
/// sub woken to answer a sibling: its guard then sees every tool, not only the
/// writing ones.
pub(crate) fn write_hook_settings(
    turn_id: &str,
    tracking_id: &str,
    skills: serde_json::Map<String, serde_json::Value>,
    sub: bool,
    answer_only: bool,
) -> Option<PathBuf> {
    let dir = crate::settings::paths::mcp_temp_dir().ok()?;
    // Both --max-time AND the hook's `timeout` field MUST out-wait the daemon's
    // prompt window (hooks_server::permission::PROMPT_TIMEOUT = 3600s). The server
    // holds the AskUserQuestion prompt open for up to an hour so an AFK dev can
    // answer from their phone; curl aborting first (the old 320s = 5.3min) dropped
    // the answer with the turn left hanging. 3600 + 60s slack so the server's
    // response always lands first. The hook `timeout` is REQUIRED: without it
    // Claude Code caps a PreToolUse `command` hook at its 600s default and kills
    // curl at 10min regardless of --max-time, truncating the intended window.
    // --connect-timeout fails fast if the daemon isn't up.
    let ask_question_command = format!(
        "curl -s --connect-timeout 10 --max-time 3660 --retry 2 --retry-delay 1 -X POST -H \"Content-Type: application/json\" --data-binary @- http://127.0.0.1:{}/hooks/ask-question",
        daemon_hook_port()
    );
    // Same out-wait rule as above, sized to commit_lock::COMMIT_LOCK_POLL_BUDGET
    // (120s) instead of PROMPT_TIMEOUT: --max-time/timeout give it slack past
    // the server's own poll ceiling so the daemon's response always lands first.
    let commit_lock_request_command = format!(
        "curl -s --connect-timeout 10 --max-time 130 --retry 1 --retry-delay 1 -X POST -H \"Content-Type: application/json\" --data-binary @- http://127.0.0.1:{}/hooks/commit-lock-request",
        daemon_hook_port()
    );
    // Release is a fast fire-and-forget check-and-clear - no poll, small timeout.
    let commit_lock_release_command = format!(
        "curl -s --connect-timeout 10 --max-time 10 -X POST -H \"Content-Type: application/json\" --data-binary @- http://127.0.0.1:{}/hooks/commit-lock-release",
        daemon_hook_port()
    );
    // "Your Todos" per-turn injection (todo 692). `UserPromptSubmit` takes NO
    // `matcher`, so this element's shape differs from the PreToolUse ones. Small
    // timeouts: a local read that must never hold up a turn.
    let todos_inject_command = format!(
        "curl -s --connect-timeout 5 --max-time 15 -X POST -H \"Content-Type: application/json\" --data-binary @- \"http://127.0.0.1:{}/hooks/prompt-submit?session_id={}\"",
        daemon_hook_port(),
        tracking_id
    );
    // Mid-turn delivery of held messages (`hooks_server::nudge`). Fires once
    // per resolved tool batch, so the timeouts have to stay small: this is on
    // the hot path of every model round-trip, unlike the others here, which
    // are gated to one tool name or to turn boundaries.
    let tool_batch_command = format!(
        "curl -s --connect-timeout 3 --max-time 8 -X POST -H \"Content-Type: application/json\" --data-binary @- \"http://127.0.0.1:{}/hooks/tool-batch?session_id={}\"",
        daemon_hook_port(),
        tracking_id
    );
    // In-flight `Agent` tracking, so an interrupt can report what it killed
    // (`hooks_server::subagents`). Both are fire-and-forget bookkeeping writes:
    // nothing downstream waits on them, so they get the smallest budget here.
    let subagent_start_command = format!(
        "curl -s --connect-timeout 3 --max-time 5 -X POST -H \"Content-Type: application/json\" --data-binary @- \"http://127.0.0.1:{}/hooks/subagent-start?session_id={}\"",
        daemon_hook_port(),
        tracking_id
    );
    let subagent_stop_command = format!(
        "curl -s --connect-timeout 3 --max-time 5 -X POST -H \"Content-Type: application/json\" --data-binary @- \"http://127.0.0.1:{}/hooks/subagent-stop?session_id={}\"",
        daemon_hook_port(),
        tracking_id
    );
    // A sub's file edits go through the daemon first (`hooks_server::subchat_write_guard`):
    // a read-only sub is refused, and a writer needs the project's writer slot.
    // Only a sub gets the hook, so every other chat's edits run no extra process.
    let sub_write_guard_command = format!(
        "curl -s --connect-timeout 5 --max-time 10 -X POST -H \"Content-Type: application/json\" --data-binary @- http://127.0.0.1:{}/hooks/sub-write-guard",
        daemon_hook_port()
    );
    let mut config = serde_json::json!({
        "hooks": {
            "UserPromptSubmit": [
                {
                    "hooks": [ { "type": "command", "command": todos_inject_command, "timeout": 20 } ]
                }
            ],
            "PreToolUse": [
                {
                    "matcher": "AskUserQuestion",
                    "hooks": [ { "type": "command", "command": ask_question_command, "timeout": 3660 } ]
                },
                {
                    "matcher": "Bash",
                    "hooks": [ {
                        "type": "command",
                        "if": "Bash(git *)",
                        "command": commit_lock_request_command,
                        "timeout": 140
                    } ]
                }
            ],
            "PostToolUse": [
                {
                    "matcher": "Bash",
                    "hooks": [ {
                        "type": "command",
                        "if": "Bash(git *)",
                        "command": commit_lock_release_command,
                        "timeout": 15
                    } ]
                }
            ],
            "PostToolBatch": [
                {
                    "hooks": [ { "type": "command", "command": tool_batch_command, "timeout": 10 } ]
                }
            ],
            "SubagentStart": [
                {
                    "hooks": [ { "type": "command", "command": subagent_start_command, "timeout": 8 } ]
                }
            ],
            "SubagentStop": [
                {
                    "hooks": [ { "type": "command", "command": subagent_stop_command, "timeout": 8 } ]
                }
            ]
        }
    });
    if sub {
        if let Some(pre) = config["hooks"]["PreToolUse"].as_array_mut() {
            pre.push(serde_json::json!({
                "matcher": if answer_only { "*" } else { "Edit|Write|NotebookEdit|MultiEdit|Bash|PowerShell|Monitor" },
                "hooks": [ { "type": "command", "command": sub_write_guard_command, "timeout": 15 } ]
            }));
        }
    }
    if let Some(obj) = config.as_object_mut() {
        obj.insert("bashOutputMaxChars".into(), serde_json::json!(BASH_OUTPUT_CAP_CHARS));
        obj.extend(skills);
    }
    let path = dir.join(format!("{turn_id}.settings.json"));
    let body = serde_json::to_string(&config).ok()?;
    // Same atomicity rationale as mcp_config.rs's write_mcp_config_inner: this
    // file is handed to `claude` via `--settings`.
    crate::util::write_json_atomic(&path, &body).ok()?;
    Some(path)
}

/// The hook server's actual bound port. The production daemon pins HOOK_PORT
/// (27182); a test instance (CC_DAEMON_INSTANCE set) binds an ephemeral port and
/// records it in a suffixed `hooks_port-<suffix>.txt`. Read that file so the
/// AskUserQuestion hook curls the RIGHT daemon under the e2e harness too. Falls
/// back to HOOK_PORT.
pub(crate) fn daemon_hook_port() -> u16 {
    let suffix = crate::daemon::instance::instance_suffix();
    crate::settings::paths::read_hook_port(&suffix)
        .unwrap_or(crate::daemon::hooks_server::HOOK_PORT)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Every chat's settings file caps shell output the same way, whatever its skills say.
    #[test]
    fn every_chats_settings_cap_inline_shell_output() {
        // A data folder of its own, as in `matchers_for`.
        let _data = crate::daemon::subchats::TempDataDir::new();
        for sub in [false, true] {
            let turn = format!("hook-settings-cap-test-{}-{sub}", std::process::id());
            let path = write_hook_settings(&turn, "tracking", serde_json::Map::new(), sub, false).expect("settings file written");
            let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let _ = std::fs::remove_file(&path);
            assert_eq!(v["bashOutputMaxChars"], 12_000, "sub={sub}");
        }
        assert!((4_000..=128_000).contains(&BASH_OUTPUT_CAP_CHARS), "the CLI clamps outside 4000-128000");
    }

    // The per-project skill scope rides in the same file as the hooks, so a
    // chat in a project without the skill really starts without it.
    #[test]
    fn skill_scope_keys_sit_beside_the_hooks() {
        // A data folder of its own, as in `matchers_for`.
        let _data = crate::daemon::subchats::TempDataDir::new();
        let mut skills = serde_json::Map::new();
        skills.insert("skillOverrides".into(), serde_json::json!({ "figma-tiles": "off" }));
        let turn = format!("hook-settings-test-{}", std::process::id());
        let path = write_hook_settings(&turn, "tracking", skills, false, false).expect("settings file written");
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(v["skillOverrides"]["figma-tiles"], "off");
        assert!(v["hooks"]["UserPromptSubmit"].is_array());
    }

    fn pre_tool_matchers(sub: bool) -> Vec<String> {
        matchers_for(sub, false)
    }

    fn matchers_for(sub: bool, answer_only: bool) -> Vec<String> {
        // A data folder of its own: a parallel test that swaps `CC_DATA_DIR` and drops its
        // folder made the write fail here.
        let _data = crate::daemon::subchats::TempDataDir::new();
        // One file per call: tests run in parallel, and a shared name let one delete the
        // file another was about to read.
        static CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let turn = format!("hook-settings-sub-{sub}-{}-{}", std::process::id(), CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        let path = write_hook_settings(&turn, "tracking", serde_json::Map::new(), sub, answer_only).expect("settings file written");
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);
        v["hooks"]["PreToolUse"].as_array().unwrap().iter().map(|e| e["matcher"].as_str().unwrap_or("").to_string()).collect()
    }

    // The edit guard is a sub's alone: every other chat's edits stay as they were.
    #[test]
    fn only_a_sub_gets_the_edit_guard_hook() {
        assert!(pre_tool_matchers(true).iter().any(|m| m.contains("Edit") && m.contains("Write") && m.contains("NotebookEdit")));
        assert!(!pre_tool_matchers(false).iter().any(|m| m.contains("Write")), "mode off adds no hook");
    }

    // A sub woken only to answer a sibling is gated on every tool, MCP ones included.
    #[test]
    fn an_answer_only_launch_puts_the_guard_on_every_tool() {
        assert!(matchers_for(true, true).iter().any(|m| m == "*"));
        assert!(!matchers_for(true, false).iter().any(|m| m == "*"));
    }

    // The push guard has to run as a hook: an allow rule on `git push` skips the permission relay.
    #[test]
    fn only_a_sub_gets_the_push_guard_on_its_shell_tools() {
        let shells = |sub: bool| pre_tool_matchers(sub).iter().any(|m| ["Bash", "PowerShell", "Monitor"].iter().all(|tool| m.split('|').any(|t| t == *tool)));
        assert!(shells(true));
        assert!(!shells(false), "a plain chat's Bash hook is the commit lock alone");
    }
}
