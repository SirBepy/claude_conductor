//! The line every close a client asks for leaves in the daemon log, so a chat that disappears can be
//! traced to what sent it. A put-away raises no card and the close RPCs log nothing else.

use super::closing::CloseOutcome;
use crate::daemon::rpc::{ConnectionContext, Transport};

/// The params of the two close RPCs, `end_session` and `mark_session_ended`.
#[derive(serde::Deserialize)]
pub(crate) struct CloseParams {
    pub session_id: String,
    /// The client's own name for the gesture ("close shortcut", "header menu"). Absent from a
    /// client that does not send one.
    #[serde(default)]
    pub via: Option<String>,
}

/// Longer than any gesture name the page sends, short enough that a made-up one cannot flood the log.
const VIA_MAX_CHARS: usize = 40;

/// `via` comes from the page, so it is cut short and kept to printable ASCII: it can never start a
/// second log line.
pub(crate) fn log_close_request(method: &str, params: &CloseParams, ctx: &ConnectionContext, outcome: CloseOutcome) {
    let from = match &ctx.transport {
        Transport::Local => "desktop-pipe".to_string(),
        Transport::Phone => format!("phone:{}", ctx.device_id.as_deref().unwrap_or("unknown")),
        Transport::PeerMachine(id) => format!("machine:{id}"),
    };
    let via: String = params
        .via
        .as_deref()
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .take(VIA_MAX_CHARS)
        .collect();
    log::info!(
        "close request: session={} method={method} from={from} conn={} via={:?} outcome={outcome:?}",
        params.session_id,
        ctx.conn_id,
        if via.is_empty() { "unnamed" } else { via.as_str() },
    );
}
