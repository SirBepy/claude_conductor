import { describe, it, expect, beforeEach, vi } from "vitest";

// The main chat dashboard's reads and card actions on the phone: without a case in
// HttpTransport's switch each one throws RemoteUnavailableError there, and without a
// GLOBAL_EVENT_MAP entry the phone's listen is a silent no-op.

const { HttpTransport, isReadOnlyMethod } = await import("../src/shared/http-transport.ts");
const { GLOBAL_KEBAB_EVENTS } = await import("../src/shared/global-stream.ts");

function makeLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
  globalThis.fetch = fetchMock;
  globalThis.localStorage = makeLocalStorage();
  globalThis.location = { protocol: "https:", host: "pc.tail.ts.net" };
  globalThis.window = {};
});

const CASES = [
  ["answers_state", { sessionId: "s1" }, { session_id: "s1" }],
  ["feed_mark", { sessionId: "s1", keys: ["a"], state: "dismissed" }, { session_id: "s1", keys: ["a"], state: "dismissed" }],
  ["feed_context", { sessionId: "s1", key: "t1", before: 2, limit: 4 }, { session_id: "s1", key: "t1", before: 2, limit: 4 }],
  ["load_dashboard_digest", { sessionId: "s1", cwd: "C:/p", beforeSeq: 9 }, { session_id: "s1", cwd: "C:/p", before_seq: 9 }],
  ["load_dashboard_digest", { sessionId: "s1" }, { session_id: "s1", cwd: null, before_seq: null }],
  ["picks_state", { sessionId: "s1" }, { session_id: "s1" }],
  ["picks_review", { sessionId: "s1", id: "P1", action: "overrule", instead: "b" }, { session_id: "s1", id: "P1", action: "overrule", instead: "b" }],
  ["chat_quick_view", { sessionId: "s1", view: "plan" }, { session_id: "s1", view: "plan" }],
  ["start_queued_sub", { sessionId: "s1" }, { session_id: "s1" }],
  ["drop_queued_sub", { sessionId: "s1" }, { session_id: "s1" }],
];

describe("HttpTransport - main chat dashboard calls", () => {
  it.each(CASES)("%s reaches the PC", async (method, args, params) => {
    await new HttpTransport().call(method, args);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ method, params });
  });

  it("only the reads may be retried", () => {
    for (const m of ["answers_state", "feed_context", "load_dashboard_digest", "picks_state", "chat_quick_view"]) {
      expect(isReadOnlyMethod(m), m).toBe(true);
    }
    for (const m of ["feed_mark", "picks_review", "start_queued_sub", "drop_queued_sub"]) {
      expect(isReadOnlyMethod(m), m).toBe(false);
    }
  });

  it("listens for the Test progress and Autopilot picks frames", () => {
    expect(GLOBAL_KEBAB_EVENTS.has("test-progress")).toBe(true);
    expect(GLOBAL_KEBAB_EVENTS.has("autopilot-picks-changed")).toBe(true);
  });
});
