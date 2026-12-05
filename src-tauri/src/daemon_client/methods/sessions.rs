use super::super::{ClientError, PersistentClient};
use serde_json::{json, Value};

/// Builds the `start_session` RPC params. Split out from the method body so
/// the `machine_id` wiring (the only piece of `start_session` with no live
/// daemon to assert against in a unit test) can be checked by inspecting the
/// JSON directly instead of standing up a connection.
fn start_session_params(
    cwd: &str,
    model: &str,
    effort: &str,
    resume_id: Option<&str>,
    account_id: Option<&str>,
    auto_accept: bool,
    subchats_on: bool,
    placeholder_id: Option<&str>,
    machine_id: Option<&str>,
) -> Value {
    json!({
        "cwd": cwd,
        "model": model,
        "effort": effort,
        "resume_id": resume_id,
        "account_id": account_id,
        "auto_accept": auto_accept,
        "subchats_on": subchats_on,
        "placeholder_id": placeholder_id,
        "machine_id": machine_id,
    })
}

impl PersistentClient {
    /// Snapshot of the daemon's instance registry (array of Instance JSON).
    /// Seeded into the app cache on connect so live sessions render immediately.
    pub async fn list_instances(&self) -> Result<serde_json::Value, ClientError> {
        self.call("list_instances", json!({})).await
    }

    /// Get-or-spawn the singleton Jarvis session (`daemon/methods/jarvis.rs`,
    /// todo 272). Returns its session_id - either the still-live pointer
    /// already recorded in settings, or a freshly-spawned one.
    pub async fn ensure_jarvis_session(&self) -> Result<String, ClientError> {
        let v = self.call("ensure_jarvis_session", Value::Null).await?;
        v.get("session_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ClientError::Rpc {
                code: -32000,
                message: "ensure_jarvis_session: response missing session_id".into(),
            })
    }

    /// Start (or resume) a daemon-owned session. Returns the real session_id.
    ///
    /// `placeholder_id` is the caller's idempotency key: pass the same value on
    /// a retry and the daemon returns the session the first attempt already
    /// spawned instead of spawning a second one (`daemon::start_tokens`).
    ///
    /// `machine_id`: naming a paired peer other than this daemon makes
    /// `lifecycle/core.rs::register_core`'s `start_session` handler forward the
    /// whole call to that peer instead of spawning locally (`forward_start_session`).
    /// `None`, or this daemon's own id, spawns locally as before.
    pub async fn start_session(
        &self,
        cwd: &str,
        model: &str,
        effort: &str,
        resume_id: Option<&str>,
        account_id: Option<&str>,
        auto_accept: bool,
        subchats_on: bool,
        placeholder_id: Option<&str>,
        machine_id: Option<&str>,
    ) -> Result<String, ClientError> {
        let res = self
            .call("start_session", start_session_params(cwd, model, effort, resume_id, account_id, auto_accept, subchats_on, placeholder_id, machine_id))
            .await?;
        res.get("session_id")
            .and_then(Value::as_str)
            .map(|s| s.to_string())
            .ok_or_else(|| ClientError::Rpc { code: -32000, message: "start_session: no session_id in result".into() })
    }

    /// Starts a chat in `cwd` whose first message is `Do todo <id>` and returns
    /// its session id (`daemon/methods/spawn_chat/todo.rs`).
    pub async fn ai_todo_start_chat(&self, cwd: &str, id: &str) -> Result<String, ClientError> {
        let res = self.call("ai_todo_start_chat", json!({"cwd": cwd, "id": id})).await?;
        res.get("session_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| ClientError::Rpc { code: -32000, message: "ai_todo_start_chat: no session_id in result".into() })
    }

    pub async fn send_message(&self, session_id: &str, text: &str) -> Result<(), ClientError> {
        self.call("send_message", json!({"session_id": session_id, "text": text})).await?;
        Ok(())
    }

    pub async fn cancel_turn(&self, session_id: &str, only_if_stalled: bool) -> Result<bool, ClientError> {
        let reply = self
            .call("cancel_turn", json!({"session_id": session_id, "only_if_stalled": only_if_stalled}))
            .await?;
        // A daemon that does not answer the field interrupted.
        Ok(reply["interrupted"].as_bool().unwrap_or(true))
    }

    /// `via` names the gesture the close came from, for the daemon's log.
    pub async fn end_session(&self, session_id: &str, via: Option<&str>) -> Result<(), ClientError> {
        self.call("end_session", json!({"session_id": session_id, "via": via})).await?;
        Ok(())
    }

    /// Debug builds only: inject a synthetic rate-limit rejection into
    /// `session_id`, driving the real blocked-state + scheduled-resume path.
    /// The daemon rejects this method in release builds.
    pub async fn simulate_rate_limit(
        &self,
        session_id: &str,
        resets_in_secs: i64,
        kind: &str,
    ) -> Result<(), ClientError> {
        self.call("simulate_rate_limit", json!({
            "session_id": session_id,
            "resets_in_secs": resets_in_secs,
            "kind": kind,
        }))
        .await?;
        Ok(())
    }

    /// Debug builds only: sleeps `ms` (clamped to 10s server-side) and
    /// returns. Exists to measure client-side lock contention on
    /// `AppState.daemon_client` (todo 1006). The daemon rejects this method
    /// in release builds.
    pub async fn debug_sleep(&self, ms: u64) -> Result<Value, ClientError> {
        self.call("debug_sleep", json!({"ms": ms})).await
    }

    /// Fork `session_id`'s transcript onto `target_account_id`: spawns a new
    /// session id resumed from the old one on the new account, replays the
    /// pending rate-limit resume prompt (if any) into it, then retires the
    /// old session. Returns the new session_id.
    pub async fn move_session_to_account(
        &self,
        session_id: &str,
        target_account_id: &str,
    ) -> Result<String, ClientError> {
        let res = self
            .call("move_session_to_account", json!({
                "session_id": session_id,
                "target_account_id": target_account_id,
            }))
            .await?;
        res.get("session_id")
            .and_then(Value::as_str)
            .map(|s| s.to_string())
            .ok_or_else(|| ClientError::Rpc { code: -32000, message: "move_session_to_account: no session_id in result".into() })
    }

    /// Force-kill the Jarvis singleton's live child (if any) and respawn it
    /// resuming the SAME session id - the kebab menu's "Restart Jarvis"
    /// action (`daemon::methods::jarvis::register_jarvis`'s
    /// `restart_jarvis_session` RPC). Returns the (unchanged) session id so
    /// the frontend can re-select the pane in place.
    pub async fn restart_jarvis_session(&self, session_id: &str) -> Result<String, ClientError> {
        let res = self
            .call("restart_jarvis_session", json!({"session_id": session_id}))
            .await?;
        res.get("session_id")
            .and_then(Value::as_str)
            .map(|s| s.to_string())
            .ok_or_else(|| ClientError::Rpc { code: -32000, message: "restart_jarvis_session: no session_id in result".into() })
    }

    /// Force-end the Jarvis singleton's live child and respawn a genuinely
    /// fresh one - the kebab menu's "Clear context" action. Unlike
    /// `restart_jarvis_session`, the returned id is NEW; the old transcript
    /// is discarded.
    pub async fn clear_jarvis_context(&self, session_id: &str) -> Result<String, ClientError> {
        let res = self
            .call("clear_jarvis_context", json!({"session_id": session_id}))
            .await?;
        res.get("session_id")
            .and_then(Value::as_str)
            .map(|s| s.to_string())
            .ok_or_else(|| ClientError::Rpc { code: -32000, message: "clear_jarvis_context: no session_id in result".into() })
    }

    /// Returns true when the daemon held the close instead of ending the chat:
    /// it has running subs and Joe is being asked on a card.
    pub async fn mark_session_ended(&self, session_id: &str, via: Option<&str>) -> Result<bool, ClientError> {
        let res = self.call("mark_session_ended", json!({"session_id": session_id, "via": via})).await?;
        Ok(res.get("held").and_then(Value::as_bool).unwrap_or(false))
    }

    pub async fn externalize_session(&self, session_id: &str) -> Result<(), ClientError> {
        self.call("externalize_session", json!({"session_id": session_id})).await?;
        Ok(())
    }

    /// Chat menu's "Freeze chat" (`daemon::methods::registry::register_chat_registry`'s
    /// `freeze_session` RPC).
    pub async fn freeze_session(&self, session_id: &str) -> Result<(), ClientError> {
        self.call("freeze_session", json!({"session_id": session_id})).await?;
        Ok(())
    }

    /// Chat menu's "Unfreeze chat" - counterpart to `freeze_session`.
    pub async fn unfreeze_session(&self, session_id: &str, skip_continue: bool) -> Result<(), ClientError> {
        self.call("unfreeze_session", json!({"session_id": session_id, "skip_continue": skip_continue})).await?;
        Ok(())
    }

    pub async fn set_session_effort(&self, session_id: &str, effort: &str) -> Result<(), ClientError> {
        self.call("set_session_effort", json!({"session_id": session_id, "effort": effort})).await?;
        Ok(())
    }

    /// Returns whether the daemon killed+respawned the session's live process
    /// to apply the new model immediately (false when the session wasn't live,
    /// so the change is only cached for its next natural respawn).
    pub async fn set_session_model(&self, session_id: &str, model: &str) -> Result<bool, ClientError> {
        let res = self
            .call("set_session_model", json!({"session_id": session_id, "model": model}))
            .await?;
        Ok(res.get("restarted").and_then(Value::as_bool).unwrap_or(false))
    }

    /// Kills and resumes the session's live process so a launch-only setting
    /// (its per-chat skill scopes) applies now. False when nothing was live.
    pub async fn restart_session_process(&self, session_id: &str) -> Result<bool, ClientError> {
        let res = self.call("restart_session_process", json!({"session_id": session_id})).await?;
        Ok(res.get("restarted").and_then(Value::as_bool).unwrap_or(false))
    }

    /// Respawns the session's live process when a model/effort pick is still
    /// waiting for it (see `lifecycle::refresh_stale_launch`). True means the
    /// child now has a new broadcast channel the caller must re-attach to.
    pub async fn refresh_stale_launch(&self, session_id: &str) -> Result<bool, ClientError> {
        let res = self.call("refresh_stale_launch", json!({"session_id": session_id})).await?;
        Ok(res.get("restarted").and_then(Value::as_bool).unwrap_or(false))
    }

    pub async fn set_auto_accept(&self, session_id: &str, value: bool) -> Result<(), ClientError> {
        self.call("set_auto_accept", json!({"session_id": session_id, "value": value})).await?;
        Ok(())
    }

    pub async fn set_subchats_on(&self, session_id: &str, value: bool) -> Result<(), ClientError> {
        self.call("set_subchats_on", json!({"session_id": session_id, "value": value})).await?;
        Ok(())
    }

    pub async fn move_sub_to_sidebar(&self, session_id: &str) -> Result<(), ClientError> {
        self.call("move_sub_to_sidebar", json!({"session_id": session_id})).await?;
        Ok(())
    }

    /// The daemon's reply as it is: `ok`, with `pending` or `refused`.
    pub async fn move_chat_into_main(&self, session_id: &str, main_id: &str) -> Result<serde_json::Value, ClientError> {
        self.call("move_chat_into_main", json!({"session_id": session_id, "main_id": main_id})).await
    }

    pub async fn former_main_chat(&self, session_id: &str) -> Result<Option<String>, ClientError> {
        let v = self.call("former_main_chat", json!({"session_id": session_id})).await?;
        Ok(v.as_str().map(str::to_string))
    }

    pub async fn register_historical(&self, session_id: &str, cwd: &str, account_id: &str) -> Result<(), ClientError> {
        self.call("register_historical", json!({"session_id": session_id, "cwd": cwd, "account_id": account_id})).await?;
        Ok(())
    }

    pub async fn takeover_manual(&self, manual_pid: u32, model: &str, effort: &str, account_id: &str) -> Result<String, ClientError> {
        let res = self.call("takeover_manual", json!({"manual_pid": manual_pid, "model": model, "effort": effort, "account_id": account_id})).await?;
        res.get("session_id")
            .and_then(serde_json::Value::as_str)
            .map(|s| s.to_string())
            .ok_or_else(|| ClientError::Rpc { code: -32000, message: "takeover_manual: no session_id".into() })
    }
}

#[cfg(test)]
mod tests {
    use super::start_session_params;

    #[test]
    fn start_session_params_carries_machine_id() {
        let v = start_session_params("/cwd", "opus", "high", None, None, false, false, None, Some("mach-b"));
        assert_eq!(v.get("machine_id").and_then(|x| x.as_str()), Some("mach-b"));
    }

    /// The daemon reads this key before the first child is spawned; a client
    /// that dropped it would start every chat with the mode off.
    #[test]
    fn start_session_params_carries_subchats_on_under_the_key_the_daemon_reads() {
        let on = start_session_params("/cwd", "opus", "high", None, None, false, true, None, None);
        assert_eq!(on.get("subchats_on").and_then(|x| x.as_bool()), Some(true));
        let off = start_session_params("/cwd", "opus", "high", None, None, true, false, None, None);
        assert_eq!(off.get("subchats_on").and_then(|x| x.as_bool()), Some(false), "independent of auto_accept");
    }

    #[test]
    fn start_session_params_machine_id_absent_serializes_null() {
        let v = start_session_params("/cwd", "opus", "high", None, None, false, false, None, None);
        assert!(v.get("machine_id").unwrap().is_null());
    }
}
