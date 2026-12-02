//! `finish_subchat`'s and `subchat`'s arms, in their own file like the Jarvis
//! one. `finish_subchat` only exists for a sub, so its route and its schema file
//! are a pair; `subchat` is the main chat's side and is listed for every chat.

use serde_json::Value;

use super::dispatch::forward_all_args;
use super::relay::Ctx;
use super::tool_schemas_picks::TOOL_AUTOPILOT_PICK;
use super::tool_schemas_retro::TOOL_MAIN_CHAT_RETRO;
use super::tool_schemas_subchat::{TOOL_FINISH_SUBCHAT, TOOL_RUN_PLAN, TOOL_SHARED_MOCKUP, TOOL_SIBLINGS, TOOL_SUBCHAT};

/// Only advertised to a sub's `tools/list` (`CC_SUBCHAT`), but a `tools/call`
/// for a never-listed tool still lands here, so the daemon route re-checks that
/// the caller really is a sub.
pub(super) fn subchat_tools(ctx: &Ctx, name: &str) -> Option<Value> {
    match name {
        TOOL_FINISH_SUBCHAT => Some(ctx.relay(
            "/subchats/finish",
            forward_all_args(ctx.args, ctx.session_id),
            Some("invalid finish_subchat call"),
            None,
        )),
        // A sub's lookups and questions among its siblings. The daemon route
        // refuses anyone who is not a sub.
        TOOL_SIBLINGS => Some(ctx.relay(
            "/subchats/siblings",
            forward_all_args(ctx.args, ctx.session_id),
            Some("siblings refused"),
            None,
        )),
        // `subchat` is the main chat's side and is listed for every chat. The
        // route's body is a loose JSON value, so an explicit null for an unused
        // field is harmless and every argument rides along.
        TOOL_SUBCHAT => Some(ctx.relay(
            "/subchats/tool",
            forward_all_args(ctx.args, ctx.session_id),
            Some("subchat refused"),
            None,
        )),
        // A job of many subs the daemon holds (pc-1804). Listed for every chat for
        // the same reason as `subchat`; the daemon route refuses a sub and a chat
        // with the mode off.
        TOOL_RUN_PLAN => Some(ctx.relay(
            "/subchats/run-plan",
            forward_all_args(ctx.args, ctx.session_id),
            Some("run_plan refused"),
            None,
        )),
        // One page that the main chat creates and its subs add regions to; the
        // daemon route holds the role checks. Listed for every chat for the
        // same reason as `subchat`: the tool list is fixed at process start.
        TOOL_SHARED_MOCKUP => Some(ctx.relay(
            "/hooks/shared-mockup",
            forward_all_args(ctx.args, ctx.session_id),
            Some("shared_mockup refused"),
            None,
        )),
        // A main chat's retro, written at each save step. Listed for every
        // chat (the tool list is fixed at process start); the daemon route
        // refuses a sub and a chat without the mode.
        TOOL_MAIN_CHAT_RETRO => Some(ctx.relay(
            "/hooks/main-chat-retro",
            forward_all_args(ctx.args, ctx.session_id),
            Some("main_chat_retro refused"),
            None,
        )),
        // A choice made on an unattended run, for Joe's later review. Listed for
        // every chat; the daemon route refuses one that is not unattended.
        TOOL_AUTOPILOT_PICK => Some(ctx.relay(
            "/hooks/autopilot-pick",
            forward_all_args(ctx.args, ctx.session_id),
            Some("autopilot_pick refused"),
            None,
        )),
        _ => None,
    }
}
