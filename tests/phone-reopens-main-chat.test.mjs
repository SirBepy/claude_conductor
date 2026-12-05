// A phone can put a project's main chat away, so it has the way back too: it reads the put-away
// rows from the PC, reopens, and answers "Continue the plan?" (2026-12-05: with no door, the phone
// started an empty second main chat and the old chat's subs could not be reached).

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

const invoke = vi.fn(async () => []);
vi.mock("../src/shared/ipc.ts", () => ({ invoke }));
vi.mock("../src/shared/transport.ts", async (original) => ({ ...(await original()), isRemote: () => true }));

const { HttpTransport } = await import("../src/shared/http-transport.ts");
const { readPutAway } = await import("../src/views/sessions/put-away.ts");
const { asksContinuePlan } = await import("../src/views/sessions/continue-plan.ts");
const { adoptSubchatsOn } = await import("../src/views/sessions/permission-modal/gating.ts");

beforeEach(() => { invoke.mockReset(); invoke.mockImplementation(async () => [{ session_id: "main" }]); });

describe("the phone's reopen doors", () => {
  it("sends the four calls to the PC", async () => {
    const transport = new HttpTransport();
    const rpc = vi.spyOn(transport, "rpc").mockImplementation(async () => ({}));

    await transport.call("list_put_away");
    await transport.call("reopen_main_chat", { sessionId: "main" });
    await transport.call("put_away_paused", { sessionId: "main" });
    await transport.call("resume_paused", { sessionId: "main", end: ["sub"] });

    expect(rpc.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["list_put_away", null],
      ["reopen_main_chat", { session_id: "main" }],
      ["put_away_paused", { session_id: "main" }],
      ["resume_paused", { session_id: "main", end: ["sub"] }],
    ]);
  });

  it("reads the put-away rows, and asks again only when the listed chats changed", async () => {
    const listed = (...ids) => Promise.resolve(ids.map((session_id) => ({ session_id })));

    expect(await readPutAway(true, listed("a", "b"))).toEqual([{ session_id: "main" }]);
    expect(await readPutAway(true, listed("b", "a"))).toEqual([{ session_id: "main" }]);
    expect(invoke).toHaveBeenCalledTimes(1);

    await readPutAway(true, listed("a", "b", "main"));
    expect(invoke).toHaveBeenCalledTimes(2);

    // A sub inside the hidden family can finish with the listing unchanged: the read ages out.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    await readPutAway(true, listed("a", "b", "main"));
    expect(invoke).toHaveBeenCalledTimes(3);
    now.mockRestore();
  });

  it('draws "Continue the plan?" for a reopened main chat', () => {
    adoptSubchatsOn("main");
    expect(asksContinuePlan({ session_id: "main", subchat_of: null, hidden_at: null, ended_at: null, machine: null })).toBe(true);
  });
});
