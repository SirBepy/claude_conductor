//! Seeded fault injection over the in-memory carrier, for the soak in `tests/chaos.rs`
//! and for callers that want the same faults against their own wiring.
//!
//! Nothing here is used by the engine. Every random choice comes from [`Rng`], so a failing
//! run is replayed from its seed alone.

use crate::carrier::mem::{Dir, Handle};

/// Deterministic xorshift64* generator.
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        // A zero state would stay zero.
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    pub fn next_u64(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// A value in `0..n`; `n` must be above zero.
    pub fn below(&mut self, n: u64) -> u64 {
        (self.next_u64() >> 11) % n
    }

    /// `true` with probability `percent` out of 100.
    pub fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    /// `n` pseudo-random bytes.
    pub fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| (self.next_u64() >> 40) as u8).collect()
    }
}

/// A fault on one live connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// The connection dies; whatever was in flight is lost.
    Tear,
    /// One direction silently drops writes while the connection stays up. On a real
    /// carrier a deaf path ends in a dead connection, so a deaf fault is only ever lifted
    /// by tearing or superseding the connection, never healed in place.
    Deaf(Dir),
    /// Every data write takes at most this many bytes.
    SlowWrites(usize),
    /// New data streams are refused at open.
    RefuseOpens,
    /// The peer allows this many live data streams; later ones are reset at once.
    StreamLimit(usize),
}

impl Fault {
    /// A random fault, weighted towards the ones that cost the engine the most.
    pub fn random(rng: &mut Rng) -> Fault {
        match rng.below(10) {
            0 | 1 => Fault::Tear,
            2 | 3 => Fault::Deaf(Dir::PhoneToPc),
            4 | 5 => Fault::Deaf(Dir::PcToPhone),
            6 | 7 => Fault::SlowWrites(16 + rng.below(900) as usize),
            8 => Fault::RefuseOpens,
            _ => Fault::StreamLimit(1 + rng.below(3) as usize),
        }
    }

    pub fn apply(self, h: &Handle) {
        match self {
            Fault::Tear => h.tear(),
            Fault::Deaf(dir) => h.set_deaf(dir, true),
            Fault::SlowWrites(n) => h.limit_writes(Some(n)),
            Fault::RefuseOpens => h.refuse_opens(true),
            Fault::StreamLimit(n) => h.set_stream_limit(Some(n)),
        }
    }

    /// `true` for faults that only a new connection clears.
    pub fn needs_new_connection(self) -> bool {
        matches!(self, Fault::Tear | Fault::Deaf(_))
    }
}

/// Lifts every fault that can be lifted in place (not deafness, see [`Fault::Deaf`]).
pub fn heal_soft_faults(h: &Handle) {
    h.limit_writes(None);
    h.refuse_opens(false);
    h.set_stream_limit(None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_seed_gives_the_same_faults() {
        let run = |seed| {
            let mut r = Rng::new(seed);
            (0..50).map(|_| Fault::random(&mut r)).collect::<Vec<_>>()
        };
        assert_eq!(run(7), run(7));
        assert_ne!(run(7), run(8));
    }

    #[test]
    fn below_stays_in_range() {
        let mut r = Rng::new(1);
        assert!((0..1000).all(|_| r.below(7) < 7));
    }
}
