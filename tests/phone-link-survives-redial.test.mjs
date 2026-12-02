// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Plan B of the 2026-12-01 phone-link audit: a request the phone was waiting on
// continues after the tunnel redials, and the strip says "Reconnecting" only
// while the tunnel itself reports that no path to the PC works.
//   - the page marks the requests that may run twice (`X-Link-Replay`), which is
//     what lets the shell's tunnel send them again on the new connection;
//   - inside the shell a read waits long enough for that replay;
//   - the strip reads the tunnel's state instead of guessing from one failure.

const note = vi.fn();
let shell = true;
vi.mock("../src/shared/transport.ts", async (orig) => ({ ...(await orig()), isRemote: () => true }));
vi.mock("../src/shared/link-journal.ts", () => ({
  note: (...a) => note(...a),
  noteRequestFailure: () => {},
  tunnelJournalUrl: () => "http://127.0.0.1:27185/",
}));
vi.mock("../src/shared/mobile/android-shell.ts", () => ({ isAndroidShell: () => shell }));

const { HttpTransport, REMOTE_TOKEN_KEY, REPLAY_HEADER } = await import("../src/shared/http-transport.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const conn = await import("../src/shared/connection-state.ts");
const { mountReconnectStrip } = await import("../src/shared/reconnect-strip.ts");
const { readTunnelState } = await import("../src/shared/tunnel-state.ts");

const fetchMock = vi.fn();

function makeLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

const ok = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });

beforeEach(() => {
  shell = true;
  note.mockClear();
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
  globalThis.localStorage = makeLocalStorage();
  globalThis.localStorage.setItem(REMOTE_TOKEN_KEY, "tok");
  resetTransportForTests();
  conn.resetConnectionState();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("which requests carry the replay mark", () => {
  const sent = () => fetchMock.mock.calls.map(([url, init]) => ({ url, headers: init.headers, body: init.body }));

  it("marks a read RPC", async () => {
    fetchMock.mockResolvedValue(ok([]));
    await new HttpTransport().call("list_pending_prompts");
    expect(sent()[0].headers[REPLAY_HEADER]).toBe("1");
  });

  it("does not mark a write RPC, which may already have landed", async () => {
    fetchMock.mockResolvedValue(ok({}));
    await new HttpTransport().call("set_composer_draft", { sessionId: "s", text: "x" }).catch(() => {});
    const call = sent().find((c) => c.url === "/api/rpc");
    expect(call, "the write went out").toBeTruthy();
    expect(call.headers[REPLAY_HEADER]).toBeUndefined();
  });

  it("marks a send that carries a client_msg_id, and only that one", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    const t = new HttpTransport();
    await t.call("send_message", { sessionId: "s", blocks: [{ type: "text", text: "hi" }], clientMsgId: "m1" });
    await t.call("send_message", { sessionId: "s", blocks: [{ type: "text", text: "hi" }] });
    const sends = sent().filter((c) => c.url.endsWith("/send"));
    expect(sends[0].headers[REPLAY_HEADER]).toBe("1");
    expect(sends[1].headers[REPLAY_HEADER]).toBeUndefined();
  });
});

describe("how long a read waits", () => {
  const abortedAfter = async (ms) => {
    vi.useFakeTimers();
    let signal;
    fetchMock.mockImplementation((_url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    });
    const p = new HttpTransport().call("list_pending_prompts").catch(() => {});
    await vi.advanceTimersByTimeAsync(ms);
    const aborted = signal.aborted;
    fetchMock.mockImplementation(() => new Promise(() => {}));
    void p;
    return aborted;
  };

  it("gives up on silence at 15s outside the shell", async () => {
    shell = false;
    expect(await abortedAfter(16_000)).toBe(true);
  });

  it("waits through the tunnel's detection and replay inside the shell", async () => {
    shell = true;
    expect(await abortedAfter(16_000)).toBe(false);
    resetTransportForTests();
    expect(await abortedAfter(36_000)).toBe(true);
  });
});

describe("what the strip says while the tunnel is up or down", () => {
  it("shows nothing for a stream that reopens while the tunnel is up", () => {
    conn.markLiveUp();
    conn.markLiveDown();
    conn.reportTunnelState({ up: true, downMs: 0 });
    expect(conn.linkSnapshot().kind).toBe("ok");
  });

  it("shows nothing for a failed request while the tunnel is up", () => {
    conn.reportRequestFailure();
    conn.reportTunnelState({ up: true, downMs: 0 });
    expect(conn.linkSnapshot().kind).toBe("ok");
  });

  it("reads Reconnecting from the tunnel alone, counting from when the tunnel went down", () => {
    const now = Date.now();
    conn.reportTunnelState({ up: false, downMs: 7_000 }, now);
    expect(conn.linkSnapshot(now + 2_000)).toEqual({ kind: "reconnecting", elapsedMs: 9_000, cause: "tunnel" });
  });

  it("stops excusing failures once the tunnel has been up for a long time while nothing answers", () => {
    const now = Date.now();
    conn.reportRequestFailure(now);
    conn.reportTunnelState({ up: true, downMs: 0 }, now + conn.TUNNEL_UP_TRUST_MS);
    expect(conn.linkSnapshot(now + conn.TUNNEL_UP_TRUST_MS - 1).kind).toBe("ok");
    conn.reportTunnelState({ up: true, downMs: 0 }, now + conn.TUNNEL_UP_TRUST_MS + 1);
    expect(conn.linkSnapshot(now + conn.TUNNEL_UP_TRUST_MS + 1)).toMatchObject({ kind: "reconnecting", cause: "requests" });
  });

  it("still shows the old guess when the tunnel could not be asked", () => {
    conn.reportRequestFailure();
    conn.reportTunnelState(null);
    expect(conn.linkSnapshot()).toMatchObject({ kind: "reconnecting", cause: "requests" });
  });

  it("ignores a reading that is older than the trouble it was taken for", () => {
    const now = Date.now();
    conn.reportRequestFailure(now);
    conn.reportTunnelState({ up: true, downMs: 0 }, now);
    expect(conn.linkSnapshot(now + conn.TUNNEL_STATE_TTL_MS + 1)).toMatchObject({ kind: "reconnecting" });
  });

  it("asks for the state only while something looks wrong", () => {
    expect(conn.linkNeedsTunnelCheck()).toBe(false);
    conn.markLiveUp();
    expect(conn.linkNeedsTunnelCheck()).toBe(false);
    conn.markLiveDown();
    expect(conn.linkNeedsTunnelCheck()).toBe(true);
    conn.markLiveUp();
    expect(conn.linkNeedsTunnelCheck()).toBe(false);
    const tracker = { snapshot: () => ({ phase: "waiting", fraction: null, totalBytes: null }) };
    const done = conn.trackRequest("list_instances", tracker, Date.now() - conn.SLOW_REQUEST_MS - 1);
    expect(conn.linkNeedsTunnelCheck()).toBe(true);
    done();
  });
});

describe("the strip in the shell", () => {
  let unmount = () => {};
  const strip = () => document.querySelector(".reconnect-strip");
  const stateUrl = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("__tunnel/state"));

  beforeEach(() => {
    vi.useFakeTimers();
    unmount = mountReconnectStrip();
  });
  afterEach(() => unmount());

  it("stays hidden while the tunnel reports it is up, however long the stream has been down", async () => {
    fetchMock.mockResolvedValue(ok({ v: 1, up: true, down_ms: 0 }));
    conn.markLiveUp();
    conn.markLiveDown();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stateUrl().length).toBeGreaterThan(0);
    expect(stateUrl()[0]).toBe("http://127.0.0.1:27185/__tunnel/state");
    expect(strip()?.hidden).toBe(true);
  });

  it("shows Reconnecting only once the tunnel reports it is down", async () => {
    fetchMock.mockResolvedValue(ok({ v: 1, up: false, down_ms: 3_000 }));
    conn.markLiveUp();
    conn.markLiveDown();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(strip()?.hidden).toBe(false);
    expect(strip()?.textContent).toContain("Reconnecting to your PC");
    expect(note).toHaveBeenCalledWith("strip_show", expect.stringContaining("cause=tunnel"));
  });

  // A detached session leaves the page's sockets open (Bridge v2 round 9), so a
  // page that never asked while all looked well would never learn of it.
  it("asks only at the idle cadence while the link is fine", async () => {
    fetchMock.mockResolvedValue(ok({ v: 1, up: true, down_ms: 0 }));
    conn.markLiveUp();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stateUrl().length).toBeGreaterThan(0);
    expect(stateUrl().length).toBeLessThanOrEqual(5);
    expect(strip()?.hidden).toBe(true);
  });

  it("reads a missing or malformed answer as unknown, never as down", async () => {
    fetchMock.mockResolvedValueOnce(ok({ events: [] }));
    expect(await readTunnelState()).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error("refused"));
    expect(await readTunnelState()).toBeNull();
    fetchMock.mockResolvedValueOnce(ok({ v: 1, up: true, down_ms: 0 }));
    expect(await readTunnelState()).toEqual({ up: true, downMs: 0 });
    shell = false;
    expect(await readTunnelState()).toBeNull();
  });
});
