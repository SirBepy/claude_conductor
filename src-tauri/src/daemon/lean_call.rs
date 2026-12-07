//! One lean, no-tools `claude -p` call: text in, text out. Same flags and billing
//! guards as the dictation rewrite (`voice::cleanup`, `voice::rewrite::lean_args`):
//! the model gets no tools, no hooks, no MCP servers and no session log, so input
//! that tries to instruct it has nothing to act with. The caller, not the model,
//! does whatever follows, after checking what the model claims. Used by the
//! voice-note triage and the Feed's recap.

use std::path::Path;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use crate::chat::billing::check_metered_billing;
use crate::util::process::hide_console_tokio;

#[derive(Debug)]
pub enum LeanError {
    /// No call can work now (no subscription account, a metered-billing variable,
    /// no `claude`): a batch stops instead of trying every item.
    Unavailable(String),
    /// This call failed; the next one may still work.
    Failed(String),
}

pub struct LeanCall<'a> {
    /// Where the prompt files live and claude runs: never a repo, so a stray CLAUDE.md cannot steer it.
    pub work_dir: &'a Path,
    /// Prefix of the two files written into `work_dir`.
    pub name: &'a str,
    /// What the call is for, as an error names it ("voice-note triage").
    pub purpose: &'a str,
    pub model: &'a str,
    pub effort: &'a str,
    pub timeout: Duration,
}

/// The model's whole reply text for `input` under `system`.
pub async fn run(call: &LeanCall<'_>, system: &str, input: &str) -> Result<String, LeanError> {
    match tokio::time::timeout(call.timeout, spawn_and_read(call, system, input)).await {
        Ok(r) => r,
        Err(_) => Err(LeanError::Failed(format!("the model took longer than {}s", call.timeout.as_secs()))),
    }
}

/// Writes only a changed file, so a second call never truncates one a running claude is reading.
fn write_if_changed(path: &Path, content: &str) -> std::io::Result<()> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    std::fs::write(path, content)
}

async fn spawn_and_read(call: &LeanCall<'_>, system: &str, input: &str) -> Result<String, LeanError> {
    use LeanError::{Failed, Unavailable};
    let account = crate::accounts::resolve_default_account().map_err(|e| Unavailable(format!("no account for {}: {e}", call.purpose)))?;
    // Subscription accounts only, like every non-chat spawn (CLAUDE.md: the chat hub is subscription-only).
    crate::accounts::refuse_non_subscription(&account, call.purpose).map_err(Unavailable)?;
    crate::accounts::drift::check(&account).map_err(|e| Unavailable(e.to_string()))?;
    crate::accounts::credentials::check_now(&account).map_err(|e| Unavailable(e.to_string()))?;
    let spawn_env = crate::accounts::env::SpawnEnv::for_account(&account.config_dir);
    let effective_env = spawn_env.effective_env(std::env::vars());
    check_metered_billing(&|k| effective_env.get(k).cloned()).map_err(|e| Unavailable(e.to_string()))?;

    std::fs::create_dir_all(call.work_dir).map_err(|e| Failed(format!("cannot create {}: {e}", call.work_dir.display())))?;
    let system_file = call.work_dir.join(format!("{}-system.txt", call.name));
    let mcp_file = call.work_dir.join(format!("{}-empty-mcp.json", call.name));
    write_if_changed(&system_file, system).map_err(|e| Failed(format!("cannot write the system prompt: {e}")))?;
    write_if_changed(&mcp_file, r#"{"mcpServers":{}}"#).map_err(|e| Failed(format!("cannot write the empty MCP config: {e}")))?;

    let mut cmd = tokio::process::Command::new(crate::util::claude_bin::program());
    cmd.args(crate::voice::rewrite::lean_args(call.model, call.effort, &system_file, &mcp_file))
        .current_dir(call.work_dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    spawn_env.apply_tokio(&mut cmd);
    hide_console_tokio(&mut cmd);
    cmd.kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| Unavailable(format!("cannot start claude: {e}")))?;
    crate::util::process::guard_orphan_tree(&child);
    // The input goes over stdin: a command line is readable by every process of this user.
    let mut stdin = child.stdin.take().ok_or_else(|| Failed("claude has no stdin".into()))?;
    stdin.write_all(input.as_bytes()).await.map_err(|e| Failed(format!("cannot send the text to claude: {e}")))?;
    drop(stdin);
    let stdout = child.stdout.take().ok_or_else(|| Failed("claude has no stdout".into()))?;
    let stderr = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut s = String::new();
        if let Some(mut se) = stderr {
            let _ = se.read_to_string(&mut s).await;
        }
        s
    });
    let mut result = None;
    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await.map_err(|e| Failed(format!("cannot read claude's output: {e}")))? {
        if let Some(r) = crate::ask::sidecar::parse_ask_result_line(&line) {
            result = Some(r);
        }
    }
    let status = child.wait().await.map_err(|e| Failed(format!("cannot wait for claude: {e}")))?;
    let stderr_out = stderr_task.await.unwrap_or_default();
    if !status.success() {
        return Err(Failed(format!("claude exited {:?}: {}", status.code(), stderr_out.trim())));
    }
    let result = result.ok_or_else(|| Failed(format!("claude returned no result: {}", stderr_out.trim())))?;
    if result.is_error || result.text.trim().is_empty() {
        return Err(Failed(format!("claude returned an empty or failed result: {}", stderr_out.trim())));
    }
    Ok(result.text)
}
