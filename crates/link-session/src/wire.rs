//! Wire formats of the session protocol (design section 3.2 and 3.3).
//!
//! Two shapes live here:
//! - control frames: `u32` big-endian length, then JSON, on the one control bi-stream;
//! - the data-stream preamble: a fixed 26-byte [`AttachHeader`] sent by the phone, and a
//!   fixed 9-byte [`AttachOk`] answered by the PC on a re-attach.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

/// Protocol version carried in `Hello.v`.
pub const PROTOCOL_VERSION: u32 = 1;

/// A control frame larger than this is a protocol error, refused before it is buffered
/// (a hostile length prefix must not make the decoder allocate gigabytes).
pub const MAX_FRAME_LEN: usize = 64 * 1024;

/// Length of the resume token in bytes.
pub const TOKEN_LEN: usize = 32;

/// Size of [`AttachHeader`] on the wire.
pub const ATTACH_HEADER_LEN: usize = 26;

/// Size of [`AttachOk`] on the wire.
pub const ATTACH_OK_LEN: usize = 9;

const ATTACH_MAGIC: [u8; 8] = *b"CCLSATT1";
const ATTACH_OK_TAG: u8 = 0x4f;
const FLAG_NEW: u8 = 0b0000_0001;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    /// The length prefix is above [`MAX_FRAME_LEN`].
    FrameTooLarge(usize),
    /// The frame body is not a valid control frame.
    BadJson(String),
    /// The Attach header does not start with the protocol magic.
    BadMagic,
    /// A reserved field or an undefined flag bit is set.
    ReservedBits,
    /// `kind` is not `req` or `ws`.
    BadKind(u8),
    /// The buffer is shorter than the fixed-size message.
    Short { need: usize, have: usize },
    /// An `AttachOk` that does not start with its tag byte.
    BadTag(u8),
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WireError::FrameTooLarge(n) => write!(f, "control frame of {n} bytes is too large"),
            WireError::BadJson(e) => write!(f, "control frame is not valid: {e}"),
            WireError::BadMagic => write!(f, "attach header has the wrong magic"),
            WireError::ReservedBits => write!(f, "attach header sets reserved bits"),
            WireError::BadKind(k) => write!(f, "attach header has unknown kind {k}"),
            WireError::Short { need, have } => write!(f, "need {need} bytes, have {have}"),
            WireError::BadTag(t) => write!(f, "attach ok has unknown tag {t:#x}"),
        }
    }
}

impl std::error::Error for WireError {}

/// The 32 random bytes that let a phone resume a session. A capability for the session's
/// buffered bytes, so it never prints: `Debug` is redacted and nothing here logs it.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(pub [u8; TOKEN_LEN]);

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(<redacted>)")
    }
}

impl Serialize for Token {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&STANDARD.encode(self.0))
    }
}

impl<'de> Deserialize<'de> for Token {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = String::deserialize(d)?;
        let bytes = STANDARD
            .decode(text.as_bytes())
            .map_err(|_| serde::de::Error::custom("token is not base64"))?;
        let arr: [u8; TOKEN_LEN] = bytes
            .try_into()
            .map_err(|_| serde::de::Error::custom("token is not 32 bytes"))?;
        Ok(Token(arr))
    }
}

/// Why a `Refused` was sent. After it the daemon closes the connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefuseReason {
    Unknown,
    Expired,
    Token,
    Limit,
    V,
}

/// Why a logical stream was reset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetReason {
    Overflow,
    PeerClosed,
    Refused,
    App,
    Offset,
}

/// Ring sizes announced in `Welcome`, in bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RingSizes {
    pub stream: u64,
    pub session: u64,
}

/// A control frame. Every variant after `Hello`/`Welcome`/`Refused` carries `c`, the
/// sender's per-direction control sequence: a frame the peer has not seen (`ctl_seen`) is
/// re-sent after a resume, and `c` makes the re-send idempotent (design 3.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Control {
    Hello {
        v: u32,
        device: String,
        session: Option<String>,
        token: Option<Token>,
        ctl_seen: u64,
        live: Vec<u32>,
    },
    Welcome {
        session: String,
        token: Token,
        resumed: bool,
        grace_s: u32,
        ring: RingSizes,
        ctl_seen: u64,
    },
    Refused {
        reason: RefuseReason,
    },
    /// `up`: bytes the PC has handed to its TCP socket. `down`: bytes the phone has
    /// handed to its loopback socket.
    Ack {
        c: u64,
        sid: u32,
        up: u64,
        down: u64,
    },
    /// Final byte offset of one direction of a stream; exactly one of the two is set.
    End {
        c: u64,
        sid: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        up_final: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        down_final: Option<u64>,
    },
    Reset {
        c: u64,
        sid: u32,
        reason: ResetReason,
    },
    Ping {
        c: u64,
        t: u64,
    },
    Pong {
        c: u64,
        t: u64,
    },
}

/// Encodes one control frame: `u32` big-endian length, then the JSON body.
pub fn encode_frame(frame: &Control) -> Result<Vec<u8>, WireError> {
    let body = serde_json::to_vec(frame).map_err(|e| WireError::BadJson(e.to_string()))?;
    if body.len() > MAX_FRAME_LEN {
        return Err(WireError::FrameTooLarge(body.len()));
    }
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// Incremental decoder for the control stream: bytes arrive in whatever chunks QUIC
/// delivers, frames come out whole.
#[derive(Debug, Default)]
pub struct FrameReader {
    buf: Vec<u8>,
}

impl FrameReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// The next whole frame, `Ok(None)` when more bytes are needed. An oversized length
    /// is an error as soon as the prefix is readable, before any body is buffered.
    pub fn next_frame(&mut self) -> Result<Option<Control>, WireError> {
        if self.buf.len() < 4 {
            return Ok(None);
        }
        let len = u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]) as usize;
        if len > MAX_FRAME_LEN {
            return Err(WireError::FrameTooLarge(len));
        }
        if self.buf.len() < 4 + len {
            return Ok(None);
        }
        let frame = serde_json::from_slice(&self.buf[4..4 + len])
            .map_err(|e| WireError::BadJson(e.to_string()))?;
        self.buf.drain(..4 + len);
        Ok(Some(frame))
    }
}

/// What a logical stream carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamKind {
    /// An HTTP request/response socket.
    Req,
    /// A WebSocket.
    Ws,
}

impl StreamKind {
    fn to_byte(self) -> u8 {
        match self {
            StreamKind::Req => 1,
            StreamKind::Ws => 2,
        }
    }

    fn from_byte(b: u8) -> Result<Self, WireError> {
        match b {
            1 => Ok(StreamKind::Req),
            2 => Ok(StreamKind::Ws),
            other => Err(WireError::BadKind(other)),
        }
    }
}

/// The first 26 bytes of a data bi-stream, sent by the phone (design 3.3).
///
/// Layout: magic (8), `sid` u32, flags u8, kind u8, `rx_down` u64, 4 reserved zero bytes.
/// All integers big-endian.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttachHeader {
    pub sid: u32,
    /// `true`: a new logical stream (`rx_down` must be 0). `false`: a re-attach.
    pub new: bool,
    pub kind: StreamKind,
    /// Bytes the phone has already handed to its loopback socket.
    pub rx_down: u64,
}

impl AttachHeader {
    pub fn encode(&self) -> [u8; ATTACH_HEADER_LEN] {
        let mut out = [0u8; ATTACH_HEADER_LEN];
        out[0..8].copy_from_slice(&ATTACH_MAGIC);
        out[8..12].copy_from_slice(&self.sid.to_be_bytes());
        out[12] = if self.new { FLAG_NEW } else { 0 };
        out[13] = self.kind.to_byte();
        out[14..22].copy_from_slice(&self.rx_down.to_be_bytes());
        out
    }

    pub fn decode(buf: &[u8]) -> Result<Self, WireError> {
        if buf.len() < ATTACH_HEADER_LEN {
            return Err(WireError::Short {
                need: ATTACH_HEADER_LEN,
                have: buf.len(),
            });
        }
        if buf[0..8] != ATTACH_MAGIC {
            return Err(WireError::BadMagic);
        }
        let flags = buf[12];
        if flags & !FLAG_NEW != 0 || buf[22..26] != [0, 0, 0, 0] {
            return Err(WireError::ReservedBits);
        }
        let new = flags & FLAG_NEW != 0;
        let rx_down = u64::from_be_bytes(buf[14..22].try_into().expect("8 bytes"));
        if new && rx_down != 0 {
            // A new stream has received nothing; a nonzero offset is a bug or an attack.
            return Err(WireError::ReservedBits);
        }
        Ok(AttachHeader {
            sid: u32::from_be_bytes(buf[8..12].try_into().expect("4 bytes")),
            new,
            kind: StreamKind::from_byte(buf[13])?,
            rx_down,
        })
    }
}

/// The PC's answer to a re-attach: a tag byte, then `up_recv` u64 big-endian, the number
/// of bytes it actually wrote into TCP (design 3.3). The phone replays its up ring from
/// that offset only after this arrives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttachOk {
    pub up_recv: u64,
}

impl AttachOk {
    pub fn encode(&self) -> [u8; ATTACH_OK_LEN] {
        let mut out = [0u8; ATTACH_OK_LEN];
        out[0] = ATTACH_OK_TAG;
        out[1..9].copy_from_slice(&self.up_recv.to_be_bytes());
        out
    }

    pub fn decode(buf: &[u8]) -> Result<Self, WireError> {
        if buf.len() < ATTACH_OK_LEN {
            return Err(WireError::Short {
                need: ATTACH_OK_LEN,
                have: buf.len(),
            });
        }
        if buf[0] != ATTACH_OK_TAG {
            return Err(WireError::BadTag(buf[0]));
        }
        Ok(AttachOk {
            up_recv: u64::from_be_bytes(buf[1..9].try_into().expect("8 bytes")),
        })
    }
}
