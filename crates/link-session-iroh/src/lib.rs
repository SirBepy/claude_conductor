//! The tokio and iroh side of the Bridge v2 session layer
//! (docs/architecture/bridge-v2-design.md), shared by the daemon and the phone: [`carrier`]
//! adapts one iroh connection to the engine's `Carrier`, [`sock`] adapts an async socket
//! (the daemon's TCP socket to 127.0.0.1:27183, the phone's in-process or loopback
//! socket) to its `Socket`.

pub mod carrier;
pub mod sock;

pub use carrier::{IrohCarrier, CODE_NO_CONTROL, CODE_SESSION_DISABLED};
pub use sock::BufSock;
