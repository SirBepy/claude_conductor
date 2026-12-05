//! Per-session state in the daemon. One `Session` per long-lived `claude -p`
//! subprocess. Owned by the SessionMap; accessed via Arc.

use crate::types::chat::ChatEvent;
use dashmap::DashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicU32;
use std::sync::Arc;
use tokio::process::ChildStdin;
use tokio::sync::{broadcast, Mutex};

pub const BROADCAST_CAPACITY: usize = 1024;

/// How many trailing stderr lines to keep per session. The CLI's fatal errors
/// (expired auth, MCP init failure, a panic backtrace) are the last thing it
/// writes, so a tail is enough and a full transcript would grow unbounded.
pub const STDERR_TAIL_LINES: usize = 40;

/// Accumulated text of the in-flight streamed text block (ai_todo 186).
/// Written by the pump on each coalesced delta flush; read by the attach
/// paths (pipe `attach_session`, remote WS) to synthesize a full-text resync
/// frame for clients that join or lag mid-turn, and by the legacy conversion
/// for clients that don't speak the delta protocol. Cleared at turn end.
#[derive(Debug, Default)]
pub struct StreamingText {
    pub block: u64,
    pub seq: u64,
    pub text: String,
}

impl StreamingText {
    /// Fold one coalesced chunk in and return the emit `seq` to stamp on its
    /// wire event. A new `block` resets the accumulator (mirrors the parser
    /// clearing on each text `content_block_start`).
    pub fn apply_chunk(&mut self, block: u64, chunk: &str) -> u64 {
        if block != self.block {
            self.block = block;
            self.seq = 0;
            self.text.clear();
        }
        self.text.push_str(chunk);
        self.seq += 1;
        self.seq
    }

    /// Full-text resync frame for a delta-protocol client attaching (or
    /// lagging) mid-turn. `None` when nothing is streaming right now.
    pub fn snapshot_event(&self) -> Option<ChatEvent> {
        if self.text.is_empty() {
            return None;
        }
        Some(ChatEvent::AssistantDelta {
            text: self.text.clone(),
            block: self.block,
            seq: self.seq,
            snapshot: true,
            timestamp: 0,
        })
    }

    /// Old-wire-shape equivalent of [`Self::snapshot_event`]: the full-text
    /// streaming `AssistantMessage` a pre-delta client expects. `None` when
    /// nothing is streaming.
    pub fn legacy_snapshot_event(&self) -> Option<ChatEvent> {
        if self.text.is_empty() {
            return None;
        }
        Some(ChatEvent::AssistantMessage {
            content: vec![crate::types::chat::ContentBlock::Text { text: self.text.clone() }],
            streaming: true,
            timestamp: 0,
        })
    }

    pub fn clear(&mut self) {
        self.block = 0;
        self.seq = 0;
        self.text.clear();
    }
}

pub struct Session {
    pub session_id: String,
    pub cwd: PathBuf,
    pub model: String,
    pub effort: String,
    pub pid: u32,
    pub stdin: Mutex<ChildStdin>,
    pub events: broadcast::Sender<ChatEvent>,
    /// Path to the per-session .mcp.json file. Removed on session end /
    /// pump exit. None if write_mcp_config failed (degrades to no
    /// permission-prompt tool, which is OK for v1).
    pub mcp_config_path: Option<PathBuf>,
    /// Path to the per-session hook-settings .settings.json file (registers
    /// the AskUserQuestion PreToolUse hook). Removed on session end / pump
    /// exit, mirroring `mcp_config_path`. None if write_hook_settings failed
    /// (degrades to AskUserQuestion being unanswerable this session).
    pub hook_settings_path: Option<PathBuf>,
    /// The registry account id this session was spawned under (resolved at
    /// spawn time - see `daemon::lifecycle::spawn_session`). Always set: a
    /// chat requires a registry account, there is no no-account spawn path.
    pub account_id: String,
    /// Text of the most recent turn sent into this session. Kept so that a
    /// turn rejected by a rate limit before it produced any output can be
    /// rescheduled verbatim rather than as a vague "continue". Empty until the
    /// first send. std `Mutex`: only ever held across a `String` clone.
    pub last_prompt: std::sync::Mutex<String>,
    /// In-flight streamed text block accumulator - see [`StreamingText`].
    /// std `Mutex`: only ever held across an append or a `String` clone.
    pub streaming: std::sync::Mutex<StreamingText>,
    /// Consecutive Stop-hook turns ending in Block or Inform, i.e.
    /// report_turn_status and/or send_message was missing (todo 824): the
    /// closest live proxy for MCP reachability, since the MCP child is a fresh
    /// HTTP-only process per turn with no attach/detach event. Reset on Ok.
    pub mcp_miss_streak: AtomicU32,
    /// Trailing stderr lines from the `claude` child, oldest first, capped at
    /// [`STDERR_TAIL_LINES`]. Read at pump exit so a non-zero exit can report
    /// the CLI's own words.
    pub stderr_tail: std::sync::Mutex<Vec<String>>,
    /// Awaited before reading `stderr_tail`, so the fatal last line is in it.
    pub stderr_drain: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Set before any deliberate kill (freeze, restart, end, close). Windows
    /// `TerminateProcess` stamps exit code 1, indistinguishable from a crash, so
    /// without this every intentional teardown reports itself as one.
    pub expected_exit: std::sync::atomic::AtomicBool,
    /// Whether this live child currently believes "Use subchats" is on:
    /// seeded at spawn from the argv-baked system prompt, then flipped by
    /// `lifecycle::send_message` when it notices the persisted toggle differs.
    /// A running process's argv can't change, so a mid-chat flip reaches the
    /// model only as a note appended to the next message.
    pub subchats_told: std::sync::atomic::AtomicBool,
    /// The interrupts `cancel_turn` has written and the pump has not consumed.
    /// A `--resume` child whose turn is interrupted before its first
    /// `stream_event` answers with an eventless `result`, which the pump's replay
    /// window cannot tell from a replayed history line. Claude writes the
    /// interrupt's `control_response` before that `result`, so only an interrupt
    /// claude has acknowledged counts for the `result` that follows the ack; a
    /// `result` read before the ack is a replayed line, whenever Stop was clicked.
    interrupt_sent: InterruptFlag,
    /// Tool calls the running turn has made and not heard back from, by tool use
    /// id (`lifecycle::turn_stalled`). std `Mutex`: only held across one set edit.
    open_tools: std::sync::Mutex<std::collections::HashSet<String>>,
}

/// The interrupts `cancel_turn` has written and the pump has not consumed yet,
/// one entry per call. A call whose write fails withdraws only its own entry, so
/// it cannot clear the entry of an overlapping call whose interrupt did reach the
/// child.
#[derive(Default)]
struct InterruptFlag {
    state: std::sync::Mutex<InterruptTokens>,
}

#[derive(Default)]
struct InterruptTokens {
    next: u64,
    live: Vec<SentInterrupt>,
}

struct SentInterrupt {
    token: u64,
    request_id: String,
    /// Claude's `control_response` for this request has been read.
    acked: bool,
}

impl InterruptFlag {
    fn note(&self, request_id: &str) -> u64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.next += 1;
        let token = st.next;
        st.live.push(SentInterrupt { token, request_id: request_id.to_string(), acked: false });
        token
    }

    fn withdraw(&self, token: u64) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.live.retain(|i| i.token != token);
    }

    /// Claude's answer to the request. A success lets the `result` that follows
    /// count as the interrupt's; a refusal means no such `result` is coming.
    fn settle(&self, request_id: &str, ok: bool) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if ok {
            for i in st.live.iter_mut().filter(|i| i.request_id == request_id) {
                i.acked = true;
            }
        } else {
            st.live.retain(|i| i.request_id != request_id);
        }
    }

    /// Consumes every acknowledged interrupt: one `result` line answers them all.
    /// One written but not yet acknowledged stays.
    fn take_acked(&self) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let any = st.live.iter().any(|i| i.acked);
        st.live.retain(|i| !i.acked);
        any
    }

    fn pending(&self) -> usize {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).live.len()
    }
}

impl Session {
    /// Flags one interrupt about to be written. The returned token goes to
    /// `withdraw_interrupt_sent` if that write fails.
    pub fn note_interrupt_sent(&self, request_id: &str) -> u64 {
        self.interrupt_sent.note(request_id)
    }

    /// Takes back one `note_interrupt_sent` call whose interrupt never reached the
    /// child, leaving any other call's flag in place.
    pub fn withdraw_interrupt_sent(&self, token: u64) {
        self.interrupt_sent.withdraw(token);
    }

    /// Claude's `control_response` to an interrupt request, read by the pump.
    pub fn settle_interrupt(&self, request_id: &str, ok: bool) {
        self.interrupt_sent.settle(request_id, ok);
    }

    /// True once per acknowledged interrupt: the pump asks at every `result` line.
    pub fn take_acked_interrupt(&self) -> bool {
        self.interrupt_sent.take_acked()
    }

    /// Interrupts written and not yet consumed, acknowledged or not.
    pub fn interrupts_pending(&self) -> usize {
        self.interrupt_sent.pending()
    }

    pub fn new(
        session_id: String,
        cwd: PathBuf,
        model: String,
        effort: String,
        pid: u32,
        stdin: ChildStdin,
        mcp_config_path: Option<PathBuf>,
        hook_settings_path: Option<PathBuf>,
        account_id: String,
    ) -> Arc<Self> {
        let (tx, _rx) = broadcast::channel(BROADCAST_CAPACITY);
        Arc::new(Self {
            session_id,
            cwd,
            model,
            effort,
            pid,
            stdin: Mutex::new(stdin),
            events: tx,
            mcp_config_path,
            hook_settings_path,
            account_id,
            last_prompt: std::sync::Mutex::new(String::new()),
            streaming: std::sync::Mutex::new(StreamingText::default()),
            mcp_miss_streak: AtomicU32::new(0),
            stderr_tail: std::sync::Mutex::new(Vec::new()),
            stderr_drain: tokio::sync::Mutex::new(None),
            expected_exit: std::sync::atomic::AtomicBool::new(false),
            subchats_told: std::sync::atomic::AtomicBool::new(false),
            interrupt_sent: InterruptFlag::default(),
            open_tools: std::sync::Mutex::new(std::collections::HashSet::new()),
        })
    }

    /// The pump hands every event here. A `result` line (`TurnUsage`) ends every
    /// call of its turn, answered or not. A subagent's own calls are left out: one
    /// run in the turn sits under its open `Agent` call, and a background one that
    /// dies without a result would leave the chat never stalled again.
    pub fn note_tool_event(&self, ev: &ChatEvent) {
        let mut open = self.open_tools.lock().unwrap_or_else(|e| e.into_inner());
        match ev {
            ChatEvent::ToolUse { id, parent_tool_use_id: None, .. } => {
                open.insert(id.clone());
            }
            ChatEvent::ToolResult { tool_use_id, .. } => {
                open.remove(tool_use_id);
            }
            ChatEvent::TurnUsage { .. } => open.clear(),
            _ => {}
        }
    }

    pub fn tool_running(&self) -> bool {
        !self.open_tools.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
}

pub type SessionMap = Arc<DashMap<String, Arc<Session>>>;

pub fn new_session_map() -> SessionMap {
    Arc::new(DashMap::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_session_map_is_empty() {
        let m = new_session_map();
        assert_eq!(m.len(), 0);
    }

    #[test]
    fn a_failed_interrupt_write_keeps_the_flag_an_overlapping_call_still_needs() {
        let flag = InterruptFlag::default();
        flag.note("interrupt-a");
        let second = flag.note("interrupt-b");
        flag.withdraw(second);
        flag.settle("interrupt-a", true);
        assert!(flag.take_acked(), "the first call's interrupt reached the child, so its result must be flagged");
        assert!(!flag.take_acked(), "consumed by the first read");

        let only = flag.note("interrupt-c");
        flag.withdraw(only);
        flag.settle("interrupt-c", true);
        assert!(!flag.take_acked(), "a lone failed write leaves nothing behind");
    }

    #[test]
    fn a_withdrawal_after_the_result_does_not_clear_the_next_interrupts_flag() {
        let flag = InterruptFlag::default();
        let stale = flag.note("interrupt-a");
        flag.settle("interrupt-a", true);
        assert!(flag.take_acked());
        flag.note("interrupt-b");
        flag.withdraw(stale);
        flag.settle("interrupt-b", true);
        assert!(flag.take_acked(), "the older call's late failure must not eat the newer flag");
    }

    /// Claude writes an interrupt's `control_response` before the `result` it
    /// causes, so a `result` read while the ack is still outstanding (a replayed
    /// history line of a resumed child) is not the interrupt's answer.
    #[test]
    fn a_result_read_before_the_ack_is_not_the_interrupts_answer() {
        let flag = InterruptFlag::default();
        flag.note("interrupt-a");
        assert!(!flag.take_acked(), "first replayed result: not acknowledged yet");
        assert!(!flag.take_acked(), "second replayed result: still not");
        flag.settle("interrupt-a", true);
        assert!(flag.take_acked(), "the result after the ack is the interrupt's");
        assert!(!flag.take_acked(), "and it answers once");
    }

    #[test]
    fn a_refused_interrupt_leaves_nothing_to_answer() {
        let flag = InterruptFlag::default();
        flag.note("interrupt-a");
        flag.settle("interrupt-a", false);
        assert_eq!(flag.pending(), 0);
        assert!(!flag.take_acked());
    }

    #[test]
    fn an_ack_for_an_unknown_request_changes_nothing() {
        let flag = InterruptFlag::default();
        flag.note("interrupt-a");
        flag.settle("interrupt-zzz", true);
        assert!(!flag.take_acked());
        assert_eq!(flag.pending(), 1, "the unacknowledged interrupt is still waiting");
    }

    #[test]
    fn broadcast_capacity_constant() {
        assert!(BROADCAST_CAPACITY >= 256);
    }

    #[test]
    fn streaming_text_accumulates_and_numbers_emits() {
        let mut s = StreamingText::default();
        assert_eq!(s.apply_chunk(1, "Hello"), 1);
        assert_eq!(s.apply_chunk(1, " world"), 2);
        assert_eq!(s.text, "Hello world");
    }

    #[test]
    fn streaming_text_new_block_resets() {
        let mut s = StreamingText::default();
        s.apply_chunk(1, "first");
        assert_eq!(s.apply_chunk(2, "second"), 1, "seq restarts per block");
        assert_eq!(s.text, "second");
        assert_eq!(s.block, 2);
    }

    #[test]
    fn streaming_text_snapshot_events() {
        let mut s = StreamingText::default();
        assert!(s.snapshot_event().is_none(), "nothing streaming -> no resync frame");
        assert!(s.legacy_snapshot_event().is_none());
        s.apply_chunk(3, "partial tex");
        match s.snapshot_event() {
            Some(ChatEvent::AssistantDelta { text, block, seq, snapshot, .. }) => {
                assert_eq!(text, "partial tex");
                assert_eq!(block, 3);
                assert_eq!(seq, 1);
                assert!(snapshot);
            }
            other => panic!("expected snapshot AssistantDelta, got {:?}", other),
        }
        match s.legacy_snapshot_event() {
            Some(ChatEvent::AssistantMessage { content, streaming, .. }) => {
                assert!(streaming);
                match &content[0] {
                    crate::types::chat::ContentBlock::Text { text } => assert_eq!(text, "partial tex"),
                    _ => panic!("expected text block"),
                }
            }
            other => panic!("expected legacy AssistantMessage, got {:?}", other),
        }
        s.clear();
        assert!(s.snapshot_event().is_none(), "cleared at turn end -> no stale resync");
    }
}
