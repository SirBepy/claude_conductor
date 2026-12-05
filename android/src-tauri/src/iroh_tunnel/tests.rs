    use super::*;
    use crate::forward::JOURNAL_PORT_HEAD_TIMEOUT;
    use crate::quiet_watch::{PROBATION_TICKS, QUIET_DEAD_TICKS};
    use crate::test_support::*;
    use crate::tunnel_ports::is_tunnel_port;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    /// Pins the wire byte value, since src-tauri has its own copy of this
    /// constant in a separate cargo workspace with no shared crate.
    #[test]
    fn alpn_matches_desktop_copy() {
        assert_eq!(ALPN, b"conductor/remote/0");
    }

    #[tokio::test]
    async fn shutdown_frees_the_port_and_revokes_navigation() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let running = RunningTunnel::spawn(listener, port, Arc::new(Tunnel::new(client, server, minimal_rebuild())));
        assert!(is_tunnel_port(port));
        running.shutdown().await;
        assert!(!is_tunnel_port(port));
        let mut rebound = false;
        for _ in 0..50 {
            if TcpListener::bind(("127.0.0.1", port)).await.is_ok() {
                rebound = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(rebound, "old listener still holds the port");
    }

    #[test]
    fn only_a_long_wall_clock_gap_counts_as_a_resume() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000);
        assert!(!is_resume_gap(t0, t0 + WATCHDOG_TICK));
        assert!(!is_resume_gap(t0, t0 + RESUME_GAP));
        assert!(is_resume_gap(t0, t0 + RESUME_GAP + Duration::from_secs(1)));
        // A wall clock stepped backwards is not a resume.
        assert!(!is_resume_gap(t0, t0 - Duration::from_secs(60)));
    }

    /// A dead endpoint fails the first dial at once. The retry must run on a
    /// freshly bound one, or a flapped relay path keeps timing out until the
    /// tunnel is rebuilt by hand.
    #[tokio::test]
    async fn a_failed_dial_is_retried_on_a_freshly_bound_endpoint() {
        let (server, accepted) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let counter = rebinds.clone();
        let rebuild: Rebuild = Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string()) })
        });
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let tunnel = Arc::new(Tunnel::new(dead, server, rebuild));
        tunnel.assume_plain();
        tokio::spawn(accept_loop(listener, tunnel.clone()));
        ping(port).await;
        assert_eq!(rebinds.load(Ordering::SeqCst), 1, "one rebind for the one failed dial");
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
    }

    /// With every attempt failing, the caller gets an error rather than a hang,
    /// and the call binds exactly one replacement endpoint: the retry stays on it
    /// instead of throwing away a relay connection that is already warming up.
    #[tokio::test]
    async fn every_dial_failing_surfaces_an_error_after_exactly_one_rebind() {
        let (server, _) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let counter = rebinds.clone();
        // The replacement is closed too, so attempt 2 fails as well.
        let rebuild: Rebuild = Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                let e = Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string())?;
                e.close().await;
                Ok(e)
            })
        });
        let tunnel = Tunnel::new(dead, server, rebuild);
        assert!(tunnel.connection().await.is_err());
        assert_eq!(rebinds.load(Ordering::SeqCst), 1);
    }

    /// A tunnel whose every dial fails, counting rebinds.
    fn dead_tunnel(server: EndpointAddr, dead: Endpoint, rebinds: Arc<AtomicUsize>) -> Arc<Tunnel> {
        let rebuild: Rebuild = Box::new(move || {
            rebinds.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                let e = Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string())?;
                e.close().await;
                Ok(e)
            })
        });
        Arc::new(Tunnel::new(dead, server, rebuild))
    }

    /// Sockets queued behind a failed dial share its failure: one dial-and-rebind
    /// cycle in total, not one per queued socket.
    #[tokio::test]
    async fn callers_queued_behind_a_failed_dial_share_its_failure() {
        let (server, _) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let tunnel = dead_tunnel(server, dead, rebinds.clone());
        let (a, b, c, d, e) = tokio::join!(
            tunnel.connection(),
            tunnel.connection(),
            tunnel.connection(),
            tunnel.connection(),
            tunnel.connection()
        );
        for r in [a, b, c, d, e] {
            assert!(r.is_err());
        }
        assert_eq!(rebinds.load(Ordering::SeqCst), 1, "one cycle for all five callers");
    }

    /// A caller arriving after the failure finished is not served the stale error;
    /// its dial starts on a fresh endpoint, because the failed call left the old
    /// one suspect.
    #[tokio::test]
    async fn a_caller_arriving_after_a_failure_dials_again() {
        let (server, _) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let tunnel = dead_tunnel(server, dead, rebinds.clone());
        assert!(tunnel.connection().await.is_err());
        let after_first = rebinds.load(Ordering::SeqCst);
        assert!(tunnel.connection().await.is_err());
        assert_eq!(rebinds.load(Ordering::SeqCst), after_first + 1, "a later call must dial for itself, on a fresh endpoint");
    }

    #[test]
    fn stop_gap_reports_only_a_long_forward_step_of_the_wall_clock() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000);
        assert_eq!(stop_gap(t0, t0 + STOP_TICK), None, "two ticks 250ms apart");
        assert_eq!(stop_gap(t0, t0 + Duration::from_secs(6)), Some(Duration::from_secs(6)));
        assert_eq!(stop_gap(t0, t0 - Duration::from_secs(60)), None, "a clock stepping backwards");
    }

    #[test]
    fn the_dial_address_carries_the_remembered_relay_only_when_there_is_one() {
        let remote = EndpointAddr::new(id(7));
        assert_eq!(build_dial_addr(&remote, None), remote, "no hint dials the bare address");
        let relay: RelayUrl = "https://relay.example.com./".parse().unwrap();
        let hinted = build_dial_addr(&remote, Some(relay.clone()));
        assert_eq!(hinted.id, remote.id);
        assert!(hinted.relay_urls().any(|u| *u == relay), "{hinted:?}");
        assert_eq!(relay_of(&[(true, TransportAddr::Relay(relay.clone()))]), Some(relay));
        assert_eq!(relay_of(&[(true, TransportAddr::Ip("10.0.0.1:1".parse().unwrap()))]), None);
    }

    /// A relay hint that leads nowhere must not strand a dial whose direct
    /// address is good. Only checked here with `Minimal` endpoints (no relay
    /// transport), so it shows the hint does no harm, not that iroh falls back
    /// to its address lookup, which needs a relay and DNS.
    #[tokio::test]
    async fn a_wrong_relay_hint_does_not_stop_a_dial_with_a_good_direct_address() {
        let (server, accepted) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        *tunnel.relay_hint.lock().unwrap() = Some("https://wrong-relay.invalid./".parse().unwrap());
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
    }

    /// A dial the phone slept through is abandoned when the wall clock shows it,
    /// not when the (monotonic, paused during sleep) attempt timeout runs out.
    #[tokio::test]
    async fn a_dial_that_slept_is_abandoned_at_once_and_restarted_on_a_fresh_endpoint() {
        use std::sync::atomic::AtomicBool;
        let (server, accepted) = pong_server().await;
        let port = local_v4_port(&server);
        let open = Arc::new(AtomicBool::new(false));
        let front = udp_gate(std::net::SocketAddr::from(([127, 0, 0, 1], port)), open.clone()).await;
        let remote = EndpointAddr::new(server.id).with_ip_addr(front);
        let offset = Arc::new(AtomicU64::new(0));
        let o = offset.clone();
        let ran_at: Arc<std::sync::Mutex<Option<Instant>>> = Default::default();
        let (gate, ran) = (open.clone(), ran_at.clone());
        let rebuild: Rebuild = Box::new(move || {
            // The PC answers again once the fresh endpoint exists.
            gate.store(true, Ordering::SeqCst);
            *ran.lock().unwrap() = Some(Instant::now());
            Box::pin(async { Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string()) })
        });
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let mut tunnel = Tunnel::new(client, remote, rebuild);
        tunnel.clock = Arc::new(move || SystemTime::now() + Duration::from_secs(o.load(Ordering::SeqCst)));
        let tunnel = Arc::new(tunnel);
        let first_id = tunnel.endpoint().id();
        let t = tunnel.clone();
        let call = tokio::spawn(async move { t.connection().await.map(|c| c.stable_id()) });
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(ran_at.lock().unwrap().is_none(), "the dial is still waiting on the silent PC");
        let jumped = Instant::now();
        offset.store(3600, Ordering::SeqCst);
        let mut ran_after = None;
        while jumped.elapsed() < Duration::from_secs(3) {
            if let Some(at) = *ran_at.lock().unwrap() {
                ran_after = Some(at - jumped);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let ran_after = ran_after.expect("the rebuild never ran after the clock jump");
        assert!(ran_after < Duration::from_millis(1500), "restart took {ran_after:?}, the attempt timeout is {ATTEMPT_TIMEOUT:?}");
        tokio::time::timeout(Duration::from_secs(8), call).await.expect("dial finished").expect("join").expect("connected");
        // The server counts a connection a moment after the client sees it open.
        for _ in 0..50 {
            if accepted.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(accepted.load(Ordering::SeqCst) >= 1, "the PC never saw the connection");
        assert_ne!(tunnel.endpoint().id(), first_id, "the dial that followed the stop ran on the fresh endpoint");
        assert_eq!(tunnel.take_resume(), None, "the stop was consumed by the dial, nobody reports it again");
    }

    /// A PC that stays silent until the gate opens, dialed through that gate.
    async fn silent_pc() -> (EndpointAddr, Arc<std::sync::atomic::AtomicBool>) {
        let (server, _) = pong_server().await;
        let open = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let front = udp_gate(std::net::SocketAddr::from(([127, 0, 0, 1], local_v4_port(&server))), open.clone()).await;
        (EndpointAddr::new(server.id).with_ip_addr(front), open)
    }

    /// A dial that outlasts the first attempt's timeout is not given up on: it is retried
    /// on a freshly bound endpoint, and the second attempt's longer timeout lets a dial
    /// that needs more than the first one's allowance connect.
    #[tokio::test]
    async fn a_dial_that_outlasts_the_first_attempt_is_retried_and_the_longer_second_timeout_lets_it_connect() {
        let (remote, open) = silent_pc().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let (counter, gate) = (rebinds.clone(), open.clone());
        let rebuild: Rebuild = Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            let gate = gate.clone();
            Box::pin(async move {
                // The PC answers shortly after the fresh endpoint exists, but its first
                // packet is lost, so the handshake needs a retransmit (about a second).
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    gate.store(true, Ordering::SeqCst);
                });
                Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string())
            })
        });
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, _, journal) = private_tunnel(client, remote, rebuild, |t| {
            t.attempt_timeouts = (Duration::from_millis(300), Duration::from_secs(10));
        })
        .await;
        let started = Instant::now();
        tunnel.connection().await.expect("the second attempt connects");
        assert!(started.elapsed() > Duration::from_millis(300), "it took longer than the first attempt's allowance");
        assert_eq!(rebinds.load(Ordering::SeqCst), 1, "one fresh endpoint between the attempts");
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"d\":\"attempt=1 timed out\""), "{json}");
        assert!(json.contains("\"k\":\"dial_ok\"") && json.contains("ms=") && json.contains("attempt=2 "), "{json}");
    }

    /// With the second attempt also timing out, the call gives up with a timeout error
    /// after exactly one rebind instead of hanging.
    #[tokio::test]
    async fn two_timed_out_attempts_end_the_call_with_a_timeout_after_one_rebind() {
        let (remote, _open) = silent_pc().await;
        let rebinds = Arc::new(AtomicUsize::new(0));
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, _, journal) = private_tunnel(client, remote, counting_rebuild(rebinds.clone()), |t| {
            t.attempt_timeouts = (Duration::from_millis(200), Duration::from_millis(200));
        })
        .await;
        let err = tunnel.connection().await.expect_err("the PC never answers");
        assert_eq!(err.to_string(), "tunnel connect timed out");
        assert_eq!(rebinds.load(Ordering::SeqCst), 1);
        let json = journal.snapshot_json(0);
        assert!(json.contains("attempt=1 timed out") && json.contains("attempt=2 timed out"), "{json}");
    }

    /// A rebuild closure that binds a working endpoint and counts its runs.
    fn counting_rebuild(counter: Arc<AtomicUsize>) -> Rebuild {
        Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string()) })
        })
    }

    /// Time spent inside `connection()` must never read as a wake-up: a dial that
    /// slept leaves `last_alive` far in the past, and the next caller would close
    /// the connection that dial just made.
    #[tokio::test]
    async fn time_spent_in_a_dial_never_reads_as_a_wake_up_afterwards() {
        let (server, accepted) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let handle: Arc<std::sync::OnceLock<Arc<Tunnel>>> = Arc::new(std::sync::OnceLock::new());
        let h = handle.clone();
        let rebuild: Rebuild = Box::new(move || {
            if let Some(t) = h.get() {
                t.last_alive.store(now_secs() - RESUME_GAP.as_secs() - 10, Ordering::SeqCst);
            }
            Box::pin(async { Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string()) })
        });
        let tunnel = Arc::new(Tunnel::new(dead, server, rebuild));
        handle.set(tunnel.clone()).ok().expect("set once");
        let first = tunnel.connection().await.expect("attempt 2 succeeds on the rebuilt endpoint");
        let second = tunnel.connection().await.expect("cached");
        assert_eq!(first.stable_id(), second.stable_id());
        assert_eq!(accepted.load(Ordering::SeqCst), 1, "the connection the slow dial made must be reused");
    }

    /// After a connection is lost the redial binds a fresh endpoint BEFORE any
    /// dial on the old one, which is likely still holding pre-sleep relay state.
    #[tokio::test]
    async fn a_lost_connection_is_redialed_on_a_fresh_endpoint_first() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let rebinds = Arc::new(AtomicUsize::new(0));
        let tunnel = Tunnel::new(client, server, counting_rebuild(rebinds.clone()));
        tunnel.connection().await.expect("first dial");
        assert_eq!(rebinds.load(Ordering::SeqCst), 0, "the endpoint a tunnel is created with is already fresh");
        let id_before = tunnel.endpoint().id();
        stale(&tunnel);
        tunnel.connection().await.expect("redial");
        assert_eq!(rebinds.load(Ordering::SeqCst), 1, "one rebind, before the dial");
        assert_ne!(tunnel.endpoint().id(), id_before, "the redial runs on the fresh endpoint");
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn the_first_ever_dial_binds_no_new_endpoint() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let rebinds = Arc::new(AtomicUsize::new(0));
        let tunnel = Tunnel::new(client, server, counting_rebuild(rebinds.clone()));
        tunnel.connection().await.expect("first dial");
        assert_eq!(rebinds.load(Ordering::SeqCst), 0);
    }

    /// A rebind that fails leaves the old endpoint dialing, never a dead tunnel.
    #[tokio::test]
    async fn a_failed_rebind_falls_back_to_the_old_endpoint() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let rebinds = Arc::new(AtomicUsize::new(0));
        let counter = rebinds.clone();
        let rebuild: Rebuild = Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("no sockets".to_string()) })
        });
        let tunnel = Tunnel::new(client, server, rebuild);
        tunnel.connection().await.expect("first dial");
        stale(&tunnel);
        tunnel.connection().await.expect("redial on the old endpoint");
        assert_eq!(rebinds.load(Ordering::SeqCst), 1);
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn loopback_sockets_share_one_quic_connection() {
        let (server, accepted) = pong_server().await;
        let (_tunnel, port) = tunnel_to(server).await;
        ping(port).await;
        ping(port).await;
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
    }

    fn stale(tunnel: &Tunnel) {
        tunnel.last_alive.store(now_secs() - RESUME_GAP.as_secs() - 10, Ordering::SeqCst);
    }

    #[tokio::test]
    async fn take_resume_fires_once_per_gap() {
        let (server, _) = pong_server().await;
        let (tunnel, _) = tunnel_to(server).await;
        assert_eq!(tunnel.take_resume(), None, "a fresh tunnel is not a wake-up");
        stale(&tunnel);
        let gap = tunnel.take_resume().expect("a stale last_alive is a gap");
        assert!(gap >= RESUME_GAP.as_secs() + 10);
        assert_eq!(tunnel.take_resume(), None, "the gap is consumed by the first caller");
    }

    #[tokio::test]
    async fn a_stale_last_alive_makes_the_next_request_redial_instead_of_reusing() {
        let (server, accepted) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
        stale(&tunnel);
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 2, "the cached connection must not outlive a wake-up");
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 2, "the redialed connection is reused afterwards");
    }

    /// The deterministic half of the race fix: while another task holds the
    /// connection lock (a dial in progress), a watchdog tick must not consume
    /// the gap, or the dial's result could be closed by a late drop.
    #[tokio::test]
    async fn watchdog_tick_waits_for_the_lock_before_consuming_the_gap() {
        let (server, _) = pong_server().await;
        let (tunnel, _) = tunnel_to(server).await;
        stale(&tunnel);
        let held = tunnel.conn.lock().await;
        let blocked = tokio::time::timeout(Duration::from_millis(100), tunnel.watchdog_tick()).await;
        assert!(blocked.is_err(), "the tick must wait for the lock");
        assert!(tunnel.last_alive.load(Ordering::SeqCst) < now_secs() - RESUME_GAP.as_secs(), "gap consumed too early");
        drop(held);
        tunnel.watchdog_tick().await;
        assert!(tunnel.last_alive.load(Ordering::SeqCst) >= now_secs() - 1, "gap consumed once the lock is free");
    }

    #[tokio::test]
    async fn a_watchdog_tick_racing_a_request_never_closes_the_fresh_connection() {
        let (server, accepted) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        ping(port).await;
        stale(&tunnel);
        tokio::join!(ping(port), tunnel.watchdog_tick());
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 2, "one redial for the one wake-up, then reuse");
    }

    #[test]
    fn path_summary_marks_the_selected_path_and_names_each_kind() {
        let ip: std::net::SocketAddr = "192.168.1.5:4000".parse().unwrap();
        let relay: iroh::RelayUrl = "https://relay.example.com./".parse().unwrap();
        let summary = path_summary(&[(true, TransportAddr::Ip(ip)), (false, TransportAddr::Relay(relay))]);
        assert!(summary.starts_with("*ip:192.168.1.5:4000"), "{summary}");
        assert!(summary.contains(",relay:"), "{summary}");
        assert_eq!(path_summary(&[]), "");
    }

    #[tokio::test]
    async fn remote_known_flips_after_the_first_dial() {
        let (server, _) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        assert!(!tunnel.remote_known().await, "no state before the first dial");
        ping(port).await;
        assert!(tunnel.remote_known().await, "iroh keeps the remote after a dial");
    }

    #[tokio::test]
    async fn a_tick_that_arrives_late_on_the_wall_clock_is_journaled_and_a_normal_one_is_not() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let offset = Arc::new(AtomicU64::new(0));
        let o = offset.clone();
        let (tunnel, _, journal) = private_tunnel(client, server, minimal_rebuild(), |t| {
            t.clock = Arc::new(move || SystemTime::now() + Duration::from_secs(o.load(Ordering::SeqCst)));
        })
        .await;
        let mut prev = (tunnel.clock)();
        tunnel.check_tick_late(&mut prev);
        assert!(!journal.snapshot_json(0).contains("tick_late"), "a normal tick is not late");
        offset.store(10, Ordering::SeqCst);
        tunnel.check_tick_late(&mut prev);
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"tick_late\",\"d\":\"late_ms=8"), "{json}");
        tunnel.check_tick_late(&mut prev);
        assert_eq!(journal.snapshot_json(0).matches("tick_late").count(), 1, "the jump is reported once");
    }

    #[tokio::test]
    async fn a_successful_dial_journals_dial_ok_and_a_failed_one_dial_fail() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, _, journal) = private_tunnel(client, server.clone(), minimal_rebuild(), |_| {}).await;
        tunnel.connection().await.expect("dial");
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"dial_ok\""), "{json}");
        assert!(json.contains("attempt=1 warm=false hint=false resumed=false path="), "{json}");

        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebuild: Rebuild = Box::new(|| {
            Box::pin(async {
                let e = Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string())?;
                e.close().await;
                Ok(e)
            })
        });
        let (dead_tunnel, _, dead_journal) = private_tunnel(dead, server, rebuild, |_| {}).await;
        assert!(dead_tunnel.connection().await.is_err());
        let json = dead_journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"dial_fail\",\"d\":\"attempt=1 "), "{json}");
        assert!(json.contains("\"k\":\"rebind\",\"d\":\"ok id="), "{json}");
        assert!(!json.contains("dial_ok"), "{json}");
    }

    #[tokio::test]
    async fn a_dropped_connection_and_its_resume_are_journaled() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, _, journal) = private_tunnel(client, server, minimal_rebuild(), |_| {}).await;
        tunnel.connection().await.expect("first dial");
        stale(&tunnel);
        tunnel.connection().await.expect("redial");
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"resume\",\"d\":\"secs="), "{json}");
        assert!(json.contains("by=connection"), "{json}");
        assert!(json.contains("\"k\":\"drop\""), "{json}");
    }

    fn running_on(tunnel: Arc<Tunnel>, listener: TcpListener) -> RunningTunnel {
        let port = listener.local_addr().expect("addr").port();
        RunningTunnel::spawn(listener, port, tunnel)
    }

    /// A main listener whose port + 1 is free, with that neighbour bound as the journal listener.
    async fn listener_pair(tunnel: &Tunnel) -> (TcpListener, Option<TcpListener>) {
        for _ in 0..50 {
            let main = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
            let port = main.local_addr().expect("addr").port();
            if let Some(journal) = bind_journal_listener(port, tunnel).await {
                return (main, Some(journal));
            }
        }
        panic!("no free port pair");
    }

    #[tokio::test]
    async fn the_journal_port_answers_with_cors_for_the_tunnels_own_origin_and_never_dials() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let tunnel = Arc::new(Tunnel::new(client, server, minimal_rebuild()));
        let (main, journal) = listener_pair(&tunnel).await;
        let running = running_on_with_journal(tunnel, main, journal);
        let main_port = running.port;
        let journal_port = running.journal_port.expect("journal port");
        assert_eq!(journal_port, main_port + 1);
        assert!(!is_tunnel_port(journal_port), "the journal port is not a page the app may open");
        let reply = raw_exchange(journal_port, &[b"GET / HTTP/1.1\r\nHost: x\r\n\r\n"]).await;
        assert!(reply.starts_with("HTTP/1.1 200 OK\r\n"), "{reply}");
        assert!(reply.contains("Content-Type: application/json\r\n"), "{reply}");
        assert!(reply.contains("Cache-Control: no-store\r\n"), "{reply}");
        assert!(reply.contains(&format!("Access-Control-Allow-Origin: http://127.0.0.1:{main_port}\r\n")), "{reply}");
        assert!(reply.contains("Connection: close\r\n"), "{reply}");
        let body = reply.split("\r\n\r\n").nth(1).expect("body");
        assert!(body.starts_with("{\"v\":1"), "{body}");
        assert!(reply.contains(&format!("Content-Length: {}\r\n", body.len())), "{reply}");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 0, "the journal port must not reach the PC");
        running.shutdown().await;
    }

    #[tokio::test]
    async fn the_journal_port_answers_any_method_and_drops_a_silent_client() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let tunnel = Arc::new(Tunnel::new(client, server, minimal_rebuild()));
        let (main, journal) = listener_pair(&tunnel).await;
        let running = running_on_with_journal(tunnel, main, journal);
        let journal_port = running.journal_port.expect("journal port");
        let reply = raw_exchange(journal_port, &[b"POST /x HTTP/1.1\r\nContent-Length: 0\r\n\r\n"]).await;
        assert!(reply.starts_with("HTTP/1.1 200 OK\r\n"), "{reply}");
        let mut silent = TcpStream::connect(("127.0.0.1", journal_port)).await.expect("connect");
        let mut out = Vec::new();
        tokio::time::timeout(JOURNAL_PORT_HEAD_TIMEOUT + Duration::from_secs(3), silent.read_to_end(&mut out))
            .await
            .expect("a silent client must be dropped")
            .expect("read");
        assert!(out.is_empty(), "a silent client gets no reply");
        running.shutdown().await;
    }

    #[tokio::test]
    async fn shutting_down_frees_the_journal_port_too() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let tunnel = Arc::new(Tunnel::new(client, server, minimal_rebuild()));
        let (main, journal) = listener_pair(&tunnel).await;
        let running = running_on_with_journal(tunnel, main, journal);
        let journal_port = running.journal_port.expect("journal port");
        running.shutdown().await;
        let mut rebound = false;
        for _ in 0..50 {
            if TcpListener::bind(("127.0.0.1", journal_port)).await.is_ok() {
                rebound = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(rebound, "old journal listener still holds the port");
    }

    #[tokio::test]
    async fn a_taken_journal_port_is_journaled_and_the_tunnel_still_starts() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let journal = Arc::new(Journal::new());
        let mut tunnel = Tunnel::new(client, server, minimal_rebuild());
        tunnel.journal = journal.clone();
        let tunnel = Arc::new(tunnel);
        // Hold port + 1 of a bound main port.
        let (main, blocker) = loop {
            let main = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
            let port = main.local_addr().expect("addr").port();
            if let Ok(blocker) = TcpListener::bind(("127.0.0.1", port + 1)).await {
                break (main, blocker);
            }
        };
        let port = main.local_addr().expect("addr").port();
        let none = bind_journal_listener(port, &tunnel).await;
        assert!(none.is_none());
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"journal_port\",\"d\":\"unavailable port "), "{json}");
        let running = RunningTunnel::spawn_with_journal(main, port, tunnel, none);
        assert_eq!(running.journal_port, None);
        assert!(is_tunnel_port(port), "the tunnel itself runs without the journal port");
        running.shutdown().await;
        drop(blocker);
    }

    fn running_on_with_journal(tunnel: Arc<Tunnel>, listener: TcpListener, journal: Option<TcpListener>) -> RunningTunnel {
        let port = listener.local_addr().expect("addr").port();
        RunningTunnel::spawn_with_journal(listener, port, tunnel, journal)
    }

    #[tokio::test]
    async fn probe_succeeds_against_a_reachable_pc_and_fails_against_a_dead_one() {
        let (server, accepted) = pong_server().await;
        let remote_id = server.id;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let state = IrohTunnelState::default();
        let running = running_on(Arc::new(Tunnel::new(client, server.clone(), minimal_rebuild())), listener);
        state.0.lock().await.insert(remote_id, running);
        probe_in(&state, &remote_id.to_string()).await.expect("reachable PC");
        assert_eq!(accepted.load(Ordering::SeqCst), 1);
        assert_eq!(probe_in(&state, &id(42).to_string()).await, Err("no tunnel for this PC".to_string()));

        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let dead_id = id(43);
        let dead_remote = EndpointAddr::new(dead_id);
        let rebuild: Rebuild = Box::new(|| {
            Box::pin(async {
                let e = Endpoint::builder(presets::Minimal).bind().await.map_err(|e| e.to_string())?;
                e.close().await;
                Ok(e)
            })
        });
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let running = running_on(Arc::new(Tunnel::new(dead, dead_remote, rebuild)), listener);
        state.0.lock().await.insert(dead_id, running);
        assert!(probe_in(&state, &dead_id.to_string()).await.is_err());
    }

    #[tokio::test]
    async fn an_invalidated_connection_is_redialed() {
        let (server, accepted) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        ping(port).await;
        let current = tunnel.connection().await.expect("cached");
        tunnel.invalidate(current.stable_id(), "test").await;
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }

    /// A failure reported against an old connection must not close the one a
    /// racing task has already redialed.
    #[tokio::test]
    async fn invalidating_a_superseded_connection_keeps_the_fresh_one() {
        let (server, accepted) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        let first = tunnel.connection().await.expect("first dial");
        stale(&tunnel);
        let second = tunnel.connection().await.expect("redial after a wake-up");
        assert_ne!(first.stable_id(), second.stable_id());
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
        tunnel.invalidate(first.stable_id(), "late failure of the old connection").await;
        ping(port).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 2, "the fresh connection must be reused");
        assert!(second.close_reason().is_none());
    }

    /// Ticks needed to reach the dead mark from the tick that records the baseline.
    const TICKS_TO_DEAD: u32 = QUIET_DEAD_TICKS + 1;

    /// A tunnel whose PC sits behind a UDP gate, with a stream held open through it.
    /// Returns the tunnel, the gate, the held loopback socket and the journal.
    async fn tunnel_with_open_stream() -> (Arc<Tunnel>, Arc<std::sync::atomic::AtomicBool>, TcpStream, Arc<Journal>) {
        tunnel_with_open_stream_edited(|_| {}).await
    }

    async fn tunnel_with_open_stream_edited(
        edit: impl FnOnce(&mut Tunnel),
    ) -> (Arc<Tunnel>, Arc<std::sync::atomic::AtomicBool>, TcpStream, Arc<Journal>) {
        let (server, _) = pong_server().await;
        let port = local_v4_port(&server);
        let open = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let front = udp_gate(std::net::SocketAddr::from(([127, 0, 0, 1], port)), open.clone()).await;
        let remote = EndpointAddr::new(server.id).with_ip_addr(front);
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, tport, journal) = private_tunnel(client, remote, minimal_rebuild(), |t| {
            edit(t);
            // These tests are about the `/0` connection and what it binds.
            t.assume_plain();
        })
        .await;
        let mut sock = TcpStream::connect(("127.0.0.1", tport)).await.expect("connect");
        sock.write_all(b"PING").await.expect("send");
        let mut reply = vec![0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut reply)).await.expect("timed out").expect("read");
        assert_eq!(&reply, b"PONG");
        // The socket stays open, so its stream does too. The pause lets the
        // PC's last acknowledgements land before a test closes the gate.
        assert_eq!(tunnel.open_streams.load(Ordering::SeqCst), 1);
        tokio::time::sleep(Duration::from_millis(300)).await;
        (tunnel, open, sock, journal)
    }

    /// The PC goes silent while a request is in flight: the watch nudges at 8s
    /// and drops the connection at 12s of ticks, instead of leaving the page's
    /// sockets hanging until QUIC's 30s idle timeout.
    #[tokio::test]
    async fn a_connection_in_use_that_receives_nothing_is_nudged_then_dropped() {
        let (tunnel, gate, _held, journal) = tunnel_with_open_stream().await;
        gate.store(false, Ordering::SeqCst);
        for _ in 0..TICKS_TO_DEAD {
            tunnel.watchdog_tick().await;
        }
        let slot = tunnel.conn.lock().await;
        assert!(slot.conn.is_none(), "the silent connection is still cached");
        assert!(slot.needs_fresh_endpoint, "the redial must start on a fresh endpoint");
        let json = journal.snapshot_json(0);
        let quiet_at = json.find("\"k\":\"quiet\",\"d\":\"secs=8\"").unwrap_or_else(|| panic!("{json}"));
        let dead_at = json.find("\"k\":\"dead\",\"d\":\"secs=12\"").unwrap_or_else(|| panic!("{json}"));
        assert!(quiet_at < dead_at, "{json}");
        assert!(json.contains("no packets for 12s"), "{json}");
        assert_eq!(json.matches("\"k\":\"quiet\"").count(), 1, "one nudge per quiet spell: {json}");
    }

    /// Traffic keeps arriving (the counter moves every tick): the same number of
    /// ticks drops nothing.
    #[tokio::test]
    async fn a_connection_in_use_that_keeps_receiving_is_left_alone() {
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream().await;
        let counter = AtomicU64::new(0);
        for _ in 0..TICKS_TO_DEAD * 3 {
            tunnel.watchdog_tick_with(&|_| Traffic { rx: counter.fetch_add(1, Ordering::SeqCst), ..Traffic::default() }).await;
        }
        let slot = tunnel.conn.lock().await;
        assert!(slot.conn.as_ref().is_some_and(|c| c.close_reason().is_none()));
        let json = journal.snapshot_json(0);
        assert!(!json.contains("quiet") && !json.contains("dead"), "{json}");
    }

    /// A quiet connection nobody is waiting on is left to QUIC.
    #[tokio::test]
    async fn a_quiet_connection_with_no_stream_open_is_left_alone() {
        let (tunnel, gate, held, journal) = tunnel_with_open_stream().await;
        drop(held);
        for _ in 0..100 {
            if tunnel.open_streams.load(Ordering::SeqCst) == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(tunnel.open_streams.load(Ordering::SeqCst), 0);
        gate.store(false, Ordering::SeqCst);
        for _ in 0..TICKS_TO_DEAD * 2 {
            tunnel.watchdog_tick_with(&|_| Traffic { rx: 5, ..Traffic::default() }).await;
        }
        assert!(tunnel.conn.lock().await.conn.is_some());
        assert!(!journal.snapshot_json(0).contains("dead"));
    }

    /// The counters the watches read move when the PC talks and acknowledges,
    /// over a real connection: the PING we sent was a STREAM frame the PC ACKed.
    #[tokio::test]
    async fn the_counters_count_datagrams_sent_frames_and_acknowledgements() {
        let (tunnel, _gate, _held, _) = tunnel_with_open_stream().await;
        let conn = tunnel.connection().await.expect("cached");
        let t = read_traffic(&conn);
        assert!(t.rx > 0, "{t:?}");
        assert!(t.sent > 0, "{t:?}");
        assert!(t.acked > 0, "{t:?}");
    }

    /// The journal's case: datagrams keep arriving and requests keep being sent,
    /// but the PC acknowledges nothing. Only the acknowledgement watch can see it.
    #[tokio::test]
    async fn a_connection_whose_sent_data_is_never_acknowledged_is_nudged_then_dropped_though_datagrams_arrive() {
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream().await;
        let conn = tunnel.connection().await.expect("cached");
        let base = read_traffic(&conn);
        let tick = AtomicU64::new(0);
        for _ in 0..TICKS_TO_DEAD {
            let n = tick.fetch_add(1, Ordering::SeqCst);
            tunnel.watchdog_tick_with(&|_| Traffic { rx: base.rx + n * 3, sent: base.sent + n, acked: base.acked }).await;
        }
        let slot = tunnel.conn.lock().await;
        assert!(slot.conn.is_none(), "the unacknowledged connection is still cached");
        assert!(slot.needs_fresh_endpoint, "the redial must start on a fresh endpoint");
        let json = journal.snapshot_json(0);
        let nudge = json.find("\"k\":\"unacked\"").unwrap_or_else(|| panic!("{json}"));
        let dead = json.find("\"k\":\"uplink_dead\"").unwrap_or_else(|| panic!("{json}"));
        assert!(nudge < dead, "{json}");
        assert!(json.contains("nothing acknowledged for 8s"), "{json}");
        assert!(json.contains("paths=["), "the verdict names the paths it was sending on: {json}");
        assert!(!json.contains("\"k\":\"quiet\"") && !json.contains("\"k\":\"dead\""), "the downlink was fine: {json}");
    }

    /// Acknowledgements keep arriving with the requests: the same ticks drop nothing.
    #[tokio::test]
    async fn a_connection_whose_sent_data_is_acknowledged_is_left_alone() {
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream().await;
        let n = AtomicU64::new(0);
        for _ in 0..TICKS_TO_DEAD * 3 {
            let i = n.fetch_add(1, Ordering::SeqCst);
            tunnel.watchdog_tick_with(&|_| Traffic { rx: i, sent: i, acked: i }).await;
        }
        assert!(tunnel.conn.lock().await.conn.as_ref().is_some_and(|c| c.close_reason().is_none()));
        let json = journal.snapshot_json(0);
        assert!(!json.contains("unacked") && !json.contains("uplink_dead"), "{json}");
    }

    /// A relay-only rebuild closure that binds a working endpoint and counts its runs.
    fn relay_only_counter(counter: Arc<AtomicUsize>) -> Rebuild {
        counting_rebuild(counter)
    }

    /// Drives `uplink_dead` over the connection the tunnel holds, as the journal's
    /// loop did: datagrams arrive, requests go out, nothing is acknowledged.
    async fn run_uplink_dead(tunnel: &Tunnel) {
        let conn = tunnel.connection().await.expect("cached");
        let base = read_traffic(&conn);
        for n in 0..TICKS_TO_DEAD as u64 {
            tunnel.watchdog_tick_with(&|_| Traffic { rx: base.rx + n * 3, sent: base.sent + n, acked: base.acked }).await;
        }
    }

    /// The journal's 2026-12-01 loop: an `uplink_dead` on a direct path dropped the
    /// connection, the redial landed on the relay and iroh moved it to the same
    /// direct path again, 7 times in 174s. The redial after a dead direct path is
    /// bound relay-only, so there is no direct path to move to.
    #[tokio::test]
    async fn a_direct_path_that_never_acknowledges_sends_the_redial_to_a_relay_only_endpoint() {
        let relay_only_binds = Arc::new(AtomicUsize::new(0));
        let plain_binds = Arc::new(AtomicUsize::new(0));
        let (r, p) = (relay_only_binds.clone(), plain_binds.clone());
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream_edited(move |t| {
            t.relay_only_rebuild = Some(relay_only_counter(r));
            t.rebuild = counting_rebuild(p);
        })
        .await;
        assert!(!tunnel.quarantined());
        run_uplink_dead(&tunnel).await;
        assert!(tunnel.quarantined(), "an uplink_dead on a direct path starts the quarantine");
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"path_quarantine\",\"d\":\"start secs=600 after=uplink_dead strike=1\""), "{json}");
        let q_at = json.find("path_quarantine").expect("quarantine");
        let dead_at = json.find("uplink_dead").expect("dead");
        assert!(dead_at < q_at, "{json}");

        tunnel.connection().await.expect("redial");
        assert_eq!((relay_only_binds.load(Ordering::SeqCst), plain_binds.load(Ordering::SeqCst)), (1, 0), "the redial bound the relay-only endpoint");
        let json = journal.snapshot_json(0);
        assert!(json.contains("relay_only endpoint"), "{json}");
        assert!(json.contains("relay_only=true"), "the dial says it was relay-only: {json}");
        assert_eq!(tunnel.strikes.unreached(&tunnel.remote.id, SystemTime::now()), None, "the relay redial got through, so the strike stands");
    }

    /// Once the quarantine is over the next redial binds an endpoint that may use
    /// direct paths again, even though the connection before it closed cleanly.
    #[tokio::test]
    async fn the_next_redial_after_the_quarantine_binds_a_direct_capable_endpoint() {
        let relay_only_binds = Arc::new(AtomicUsize::new(0));
        let plain_binds = Arc::new(AtomicUsize::new(0));
        let (r, p) = (relay_only_binds.clone(), plain_binds.clone());
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream_edited(move |t| {
            t.relay_only_rebuild = Some(relay_only_counter(r));
            t.rebuild = counting_rebuild(p);
            t.strikes = short_ladder(Duration::from_millis(700));
        })
        .await;
        run_uplink_dead(&tunnel).await;
        let first = tunnel.connection().await.expect("relay-only redial");
        assert_eq!(relay_only_binds.load(Ordering::SeqCst), 1);
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert!(!tunnel.quarantined());
        tunnel.invalidate(first.stable_id(), "test").await;
        tunnel.connection().await.expect("direct-capable redial");
        assert_eq!((relay_only_binds.load(Ordering::SeqCst), plain_binds.load(Ordering::SeqCst)), (1, 1));
        let json = journal.snapshot_json(0);
        assert!(json.contains("end direct allowed again"), "{json}");
        assert!(json.contains("relay_only=false"), "{json}");
    }

    /// A phone that loses its network looks deaf on a direct path too (Z Flip4,
    /// 2026-12-03). A deaf path still redials over the relay, so a redial that
    /// reaches nothing takes the strike back and the next attempt may go direct.
    #[tokio::test]
    async fn a_redial_that_reaches_nothing_takes_the_strike_back() {
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream_edited(|t| {
            t.attempt_timeouts = (Duration::from_secs(1), Duration::from_secs(5));
            t.relay_only_rebuild = Some(offline_relay_only_rebuild());
        })
        .await;
        run_uplink_dead(&tunnel).await;
        assert!(tunnel.quarantined());
        tunnel.connection().await.expect("the second attempt is direct again");
        assert_eq!((tunnel.path_stage(), tunnel.strikes.count(&tunnel.remote.id)), (Stage::Clear, 0));
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"path_quarantine\",\"d\":\"withdrawn strikes=0 why=redial reached nothing\""), "{json}");
        assert!(json.contains("end direct allowed again") && json.contains("relay_only=false"), "{json}");
    }

    /// A direct path that stops bringing anything in (`dead`) is as deaf as one
    /// that acknowledges nothing.
    #[tokio::test]
    async fn a_silent_downlink_on_a_direct_path_is_a_strike_too() {
        let (tunnel, gate, _held, journal) = tunnel_with_open_stream().await;
        gate.store(false, Ordering::SeqCst);
        for _ in 0..TICKS_TO_DEAD {
            tunnel.watchdog_tick().await;
        }
        assert!(tunnel.quarantined());
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"d\":\"start secs=600 after=dead strike=1\""), "{json}");
    }

    fn short_ladder(rung: Duration) -> Arc<PathStrikes> {
        Arc::new(PathStrikes::with_ladder([rung; 4]))
    }

    /// A tunnel on a direct path whose PC has `strikes` rungs behind it and owes a probation.
    async fn tunnel_on_probation(strikes: usize) -> (Arc<Tunnel>, TcpStream, Arc<Journal>) {
        let (tunnel, _gate, held, journal) = tunnel_with_open_stream_edited(|t| t.strikes = short_ladder(Duration::from_millis(1))).await;
        for _ in 0..strikes {
            tunnel.strikes.strike(&tunnel.remote.id, SystemTime::now()).expect("a rung");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(tunnel.path_stage(), Stage::Probation);
        (tunnel, held, journal)
    }

    /// Two minutes of acknowledged traffic on the direct path clear one strike,
    /// not the whole ladder.
    #[tokio::test]
    async fn clean_probation_clears_a_strike() {
        let (tunnel, _held, journal) = tunnel_on_probation(2).await;
        let n = AtomicU64::new(0);
        let healthy = |_: &Connection| {
            let i = n.fetch_add(1, Ordering::SeqCst);
            Traffic { rx: i, sent: i, acked: i }
        };
        // The first tick is only the baseline.
        for _ in 0..PROBATION_TICKS {
            tunnel.watchdog_tick_with(&healthy).await;
        }
        assert_eq!(tunnel.strikes.count(&tunnel.remote.id), 2, "one tick short of the window");
        tunnel.watchdog_tick_with(&healthy).await;
        assert_eq!(tunnel.strikes.count(&tunnel.remote.id), 1);
        assert_eq!(tunnel.path_stage(), Stage::Clear, "direct stays");
        assert!(tunnel.conn.lock().await.conn.is_some(), "on the same connection");
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"path_probation\",\"d\":\"pass strikes=1\""), "{json}");
    }

    /// On probation a direct path gets 6s without an acknowledgement, and losing
    /// it climbs a rung.
    #[tokio::test]
    async fn a_failed_probation_is_dropped_sooner_and_climbs_a_rung() {
        let (tunnel, _held, journal) = tunnel_on_probation(1).await;
        let conn = tunnel.connection().await.expect("cached");
        let base = read_traffic(&conn);
        for n in 0..4u64 {
            tunnel.watchdog_tick_with(&|_| Traffic { rx: base.rx + n * 3, sent: base.sent + n, acked: base.acked }).await;
        }
        assert!(tunnel.conn.lock().await.conn.is_none(), "dropped on the third unacknowledged tick");
        assert_eq!(tunnel.strikes.count(&tunnel.remote.id), 2);
        let json = journal.snapshot_json(0);
        assert!(json.contains("\"k\":\"uplink_dead\",\"d\":\"secs=6 "), "{json}");
        assert!(json.contains("after=uplink_dead strike=2 probation=failed"), "{json}");
    }

    /// A tunnel restarted for the same PC keeps its strikes; the ladder is only
    /// this process's memory, so a new app process starts with none.
    #[tokio::test]
    async fn strikes_reset_on_process_restart() {
        // The second half runs this test again in a process of its own.
        const RESTARTED_FOR: &str = "CC_TEST_PATH_STRIKES_PC";
        if let Ok(pc) = std::env::var(RESTARTED_FOR) {
            let pc = pc.parse().expect("an endpoint id");
            assert_eq!(path_strikes::global().stage(&pc, SystemTime::now()), Stage::Clear, "a new process starts clean");
            return;
        }
        let (server, _) = pong_server().await;
        let tunnel = || async { Tunnel::new(Endpoint::builder(presets::Minimal).bind().await.expect("bind"), server.clone(), minimal_rebuild()) };
        let first = tunnel().await;
        first.strike_direct(&first.score, "uplink_dead");
        drop(first);
        let restarted = tunnel().await;
        assert!(restarted.quarantined(), "the same process remembers");
        let new_process = std::process::Command::new(std::env::current_exe().expect("this test binary"))
            .args(["--exact", "iroh_tunnel::tests::strikes_reset_on_process_restart"])
            .env(RESTARTED_FOR, server.id.to_string())
            .output()
            .expect("run it again");
        let said = String::from_utf8_lossy(&new_process.stdout);
        assert!(new_process.status.success() && said.contains("1 passed"), "{said}");
    }

    /// `relay_only_if` is what `bind_endpoint(true)` applies: an endpoint with no
    /// IP transport has no direct address to offer or to dial from.
    #[tokio::test]
    async fn a_relay_only_endpoint_has_no_direct_addresses() {
        // A relay that never answers: the endpoint only needs one transport to bind.
        let builder = || {
            let relay: RelayUrl = "https://relay.invalid./".parse().expect("url");
            Endpoint::builder(presets::Minimal).relay_mode(iroh::RelayMode::Custom(iroh::RelayMap::from(relay)))
        };
        let plain = relay_only_if(builder(), false).bind().await.expect("bind");
        assert!(plain.addr().ip_addrs().count() > 0, "a plain endpoint listens on IP");
        let relay_only = relay_only_if(builder(), true).bind().await.expect("bind");
        assert_eq!(relay_only.addr().ip_addrs().count(), 0);
    }

    fn state_of(json: &str) -> (bool, u64) {
        assert!(json.starts_with("{\"v\":1,\"up\":"), "{json}");
        let up = json.contains("\"up\":true");
        let down_ms = json.split("\"down_ms\":").nth(1).expect("down_ms").split([',', '}']).next().expect("value").parse().expect("number");
        (up, down_ms)
    }

    /// What the page's strip reads: down until the first dial lands, up while a
    /// connection works, down again the moment it is dropped, up after a redial.
    #[tokio::test]
    async fn the_link_state_is_down_before_the_first_dial_up_after_it_and_down_after_a_drop() {
        let (server, _) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        assert!(!state_of(&tunnel.link_state_json()).0, "no dial yet");
        ping(port).await;
        assert_eq!(state_of(&tunnel.link_state_json()), (true, 0));
        let id = tunnel.conn.lock().await.conn.as_ref().expect("conn").stable_id();
        tunnel.invalidate(id, "test drop").await;
        assert!(!state_of(&tunnel.link_state_json()).0, "a dropped connection is a link that is down");
        ping(port).await;
        assert_eq!(state_of(&tunnel.link_state_json()), (true, 0), "the redial brings it back");
    }

    /// A connection the PC closed on its own is down for the strip at once, though
    /// nobody asked for the connection since.
    #[tokio::test]
    async fn a_connection_closed_by_the_pc_reads_as_down_without_a_request() {
        let (server, _) = pong_server().await;
        let (tunnel, port) = tunnel_to(server).await;
        ping(port).await;
        let conn = tunnel.conn.lock().await.conn.clone().expect("conn");
        conn.close(VarInt::from_u32(0), b"gone");
        assert!(!state_of(&tunnel.link_state_json()).0);
    }

    /// The failed dial keeps the link down and the time it has been down counts up.
    #[tokio::test]
    async fn a_failed_dial_keeps_the_link_down_and_the_down_time_counts() {
        let (server, _) = pong_server().await;
        let dead = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        dead.close().await;
        let rebuild: Rebuild = Box::new(|| Box::pin(async { Err("no sockets".to_string()) }));
        let clock_ms = Arc::new(AtomicU64::new(1_000_000));
        let c = clock_ms.clone();
        let (tunnel, _port, _) = private_tunnel(dead, server, rebuild, |t| {
            t.clock = Arc::new(move || UNIX_EPOCH + Duration::from_millis(c.load(Ordering::SeqCst)));
            t.link_down_since.store(1_000_000, Ordering::SeqCst);
        })
        .await;
        assert!(tunnel.connection().await.is_err());
        clock_ms.store(1_007_500, Ordering::SeqCst);
        assert_eq!(state_of(&tunnel.link_state_json()), (false, 7_500));
    }

    /// The strip's question is answered on the journal port, with the same CORS
    /// header as the journal, and never dials.
    #[tokio::test]
    async fn the_journal_port_answers_the_link_state_on_its_own_path_and_the_journal_elsewhere() {
        let (server, accepted) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let tunnel = Arc::new(Tunnel::new(client, server, minimal_rebuild()));
        let (main, journal) = listener_pair(&tunnel).await;
        let running = running_on_with_journal(tunnel, main, journal);
        let journal_port = running.journal_port.expect("journal port");
        let state = raw_exchange(journal_port, &[b"GET /__tunnel/state HTTP/1.1\r\nHost: x\r\n\r\n"]).await;
        assert!(state.starts_with("HTTP/1.1 200 OK\r\n"), "{state}");
        assert!(state.contains("Access-Control-Allow-Origin: http://127.0.0.1:"), "{state}");
        assert!(state.contains("Cache-Control: no-store\r\n"), "{state}");
        let body = state.split("\r\n\r\n").nth(1).expect("body");
        assert!(body.starts_with("{\"v\":1,\"up\":false,\"down_ms\":"), "{body}");
        let events = raw_exchange(journal_port, &[b"GET / HTTP/1.1\r\nHost: x\r\n\r\n"]).await;
        assert!(events.split("\r\n\r\n").nth(1).expect("body").contains("\"events\""), "{events}");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(accepted.load(Ordering::SeqCst), 0);
        running.shutdown().await;
    }

    /// A clock that runs `offset_s` seconds ahead of the real one: lets a test
    /// close a 5-minute scoreboard window without waiting for it.
    fn shifted_clock(offset_s: Arc<AtomicU64>) -> Clock {
        Arc::new(move || SystemTime::now() + Duration::from_secs(offset_s.load(Ordering::SeqCst)))
    }

    /// A clock that stands still until `offset_s` moves it, with both score windows
    /// opened at that same instant: `win_s` is then exactly the offset however long
    /// the run really takes. Under `shifted_clock` half a second of real time
    /// already rounds it up by one.
    fn hold_clock(t: &mut Tunnel, offset_s: Arc<AtomicU64>) {
        let base = SystemTime::now();
        t.clock = Arc::new(move || base + Duration::from_secs(offset_s.load(Ordering::SeqCst)));
        t.score = Score::new(ms_of(base));
        t.session_score = Score::session(ms_of(base));
    }

    /// One window of a real run reaches the journal as one `score` line that
    /// carries what the tunnel did in it: the dial, the uplink drop with its cause,
    /// the strike for the direct path and the paths it sat on.
    #[tokio::test]
    async fn a_window_that_ran_its_length_is_journaled_as_one_score_line() {
        let offset = Arc::new(AtomicU64::new(0));
        let o = offset.clone();
        let (tunnel, _gate, _held, journal) = tunnel_with_open_stream_edited(move |t| hold_clock(t, o)).await;
        run_uplink_dead(&tunnel).await;
        tunnel.flush_score(true);
        assert!(!journal.snapshot_json(0).contains("\"k\":\"score\""), "a window that has not run its length is not closed");
        offset.store(305, Ordering::SeqCst);
        tunnel.flush_score(true);
        let json = journal.snapshot_json(0);
        assert_eq!(json.matches("\"k\":\"score\"").count(), 1, "{json}");
        for want in ["win_s=305", "conn=z0", "conns=1", "uplink:1", "direct_strikes=1", "alpn=0"] {
            assert!(json.contains(want), "{want} missing: {json}");
        }
        tunnel.flush_score(true);
        assert_eq!(journal.snapshot_json(0).matches("\"k\":\"score\"").count(), 1, "the next window starts empty");
    }

    /// A connection that closed by itself is a drop with the cause the scoreboard
    /// can tell apart from the watchdog's own verdicts.
    #[tokio::test]
    async fn a_connection_the_pc_closed_counts_as_a_net_drop_and_a_wake_up_as_an_app_drop() {
        let offset = Arc::new(AtomicU64::new(0));
        let o = offset.clone();
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let (tunnel, _, journal) = private_tunnel(client, server, minimal_rebuild(), move |t| t.clock = shifted_clock(o)).await;
        let conn = tunnel.connection().await.expect("first dial");
        conn.close(VarInt::from_u32(0), b"gone");
        tunnel.connection().await.expect("redial after the PC's close");
        stale(&tunnel);
        tunnel.connection().await.expect("redial after the freeze");
        offset.store(305, Ordering::SeqCst);
        tunnel.flush_score(false);
        let json = journal.snapshot_json(0);
        assert!(json.contains("drops=net:1,quiet:0,uplink:0,idle:0,app:1"), "{json}");
        assert!(json.contains("conns=3"), "{json}");
    }

    /// The page going hidden asks the tunnel to close the window now; the line
    /// waits in the journal, and a state request does not close it.
    #[tokio::test]
    async fn the_journal_port_closes_the_score_window_when_the_page_asks() {
        let (server, _) = pong_server().await;
        let client = Endpoint::builder(presets::Minimal).bind().await.expect("client bind");
        let mut tunnel = Tunnel::new(client, server, minimal_rebuild());
        let journal = Arc::new(Journal::new());
        tunnel.journal = journal.clone();
        let offset = Arc::new(AtomicU64::new(60));
        hold_clock(&mut tunnel, offset);
        let tunnel = Arc::new(tunnel);
        let (main, journal_listener) = listener_pair(&tunnel).await;
        let running = running_on_with_journal(tunnel, main, journal_listener);
        let journal_port = running.journal_port.expect("journal port");
        let state = raw_exchange(journal_port, &[b"GET /__tunnel/state HTTP/1.1\r\nHost: x\r\n\r\n"]).await;
        assert!(state.contains("\"up\":"), "{state}");
        assert!(!journal.snapshot_json(0).contains("\"k\":\"score\""), "a state request leaves the window open");
        let answer = raw_exchange(journal_port, &[b"GET /__tunnel/score HTTP/1.1\r\nHost: x\r\n\r\n"]).await;
        assert!(answer.contains("\"up\":"), "the score request answers with the link state: {answer}");
        let json = journal.snapshot_json(0);
        assert_eq!(json.matches("\"k\":\"score\"").count(), 1, "{json}");
        assert!(json.contains("win_s=60"), "{json}");
        running.shutdown().await;
    }

    /// The audit's resume dials took 30-80s. One `connection()` call is two
    /// attempts and a rebind; the first attempt is a few seconds because a
    /// healthy dial is a few hundred milliseconds, and the whole call stays well
    /// under a minute, so a dial that cannot connect fails (and every request
    /// queued behind it with it) instead of holding the lock.
    #[test]
    fn one_dial_call_is_bounded_to_seconds_not_minutes() {
        assert!(ATTEMPT_TIMEOUT <= Duration::from_secs(3), "{ATTEMPT_TIMEOUT:?}");
        assert!(RETRY_ATTEMPT_TIMEOUT > ATTEMPT_TIMEOUT, "the retry keeps its longer budget for a slow link");
        let worst = ATTEMPT_TIMEOUT + REBIND_TIMEOUT + RETRY_ATTEMPT_TIMEOUT + NETWORK_CHANGE_TIMEOUT + REMOTE_INFO_TIMEOUT;
        assert!(worst <= Duration::from_secs(19), "{worst:?}");
    }
