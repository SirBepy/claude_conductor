use crate::ring::*;

#[test]
fn ring_acks_free_space() {
    let mut r = Ring::new(8);
    assert_eq!(r.write(b"abcdef"), 6);
    assert_eq!((r.free(), r.len(), r.acked(), r.written()), (2, 6, 0, 6));

    r.ack(4).unwrap();
    assert_eq!((r.free(), r.len(), r.acked(), r.written()), (6, 2, 4, 6));

    // A repeated or stale ack changes nothing (control frames are re-sent on resume).
    r.ack(4).unwrap();
    r.ack(1).unwrap();
    assert_eq!((r.free(), r.acked()), (6, 4));

    // Freed space is writable again and offsets keep counting up.
    assert_eq!(r.write(b"ghijkl"), 6);
    assert_eq!(r.written(), 12);
    assert!(r.is_full());
}

#[test]
fn ring_replay_from_offset() {
    let mut r = Ring::new(8);
    r.write(b"abcdef");
    r.ack(2).unwrap();
    // Wrap the underlying storage: 6 written, 2 acked, 4 held, then 4 more.
    r.write(b"ghij");
    assert_eq!(r.written(), 10);

    assert_eq!(r.replay_from(2).unwrap(), b"cdefghij");
    assert_eq!(r.replay_from(5).unwrap(), b"fghij");
    assert_eq!(r.replay_from(10).unwrap(), b"");

    let mut buf = [0u8; 3];
    assert_eq!(r.read_from(4, &mut buf).unwrap(), 3);
    assert_eq!(&buf, b"efg");

    // Below the ack the bytes are gone; past written they never existed.
    assert!(matches!(
        r.replay_from(1),
        Err(RingError::OffsetOutOfRange { offset: 1, acked: 2, written: 10 })
    ));
    assert!(matches!(
        r.replay_from(11),
        Err(RingError::OffsetOutOfRange { .. })
    ));
}

#[test]
fn ring_replay_survives_storage_wraparound() {
    let mut r = Ring::new(4);
    let mut expect = Vec::new();
    for round in 0u8..50 {
        let chunk = [round, round.wrapping_add(1), round.wrapping_add(2)];
        let took = r.write(&chunk);
        expect.extend_from_slice(&chunk[..took]);
        r.ack(r.written().saturating_sub(2)).unwrap();
        let from = r.acked();
        assert_eq!(r.replay_from(from).unwrap(), expect[from as usize..]);
    }
}

#[test]
fn ring_refuses_ack_past_written() {
    let mut r = Ring::new(8);
    r.write(b"abc");
    assert_eq!(
        r.ack(4),
        Err(RingError::AckPastWritten { ack: 4, written: 3 })
    );
    // The refused ack left the ring untouched.
    assert_eq!((r.acked(), r.len()), (0, 3));
    r.ack(3).unwrap();
    assert!(r.is_empty());
}

#[test]
fn ring_full_blocks_writer() {
    let mut r = Ring::new(4);
    assert_eq!(r.write(b"abcdefgh"), 4);
    assert!(r.is_full());
    // A full ring takes nothing: the caller stops reading its source.
    assert_eq!(r.write(b"x"), 0);
    assert_eq!(r.written(), 4);

    r.ack(1).unwrap();
    assert_eq!(r.write(b"xyz"), 1);
    assert_eq!(r.replay_from(1).unwrap(), b"bcdx");
}
