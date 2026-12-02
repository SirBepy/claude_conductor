//! Byte ring for one direction of one logical stream (design 3.4).
//!
//! A ring holds the bytes the peer has not acknowledged, addressed by absolute stream
//! offset: `acked <= offset < written` is replayable, `written` is where the next byte
//! goes. A full ring refuses writes (`write` returns 0), which is how a `req` stream
//! backpressures its source instead of resetting.

use std::collections::VecDeque;
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RingError {
    /// An ack past what was ever written: a peer cannot have received bytes that were
    /// never sent. The caller resets the stream with `Reset {offset}`.
    AckPastWritten { ack: u64, written: u64 },
    /// A replay from an offset that is already acked (freed) or not yet written.
    OffsetOutOfRange { offset: u64, acked: u64, written: u64 },
}

impl fmt::Display for RingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RingError::AckPastWritten { ack, written } => {
                write!(f, "ack {ack} is past the {written} bytes written")
            }
            RingError::OffsetOutOfRange {
                offset,
                acked,
                written,
            } => write!(f, "offset {offset} is outside {acked}..{written}"),
        }
    }
}

impl std::error::Error for RingError {}

#[derive(Debug)]
pub struct Ring {
    cap: usize,
    /// Offset of `buf[0]`; equals the highest ack seen.
    acked: u64,
    // Grows on demand up to `cap`: most streams never come near 1 MiB, and a session
    // may hold 56 of them.
    buf: VecDeque<u8>,
}

impl Ring {
    pub fn new(cap: usize) -> Self {
        Ring {
            cap,
            acked: 0,
            buf: VecDeque::new(),
        }
    }

    pub fn capacity(&self) -> usize {
        self.cap
    }

    /// Total bytes ever written: the offset of the next byte.
    pub fn written(&self) -> u64 {
        self.acked + self.buf.len() as u64
    }

    /// Highest acknowledged offset; bytes below it are gone.
    pub fn acked(&self) -> u64 {
        self.acked
    }

    /// Bytes held, written but not yet acked.
    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn free(&self) -> usize {
        self.cap - self.buf.len()
    }

    pub fn is_full(&self) -> bool {
        self.buf.len() >= self.cap
    }

    /// Appends as much of `data` as fits and returns how many bytes were taken. 0 on a
    /// full ring: the writer stops reading its source until an ack frees space.
    pub fn write(&mut self, data: &[u8]) -> usize {
        let n = data.len().min(self.free());
        self.buf.extend(&data[..n]);
        n
    }

    /// Frees every byte below `to`. A repeated or stale ack (`to <= acked`) is a no-op,
    /// since a re-sent control frame is idempotent; an ack past `written` is an error.
    pub fn ack(&mut self, to: u64) -> Result<(), RingError> {
        let written = self.written();
        if to > written {
            return Err(RingError::AckPastWritten { ack: to, written });
        }
        if to > self.acked {
            self.buf.drain(..(to - self.acked) as usize);
            self.acked = to;
        }
        Ok(())
    }

    /// Copies bytes starting at stream offset `offset` into `out`, returning how many.
    /// `offset == written` is valid and yields 0 (nothing to replay).
    pub fn read_from(&self, offset: u64, out: &mut [u8]) -> Result<usize, RingError> {
        let written = self.written();
        if offset < self.acked || offset > written {
            return Err(RingError::OffsetOutOfRange {
                offset,
                acked: self.acked,
                written,
            });
        }
        let start = (offset - self.acked) as usize;
        let n = out.len().min(self.buf.len() - start);
        let (a, b) = self.buf.as_slices();
        let mut copied = 0;
        if start < a.len() {
            let take = n.min(a.len() - start);
            out[..take].copy_from_slice(&a[start..start + take]);
            copied = take;
        }
        if copied < n {
            let b_start = start.saturating_sub(a.len());
            let take = n - copied;
            out[copied..n].copy_from_slice(&b[b_start..b_start + take]);
        }
        Ok(n)
    }

    /// Every byte from `offset` to `written`, for a replay after a re-attach.
    pub fn replay_from(&self, offset: u64) -> Result<Vec<u8>, RingError> {
        let mut out = vec![0u8; (self.written().saturating_sub(offset)) as usize];
        let n = self.read_from(offset, &mut out)?;
        out.truncate(n);
        Ok(out)
    }
}
