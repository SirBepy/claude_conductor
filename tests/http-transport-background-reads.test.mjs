import { describe, it, expect, beforeEach, vi } from "vitest";

// The phone's transport hands a caller's `background` to the request, so a read nobody waits on is
// never tracked and cannot raise "Waiting for your PC". A routed case that drops the option passes
// every call-site test and still raises the strip.

const { trackRequest } = vi.hoisted(() => ({ trackRequest: vi.fn(() => () => {}) }));
vi.mock("../src/shared/connection-state.ts", async (importOriginal) => ({ ...(await importOriginal()), trackRequest }));

const { HttpTransport } = await import("../src/shared/http-transport.ts");

beforeEach(() => {
  trackRequest.mockClear();
  globalThis.fetch = vi.fn(async () => ({ ok: true, headers: new Headers(), json: async () => ({ ok: true }) }));
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.location = { protocol: "https:", host: "pc.tail.ts.net" };
  globalThis.window = {};
});

/** Every command a page fires with `{ background: true }` that is not in BACKGROUND_READS. */
const COMMANDS = [
  "get_sub_brief", "list_session_images", "list_chat_questions", "list_done_history", "list_previews",
  "list_message_drafts", "load_history_page", "answers_state", "picks_state", "load_dashboard_digest",
  "context_status", "get_settings", "read_image_file",
];

describe("HttpTransport background reads", () => {
  it.each(COMMANDS)("%s is untracked when the caller says background", async (command) => {
    await new HttpTransport().call(command, { sessionId: "s1" }, { background: true });
    expect(globalThis.fetch).toHaveBeenCalled();
    expect(trackRequest).not.toHaveBeenCalled();
  });

  it("still tracks a read the user waits on", async () => {
    await new HttpTransport().call("list_done_history", { sessionId: "s1" });
    expect(trackRequest).toHaveBeenCalledTimes(1);
  });
});
