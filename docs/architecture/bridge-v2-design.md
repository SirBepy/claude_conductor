# Bridge v2: a phone link that stays connected (design, 2026-12-02)

Read before editing the `/1` session: `crates/link-session/`, `crates/link-session-iroh/`, `daemon/link_session/` or `android/src-tauri/src/iroh_tunnel/session.rs`.

Target: todo pc-1867. Joe, 2026-12-02: "Lets do the long-term best fix for mobile. I keep getting the reconnecting issues and it's very annoying. I'll connect a phone to my pc soon." Plans A and B of the 2026-12-01 audit (todo pc-1758) shipped in 0.2.165 and 0.2.166 and are described in `docs/architecture/phone-link.md`; this doc is plan C: the phone holds one **resumable session** to the PC that survives a path change, a deaf direct path, a backgrounded WebView and a redial, so the "Reconnecting / Waiting for your PC" strip does not show in normal use. The CLAUDE.md "Phone link" hard rules hold for every round (section 8).

Read first: `docs/architecture/phone-link.md` (module map, plan A and B), then this file.

## 1. The settled answer

**One QUIC connection per phone link, plus a session layer in Rust on both ends, below HTTP and WebSocket.** Not a second channel.

What the session layer is: a thin framing of the byte streams the tunnel already carries (one QUIC bi-stream per WebView loopback socket today, spliced to `127.0.0.1:27183` on the PC). Every logical stream gets an id and a byte offset in each direction. Both ends keep the bytes the other end has not acknowledged in a ring. When the QUIC connection dies (redial, relay-only rebind, network change) the phone dials again, presents a resume token, and each logical stream re-attaches on a fresh QUIC bi-stream from the offsets both ends know. The page, the WebView sockets and the daemon's TCP sockets to 27183 never see the gap, except as latency.

Why this and not the alternatives:

- **A second channel (a WebSocket or HTTP long-poll beside QUIC, or a second QUIC connection kept warm)** ruled out. It doubles the auth surface and the keep-alive budget, and it does not fix the actual failure: the loss is the connection that carries open requests, and a second channel would still need the same resume bookkeeping to carry them over. iroh already gives a relay fallback; the missing piece is state that outlives a connection.
- **iroh/noq 0-RTT or session resume** ruled out, verified in vendored source (section 2): iroh exposes no resume, 0-RTT data is replayable, and the TLS ticket cache is per endpoint and is lost on every rebind, which the relay-only redial needs.
- **Dropping one path of the connection instead of the whole connection** impossible: no public per-path close or status exists (section 2). A deaf direct path is escaped by a relay-only rebind, which is a new endpoint id and a new connection. That is exactly why the state has to live above the connection.
- **A custom `PathSelector`** deferred, not used: it is behind the `unstable-custom-transports` feature and re-runs only on connection events, not on stats (section 2). Todo pc-1870.
- **Keeping per-request HTTP replay as the only safety net** (what plan B did) is the status quo: it fixes GETs and `X-Link-Replay` requests, but a request that was half sent, a WebSocket and a long response still die with the connection. It stays as the fallback for a refused resume, nothing more.

## 2. Verified facts (iroh 1.0.3, noq 1.1.1, read in the vendored source, 2026-12-02)

Paths are under `C:\Users\tecno\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f\`.

| Fact | Receipt |
| --- | --- |
| iroh's `Connection` has no public per-path close and no `set_status`. Only iroh's remote-state actor calls `noq::Path::close` and `set_status`, internally. No noq escape hatch is exposed. | `iroh-1.0.3/src/socket/remote_map/remote_state.rs:714`, `:1011` |
| `Builder::path_selector` exists but is gated behind the `unstable-custom-transports` feature. | `iroh-1.0.3/src/endpoint.rs:840`, `iroh-1.0.3/Cargo.toml:97` |
| The selector is re-run only on AddConnection, path Established and path Abandoned events, not on a timer or on a stats change. | `remote_state.rs:448`, `:596`, `:627` |
| `network_change` only pings and holepunches. `clear_ip_transports` (the relay-only switch) is a bind-time call. A relay-only reconnect therefore needs a new endpoint, which is a new phone endpoint id and a new QUIC connection each time. | `endpoint.rs` (`network_change`, `Builder::clear_ip_transports`) |
| Heartbeat 5 s and path idle 15 s are iroh defaults (the daemon sets its own `KEEP_ALIVE` 5 s and `QUIC_IDLE_TIMEOUT` 30 s, `src-tauri/src/daemon/iroh_tunnel.rs:280`, `:287`). The 15 s figure was not re-read this pass and is not relied on. | `iroh-1.0.3` defaults |
| 0-RTT exists (`into_0rtt`), but the TLS ticket cache lives in the endpoint (`tls.rs:50-89`) and is lost when the endpoint is rebound, and 0-RTT data is replayable. No session resume exists in iroh or noq. | `iroh-1.0.3/src/tls.rs:50-89` |
| Each side picks its own sending path independently, and iroh ignores RemoteStatus events from the peer. That is why one direction of a direct path can go deaf while the other works (the 2026-12-01 journal). | `remote_state.rs` |
| `PathStats` carries `mtu` and `black_holes_detected`. | noq 1.1.1 `PathStats` |
| The daemon authenticates nothing at the QUIC layer: any dialer that knows the endpoint id is accepted, up to `Limits` (32 connections, 64 streams per connection, 30 min idle with no streams). A stream over the cap is reset (`STREAM_REFUSED`). The HTTP bearer token authenticates each request. | `src-tauri/src/daemon/iroh_tunnel.rs:321-369`, `:427-433` |
| A QUIC connection has exactly one ALPN. | QUIC |

**UNVERIFIED, each pinned by a test or a measurement in a named round:** (a) pinned in round 6 (`dial_falls_back_to_zero_when_daemon_refuses_alpn`): a `conductor/remote/1` dial to a daemon that offers only `/0` fails with `ConnectionError::ConnectionClosed` carrying TLS alert 120 (`no_application_protocol`), and the fallback keys off that shape (a new daemon with the Setting off is a different, known case: it accepts `/1` and closes with an application error, section 3); (b) that an MTU black hole is the cause of the deaf direct path (round 1's `mtu_min` and `black_holes` fields measure it; nothing here depends on the answer); (c) whether `daemon/remote_ws_pump.rs` tolerates a blocked TCP write during a long detach (round 5 reads it; the design already resets a WebSocket stream on a full ring, so it does not depend on the answer); (d) the real distribution of detached durations (round 1 measures it; round 12 tunes with it); (e) whether anything on the PC treats "phone connected" as presence from the tunnel connection (round 5 greps `remote_pairing.rs`, `remote_push.rs` and the device registry and ties any such state to an attached session); (f) the journal port being "tunnel port + 1" is CLAUDE.md's statement, not re-read here.

## 3. Wire protocol

New ALPN `conductor/remote/1`. The daemon binds both ALPNs at startup (the ALPN list is fixed at bind, `daemon/iroh_tunnel.rs:296-304`, so the kill switch cannot remove one at runtime). The kill switch is `Settings.phone_link_session` (struct at `src-tauri/src/types/notifications.rs:61`, `#[serde(default)]`), read at accept time through the daemon's settings cache (`daemon/settings_cache.rs`): with it off, a `/1` connection is accepted and closed at once with application error code `session_disabled`, and the phone treats that exactly like an ALPN refusal and uses `/0`. The phone remembers "no `/1`" per PC endpoint id for **10 minutes**, not per process, so turning the Setting on is noticed without an app restart and the failed handshake costs one round trip, not one per request. A daemon too old to know `/1` fails the dial for ALPN; same fallback.

The session code lives in a shared crate `crates/link-session/` (path dependency of both `src-tauri` and `android/src-tauri`; no tauri or iroh types inside it, so its engine is tested over in-memory duplex pipes with injected faults). `android/` is its own workspace with its own lockfile, so round 2 proves a real `cargo tauri android build` resolves and packages it.

### 3.1 Connection layout

- The phone opens **one control bi-stream** first. Frames on it are `u32` big-endian length, then JSON (control traffic is small and rare; readability beats bytes here).
- Each **logical stream** (one WebView loopback socket, or one native call such as a voice upload) uses its own **data bi-stream** of the current QUIC connection. QUIC gives per-stream flow control, so a slow download cannot starve the control stream or another request.
- A logical stream's id (`sid`, `u32`) is chosen by the phone, increasing, never reused inside a session. QUIC stream ids mean nothing across connections.
- **Stream budget.** The daemon's per-connection cap is 64 QUIC streams and the control stream and the overlap of an old and a new connection both count against the PC's connection cap, not against one connection's streams. A session therefore allows **at most 56 logical streams**, leaving headroom for the control stream and a re-attach burst. A `STREAM_REFUSED` reset on a data stream is **retry-attach after 200 ms**, never a stream failure. The control stream is always open, so the daemon's "idle with no streams for 30 min" rule never fires for a session connection; the session's own grace and a 2 min no-Ping timeout replace it.
- **A data stream is valid only on a connection whose Hello succeeded.** It binds to that connection's session. An Attach that arrives before the Hello is processed is held up to 3 s, then reset; an Attach for a `sid` the session does not know is answered with a Reset (see tombstones in 3.5).

### 3.2 Control frames

```
Hello    {v:1, device, session: null | id, token: null | b64, ctl_seen: u64, live: [sid]}
Welcome  {session, token, resumed: bool, grace_s, ring: {stream, session}, ctl_seen: u64}
Refused  {reason: "unknown" | "expired" | "token" | "limit" | "v"}
Ack      {sid, up, down}          // up: bytes the PC has handed to its TCP socket
                                  // down: bytes the phone has handed to its loopback socket
End      {sid, up_final | down_final}   // final byte offset of that direction
Reset    {sid, reason}            // reason: "overflow" | "peer_closed" | "refused" | "app" | "offset"
Ping / Pong {t}
```

`Welcome` carries **no stream offsets**: the only source of offsets is the per-stream `AttachOk` (3.3). `live` in `Hello` lists the logical streams the phone still has (a resume only): the daemon closes every session stream not in `live`, which is how a socket the WebView closed during a detach (when no `End` or `Reset` could be delivered) does not linger on the PC. Every control frame after Hello carries `c` (a per-direction control sequence). A frame the other side has not seen (`ctl_seen`) is re-sent after a resume; a control frame is idempotent by `c`. `Welcome` is the daemon's only reply to `Hello`; a `Refused` is followed by the daemon closing the connection. Session `Ping` rides the control stream every 10 s and **never replaces the QUIC keep-alive (5 s)**; it exists for the RTT figure and the 2 min dead-peer check.

### 3.3 Data streams

The first bytes of a data bi-stream, sent by the phone, are an **Attach header** (not JSON, fixed 26 bytes: magic, `sid`, `flags`, `kind`, `rx_down`):

- `flags.new = 1`: a new logical stream. The daemon opens a TCP connection to `127.0.0.1:27183` and splices. `rx_down = 0`. `kind` is `req` (an HTTP request/response socket) or `ws` (a WebSocket, which the page also reopens by itself).
- `flags.new = 0`: a **re-attach** after a resume. `rx_down` is how many bytes the phone has already handed to its loopback socket. The daemon replies with a 9-byte **`AttachOk {up_recv}`**, the only place `up_recv` is stated (what the PC actually wrote into TCP, always at least the phone's last `Ack`), then replays its down ring from `rx_down`, then continues live. The phone replays its up ring from `up_recv` only **after** `AttachOk` arrives, then continues live.

**Round trips.** A resume costs one round trip for `Hello`/`Welcome`. The phone may open the data streams and send their Attach headers before `Welcome` arrives (QUIC permits it, and the daemon holds them per 3.1), so the down replay starts as soon as the Hello is accepted; the up replay needs the `AttachOk`, one more half-round trip per stream, in parallel across streams. This design does not claim zero.

**The old connection may still be alive, deaf in one direction, when the new `Hello` arrives** (it is the motivating case). On a `Hello` with a valid token the daemon: (1) marks the session's current connection superseded, (2) cancels every data-stream task bound to it and waits for each task's last TCP write to finish (so no byte is written to TCP by an old task after this point), (3) closes the old connection, (4) only then accepts Attach headers on the new one. `up_recv` is read at attach time, after step 2, so no byte can be written twice.

**A stream the PC never saw (built in round 3).** The phone attaches a stream as `new` once. If its first connection dies before the PC processed that Attach (the deaf-uplink case: the request is in the up ring only), the phone re-attaches it with `new = 0`, and the PC, finding the `sid` neither live nor tombstoned, creates the stream from the header (`kind` is always filled; `rx_down` must be 0, otherwise `Reset {offset}`) and answers `AttachOk {up_recv: 0}`. Answering such an Attach with a `Reset` would kill exactly the request the session exists to save. A **fresh** session (`Hello.session` null) attaches no stream before its `Welcome`: a lost first `Welcome` would otherwise leave a half-run request on a session the phone never learns about, and the redial's new session would run it a second time. Only a resuming `Hello` may attach ahead of `Welcome`.

After the header a stream is raw bytes in both directions (the HTTP or WebSocket bytes, untouched). The session layer never parses HTTP.

### 3.4 Offsets, acks and rings (the "seq")

- Sequence number = **byte offset per logical stream per direction**, `u64`. No per-message framing means HTTP and WebSocket frames cross a redial in the middle without a message boundary problem.
- Each side keeps a ring of the bytes the peer has not acknowledged: phone keeps the up ring (loopback reads, not yet `Ack`ed `up`), the daemon keeps the down ring (27183 reads, not yet `Ack`ed `down`).
- `Ack` frames are sent when a stream's acked position moves by 64 KiB or 250 ms after any movement, and on every attach. Acks are about **delivery into the other side's local socket** (the daemon's `up` ack means "written to the TCP socket to 27183", the phone's `down` ack means "written to the WebView's loopback socket"), not about QUIC receipt, so a byte that reached QUIC but never reached the app is replayed.
- **Consistency check instead of a checksum.** On every `AttachOk` and `Ack`, each side checks the peer's claimed offsets against what it sent (a peer cannot have received more than was sent, nor less than it already acked). A violation is `Reset {offset}` on that stream and a counter in the scoreboard. On a plain `Ack` only "more than was sent" is a violation: an `Ack` lower than what an `AttachOk` already acknowledged is a stale frame (the control stream and a data stream are unordered) and is ignored, never a reset; the "less than already acked" check applies to `AttachOk` and to a re-attach header, where both numbers are read at one moment. QUIC already gives integrity inside a connection, and the chaos tests (round 4) cover the replay arithmetic; a per-window CRC was dropped because it needs sender-side running state the ring does not keep.
- **Flow control, one rule per case.** Each stream has a 1 MiB ring per direction and a session shares **16 MiB per side** (the sum of the rings in use). A full ring on a **`req` stream stops reading its source** (the phone stops reading the loopback socket, the daemon stops reading 27183): TCP backpressure, the same as a slow link today, and it **never resets**. A full ring on a **`ws` stream while detached** is `Reset {overflow}` (the page reopens a WebSocket by itself today, and a chat or global event stream is re-listed on reconnect); while attached it backpressures. When the session budget is reached, new reads on every stream wait: a parked WebView can slow the others, which is bounded by the 16 MiB budget and logged as `ring_hi_kb`; it is accepted, not hidden (risk 1).
- **Caps:** per daemon 16 sessions, 56 logical streams per session (the daemon's `Limits` stay the outer bound of 32 connections). A session with no streams gets a **10 s** grace, not 120 s. When the session cap is reached the **least recently attached detached session wins eviction** (empty ones first), so a new `Hello` is refused with `limit` only when every session is currently attached.
- **Grace:** the daemon keeps a detached session with streams for 120 s (`grace_s` in Welcome). During a detach it keeps reading 27183 into each down ring until it is full, then per the flow rule above. After grace, the session and all its TCP sockets are closed, and a later `Hello` gets `Refused {unknown}`.
- **Resume token:** 32 random bytes, daemon-generated, returned in every `Welcome` and rotated per resume. **Newest valid Hello wins**: a second `Hello` presenting the same old token while a first is in flight (plan B can dial more than once) supersedes the first; both get a `Welcome` with the then-current token and the older connection is closed. The previous token stays valid until the new one is first presented on a `Hello` or for 10 s, whichever is first, so a `Welcome` lost in flight cannot strand the phone. Tokens live in memory only on the daemon and the phone (a process restart of either is a new session, which is cheap by design).
- **Who can create or use a session.** The tunnel does not authenticate by endpoint id (section 2), so a `Hello` with `session: null` is open to any dialer, exactly as an HTTP connection is today. That is **no new surface beyond the existing 32-connection cap**: a session costs a few KiB and holds no TCP socket until a stream attaches, empty sessions expire in 10 s, and eviction is least-recently-attached first. The token is a capability for the session's buffered bytes. Those bytes **do** include authenticated responses (the down ring), so the token is a secret: it travels only inside the encrypted QUIC connection, is never logged, journaled or put on the scoreboard line, and a stolen token needs the endpoint id as well. The bearer token still authenticates every request on a session stream.

### 3.5 What happens to writes, streams, resets and duplicates

- **Writes.** A request's bytes are in the phone's up ring until acked, so a redial mid-request replays from the exact byte the PC has not written. The daemon sees one contiguous TCP byte stream, so a request is **exactly-once at the byte level** across any number of redials. Nothing is replayed at the HTTP level while the session is alive.
- **Streams.** A WebSocket (chat stream, global stream) is a logical stream like any other: its frames are bytes. It survives a redial under 120 s with no event lost and no duplicate. `delta=1` and `?hb=1` heartbeats stay as they are. A response in flight resumes mid-body.
- **Half-close.** A QUIC FIN on a data stream means a TCP half-close **only when the bytes received equal the `End` final offset for that direction** (the control stream carries `End`); a FIN at any other offset, or a stream reset, is a lost connection and the stream waits for a re-attach. This replaces the plain-`/0` rule that FIN is a half-close (`daemon/iroh_tunnel.rs:459-466`).
- **Reset and tombstones.** `Reset` and an `Attach` are unordered. The session keeps a **tombstone** `(sid, reason)` for every reset or fully ended stream until the session dies; an Attach for a tombstoned sid is answered with `Reset` with that reason. A reset stream leaves no offset state to disagree about.
- **Vanished client.** A socket the WebView closed during a detach is handled by `Hello.live` (3.2): the PC closes every session stream not listed, within the first round trip of the resume. A phone that never resumes loses its streams at grace end.
- **Resume refused** (`unknown`, `expired`, `token`, `v`): the phone starts a new session, resets every WebView socket (as today's `drop_dead` does), and the existing plan B machinery handles the rest: the native forward replays GETs and `X-Link-Replay` requests, and the page retries per `http-transport.ts`.
- **Dedupe stays.** `client_msg_id` on `POST /api/sessions/:id/send` with `remote_send_dedupe.rs` (30 min, 512 entries, memory only) stays unchanged: it covers the refused-resume path and a page that retries a send on its own. The session layer does not replace or touch it.
- **Plain `/0` fallback** behaves exactly as today.

### 3.6 Idle and keep-alive

The QUIC keep-alive (5 s) and idle timeout (30 s) stay as they are (CLAUDE.md: "the QUIC idle timeout stays 30s on purpose"). A session with no logical streams and an attached connection stays alive as long as the connection is; the PC drops it after 2 min with no Ping.

## 4. Ownership split

| Piece | Owner after Bridge v2 |
| --- | --- |
| QUIC connection, redial, relay-only rebind, watchdog (quiet and uplink), strike memory | Rust (`android/src-tauri/src/iroh_tunnel.rs`, `quiet_watch.rs`), as today |
| Session, rings, resume, offsets | Rust (`crates/link-session`, wired in `iroh_tunnel.rs`/`forward.rs`) |
| Loopback listener, HTTP replay of GET and `X-Link-Replay` (fallback path only) | Rust (`forward.rs`) |
| Journal and scoreboard line | Rust (`journal.rs`, new `score.rs`) |
| Chunked voice upload; the photo upload job (optional round 11) | Rust (`voice_upload/`, new `photo_upload/`), no page involved |
| Link state (`/__tunnel/state` on the journal port, plus the existing page poll) | Rust serves, page reads (`connection-state.ts`) |
| Whether to show the strip | The page, from the state Rust serves: shown only when the **session is detached longer than 6 s** (`detached_ms`), not on every connection loss |
| Requests, WebSocket frames, cache, retries on `Reset`, `client_msg_id` | The page (`http-transport.ts`, `global-stream.ts`), unchanged except the strip rule |

The WebView keeps talking plain HTTP and WebSocket to `127.0.0.1:<loopback port>`. It does not learn about sessions or offsets. This keeps the `daemon/remote_transport_table.rs` gate, bearer auth and every existing method untouched, and it is why the "native-owned request queue" of the todo is the up ring in Rust and nothing in JS.

A backgrounded WebView: its loopback sockets stay open, Rust keeps reading their downstream into the rings (a `req` stream backpressures when full, a `ws` stream resets), and a frozen WebView that never reads is bounded by the 16 MiB session budget. Android cutting the network while hidden is a detach, not a drop of the session, until grace ends (120 s). A longer sleep is a refused resume and today's behavior. A killed WebView closes its sockets; only native jobs (voice upload now, the photo job if round 11 is built) survive it.

**Interim state while rounds 6 and 7 are shipped:** the phone holds **two** connections to the PC, because a connection has one ALPN: the existing `/0` connection (WebView sockets, still watched and journaled exactly as today) and a `/1` connection opened lazily by the first native upload and closed 30 s after its last stream. `Tunnel` carries a `conn` label (`z0`, `s1`) in the journal and the scoreboard line so the two never blur. Round 7 moves the WebView sockets to `/1` and a `/1`-capable PC then gets exactly one connection.

## 5. Direct path: used only while it proves itself, dropped without dropping the session

Facts: the phone cannot close one path (section 2); a relay-only reconnect is a rebind (new endpoint id, new connection); each side picks its sending path alone.

Design:

1. **Judging stays on the phone** (`quiet_watch.rs` already compares downlink quiet and uplink progress per path). The signals do not change; the **consequence** does: `uplink_dead` or `quiet` on a direct path triggers a relay-only rebind and a **resume of the same session**, so no request or stream dies. Plan A's quarantine (10 minutes) becomes the first rung of a strike ladder.
2. **Strike memory:** per PC endpoint id, in memory, strikes 1 to 4 quarantine the direct path for 10 min, 1 h, 6 h, 24 h. A strike is recorded on a deaf-direct verdict; a **clean probation** (see 3) clears one strike. Strikes reset when the app process restarts. Network identity is not used as a key because Android exposes no stable id without a new permission (UNVERIFIED; todo pc-1874).
3. **Probation:** the first connection after a quarantine expires is allowed direct but runs with a tighter uplink-drop threshold than normal (value taken from the round 1 scoreboard data, not guessed) and a 2 min window. Pass: direct stays, one strike clears. Fail: the next rung.
4. **Direct is only wanted when it carries value:** a session that is idle (no data stream open, only control pings) does not retry direct during quarantine; this also stops the "every connection starts on the relay, iroh moves to a direct path that is deaf" loop from costing a request each time.
5. **A `PathSelector`** is a later optimization behind an unstable feature (todo pc-1870).

Result: a deaf direct path costs a relay-only rebind (a dial of about 2 s, capped by plan B) during which the session is detached, instead of a visible reconnect with failed requests.

## 6. Scoreboard fields

The tunnel writes one `score` line per window to the existing journal (kind `score`, `t` lines, uploaded through `methods/link_journal.rs` unchanged), every 5 minutes while the app is open and on `hidden`:

```
score win_s=300 conn=z0 conns=1 dial_p95_ms=1800 dial_max_ms=2900 drops=net:0,quiet:1,uplink:0,idle:0,app:0
      resumes_ok=1 resumes_refused=0 detached_ms=2100 streams_reset=0 offset_resets=0
      req_p50_ms=140 req_p95_ms=900 replay_n=0 ring_hi_kb=312 path_direct_s=210 path_relay_s=90
      direct_strikes=1 mtu_min=1200 black_holes=0 lost_pct=0.3 alpn=1
```

`scripts/phone-link-scoreboard.mjs` parses `score` lines into per-hour or per-day columns: `detached s/open-h`, `resumes ok/refused`, `streams reset`, `req p95`, `direct s share`, `strikes`, `black holes`. The numbers that must fall are the existing `drops/open-h` and `strip s/open-h` (target: strip s/open-h near zero for a week on a spare phone and on Joe's phone) and the new `detached s/open-h` and `streams reset`; `resumes refused` must stay a small fraction of `resumes ok`; `offset_resets` must be 0. `req p95` is measured in `forward.rs` as header-complete to first response byte.

## 7. Risks

1. **Ring memory and a parked WebView.** Bounded (1 MiB per stream, 16 MiB per session side, 16 sessions) and a full `req` ring backpressures instead of resetting, so a frozen WebView slows other streams of its own session until it reads again. Accepted, measured by `ring_hi_kb`, tuned in round 12.
2. **Backpressure stalls the daemon's WS pump** (UNVERIFIED, round 5 reads `remote_ws_pump.rs`). Mitigation: a `ws` stream resets on a full ring while detached, so the pump's write never waits on a detached phone.
3. **A protocol bug that corrupts a stream silently** is the worst outcome. Mitigation: the engine is tested with injected loss, torn connections, a deaf old connection with a live new one, duplicate Acks and a seeded random-fault soak (round 4); offset consistency is checked on every `Ack` and `AttachOk` and a violation resets the stream.
4. **ALPN fallback error shape for old daemons** (pinned by the round 6 test, section 2 (a)). A daemon that knows `/1` with the Setting off answers with a defined application close.
5. **The shared crate and the separate Android workspace.** A path dependency outside `android/` may not be packaged. Round 2's device check builds the real APK to prove it (todo pc-1869 if it fails).
6. **Resume across a daemon restart** is not supported (tokens and rings are memory only). The phone sees `Refused {unknown}` and does a fresh session; plan B handles the requests. Deliberate: persisting rings is more state than the failure it fixes.
7. **Token theft** is limited by the channel and the endpoint id; the token never appears in the journal, logs or the scoreboard line.
8. **Detached state shown wrongly.** The 6 s strip rule can hide a real outage for 6 s; `strip s/open-h` in the scoreboard shows if it is wrong.
9. **Double accounting with `client_msg_id` and `X-Link-Replay`.** They stay; a replayed duplicate would be a session-layer bug, caught by the exactly-once chaos tests.
10. **Android doze** can freeze the whole process; that is a detach, then a refused resume after 120 s. A foreground service is todo pc-1871.
11. **Release gating.** `/0` stays reachable and `phone_link_session` switches the new path off after shipping; an updated APK against an old PC and the reverse both work through the fallback. The default flips on only in round 12, after the soak.
12. **Two connections during rounds 6 and 7** (section 4) double the watchdog's inputs; the `conn` label and an explicit test that a deaf `/0` connection does not drop a healthy `/1` one cover it.
13. **Flooding sessions from an unauthenticated dialer** is no worse than flooding connections today (section 3.4): a session is a few KiB, empty ones live 10 s, eviction is least recently attached.

## 8. Hard rules carried over (CLAUDE.md "Phone link")

- A method only ever polled stays in `BACKGROUND_READS` (`connection-state.ts`); one the user also waits on passes `{ background: true }`. Round 9 changes only the strip rule, not this list.
- A session stream gets the heartbeat only with `?hb=1`.
- The QUIC idle timeout stays 30 s.
- The tunnel journal is served on its own loopback port (tunnel port + 1); the page does not read it from its own origin.
- `POST /api/sessions/:id/send` runs detached (`run_detached`) and dedupes on `client_msg_id`.
- Prompt cards arrive as global-stream frames (`startPromptFeed`).

## 9. Build rounds

Order matters: 1 gives data, 2 to 4 build the crate, 5 and 6 add the PC and phone ends dark, 7 and 8 move the page's sockets, 9 shows the strip from session state, 10 judges the direct path, 11 is optional, 12 turns the default on and tunes. Each round passes the repo's fast checks (`cargo check`/`cargo test` for the touched crates, `pnpm tsc`, `pnpm vitest run --poolOptions.threads.maxThreads=5 --poolOptions.threads.minThreads=1` for touched TS) and is shippable alone: until round 12 the daemon Setting is off, so nothing user-visible changes in rounds 2 to 11 for a PC that has not turned it on. Test names below are failing first: they do not compile or fail on the parent commit (prove red with `tools/red-check.ps1`).

Device check, used by rounds 6 to 11 unless a round says otherwise: a spare phone over adb, `.claude/skills/android-verify/verify.ps1` (build, install, launch, screenshot, logcat; needs `JAVA_HOME` = Adoptium JDK 21 and refuses without an adb device). The fault rig is `.for_bepy/phone-disconnect/run-1115/` in the main checkout (`flip.py` toggles the link, `tunnel_speed.py` measures the tunnel, `pipe-watch.cjs`, `pipe-diff.cjs`, `pipe-call.cjs` drive the daemon pipe, `flip_sends.py` sends under flips). A dev daemon beside the live app needs `CC_DAEMON_INSTANCE` set (docs/architecture/dev-rigs.md).

### Round 1: Scoreboard v2 (measure first)

- **Ships:** the `score` journal line (section 6, `alpn=0`, `conn=z0`) on the existing `/0` tunnel, the script columns. No behavior change.
- **Files:** `android/src-tauri/src/iroh_tunnel.rs`, `android/src-tauri/src/forward.rs` (request timing), new `android/src-tauri/src/score.rs`, `android/src-tauri/src/lib.rs` (`mod score;`), `android/src-tauri/src/journal.rs`, `scripts/phone-link-scoreboard.mjs`, `tests/phone-link-scoreboard.test.mjs`, `docs/architecture/phone-link.md` (scoreboard bullet).
- **Failing-first tests:** `score_line_has_every_field`, `score_window_counts_drops_by_cause`, `score_percentiles` (host tests in `android/src-tauri`); a scoreboard test feeding a fixture `score` line asserting the new columns and that identical re-uploaded lines count once.
- **Device check:** build, install, run for 20 min with `flip.py` flipping the link twice; pull the daemon log, run the script, confirm the `score` windows and a non-zero `drops` by cause.
- **Defers:** none.

### Round 2: link-session crate, wire and ring

- **Ships:** `crates/link-session/` with the frame types, Attach header, `AttachOk`, ring buffer and offset arithmetic, and no engine. Referenced by both apps only so both workspaces build.
- **Files:** `crates/link-session/Cargo.toml`, `src/lib.rs`, `src/wire.rs`, `src/ring.rs`; `src-tauri/Cargo.toml`, `android/src-tauri/Cargo.toml` (path dependency), both `Cargo.lock`.
- **Failing-first tests:** `hello_roundtrip`, `attach_header_is_26_bytes`, `attach_ok_roundtrip`, `ring_acks_free_space`, `ring_replay_from_offset`, `ring_refuses_ack_past_written`, `ring_full_blocks_writer` (all in the crate).
- **Device check:** `scripts/bootstrap-worktree.ps1`, then a real `cargo tauri android build --target aarch64 --apk` from `android/` and install with `verify.ps1`; this proves the out-of-tree path dependency is packaged (risk 5).
- **Defers:** pc-1869 if the build rejects the path.

### Round 3: engine, session and resume

- **Ships:** the transport-agnostic session state machines (client and server) behind a `Carrier` trait: Hello/Welcome, resume with token rotation and newest-wins, supersede of a still-alive old connection, per-stream Attach/AttachOk and replay, `Hello.live` close, tombstones, grace expiry. No flow control beyond ring bounds yet.
- **Files:** `crates/link-session/src/engine.rs`, `src/client.rs`, `src/server.rs`, `src/carrier.rs`, `tests/resume.rs`.
- **Failing-first tests:** `resume_replays_unacked_up`, `resume_replays_unacked_down`, `exactly_once_across_five_tears`, `lost_welcome_keeps_old_token`, `two_hellos_same_token_newest_wins`, `old_connection_tasks_stop_before_offsets_read`, `attach_before_hello_is_held_then_reset`, `live_list_closes_stale_streams`, `tombstone_answers_late_attach`, `refused_after_grace`.
- **Device check:** none (pure logic).
- **Defers:** none.

### Round 4: engine, flow control and chaos

- **Ships:** `req` backpressure, `ws` overflow reset, the 16 MiB session budget, 56-stream cap, half-close by `End` offset, `STREAM_REFUSED` retry-attach, offset consistency check, session eviction order, and the chaos pipe and soak.
- **Files:** `crates/link-session/src/flow.rs`, `src/chaos.rs` (test-only fault pipe), `tests/chaos.rs`, `tests/flow.rs`.
- **Failing-first tests:** `req_ring_full_backpressures_never_resets`, `ws_ring_full_detached_resets_overflow`, `fin_before_end_offset_is_a_lost_connection`, `fin_at_end_offset_half_closes`, `stream_refused_retries_attach`, `offset_violation_resets_stream`, `empty_session_expires_in_10s`, `eviction_least_recently_attached_first`, a seeded random-fault soak (10k iterations) asserting every stream's bytes equal its input exactly once.
- **Device check:** none.
- **Defers:** none.

### Round 5: the daemon serves `/1` (dark launch)

- **Ships:** the daemon binds both ALPNs, accepts `/1`, hosts sessions, behind `Settings.phone_link_session` (`#[serde(default)]`, default **off**), closing a `/1` connection with `session_disabled` when off. The phone does not use it yet. Verified by a Rust client in tests.
- **Files:** `src-tauri/src/daemon/iroh_tunnel.rs` (ALPN list, accept routing), new `src-tauri/src/daemon/link_session/` (`mod.rs`, `registry.rs`, `splice.rs`), `src-tauri/src/daemon/mod.rs` (`pub mod link_session;`), `src-tauri/src/types/notifications.rs` (the `Settings` field with `#[serde(default)]`), `src-tauri/src/daemon/settings_cache.rs` (read), `src-tauri/src/daemon/remote_ws_pump.rs` (only if the read in section 2 (c) says the pump must change), `src-tauri/tests/export_types.rs` (regenerate if a type is exported).
- **Failing-first tests:** `both_alpns_accepted`, `alpn_one_closes_session_disabled_when_setting_off`, `session_survives_connection_drop_and_resume` (real iroh loopback endpoints, as `daemon/iroh_tunnel.rs` tests do), `limits_16_sessions_evict_oldest_detached`, `grace_expiry_closes_tcp`, `settings_old_file_without_field_still_loads`.
- **Device check:** none for default off; one run with the setting on, driven by a desktop test client over the daemon pipe, confirms the live daemon starts with both ALPNs. The presence grep (section 2 (e)) is recorded in the round's commit message.
- **Defers:** pc-1872 if the pump stall is real and not fixed here.

### Round 6: phone session client, canary and fallback

- **Ships:** the phone's `Tunnel` can dial `/1` for **native uploads only**, as a second connection (section 4 interim state): opened lazily, closed 30 s after its last stream, falling back to `/0` on `session_disabled` or an ALPN refusal, remembered for 10 min per PC endpoint id. The voice and chunk upload calls (`voice_upload/tunnel_rpc.rs`) use it. WebView sockets stay on `/0` untouched.
- **Files:** `android/src-tauri/src/iroh_tunnel.rs`, `android/src-tauri/src/iroh_tunnel/tests.rs`, `android/src-tauri/src/voice_upload/tunnel_rpc.rs`, `android/src-tauri/src/journal.rs` (`conn`/`alpn` fields), `android/src-tauri/src/lib.rs`.
- **Failing-first tests:** `dial_falls_back_to_zero_when_daemon_refuses_alpn` (pins the UNVERIFIED error shape), `dial_falls_back_on_session_disabled`, `fallback_memo_expires_after_10_minutes`, `upload_call_survives_redial_mid_body`, `resume_refused_starts_new_session`, `deaf_zero_connection_does_not_drop_healthy_session_connection`.
- **Device check:** build and install, upload a voice note while `flip.py` drops the link once mid-upload; the upload completes without an engine retry and the journal shows `resumes_ok=1` for `conn=s1`. Repeat against a PC with the setting off: normal upload over `/0`.
- **Defers:** none.

### Round 7: HTTP request sockets move onto `/1` session streams

- **Ships:** with a `/1`-capable PC the phone holds exactly one connection (`/1`) and every loopback socket that carries an HTTP request becomes a `req` logical stream, with the up ring in place of the `REPLAY_BUFFER_CAP` buffer on that path. The `/0` path, GET and `X-Link-Replay` replay and the 256 KiB buffer stay for a `/0` PC and for a refused resume. WebSockets stay on the old path until round 8 (they ride the `/1` connection as pass-through `ws`-kind streams with no special handling beyond the Attach).
- **Files:** `android/src-tauri/src/forward.rs`, `android/src-tauri/src/iroh_tunnel.rs`, `android/src-tauri/src/iroh_tunnel/tests.rs`, `android/src-tauri/src/quiet_watch.rs` (reads traffic from the session connection). `src-tauri/src/daemon/attachment_upload.rs:38` pins the upload chunk size to `REPLAY_BUFFER_CAP`; the test `the_largest_upload_chunk_fits_the_replay_buffer` (`forward.rs`, near `:929`) is carried over to the ring so the chunk still fits.
- **Failing-first tests:** `post_body_half_sent_survives_redial_exactly_once`, `response_body_resumes_midway`, `largest_upload_chunk_fits_up_ring`, `slow_webview_read_backpressures_daemon_req_stream`, `refused_resume_falls_back_to_get_replay`.
- **Device check:** chat open, a long response, `flip.py` flips the link twice, and one `flip_sends.py` run sending 20 messages under flips: all arrive once, `remote_send_dedupe` shows no hit for the session path, the `score` line shows `resumes_ok >= 2` and `streams_reset=0`. The strip rule is unchanged in this round (the strip may still show; round 9 changes it), so the check reads journal numbers, not the screen.
- **Defers:** none.

### Round 8: WebSockets on session streams, quiet watch on the session

- **Ships:** chat and global WebSockets become `ws` logical streams that survive a redial; the quiet and uplink watches read the session connection's traffic and the `ws` heartbeat (`?hb=1`) unchanged.
- **Files:** `android/src-tauri/src/forward.rs`, `android/src-tauri/src/quiet_watch.rs`, `android/src-tauri/src/iroh_tunnel.rs`, `src-tauri/src/daemon/link_session/splice.rs`, `src/shared/global-stream.ts` only if a reconnect path needs a guard (no change to `BACKGROUND_READS`).
- **Failing-first tests:** `websocket_frames_cross_redial_without_loss`, `ws_ring_full_detached_resets_only_that_stream`, `heartbeat_frame_only_with_hb_param_over_session`, `quiet_watch_counts_session_traffic`.
- **Device check:** streaming reply in an open chat, `flip.py` flips the link twice: no missing delta, no duplicate, no full re-list in the journal; hide the app for 30 s and show it again: same session, `resumes_ok` rises.
- **Defers:** pc-1873.

### Round 9: the strip reads session state

- **Ships:** `/__tunnel/state` serves `session: "attached" | "detached" | "none"` and `detached_ms`; `connection-state.ts` shows the strip only when detached longer than 6 s (or when no session exists and the old rule says so).
- **Files:** `android/src-tauri/src/iroh_tunnel.rs` (`link_state_json`), `android/src-tauri/src/forward.rs` (journal port), `src/shared/connection-state.ts`, `src/shared/reconnect-strip.ts`, `src/shared/tunnel-state.ts`, `tests/reconnect-strip-delay.test.mjs` (extend), `android/src/app.js` only if the poll lives there.
- **Failing-first tests:** vitest `strip_hidden_when_detached_under_6s`, `strip_shown_when_detached_over_6s`, `strip_old_rule_when_no_session`; Rust `link_state_json_has_session_fields`.
- **Device check:** with the link flipped for 3 s (no strip) and for 12 s (strip appears after 6 s and goes on re-attach), screenshot each via the android-verify skill; hide and show the app. This is where "the strip does not appear" is asserted.
- **Defers:** none.

### Round 10: direct-path judging v2

- **Ships:** the strike ladder, probation and idle skip of section 5, on top of the session.
- **Files:** `android/src-tauri/src/iroh_tunnel.rs`, `android/src-tauri/src/quiet_watch.rs`, new `android/src-tauri/src/path_strikes.rs`, `android/src-tauri/src/lib.rs`, `android/src-tauri/src/iroh_tunnel/tests.rs`, `docs/architecture/phone-link.md`.
- **Failing-first tests:** `strike_ladder_10m_1h_6h_24h`, `clean_probation_clears_a_strike`, `deaf_direct_resumes_session_on_relay`, `idle_session_does_not_retry_direct_in_quarantine`, `strikes_reset_on_process_restart`.
- **Device check:** a Wi-Fi where the direct path is deaf (the 2026-12-01 journal pattern); reproduce with `tunnel_speed.py`, confirm `path_relay_s` rises, `direct_strikes` goes up, no `streams_reset`, no strip. Record `mtu_min` and `black_holes` for open question (b).
- **Defers:** pc-1870 and pc-1874.

### Round 11 (optional): native photo upload job

- **Ships only if the scoreboard shows photo uploads dying with the WebView.** Chunk uploads already go over plain HTTP and ride the session after round 7; this round adds a native job that outlives the page. The page POSTs the already shrunk photo blob once to a native loopback route (a new path on the forward listener, not the journal port), Rust stores it in app cache and runs the chunked upload (`attachment_upload.rs` methods, same as `chunked-upload.ts` does) with progress readable from the tunnel state.
- **Files:** new `android/src-tauri/src/photo_upload/`, `android/src-tauri/src/forward.rs` (the route), `android/src-tauri/src/lib.rs`, `src/shared/chunked-upload.ts`, `android/src/app.js`, `src-tauri/src/daemon/attachment_upload.rs` only if resume offsets need a change.
- **Failing-first tests:** `photo_job_completes_without_webview`, `photo_job_resumes_from_daemon_offset`, `photo_job_cancel`, vitest `chunked_upload_hands_blob_to_native_when_available`.
- **Device check:** start a 3 MB photo upload, press Home (`adb shell input keyevent KEYCODE_HOME`) so the WebView is backgrounded (not `am force-stop`, which kills the native side too), flip the link once, return: the upload finished and the thumbnail shows.
- **Defers:** pc-1871 (foreground service).

### Round 12: flip the default on, tuning

- **Ships:** `phone_link_session` default on, after a one-week soak of rounds 7 to 9 on the spare phone with the scoreboard in hand; ring, grace and strike constants tuned from `ring_hi_kb`, `detached_ms` and `resumes_refused`; `phone-link.md` and this doc updated with what was measured. The week-long acceptance of pc-1867 is read from the scoreboard by the main chat afterwards and is not part of the sub's work.
- **Files:** `src-tauri/src/types/notifications.rs` (default), `crates/link-session/src/*` constants, `src-tauri/src/daemon/link_session/`, `docs/architecture/phone-link.md`, `docs/architecture/bridge-v2-design.md`, `scripts/phone-link-scoreboard.mjs`.
- **Failing-first tests:** the default-value test (`phone_link_session_defaults_on` plus `old_settings_file_without_field_defaults_on`), then constant-driven boundary tests updated first (`ring_cap_is_n`, `grace_is_n`).
- **Device check:** one run with the Setting flipped off and on to confirm the fallback, then the scoreboard comparison against round 1's baseline.
- **Defers:** none beyond the filed todos.

## 10. Deferred work (todos filed 2026-12-02)

- **pc-1869** Android packaging of the out-of-tree crate, if round 2 shows a problem.
- **pc-1870** A custom iroh `PathSelector` (needs `unstable-custom-transports`), after round 10's data.
- **pc-1871** A foreground service so Android does not freeze the tunnel in doze.
- **pc-1872** `remote_ws_pump.rs` blocked-write behavior, if round 5 finds the stall.
- **pc-1873** The global stream's whole-list reconnect once re-attach makes reconnects rare.
- **pc-1874** A network-identity key for the strike ladder.
