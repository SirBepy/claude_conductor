//! Flow control and half-close rules (design 3.4 and 3.5), as pure state with no I/O.
//!
//! - **Rings.** A full ring on a `req` stream stops its source (TCP backpressure) and never
//!   resets; a full ring on a `ws` stream resets with `overflow` while the session is
//!   detached and backpressures while attached ([`overflows`]). A session shares one budget
//!   across all its rings on one side ([`SessionBudget`]); when it is spent every stream's
//!   reads wait.
//! - **Half-close.** A FIN on a data stream is a TCP half-close only when the bytes received
//!   equal the `End` final offset for that direction ([`HalfClose`]); any other FIN, and a
//!   stream reset, is a lost connection and the stream waits for a re-attach.

use crate::wire::StreamKind;

/// What the scoreboard reads off a session end (design section 6).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stats {
    /// Streams reset because a peer's offsets disagreed with what was sent.
    pub offset_resets: u64,
    /// Streams that ended with a `Reset` for any reason (a `ws` overflow, an offset
    /// violation, a refusal, a peer close).
    pub streams_reset: u64,
    /// High-water mark of the sum of this side's rings, in bytes.
    pub ring_hi_bytes: u64,
}

impl Stats {
    pub(crate) fn observe_ring(&mut self, used: usize) {
        self.ring_hi_bytes = self.ring_hi_bytes.max(used as u64);
    }

    /// A logical stream ended with a `Reset`.
    pub(crate) fn count_reset(&mut self, reason: crate::wire::ResetReason) {
        self.streams_reset += 1;
        if reason == crate::wire::ResetReason::Offset {
            self.offset_resets += 1;
        }
    }
}

/// `true` when a `ws` stream whose ring is full must be reset: only while the session is
/// detached. A full `req` ring never resets, and an attached full `ws` ring backpressures.
pub fn overflows(kind: StreamKind, attached: bool, ring_full: bool) -> bool {
    kind == StreamKind::Ws && !attached && ring_full
}

/// The bytes a session side may still read into its rings (design 3.4: 16 MiB per side).
#[derive(Debug, Clone, Copy)]
pub struct SessionBudget {
    left: usize,
}

impl SessionBudget {
    /// `cap` is the session budget, `used` the sum of the rings in use now.
    pub fn new(cap: usize, used: usize) -> Self {
        SessionBudget {
            left: cap.saturating_sub(used),
        }
    }

    pub fn left(&self) -> usize {
        self.left
    }

    /// Records `n` bytes read into a ring.
    pub fn spend(&mut self, n: usize) {
        self.left = self.left.saturating_sub(n);
    }
}

/// What a FIN on the data stream means, given what the control stream said.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinVerdict {
    /// Nothing to decide yet: no FIN, or the `End` offset or the delivery is pending.
    Wait,
    /// The FIN is at the announced final offset and every byte is delivered: shut the
    /// local socket's write side.
    HalfClose,
    /// The FIN is at some other offset: the connection was lost, not the stream finished.
    Lost,
}

/// Half-close bookkeeping of one logical stream, both directions.
#[derive(Debug, Default)]
pub struct HalfClose {
    /// Our sending direction: the local socket reached EOF with this many bytes written
    /// to the ring in total. Survives a re-attach.
    tx_end: Option<u64>,
    /// The `End` frame for `tx_end` still has to be sent.
    announce: bool,
    /// The FIN went out on the current data stream.
    fin_sent: bool,
    /// The peer's final offset for its direction, from its `End` frame.
    rx_end: Option<u64>,
    /// The peer's FIN arrived on the current data stream after this many bytes in total.
    fin_pos: Option<u64>,
    /// The local socket's write side is shut: never undone.
    rx_closed: bool,
}

impl HalfClose {
    /// The local socket hit EOF after `written` bytes went into the ring. Once.
    pub fn local_eof(&mut self, written: u64) {
        if self.tx_end.is_none() {
            self.tx_end = Some(written);
            self.announce = true;
        }
    }

    pub fn tx_end(&self) -> Option<u64> {
        self.tx_end
    }

    /// The final offset to put in an `End` frame, once.
    pub fn take_announce(&mut self) -> Option<u64> {
        if std::mem::take(&mut self.announce) {
            self.tx_end
        } else {
            None
        }
    }

    /// `true` when the data stream should be finished now: every byte up to the final
    /// offset was written onto it.
    pub fn fin_due(&self, tx_sent: u64) -> bool {
        !self.fin_sent && self.tx_end.is_some_and(|end| tx_sent >= end)
    }

    pub fn fin_sent(&mut self) {
        self.fin_sent = true;
    }

    /// The peer's `End` frame.
    pub fn on_end(&mut self, final_offset: u64) {
        self.rx_end = Some(final_offset);
    }

    /// The peer's FIN was read after `pos` bytes in total (delivered plus buffered).
    pub fn on_fin(&mut self, pos: u64) {
        self.fin_pos.get_or_insert(pos);
    }

    pub fn rx_closed(&self) -> bool {
        self.rx_closed
    }

    /// Decides what the peer's FIN means. `delivered` is the count handed to the local
    /// socket so far.
    pub fn verdict(&mut self, delivered: u64) -> FinVerdict {
        let Some(pos) = self.fin_pos else {
            return FinVerdict::Wait;
        };
        let Some(end) = self.rx_end else {
            // The `End` frame may still be in flight on the control stream.
            return FinVerdict::Wait;
        };
        if end != pos {
            return FinVerdict::Lost;
        }
        if delivered < end {
            return FinVerdict::Wait;
        }
        if self.rx_closed {
            return FinVerdict::Wait;
        }
        self.rx_closed = true;
        FinVerdict::HalfClose
    }

    /// The data stream this state belonged to is gone: the FIN has to go out again on the
    /// next one, and the peer's old FIN means nothing.
    pub fn unbind(&mut self) {
        self.fin_sent = false;
        self.fin_pos = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overflow_only_for_a_detached_ws_with_a_full_ring() {
        assert!(overflows(StreamKind::Ws, false, true));
        assert!(!overflows(StreamKind::Ws, true, true));
        assert!(!overflows(StreamKind::Ws, false, false));
        assert!(!overflows(StreamKind::Req, false, true));
    }

    #[test]
    fn budget_never_goes_below_zero() {
        let mut b = SessionBudget::new(100, 90);
        assert_eq!(b.left(), 10);
        b.spend(30);
        assert_eq!(b.left(), 0);
        assert_eq!(SessionBudget::new(100, 200).left(), 0);
    }

    #[test]
    fn half_close_needs_fin_end_and_delivery() {
        let mut h = HalfClose::default();
        assert_eq!(h.verdict(0), FinVerdict::Wait);
        h.on_fin(10);
        assert_eq!(h.verdict(10), FinVerdict::Wait, "End not seen yet");
        h.on_end(10);
        assert_eq!(h.verdict(9), FinVerdict::Wait, "bytes still to deliver");
        assert_eq!(h.verdict(10), FinVerdict::HalfClose);
        assert_eq!(h.verdict(10), FinVerdict::Wait, "once");
    }

    #[test]
    fn a_fin_at_another_offset_is_lost() {
        let mut h = HalfClose::default();
        h.on_end(20);
        h.on_fin(10);
        assert_eq!(h.verdict(10), FinVerdict::Lost);
        h.unbind();
        assert_eq!(h.verdict(10), FinVerdict::Wait);
    }

    #[test]
    fn announce_and_fin_go_out_once_per_attachment() {
        let mut h = HalfClose::default();
        h.local_eof(7);
        h.local_eof(9);
        assert_eq!(h.take_announce(), Some(7));
        assert_eq!(h.take_announce(), None);
        assert!(!h.fin_due(6));
        assert!(h.fin_due(7));
        h.fin_sent();
        assert!(!h.fin_due(7));
        h.unbind();
        assert!(h.fin_due(7), "the next data stream needs its own FIN");
    }
}
