//! Bridge v2, PC end: the daemon serves the `conductor/remote/1` session ALPN
//! (docs/architecture/bridge-v2-design.md, round 5).
//!
//! The session engine lives in `crates/link-session` (sans-IO, poll-driven) and its
//! iroh and socket adapters in `crates/link-session-iroh`, shared with the phone. Here
//! [`splice`] reaches 127.0.0.1:27183 for each logical stream and [`registry`] owns the
//! one `Server` and the task that drives it. `iroh_tunnel.rs` routes an accepted
//! connection here by its ALPN, behind `Settings.phone_link_session` (default off).
//!
//! The crate is reached as `::link_session`: this module's own name shadows it.

mod registry;
mod splice;

#[cfg(test)]
mod tests;

pub use ::link_session_iroh::CODE_SESSION_DISABLED;
pub use registry::Host;
