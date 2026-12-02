//! stdio MCP server mode. Entered when the binary is spawned with
//! `--mcp-permission`. Implements MCP JSON-RPC 2.0 over stdin/stdout
//! (one JSON object per line). Exposes eight tools unconditionally:
//!   - `approval_prompt`: used as `--permission-prompt-tool` by the runner
//!   - `ask_user_question`: lets claude ask the user a question mid-turn
//!   - `close_session`: a finished chat confirms its own teardown; the daemon
//!     ends the session + kills the process at turn end
//!   - `list_peers` / `post_message` / `read_messages`: inter-agent
//!     coordination channel, scoped per project (see `daemon::methods::channel`)
//!   - `report_turn_status`: self-reported status/title, replacing the
//!     `<cc-status:..>`/`<cc-title:..>` text markers (todo 435, see
//!     `daemon::methods::turn_status`)
//!   - `send_message`: the only channel that reaches Joe by default, since
//!     chat prose/tool narration is hidden from the chat view
//!
//! HTTP coordination piggybacks on the existing hooks server.

use serde_json::{json, Value};
use std::io::{BufRead, Write};

use super::dispatch::dispatch_tool;
use super::tool_schemas::tool_list_response;

/// Lives under `server` rather than beside `dispatch` only because `mcp/mod.rs`
/// keeps `dispatch` private; `pub mod server` is what the daemon-side consumer
/// of the waiting target will need to reach.
pub mod waiting_target;

/// `ask_user_question` enum validation, sibling of `waiting_target` for the
/// same reason.
pub mod question_args;

/// Read the hooks port from <app-data>/hooks_port[suffix].txt. Instance-aware
/// like `daemon::claude_config::daemon_hook_port()`: `claude` inherits this
/// process's ambient env (including `CC_DAEMON_INSTANCE`, if the daemon that
/// spawned it was itself isolated) and the MCP config's own `env` block never
/// clears it, so `instance_suffix()` resolves the same suffix here as it does
/// daemon-side. Reading the unsuffixed default here unconditionally (as
/// before todo 906) silently cross-wired an isolated instance's MCP tools
/// into the production daemon's hooks port instead.
fn read_port() -> Option<u16> {
    let suffix = crate::daemon::instance::instance_suffix();
    crate::settings::paths::read_hook_port(&suffix)
}

pub(super) fn mcp_error(id: &Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {"code": code, "message": message}
    })
}

pub(super) fn tool_result(id: &Value, text: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{"type": "text", "text": text}],
            "isError": false
        }
    })
}

pub(super) fn tool_error_result(id: &Value, text: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{"type": "text", "text": text}],
            "isError": true
        }
    })
}

/// Tells the daemon this session's MCP transport is live right now (todo 824
/// remaining 2), instead of waiting for a monitored tool call this turn. Runs
/// detached with a short timeout so a down daemon never delays stdin.
fn announce_attached(port: u16, session_id: String) {
    if port == 0 || session_id.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
            return;
        };
        rt.block_on(async {
            let Ok(client) = reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(2))
                .timeout(std::time::Duration::from_secs(4))
                .build()
            else {
                return;
            };
            let url = format!("http://127.0.0.1:{port}/mcp/announce");
            let _ = client.post(url).json(&json!({"session_id": session_id})).send().await;
        });
    });
}

pub fn run_stdio() {
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("mcp: failed to build runtime: {e}");
            return;
        }
    };

    let port = match read_port() {
        Some(p) => p,
        None => {
            eprintln!("mcp: could not read hooks_port.txt; permission relay unavailable");
            // Still serve the protocol so claude doesn't crash, but tool calls
            // will return errors.
            0
        }
    };

    let session_id = std::env::var("CC_SESSION_ID").unwrap_or_default();
    // Read once at startup, same as `session_id` above: this MCP child's env
    // is fixed for its whole lifetime (one child per turn - see
    // `write_mcp_config`), so there's no need to re-read it per request.
    let is_jarvis = std::env::var("CC_JARVIS").is_ok();
    let browser = std::env::var("CC_BROWSER").is_ok();
    let browser_script = std::env::var("CC_BROWSER_SCRIPT").is_ok();
    let subchat_sub = std::env::var(crate::daemon::subchats::SUB_ENV).is_ok();

    announce_attached(port, session_id.clone());

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };

        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req["method"].as_str().unwrap_or("");

        let response = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "cc_conductor", "version": "0.1.0"}
                }
            }),
            "notifications/initialized" => continue,
            "tools/list" => tool_list_response(&id, is_jarvis, browser, browser_script, subchat_sub),
            "tools/call" => {
                let name = req["params"]["name"].as_str().unwrap_or("");
                let arguments = req["params"]["arguments"].clone();
                let tool_use_id = req["params"]["_meta"]["claudecode/toolUseId"].as_str();

                if port == 0 {
                    tool_error_result(&id, "hooks server port unavailable")
                } else {
                    dispatch_tool(&rt, &id, name, &arguments, tool_use_id, &session_id, port)
                }
            }
            _ => {
                // Unknown method: return method-not-found only for requests (have id).
                if id != Value::Null {
                    mcp_error(&id, -32601, "method not found")
                } else {
                    continue;
                }
            }
        };

        let line_out = match serde_json::to_string(&response) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let _ = writeln!(out, "{line_out}");
        let _ = out.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::dispatch::dispatch_tool_with;
    use super::super::tool_schemas::{
        TOOL_APPROVAL, TOOL_CLOSE, TOOL_CREATE_PROJECT, TOOL_FLEET_STATUS, TOOL_LIST_PEERS, TOOL_POST_MESSAGE,
        TOOL_CAPTURE_SECRET, TOOL_QUESTION, TOOL_READ_MESSAGES, TOOL_REPORT_STATUS, TOOL_REQUEST_SECRET, TOOL_RESPAWN,
        TOOL_RESPOND_WORKER_PROMPT, TOOL_SCHEDULE, TOOL_SEND_MESSAGE, TOOL_SEND_TO_SESSION,
        TOOL_SHOW_PREVIEW, TOOL_SPAWN_CHAT, TOOL_SPAWN_WORKER, TOOL_UPDATE_MESSAGE,
        TOOL_DASHBOARD_CARD, TOOL_IN_MEETING, TOOL_PR_PREVIEW, TOOL_PROJECT_MCP, TOOL_WRITE_PLAN, TOOL_WRITE_USER_TODO,
    };
    use super::super::tool_schemas_picks::TOOL_AUTOPILOT_PICK;
    use super::super::tool_schemas_retro::TOOL_MAIN_CHAT_RETRO;
    use super::super::tool_schemas_subchat::{TOOL_RUN_PLAN, TOOL_SHARED_MOCKUP, TOOL_SUBCHAT};

    thread_local! {
        // Records every URL `fake_http_post` was called with, since some
        // arms (e.g. TOOL_CLOSE) override the relayed response text and
        // would otherwise hide which endpoint actually got hit.
        static POSTED_URLS: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());
        // spawn_chat and respawn share an endpoint, differing only in body.
        static POSTED_BODIES: std::cell::RefCell<Vec<Value>> = std::cell::RefCell::new(Vec::new());
    }

    /// Stub transport for `dispatch_tool_with` (todo 707): logs the URL and
    /// echoes `{"ok":true,"url":..,"body":..}` instead of making a real HTTP
    /// call, so tests can assert which endpoint a tool routed to without a
    /// live hooks server.
    fn fake_http_post(_rt: &tokio::runtime::Runtime, url: &str, body: Value) -> Result<Value, String> {
        POSTED_URLS.with(|u| u.borrow_mut().push(url.to_string()));
        POSTED_BODIES.with(|b| b.borrow_mut().push(body.clone()));
        Ok(json!({"ok": true, "url": url, "body": body}))
    }

    fn dispatch(req: &str, port: u16, session_id: &str) -> Value {
        dispatch_as(req, port, session_id, false)
    }

    fn dispatch_as(req: &str, port: u16, session_id: &str, is_jarvis: bool) -> Value {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let req: Value = serde_json::from_str(req).unwrap();
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req["method"].as_str().unwrap_or("");

        match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "cc_conductor", "version": "0.1.0"}
                }
            }),
            "tools/list" => tool_list_response(&id, is_jarvis, false, false, false),
            "tools/call" => {
                let name = req["params"]["name"].as_str().unwrap_or("");
                let arguments = req["params"]["arguments"].clone();
                if port == 0 {
                    tool_error_result(&id, "hooks server port unavailable")
                } else {
                    // Real routing through mcp::dispatch, transport stubbed.
                    dispatch_tool_with(&rt, &id, name, &arguments, session_id, port, fake_http_post)
                }
            }
            _ => mcp_error(&id, -32601, "method not found"),
        }
    }

    /// Todo 906: `read_port()` used to always read the unsuffixed
    /// `hooks_port.txt` regardless of `CC_DAEMON_INSTANCE`, so an isolated
    /// instance's MCP tools silently cross-wired into the production
    /// daemon's port. It must resolve the SAME suffix `daemon_hook_port()`
    /// does, per-instance.
    /// A test elsewhere that fails while holding the env lock poisons it. That one
    /// failure used to fail this test too, in a full `--lib` run only, because the
    /// lock was taken with `.lock().unwrap()`.
    #[test]
    fn a_poisoned_env_lock_does_not_fail_the_next_test_that_takes_it() {
        crate::util::poison_env_lock_for_test();
        read_port_honours_the_instance_suffix();
        crate::util::ENV_MUTATION_LOCK.clear_poison();
    }

    #[test]
    fn read_port_honours_the_instance_suffix() {
        let _guard = crate::util::env_lock();
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("hooks_port-alpha.txt"), "40001").unwrap();
        std::fs::write(dir.path().join("hooks_port-beta.txt"), "40002").unwrap();
        // Deliberately no unsuffixed hooks_port.txt: before the fix,
        // read_port() always looked for that file and this would assert
        // None for both, which is exactly the cross-wiring bug this
        // proves - it never even reached the daemon meant for that instance.

        std::env::set_var("CC_DATA_DIR", dir.path());
        std::env::set_var("CC_DAEMON_INSTANCE", "alpha");
        let alpha = read_port();
        std::env::set_var("CC_DAEMON_INSTANCE", "beta");
        let beta = read_port();
        std::env::remove_var("CC_DAEMON_INSTANCE");
        std::env::remove_var("CC_DATA_DIR");

        assert_eq!(alpha, Some(40001), "must read this instance's own suffixed port file, not the default's");
        assert_eq!(beta, Some(40002), "a different instance must read its own file too");
    }

    #[test]
    fn initialize_returns_server_info() {
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            27182,
            "",
        );
        assert_eq!(resp["result"]["serverInfo"]["name"], "cc_conductor");
        assert_eq!(resp["result"]["protocolVersion"], "2024-11-05");
    }

    #[test]
    fn tools_list_returns_every_base_tool() {
        // Non-jarvis (the default for every normal session): base set is the
        // original 3 permission/question/close tools, PLUS request_secret
        // (own blocking prompt, same shape as permission/question), plus
        // the 3 unconditional
        // coordination-channel tools (list_peers/post_message/read_messages)
        // plus report_turn_status (todo 435) plus send_message/update_message
        // plus the two sibling-spawn tools (spawn_chat runs beside this chat,
        // respawn replaces it) plus write_user_todo (the Your Todos panel,
        // todo 692) plus schedule (write access to the Schedule panel) plus
        // create_project (registers a project folder with the app) plus
        // person (who the user means by a name, from the vault) plus
        // dashboard_card (custom cards on the project dashboard) plus
        // pr_preview (the /create-pr review card).
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            27182,
            "",
        );
        let tools = resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 32);
        let names: Vec<&str> = tools.iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"approval_prompt"));
        assert!(names.contains(&"ask_user_question"));
        assert!(names.contains(&"request_secret"));
        assert!(names.contains(&"capture_secret_from_page"));
        assert!(names.contains(&"close_session"));
        assert!(names.contains(&"list_peers"));
        assert!(names.contains(&"post_message"));
        assert!(names.contains(&"read_messages"));
        assert!(names.contains(&"report_turn_status"));
        assert!(names.contains(&"send_message"));
        assert!(names.contains(&"update_message"));
        assert!(names.contains(&"spawn_chat"));
        assert!(names.contains(&"respawn"));
        assert!(names.contains(&"write_user_todo"));
        assert!(names.contains(&"subchat"), "listed for every chat: the tool list is fixed at process start");
        assert!(names.contains(&"main_chat_retro"), "listed for every chat for the same reason");
        assert!(names.contains(&"run_plan"), "listed for every chat: the daemon route refuses a sub and a chat with the mode off");
        assert!(names.contains(&"autopilot_pick"), "listed for every chat: the daemon route is the unattended gate");
        assert!(names.contains(&"api_read") && names.contains(&"api_write"), "listed for every chat: the daemon route holds the scope check");
        assert!(names.contains(&"api_card"), "listed for every chat: the card is the gate");
        assert!(names.contains(&"write_draft"));
        assert!(names.contains(&"show_preview"));
        assert!(names.contains(&"pr_preview"));
        assert!(names.contains(&"write_plan"));
        assert!(names.contains(&"schedule"));
        assert!(names.contains(&"create_project"));
        assert!(names.contains(&"project_mcp"));
        assert!(names.contains(&"person"));
        assert!(names.contains(&"dashboard_card"));
        assert!(names.contains(&"in_meeting"));
    }

    #[test]
    fn send_and_update_message_schemas_offer_optional_details() {
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            27182,
            "",
        );
        for name in ["send_message", "update_message"] {
            let tool = resp["result"]["tools"].as_array().unwrap().iter()
                .find(|t| t["name"] == name).unwrap();
            let d = &tool["inputSchema"]["properties"]["details"];
            assert_eq!(d["maxItems"], 6, "{name}");
            assert_eq!(d["items"]["properties"]["id"]["pattern"], "^[a-z0-9-]{1,32}$");
            assert_eq!(d["items"]["properties"]["body_md"]["maxLength"], 4096);
            assert_eq!(d["items"]["required"], json!(["id", "label", "body_md"]));
            let required = tool["inputSchema"]["required"].as_array().unwrap();
            assert!(!required.iter().any(|r| r == "details"), "{name}: details is optional");
        }
    }

    #[test]
    fn send_message_offers_optional_next_actions_and_update_message_does_not() {
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            27182,
            "",
        );
        let tools = resp["result"]["tools"].as_array().unwrap();
        let find = |name: &str| tools.iter().find(|t| t["name"] == name).unwrap().clone();

        let send = find("send_message");
        let n = &send["inputSchema"]["properties"]["next_actions"];
        assert_eq!(n["type"], "array");
        assert_eq!(n["maxItems"], 3);
        assert_eq!(n["items"]["maxLength"], 60);
        let required = send["inputSchema"]["required"].as_array().unwrap();
        assert!(!required.iter().any(|r| r == "next_actions"), "next_actions is optional");

        // The fill rate hangs on the wording: the instruction names the exact
        // moment (the last message before report_turn_status(done)) and sits
        // ahead of the formatting paragraph, where a skimming model still sees it.
        let prop_text = n["description"].as_str().unwrap();
        assert!(prop_text.contains("LAST send_message") && prop_text.contains("report_turn_status(done)"));
        let tool_text = send["description"].as_str().unwrap();
        let at = tool_text.find("next_actions").expect("send_message description names next_actions");
        assert!(at < tool_text.find("Format: short.").unwrap(), "the next_actions rule comes before the formatting rules");

        // An edit keeps the chips through the frontend's `...prev` spread, so the
        // edit tool must not invite new ones.
        let update = find("update_message");
        assert!(update["inputSchema"]["properties"].get("next_actions").is_none());
    }

    #[test]
    fn send_message_requires_a_kind_and_teaches_the_no_progress_rule() {
        let resp = dispatch(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#, 27182, "");
        let tools = resp["result"]["tools"].as_array().unwrap();
        let send = tools.iter().find(|t| t["name"] == "send_message").unwrap();
        let schema = &send["inputSchema"];

        let required = schema["required"].as_array().unwrap();
        assert!(required.iter().any(|r| r == "kind") && required.iter().any(|r| r == "text"));
        assert_eq!(schema["properties"]["kind"]["enum"].as_array().unwrap().len(), 12);
        for field in ["verdict", "tone", "points", "done", "not_done", "waiting_on", "your_move", "was", "copy", "question"] {
            assert!(schema["properties"].get(field).is_some(), "{field} missing from the schema");
            assert!(!required.iter().any(|r| r == field), "{field} is optional at the schema level");
        }
        assert_eq!(schema["properties"]["verdict"]["maxLength"], 40);

        let text = send["description"].as_str().unwrap();
        for kind in schema["properties"]["kind"]["enum"].as_array().unwrap() {
            let kind = kind.as_str().unwrap();
            assert!(text.contains(&format!("- {kind}:")), "description has no line for {kind}");
        }
        for phrase in ["NEVER narrate progress", "write_plan", "thinking bar", "why is this slow", "not shown to Joe", "your_move", "Report ready", "only says work is still running", "question card", "REPORT BREVITY", "never \"run /release\""] {
            assert!(text.contains(phrase), "description lost: {phrase}");
        }
    }

    /// todo 963: `TodoWrite` is not in a spawned session's tool list (measured
    /// 2026-09-26 against CLI 2.1.278: `claude -p --input-format=stream-json`
    /// registers `TaskCreate`/`TaskList`/`TaskUpdate` but no `TodoWrite`, and
    /// naming it in `--tools` silently drops it rather than adding it). A tool
    /// description that steers the model toward it is worse than dead text -
    /// it points at a surface that cannot be fed. `write_plan` is the tool that
    /// actually drives the turn-footer checklist.
    #[test]
    fn no_tool_description_instructs_a_tool_absent_from_a_spawned_session() {
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            27182,
            "",
        );
        for tool in resp["result"]["tools"].as_array().unwrap() {
            let name = tool["name"].as_str().unwrap_or("<unnamed>");
            let desc = tool["description"].as_str().unwrap_or("");
            assert!(
                !desc.contains("TodoWrite"),
                "{name}'s description instructs TodoWrite, which no spawned session has; \
                 point at write_plan instead"
            );
        }
    }

    #[test]
    fn tools_list_jarvis_adds_four_fleet_tools() {
        let resp = dispatch_as(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            27182,
            "",
            true,
        );
        let tools = resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 36, "32 base tools + 4 jarvis fleet tools");
        let names: Vec<&str> = tools.iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"approval_prompt"));
        assert!(names.contains(&"ask_user_question"));
        assert!(names.contains(&"close_session"));
        assert!(names.contains(&"list_peers"));
        assert!(names.contains(&"post_message"));
        assert!(names.contains(&"read_messages"));
        assert!(names.contains(&"report_turn_status"));
        assert!(names.contains(&"send_message"));
        assert!(names.contains(&"spawn_worker"));
        assert!(names.contains(&"send_to_session"));
        assert!(names.contains(&"fleet_status"));
        assert!(names.contains(&"respond_worker_prompt"));
    }

    /// The switch off (every test above) lists no browser tool at all; on,
    /// the base set gains exactly Playwright's tools, minus the withheld one.
    #[test]
    fn tools_list_browser_adds_the_playwright_tools() {
        let base = tool_list_response(&json!(1), false, false, false, false)["result"]["tools"].as_array().unwrap().len();
        let resp = tool_list_response(&json!(1), false, true, false, false);
        let tools = resp["result"]["tools"].as_array().unwrap();
        let browser: Vec<&str> = tools
            .iter()
            .filter_map(|t| t["name"].as_str())
            .filter(|n| n.starts_with("browser_"))
            .collect();
        assert_eq!(tools.len(), base + browser.len());
        assert_eq!(browser.len(), 26, "25 Playwright MCP 0.0.83 tools minus browser_run_code_unsafe, plus browser_target and browser_adopt_tab");
        assert!(browser.contains(&"browser_navigate"));
        assert!(browser.contains(&"browser_target"));
        assert!(browser.contains(&"browser_adopt_tab"));
        assert!(browser.contains(&"browser_take_screenshot"));
        assert!(!browser.contains(&"browser_run_code_unsafe"));
        let scripted = tool_list_response(&json!(1), false, true, true, false);
        let names: Vec<&str> = scripted["result"]["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"browser_run_code_unsafe"), "the opt-in adds the run-code tool");
        assert_eq!(names.len(), tools.len() + 1);
        let off = tool_list_response(&json!(1), false, false, true, false);
        assert_eq!(off["result"]["tools"].as_array().unwrap().len(), base, "the opt-in alone lists nothing");
    }

    /// `finish_subchat` ends the chat that calls it and `siblings` reaches the
    /// other subs of its main chat, so both are listed for a sub (`CC_SUBCHAT`)
    /// and for nobody else.
    #[test]
    fn the_sub_tools_are_listed_only_for_a_sub() {
        let names = |sub: bool| -> Vec<String> {
            tool_list_response(&json!(1), false, false, false, sub)["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|t| t["name"].as_str().map(str::to_string))
                .collect()
        };
        let (plain, sub) = (names(false), names(true));
        assert!(!plain.iter().any(|n| n == "finish_subchat"), "a normal chat must not see it");
        assert!(sub.iter().any(|n| n == "finish_subchat"));
        assert!(!plain.iter().any(|n| n == "siblings"), "a normal chat must not see it");
        assert!(sub.iter().any(|n| n == "siblings"));
        assert_eq!(sub.len(), plain.len() + 2, "a sub gains exactly those two tools");
    }

    #[test]
    fn siblings_routes_to_its_route_with_every_argument() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        POSTED_URLS.with(|u| u.borrow_mut().clear());
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        let args = json!({"action": "answer", "text": "not mine", "wrong_chat": true});
        dispatch_tool_with(&rt, &json!(1), "siblings", &args, "sub-1", 1234, fake_http_post);
        let posted = POSTED_URLS.with(|u| u.borrow().clone());
        assert!(posted.iter().any(|u| u.ends_with("/subchats/siblings")), "posted {posted:?}");
        let body = POSTED_BODIES.with(|b| b.borrow()[0].clone());
        assert_eq!((&body["action"], &body["wrong_chat"], &body["session_id"]), (&json!("answer"), &json!(true), &json!("sub-1")));
    }

    #[test]
    fn finish_subchat_routes_to_the_finish_route_with_every_argument() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        POSTED_URLS.with(|u| u.borrow_mut().clear());
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        let args = json!({"verdict": "Done", "text": "ok", "decided": ["nothing"], "ruled_out": ["nothing"], "learned": ["nothing"], "reviewer_tool_use_id": "toolu_1"});
        dispatch_tool_with(&rt, &json!(1), "finish_subchat", &args, "sub-1", 1234, fake_http_post);
        let posted = POSTED_URLS.with(|u| u.borrow().clone());
        assert!(posted.iter().any(|u| u.ends_with("/subchats/finish")), "posted {posted:?}");
        let body = POSTED_BODIES.with(|b| b.borrow()[0].clone());
        assert_eq!(body["reviewer_tool_use_id"], json!("toolu_1"));
        assert_eq!(body["decided"], json!(["nothing"]));
        assert_eq!(body["learned"], json!(["nothing"]));
        assert_eq!(body["session_id"], json!("sub-1"));
    }

    /// The transcript keys a question card by its `tool_use` id, so the prompt
    /// must carry the same id or no answer marker or Skip mark can name the card.
    #[test]
    fn a_question_prompt_takes_the_calls_tool_use_id_and_falls_back_to_a_fresh_id() {
        use super::super::dispatch::dispatch_tool_meta;
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let args = json!({"questions": [{"question": "q?"}]});
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        dispatch_tool_meta(&rt, &json!(1), TOOL_QUESTION, &args, Some("toolu_01abc"), "s1", 1234, fake_http_post);
        dispatch_tool_meta(&rt, &json!(2), TOOL_QUESTION, &args, None, "s1", 1234, fake_http_post);
        dispatch_tool_meta(&rt, &json!(3), TOOL_APPROVAL, &json!({"tool_name": "x", "input": {}}), Some("toolu_02def"), "s1", 1234, fake_http_post);
        let bodies = POSTED_BODIES.with(|b| b.borrow().clone());
        assert_eq!(bodies[0]["id"], json!("toolu_01abc"));
        let fresh = bodies[1]["id"].as_str().unwrap();
        assert!(!fresh.is_empty() && !fresh.starts_with("toolu_"), "no tool_use id: a fresh one, got {fresh}");
        assert_ne!(bodies[2]["id"], json!("toolu_02def"), "only the question prompt is keyed by the tool_use id");
    }

    #[test]
    fn a_daemon_refusal_of_close_session_reaches_the_model_as_an_error() {
        fn refusing_post(_rt: &tokio::runtime::Runtime, _url: &str, _body: Value) -> Result<Value, String> {
            Ok(json!({"ok": false, "error": "call finish_subchat instead"}))
        }
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let resp = dispatch_tool_with(&rt, &json!(1), "close_session", &json!({}), "sub-1", 1234, refusing_post);
        assert_eq!(resp["result"]["isError"], json!(true));
        assert_eq!(resp["result"]["content"][0]["text"], json!("call finish_subchat instead"));
    }

    #[test]
    fn dispatch_tool_routes_browser_tools_to_the_browser_route() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        POSTED_URLS.with(|u| u.borrow_mut().clear());
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        let args = json!({"url": "https://example.com"});
        dispatch_tool_with(&rt, &json!(1), "browser_navigate", &args, "sess-1", 1234, fake_http_post);
        let posted = POSTED_URLS.with(|u| u.borrow().clone());
        assert!(posted.iter().any(|u| u.ends_with("/browser/call")), "posted {posted:?}");
        let body = POSTED_BODIES.with(|b| b.borrow()[0].clone());
        assert_eq!(body["name"], json!("browser_navigate"));
        assert_eq!(body["arguments"], args);
        assert_eq!(body["session_id"], json!("sess-1"));

        let refused = dispatch_tool_with(&rt, &json!(2), "browser_nonexistent", &json!({}), "s", 1234, fake_http_post);
        assert_eq!(refused["error"]["code"], -32601, "an unknown browser tool is never relayed");
        // The opt-in script tool relays; the daemon refuses it while Settings has it off.
        dispatch_tool_with(&rt, &json!(3), "browser_run_code_unsafe", &json!({}), "s", 1234, fake_http_post);
        let last = POSTED_BODIES.with(|b| b.borrow().last().cloned().unwrap());
        assert_eq!(last["name"], json!("browser_run_code_unsafe"));
    }

    #[test]
    fn tools_call_unknown_tool_returns_error() {
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"nonexistent","arguments":{}}}"#,
            0,
            "",
        );
        // port=0 → unavailable error
        assert_eq!(resp["result"]["isError"], true);
    }

    /// Round-trip every known tool through the REAL `mcp::dispatch` routing
    /// (todo 707), transport stubbed via `fake_http_post`. Deleting a match
    /// arm in `dispatch.rs` makes the deleted tool fall through to
    /// `unknown tool` here, turning this test red.
    #[test]
    fn dispatch_tool_routes_every_known_tool_to_its_endpoint() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let id = json!(1);
        // One shared args blob: every arm just indexes into it, and Value
        // indexing on a missing key returns Null rather than panicking.
        let args = json!({
            "tool_name": "x", "input": {}, "questions": [{"question": "q?"}],
            "cwd": "c", "prompt": "p", "text": "t", "target": null,
            "status": "done", "title": "t", "message": "m",
            "action": "add", "task": "task", "session_id": "s2",
            "request_id": "r1", "allow": true,
            "label": "l", "file": "f", "key": "k",
        });
        let cases: &[(&str, &str)] = &[
            (TOOL_APPROVAL, "/permissions/request"),
            (TOOL_QUESTION, "/questions/request"),
            (TOOL_REQUEST_SECRET, "/secrets/request"),
            (TOOL_CAPTURE_SECRET, "/secrets/capture"),
            (TOOL_CLOSE, "/sessions/close-confirm"),
            (TOOL_SPAWN_CHAT, "/chat/spawn"),
            (TOOL_RESPAWN, "/chat/spawn"),
            (TOOL_LIST_PEERS, "/channel/list-peers"),
            (TOOL_POST_MESSAGE, "/channel/post-message"),
            (TOOL_READ_MESSAGES, "/channel/read-messages"),
            (TOOL_REPORT_STATUS, "/turn/report-status"),
            (TOOL_SEND_MESSAGE, "/messages/send"),
            (TOOL_UPDATE_MESSAGE, "/messages/update"),
            (TOOL_WRITE_USER_TODO, "/todos/write"),
            (TOOL_DASHBOARD_CARD, "/dashboard/card"),
            (TOOL_WRITE_PLAN, "/plan/write"),
            (TOOL_SCHEDULE, "/schedule/write"),
            (TOOL_IN_MEETING, "/meeting/status"),
            (TOOL_CREATE_PROJECT, "/projects/create"),
            (TOOL_PROJECT_MCP, "/projects/mcp"),
            (TOOL_SHOW_PREVIEW, "/hooks/preview"),
            (TOOL_SPAWN_WORKER, "/jarvis/spawn-worker"),
            (TOOL_SEND_TO_SESSION, "/jarvis/send-to-session"),
            (TOOL_FLEET_STATUS, "/jarvis/fleet-status"),
            (TOOL_RESPOND_WORKER_PROMPT, "/jarvis/respond-worker-prompt"),
            (TOOL_SUBCHAT, "/subchats/tool"),
            (TOOL_SHARED_MOCKUP, "/hooks/shared-mockup"),
            (TOOL_RUN_PLAN, "/subchats/run-plan"),
            (TOOL_MAIN_CHAT_RETRO, "/hooks/main-chat-retro"),
            (TOOL_AUTOPILOT_PICK, "/hooks/autopilot-pick"),
        ];
        for (name, expected_path) in cases {
            POSTED_URLS.with(|u| u.borrow_mut().clear());
            dispatch_tool_with(&rt, &id, name, &args, "sess-1", 1234, fake_http_post);
            let posted = POSTED_URLS.with(|u| u.borrow().clone());
            assert!(
                posted.iter().any(|u| u.ends_with(expected_path)),
                "tool {name} did not route to {expected_path}: posted {posted:?}"
            );
        }
    }

    /// Contract with `hooks_server::schedule::WriteScheduleBody`, which is
    /// `pub(super)` there and so cannot be named from here: this asserts the
    /// exact key set the relay sends, and that arm's own
    /// `body_accepts_an_add_with_only_the_keys_the_relay_sends` asserts the
    /// receiver takes it. Change one side alone and one of the two goes red,
    /// which is the point - a key the receiver does not know is dropped
    /// silently, with the tool still reporting success.
    #[test]
    fn schedule_relays_exactly_the_keys_its_receiver_declares() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let args = json!({
            "action": "add", "prompt": "check CI", "target": "new_chat",
            "in_minutes": 30, "at": "2026-01-06T09:00", "repeat": "weekdays",
            "cwd": "C:/proj", "name": "CI watch", "id": "abc", "guard": "exit 1", "after_meeting": true,
        });
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        dispatch_tool_with(&rt, &json!(1), TOOL_SCHEDULE, &args, "sess-1", 1234, fake_http_post);
        let body = POSTED_BODIES.with(|b| b.borrow()[0].clone());
        let mut keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "action", "after_meeting", "at", "cwd", "guard", "id", "in_minutes", "name", "prompt", "repeat",
                "session_id", "target",
            ]
        );
        assert_eq!(body["session_id"], json!("sess-1"), "taken from CC_SESSION_ID, never tool args");
    }

    /// Absent keys are OMITTED, not relayed as null: the receiver's
    /// `#[serde(default)]` covers a missing key, and an explicit null on a
    /// non-Option field would 4xx instead (the todo 741 shape).
    #[test]
    fn schedule_omits_absent_keys_rather_than_sending_null() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let args = json!({"action": "cancel", "id": "abc"});
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        dispatch_tool_with(&rt, &json!(1), TOOL_SCHEDULE, &args, "sess-1", 1234, fake_http_post);
        let body = POSTED_BODIES.with(|b| b.borrow()[0].clone());
        let obj = body.as_object().unwrap();
        assert!(!obj.contains_key("prompt"), "absent key must not be relayed at all");
        assert!(!obj.contains_key("in_minutes"));
        assert_eq!(obj["id"], json!("abc"));
    }

    /// The flag is the entire difference between "run beside this chat" and
    /// "replace it" - backwards, it would silently close the caller.
    #[test]
    fn respawn_sets_the_flag_that_spawn_chat_leaves_false() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let args = json!({"cwd": ".", "prompt": "carry on"});
        let flag_for = |name: &str| -> Value {
            POSTED_BODIES.with(|b| b.borrow_mut().clear());
            dispatch_tool_with(&rt, &json!(1), name, &args, "sess-1", 1234, fake_http_post);
            POSTED_BODIES.with(|b| b.borrow()[0]["respawn"].clone())
        };
        assert_eq!(flag_for(TOOL_RESPAWN), json!(true));
        assert_eq!(flag_for(TOOL_SPAWN_CHAT), json!(false));
    }

    /// The subchats brief must reach the daemon: it is what a mode-on chat's
    /// spawn is validated against. Only the keys the model sent travel, and
    /// `respawn` never carries any.
    #[test]
    fn spawn_chat_relays_the_subchats_brief_and_respawn_does_not() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let args = json!({
            "cwd": ".", "name": "header", "task": "t", "goal": "g", "done_when": "d",
            "writes": true, "files": ["a.ts"], "review": false, "continue_from": "old-sub",
        });
        let body_for = |name: &str| -> Value {
            POSTED_BODIES.with(|b| b.borrow_mut().clear());
            dispatch_tool_with(&rt, &json!(1), name, &args, "sess-1", 1234, fake_http_post);
            POSTED_BODIES.with(|b| b.borrow()[0].clone())
        };
        let spawn = body_for(TOOL_SPAWN_CHAT);
        assert_eq!(spawn["task"], json!("t"));
        assert_eq!(spawn["writes"], json!(true));
        assert_eq!(spawn["files"], json!(["a.ts"]));
        assert_eq!(spawn["review"], json!(false));
        assert_eq!(spawn["continue_from"], json!("old-sub"), "continue_from must reach the daemon");
        assert!(spawn.get("report_back").is_none(), "an unsent key is not relayed as null");
        assert!(spawn["prompt"].is_null(), "prompt is optional now");
        assert!(body_for(TOOL_RESPAWN).get("task").is_none());
    }

    /// A copy of the retired skill still sends `stage: "started"` before its last
    /// phase. It must answer ok without reaching the daemon, because relaying it
    /// would arm teardown while the skill still has phases to run.
    #[test]
    fn close_session_stage_started_is_a_no_op_that_never_reaches_the_daemon() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        POSTED_BODIES.with(|b| b.borrow_mut().clear());
        let resp = dispatch_tool_with(&rt, &json!(1), TOOL_CLOSE, &json!({"stage": "started"}), "sess-1", 1234, fake_http_post);
        assert!(resp["result"]["isError"].as_bool() != Some(true), "{resp}");
        let text = resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("stage is no longer used"), "{text}");
        assert!(POSTED_BODIES.with(|b| b.borrow().is_empty()), "nothing is relayed");
    }

    /// With no stage, or any other stage value, the call relays the bare
    /// session id and the daemon arms teardown.
    #[test]
    fn close_session_without_a_started_stage_relays_the_session_id_only() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let body_for = |args: Value| -> Value {
            POSTED_BODIES.with(|b| b.borrow_mut().clear());
            dispatch_tool_with(&rt, &json!(1), TOOL_CLOSE, &args, "sess-1", 1234, fake_http_post);
            POSTED_BODIES.with(|b| b.borrow()[0].clone())
        };
        assert_eq!(body_for(json!({})), json!({"session_id": "sess-1"}));
        assert_eq!(body_for(json!({"stage": "bogus"})), json!({"session_id": "sess-1"}));
    }

    #[test]
    fn dispatch_tool_unknown_name_falls_through_to_unknown_tool_error() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let resp =
            dispatch_tool_with(&rt, &json!(1), "nonexistent", &json!({}), "s", 1234, fake_http_post);
        assert_eq!(resp["error"]["code"], -32601);
    }

    #[test]
    fn unknown_method_returns_method_not_found() {
        let resp = dispatch(
            r#"{"jsonrpc":"2.0","id":4,"method":"bogus","params":{}}"#,
            27182,
            "",
        );
        assert_eq!(resp["error"]["code"], -32601);
    }

    /// The card renders off the tool_use event itself, so the call is answered
    /// here without touching the hooks server.
    #[test]
    fn pr_preview_answers_locally_and_needs_a_title() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let id = json!(1);
        POSTED_URLS.with(|u| u.borrow_mut().clear());
        let ok = dispatch_tool_with(&rt, &id, TOOL_PR_PREVIEW, &json!({"title": "T", "body": "", "commits": []}), "s", 1234, fake_http_post);
        assert_eq!(ok["result"]["isError"], false);
        let bad = dispatch_tool_with(&rt, &id, TOOL_PR_PREVIEW, &json!({"title": "  "}), "s", 1234, fake_http_post);
        assert_eq!(bad["result"]["isError"], true);
        assert!(POSTED_URLS.with(|u| u.borrow().is_empty()), "nothing relayed");
    }
}
