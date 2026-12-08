//! Static MCP tool-list schema data: names, descriptions, inputSchema JSON.
//! Split out of `server.rs` (todo 452) to keep that file to the stdio
//! dispatch loop. No behavior change; content is byte-identical to before.
//!
//! Further split by tool group (todo 801) into the `tool_schemas_*` siblings
//! declared in `mcp/mod.rs`; this file re-exports their constants and
//! assembles `tool_list_response`.

use serde_json::{json, Value};

pub use super::tool_schemas_core::{
    OPTION_BADGES, QUESTION_DOMAINS, TOOL_APPROVAL, TOOL_CAPTURE_SECRET, TOOL_CLOSE, TOOL_QUESTION, TOOL_REQUEST_SECRET,
};
pub use super::tool_schemas_coordination::{
    TOOL_LIST_PEERS, TOOL_POST_MESSAGE, TOOL_READ_MESSAGES, TOOL_REPORT_STATUS, TOOL_SEND_MESSAGE,
    TOOL_UPDATE_MESSAGE,
};
pub use super::tool_schemas_jarvis::{
    TOOL_FLEET_STATUS, TOOL_RESPOND_WORKER_PROMPT, TOOL_SEND_TO_SESSION, TOOL_SPAWN_WORKER,
};
pub use super::tool_schemas_workflow::{
    TOOL_CREATE_PROJECT, TOOL_DASHBOARD_CARD, TOOL_IN_MEETING, TOOL_PERSON, TOOL_PR_PREVIEW, TOOL_PROJECT_MCP, TOOL_RESPAWN, TOOL_SCHEDULE, TOOL_SHOW_PREVIEW, TOOL_SPAWN_CHAT,
    TOOL_WRITE_DRAFT, TOOL_WRITE_PLAN, TOOL_WRITE_USER_TODO,
};

/// `is_jarvis` gates the four fleet-orchestration tools at the bottom - they're
/// only meaningful (and only wired server-side) for the Jarvis singleton, and
/// listing them for every session would be pure token cost for nothing. A
/// normal session's tool list must stay byte-identical to before these
/// existed (acceptance criterion, todo 272 chunk 2b).
///
/// `browser` gates the `browser_*` tools the same way: Playwright MCP's own
/// schemas plus `browser_target` and `browser_adopt_tab`, listed only while Settings' "Claude's
/// browser" switch is on, and `browser_script` adds the run-code tool.
///
/// `subchat_sub` gates `finish_subchat` the same way: it is advertised only to
/// a hidden sub (`CC_SUBCHAT`), because it ends the chat that calls it.
pub fn tool_list_response(id: &Value, is_jarvis: bool, browser: bool, browser_script: bool, subchat_sub: bool) -> Value {
    let mut tools = super::tool_schemas_core::core_schemas();
    tools.extend(super::tool_schemas_coordination::coordination_schemas());
    tools.extend(super::tool_schemas_workflow::workflow_schemas());
    // For every chat: the tool list is fixed at process start, and the tool
    // refuses itself when the chat has no subs.
    tools.extend(super::tool_schemas_subchat::chat_schemas());
    tools.extend(super::tool_schemas_retro::retro_schemas());
    tools.extend(super::tool_schemas_picks::pick_schemas());
    // For every chat, like the two above: the daemon route holds the scope check.
    tools.extend(super::tool_schemas_broker::broker_schemas());

    // A chat must not park things on a list nobody can see.
    if !crate::sessions::user_todos::shown() {
        tools.retain(|t| t["name"] != TOOL_WRITE_USER_TODO);
    }
    if is_jarvis {
        tools.extend(super::tool_schemas_jarvis::jarvis_schemas());
    }
    if browser {
        tools.extend(crate::daemon::browser::tool_schemas(browser_script));
    }
    if subchat_sub {
        tools.extend(super::tool_schemas_subchat::subchat_schemas());
    }

    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "tools": tools }
    })
}
