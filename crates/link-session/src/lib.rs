//! Bridge v2 session layer: the wire frames and the ring buffer.
//!
//! This crate is the shared code of the phone and the PC ends of a resumable session
//! (docs/architecture/bridge-v2-design.md, sections 3.2 to 3.5): the wire frames, the ring
//! buffer and the poll-driven client and server state machines (hello, resume, supersede,
//! attach and replay, tombstones, grace). It holds no real I/O and no tauri or iroh
//! types: the machines run over the [`carrier::Carrier`] and [`carrier::Socket`] traits,
//! and the tests run them over the in-memory pair in [`carrier::mem`].

pub mod carrier;
pub mod chaos;
pub mod client;
pub mod engine;
pub mod flow;
pub mod ring;
pub mod server;
pub mod wire;

#[cfg(test)]
mod ring_tests;
#[cfg(test)]
mod wire_tests;

/// ALPN of the session protocol. The plain tunnel stays on `conductor/remote/0`.
pub const ALPN: &[u8] = b"conductor/remote/1";

/// Per-stream ring size, per direction (design 3.4).
pub const STREAM_RING_CAP: usize = 1024 * 1024;

/// Sum of the rings one session may hold on one side (design 3.4).
pub const SESSION_RING_BUDGET: usize = 16 * 1024 * 1024;

/// Logical streams per session: the daemon's 64-stream connection cap minus headroom
/// for the control stream and a re-attach burst (design 3.1).
pub const MAX_LOGICAL_STREAMS: usize = 56;

/// Sessions the daemon holds at once (design 3.4).
pub const MAX_SESSIONS: usize = 16;
