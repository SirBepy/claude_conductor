import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Journal 2026-12-01: after a flapping stretch a dropped stream waited up to 30s
// before it was opened again, although the tunnel redials in a fraction of a
// second, so the page sat on "Reconnecting" for minutes. The reopen delay of the
// global stream and of every chat stream now doubles from 1s only up to 2s.

const { HttpTransport, REMOTE_TOKEN_KEY } = await import("../src/shared/http-transport.ts");
const { resetTransportForTests } = await import("../src/shared/transport.ts");
const { nextStreamRetryDelay, STREAM_RETRY_BASE_MS, STREAM_RETRY_CAP_MS } = await import("../src/shared/global-stream.ts");
const conn = await import("../src/shared/connection-state.ts");

let sockets;
class MockWebSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.close = vi.fn();
    this.send = vi.fn();
    sockets.push(this);
  }
}

function makeLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

let unlisten = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => [] });
  globalThis.WebSocket = MockWebSocket;
  globalThis.localStorage = makeLocalStorage();
  globalThis.location = { protocol: "https:", host: "127.0.0.1:27184" };
  globalThis.window = {};
  globalThis.localStorage.setItem(REMOTE_TOKEN_KEY, "tok");
  resetTransportForTests();
  conn.resetConnectionState();
});

afterEach(() => {
  unlisten();
  unlisten = () => {};
  vi.useRealTimers();
});

describe("the reopen delay of a dropped stream", () => {
  it("doubles from one second and stops at two", () => {
    let delay = STREAM_RETRY_BASE_MS;
    const seen = [];
    for (let i = 0; i < 8; i++) {
      seen.push(delay);
      delay = nextStreamRetryDelay(delay);
    }
    expect(seen).toEqual([1000, 2000, 2000, 2000, 2000, 2000, 2000, 2000]);
    expect(STREAM_RETRY_CAP_MS).toBeLessThanOrEqual(2_000);
  });

  it("reopens the global stream within two seconds however many opens failed before", async () => {
    unlisten = await new HttpTransport().listen("instances-changed", () => {});
    for (let drop = 0; drop < 8; drop++) {
      const before = sockets.length;
      sockets.at(-1).onclose();
      await vi.advanceTimersByTimeAsync(STREAM_RETRY_CAP_MS + 50);
      expect(sockets.length, `drop ${drop + 1} was not reopened inside the cap`).toBe(before + 1);
    }
  });

  it("reopens a chat stream within two seconds however many opens failed before", async () => {
    unlisten = await new HttpTransport().listen("chat:abc", () => {});
    const chatSockets = () => sockets.filter((s) => s.url.includes("/api/sessions/abc/stream"));
    for (let drop = 0; drop < 8; drop++) {
      const before = chatSockets().length;
      chatSockets().at(-1).onclose();
      await vi.advanceTimersByTimeAsync(STREAM_RETRY_CAP_MS + 50);
      expect(chatSockets().length, `drop ${drop + 1} was not reopened inside the cap`).toBe(before + 1);
    }
  });
});
