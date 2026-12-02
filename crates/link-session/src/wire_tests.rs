use crate::wire::*;

fn hello() -> Control {
    Control::Hello {
        v: PROTOCOL_VERSION,
        device: "pixel".into(),
        session: Some("s-1".into()),
        token: Some(Token([7u8; TOKEN_LEN])),
        ctl_seen: 12,
        live: vec![3, 5, 9],
    }
}

#[test]
fn hello_roundtrip() {
    let bytes = encode_frame(&hello()).unwrap();
    // The prefix is the body length, big-endian.
    let len = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
    assert_eq!(len, bytes.len() - 4);

    // Feed one byte at a time: QUIC may split a frame anywhere.
    let mut reader = FrameReader::new();
    let mut got = None;
    for b in &bytes {
        assert!(got.is_none(), "frame completed early");
        reader.push(std::slice::from_ref(b));
        got = reader.next_frame().unwrap();
    }
    assert_eq!(got, Some(hello()));
    assert_eq!(reader.next_frame().unwrap(), None);

    // A first Hello has null session and token, and they stay null, not absent.
    let fresh = Control::Hello {
        v: 1,
        device: "d".into(),
        session: None,
        token: None,
        ctl_seen: 0,
        live: vec![],
    };
    let json = String::from_utf8(encode_frame(&fresh).unwrap()[4..].to_vec()).unwrap();
    assert!(json.contains("\"session\":null"), "{json}");
    assert!(json.contains("\"token\":null"), "{json}");
}

#[test]
fn hello_token_is_base64_and_never_debug_printed() {
    let bytes = encode_frame(&hello()).unwrap();
    let json = String::from_utf8(bytes[4..].to_vec()).unwrap();
    assert!(json.contains("\"token\":\"BwcHBwcH"), "{json}");
    assert!(!format!("{:?}", hello()).contains("BwcH"));
    assert!(format!("{:?}", hello()).contains("redacted"));
}

#[test]
fn two_frames_in_one_push_come_out_in_order() {
    let ping = Control::Ping { c: 1, t: 99 };
    let mut bytes = encode_frame(&ping).unwrap();
    bytes.extend(encode_frame(&Control::Pong { c: 2, t: 99 }).unwrap());
    let mut reader = FrameReader::new();
    reader.push(&bytes);
    assert_eq!(reader.next_frame().unwrap(), Some(ping));
    assert_eq!(
        reader.next_frame().unwrap(),
        Some(Control::Pong { c: 2, t: 99 })
    );
    assert_eq!(reader.next_frame().unwrap(), None);
}

#[test]
fn every_control_variant_roundtrips() {
    let frames = vec![
        Control::Welcome {
            session: "s".into(),
            token: Token([1; TOKEN_LEN]),
            resumed: true,
            grace_s: 120,
            ring: RingSizes {
                stream: 1 << 20,
                session: 16 << 20,
            },
            ctl_seen: 4,
        },
        Control::Refused {
            reason: RefuseReason::Expired,
        },
        Control::Ack {
            c: 3,
            sid: 8,
            up: 65_536,
            down: 10,
        },
        Control::End {
            c: 4,
            sid: 8,
            up_final: Some(100),
            down_final: None,
        },
        Control::End {
            c: 5,
            sid: 8,
            up_final: None,
            down_final: Some(7),
        },
        Control::Reset {
            c: 6,
            sid: 8,
            reason: ResetReason::Offset,
        },
    ];
    for f in frames {
        let mut r = FrameReader::new();
        r.push(&encode_frame(&f).unwrap());
        assert_eq!(r.next_frame().unwrap(), Some(f));
    }
}

#[test]
fn end_names_one_direction_only() {
    let up = Control::End {
        c: 1,
        sid: 2,
        up_final: Some(5),
        down_final: None,
    };
    let json = String::from_utf8(encode_frame(&up).unwrap()[4..].to_vec()).unwrap();
    assert!(json.contains("up_final") && !json.contains("down_final"), "{json}");
}

#[test]
fn oversized_length_is_refused_before_buffering_the_body() {
    let mut reader = FrameReader::new();
    reader.push(&((MAX_FRAME_LEN as u32 + 1).to_be_bytes()));
    assert_eq!(
        reader.next_frame(),
        Err(WireError::FrameTooLarge(MAX_FRAME_LEN + 1))
    );
}

#[test]
fn garbage_body_is_a_decode_error() {
    let mut reader = FrameReader::new();
    reader.push(&[0, 0, 0, 2, b'{', b'}']);
    assert!(matches!(reader.next_frame(), Err(WireError::BadJson(_))));
}

#[test]
fn short_token_is_rejected() {
    let json = br#"{"type":"hello","v":1,"device":"d","session":null,"token":"AAAA","ctl_seen":0,"live":[]}"#;
    let mut bytes = (json.len() as u32).to_be_bytes().to_vec();
    bytes.extend_from_slice(json);
    let mut reader = FrameReader::new();
    reader.push(&bytes);
    assert!(matches!(reader.next_frame(), Err(WireError::BadJson(_))));
}

#[test]
fn attach_header_is_26_bytes() {
    let h = AttachHeader {
        sid: 0x0102_0304,
        new: false,
        kind: StreamKind::Ws,
        rx_down: 0x0a0b_0c0d_0e0f_1011,
    };
    let bytes = h.encode();
    assert_eq!(bytes.len(), 26);
    assert_eq!(ATTACH_HEADER_LEN, 26);
    assert_eq!(AttachHeader::decode(&bytes).unwrap(), h);

    let fresh = AttachHeader {
        sid: 1,
        new: true,
        kind: StreamKind::Req,
        rx_down: 0,
    };
    assert_eq!(AttachHeader::decode(&fresh.encode()).unwrap(), fresh);
}

#[test]
fn attach_header_rejects_malformed_input() {
    let good = AttachHeader {
        sid: 1,
        new: false,
        kind: StreamKind::Req,
        rx_down: 4,
    }
    .encode();

    assert_eq!(
        AttachHeader::decode(&good[..25]),
        Err(WireError::Short { need: 26, have: 25 })
    );

    let mut bad = good;
    bad[0] ^= 0xff;
    assert_eq!(AttachHeader::decode(&bad), Err(WireError::BadMagic));

    let mut bad = good;
    bad[12] = 0b10;
    assert_eq!(AttachHeader::decode(&bad), Err(WireError::ReservedBits));

    let mut bad = good;
    bad[25] = 1;
    assert_eq!(AttachHeader::decode(&bad), Err(WireError::ReservedBits));

    let mut bad = good;
    bad[13] = 9;
    assert_eq!(AttachHeader::decode(&bad), Err(WireError::BadKind(9)));

    // A new stream cannot have received bytes.
    let mut bad = good;
    bad[12] = 1;
    assert_eq!(AttachHeader::decode(&bad), Err(WireError::ReservedBits));
}

#[test]
fn attach_ok_roundtrip() {
    let ok = AttachOk { up_recv: u64::MAX - 3 };
    let bytes = ok.encode();
    assert_eq!(bytes.len(), 9);
    assert_eq!(AttachOk::decode(&bytes).unwrap(), ok);
    assert_eq!(
        AttachOk::decode(&bytes[..8]),
        Err(WireError::Short { need: 9, have: 8 })
    );
    let mut bad = bytes;
    bad[0] = 0;
    assert_eq!(AttachOk::decode(&bad), Err(WireError::BadTag(0)));
}
