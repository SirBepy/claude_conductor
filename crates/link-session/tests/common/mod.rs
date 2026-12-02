//! Shared rig for the flow and chaos tests: a real [`Client`] and [`Server`] over the
//! in-memory carrier, plus a hand-driven phone end for frames the client never sends.

#![allow(dead_code)]

use link_session::carrier::mem::{pair, End, Handle, MemSocket, MemUpstream, SeededEntropy};
use link_session::carrier::Carrier;
use link_session::client::{Client, ClientConfig};
use link_session::server::{ConnId, Server, ServerConfig};
use link_session::wire::{
    encode_frame, AttachHeader, Control, FrameReader, StreamKind, Token, PROTOCOL_VERSION,
};

pub type TClient = Client<End, MemSocket>;
pub type TServer = Server<End, MemUpstream, SeededEntropy>;

/// A deterministic byte pattern: a replay or ordering bug shows as a mismatch, not as a
/// run of equal bytes that happens to line up.
pub fn bytes(seed: u64, n: usize) -> Vec<u8> {
    let mut x = seed | 1;
    (0..n)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

pub struct Rig {
    pub client: TClient,
    pub server: TServer,
    pub up: MemUpstream,
    pub now: u64,
}

impl Rig {
    pub fn new() -> Self {
        Self::with(ClientConfig::new("pixel"), ServerConfig::default())
    }

    pub fn with(client: ClientConfig, server: ServerConfig) -> Self {
        let up = MemUpstream::new();
        Rig {
            client: Client::new(client),
            server: Server::new(server, up.clone(), SeededEntropy(0x5eed)),
            up,
            now: 1_000,
        }
    }

    /// The phone dials: a new carrier pair, `Hello` queued, the PC end accepted.
    pub fn dial(&mut self) -> (Handle, ConnId) {
        let (phone, pc, handle) = pair();
        self.client.attach_carrier(phone, self.now);
        let id = self.server.add_connection(pc, self.now);
        (handle, id)
    }

    pub fn connect(&mut self) -> Handle {
        let h = self.dial().0;
        self.settle();
        h
    }

    pub fn settle(&mut self) {
        for _ in 0..2000 {
            let a = self.client.poll(self.now);
            let b = self.server.poll(self.now);
            if !a && !b {
                return;
            }
        }
        panic!("the engines never went quiet");
    }

    pub fn advance(&mut self, ms: u64) {
        self.now += ms;
        self.settle();
    }

    pub fn open(&mut self) -> (u32, MemSocket) {
        self.open_kind(StreamKind::Req)
    }

    pub fn open_kind(&mut self, kind: StreamKind) -> (u32, MemSocket) {
        let sock = MemSocket::new();
        let sid = self
            .client
            .open_stream(kind, sock.clone(), self.now)
            .unwrap();
        (sid, sock)
    }

    pub fn pc_sock(&self, sid: u32) -> MemSocket {
        self.up
            .socket(sid)
            .expect("the PC opened a socket for this stream")
    }

    pub fn session(&self) -> String {
        self.client.session_id().expect("a session").to_string()
    }

    pub fn token(&self) -> Token {
        self.client.token().expect("a token").clone()
    }
}

/// A hand-driven phone end.
pub struct Raw {
    pub end: End,
    pub handle: Handle,
    pub reader: FrameReader,
    pub conn: ConnId,
}

impl Raw {
    pub fn new(rig: &mut Rig) -> Raw {
        let (phone, pc, handle) = pair();
        let conn = rig.server.add_connection(pc, rig.now);
        Raw {
            end: phone,
            handle,
            reader: FrameReader::new(),
            conn,
        }
    }

    /// A raw end that already holds a session: `Hello`, one server poll, `Welcome` read.
    pub fn fresh_session(rig: &mut Rig) -> (Raw, String, Token) {
        let mut raw = Raw::new(rig);
        raw.hello(None, None, &[]);
        rig.server.poll(rig.now);
        let (session, token) = raw.welcome();
        (raw, session, token)
    }

    pub fn send(&mut self, frame: &Control) {
        self.end.ctl_write(&encode_frame(frame).unwrap());
    }

    pub fn hello(&mut self, session: Option<&str>, token: Option<&Token>, live: &[u32]) {
        self.send(&Control::Hello {
            v: PROTOCOL_VERSION,
            device: "raw".into(),
            session: session.map(String::from),
            token: token.cloned(),
            ctl_seen: 0,
            live: live.to_vec(),
        });
    }

    pub fn frames(&mut self) -> Vec<Control> {
        let mut raw = Vec::new();
        self.end.ctl_read(&mut raw);
        self.reader.push(&raw);
        let mut out = Vec::new();
        while let Some(f) = self.reader.next_frame().unwrap() {
            out.push(f);
        }
        out
    }

    pub fn welcome(&mut self) -> (String, Token) {
        self.frames()
            .into_iter()
            .find_map(|f| match f {
                Control::Welcome { session, token, .. } => Some((session, token)),
                _ => None,
            })
            .expect("a Welcome")
    }

    pub fn attach(&mut self, sid: u32, new: bool, rx_down: u64, tail: &[u8]) -> u64 {
        self.attach_kind(sid, StreamKind::Req, new, rx_down, tail)
    }

    pub fn attach_kind(
        &mut self,
        sid: u32,
        kind: StreamKind,
        new: bool,
        rx_down: u64,
        tail: &[u8],
    ) -> u64 {
        let id = self.end.open_data().expect("data stream");
        let header = AttachHeader {
            sid,
            new,
            kind,
            rx_down,
        };
        let mut bytes = header.encode().to_vec();
        bytes.extend_from_slice(tail);
        self.end.data_write(id, &bytes);
        id
    }
}
