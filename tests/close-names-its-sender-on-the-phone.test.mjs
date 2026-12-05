// A phone's close is two RPCs. Both carry the gesture's name, so the PC's log says what sent a
// close that took a chat off screen.

// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/shared/ipc.ts", () => ({ invoke: vi.fn(async () => undefined) }));

const { HttpTransport } = await import("../src/shared/http-transport.ts");

describe("clear_session over HTTP", () => {
  it("passes the gesture on to both close RPCs and still reports a held close", async () => {
    const transport = new HttpTransport();
    const rpc = vi.spyOn(transport, "rpc").mockImplementation(async (method) => (method === "mark_session_ended" ? { held: true } : {}));

    const held = await transport.call("clear_session", { sessionId: "main", via: "row menu" });

    expect(held).toBe(true);
    expect(rpc.mock.calls).toEqual([
      ["end_session", { session_id: "main", via: "row menu" }],
      ["mark_session_ended", { session_id: "main", via: "row menu" }],
    ]);
  });
});
