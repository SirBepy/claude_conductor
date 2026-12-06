import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// HttpTransport is the browser/phone transport: it maps frontend command names
// onto the daemon's remote-access REST/WS server (see src/shared/http-transport.ts,
// selected by src/shared/transport.ts). Node env has no DOM globals, so we stub
// the few it touches.

const { getTransport, resetTransportForTests } = await import(
  "../src/shared/transport.ts"
);
const { HttpTransport, RemoteUnavailableError, REMOTE_TOKEN_KEY } = await import(
  "../src/shared/http-transport.ts"
);

let lastWs;
class MockWebSocket {
  constructor(url) {
    this.url = url;
    this.onmessage = null;
    this.close = vi.fn();
    lastWs = this;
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

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
  lastWs = undefined;
  globalThis.fetch = fetchMock;
  globalThis.WebSocket = MockWebSocket;
  globalThis.localStorage = makeLocalStorage();
  globalThis.location = { protocol: "https:", host: "pc.tail.ts.net" };
  globalThis.window = {};
  globalThis.localStorage.setItem(REMOTE_TOKEN_KEY, "tok123");
  resetTransportForTests();
});

/** Parsed JSON body of the Nth fetch call. */
function body(n = 0) {
  return JSON.parse(fetchMock.mock.calls[n][1].body);
}
function url(n = 0) {
  return fetchMock.mock.calls[n][0];
}
function headers(n = 0) {
  return fetchMock.mock.calls[n][1].headers;
}

describe("getTransport selection", () => {
  it("returns HttpTransport when window.__TAURI__ is absent", () => {
    expect(getTransport()).toBeInstanceOf(HttpTransport);
  });

  it("returns the Tauri transport (delegates to core.invoke) when __TAURI__ exists", async () => {
    const invoke = vi.fn().mockResolvedValue("ok");
    globalThis.window = { __TAURI__: { core: { invoke } } };
    resetTransportForTests();
    const res = await getTransport().call("some_command", { a: 1 });
    expect(invoke).toHaveBeenCalledWith("some_command", { a: 1 });
    expect(res).toBe("ok");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("HttpTransport.call mapping", () => {
  it("forwards list_instances to /api/rpc with null params and the bearer token", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ session_id: "s" }] });
    const out = await new HttpTransport().call("list_instances");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "list_instances", params: null });
    expect(headers().Authorization).toBe("Bearer tok123");
    expect(out).toEqual([{ session_id: "s" }]);
  });

  it("forwards ensure_jarvis_session to the rpc with null params", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ session_id: "jarvis-id" }) });
    const out = await new HttpTransport().call("ensure_jarvis_session");
    expect(body()).toEqual({ method: "ensure_jarvis_session", params: null });
    expect(out).toEqual({ session_id: "jarvis-id" });
  });

  it("reshapes respond_permission (deny) to request_id/allow", async () => {
    await new HttpTransport().call("respond_permission", {
      id: "req-1",
      behavior: "deny",
      message: "nope",
    });
    expect(body()).toEqual({
      method: "respond_permission",
      params: { request_id: "req-1", session_id: null, allow: false, message: "nope" },
    });
  });

  it("reshapes respond_permission (allow) carrying updatedInput", async () => {
    await new HttpTransport().call("respond_permission", {
      id: "req-2",
      behavior: "allow",
      updatedInput: { command: "ls" },
    });
    expect(body().params).toEqual({
      request_id: "req-2",
      session_id: null,
      allow: true,
      updated_input: { command: "ls" },
    });
  });

  // Multi-machine federation: session_id lets forward.rs route a mirrored
  // chat's answer to the owning peer - request_id alone names a prompt, not
  // a session.
  it("threads respond_permission's sessionId through as session_id", async () => {
    await new HttpTransport().call("respond_permission", {
      id: "req-3",
      sessionId: "sess-3",
      behavior: "deny",
      message: "nope",
    });
    expect(body().params.session_id).toBe("sess-3");
  });

  it("reshapes respond_question to request_id/answers", async () => {
    await new HttpTransport().call("respond_question", {
      id: "q-1",
      answers: { color: "blue" },
    });
    expect(body()).toEqual({
      method: "respond_question",
      params: { request_id: "q-1", session_id: null, answers: { color: "blue" }, skipped: false },
    });
  });

  it("threads respond_question's sessionId through as session_id", async () => {
    await new HttpTransport().call("respond_question", {
      id: "q-2",
      sessionId: "sess-2",
      answers: {},
    });
    expect(body().params.session_id).toBe("sess-2");
  });

  // todo 773: the caller reads this as "answer already delivered in-band" and
  // skips sending its own answer message, so the raw envelope (always truthy)
  // silently ate every answer submitted from a remote surface.
  it("unwraps respond_question's {ok, delivered} envelope to a bare false", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, delivered: false }) });
    const out = await new HttpTransport().call("respond_question", { id: "q-1", answers: {} });
    expect(out).toBe(false);
  });

  it("unwraps respond_question's envelope to true when a live waiter was resolved", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, delivered: true }) });
    const out = await new HttpTransport().call("respond_question", { id: "q-1", answers: {} });
    expect(out).toBe(true);
  });

  // A card that may be older than the PC's state asks with `requireOpen`, so its
  // answer is not sent on to a chat that already has one.
  it("throws for a question the daemon no longer holds, only to a caller that asked", async () => {
    const closed = { ok: true, json: async () => ({ ok: true, delivered: false, open: false }) };
    fetchMock.mockResolvedValue(closed);
    await expect(new HttpTransport().call("respond_question", { id: "q-1", answers: {}, requireOpen: true })).rejects.toThrow("already closed");
    expect(await new HttpTransport().call("respond_question", { id: "q-1", answers: {} })).toBe(false);
  });

  it("takes an answer with no open flag, from an older daemon, as accepted", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, delivered: false }) });
    expect(await new HttpTransport().call("respond_question", { id: "q-1", answers: {}, requireOpen: true })).toBe(false);
  });

  it("threads a real Skip through to the skipped flag", async () => {
    await new HttpTransport().call("respond_question", {
      id: "q-1",
      answers: {},
      skipped: true,
    });
    expect(body()).toEqual({
      method: "respond_question",
      params: { request_id: "q-1", session_id: null, answers: {}, skipped: true },
    });
  });

  it("send_message joins text blocks (dropping images) and hits the dedicated endpoint", async () => {
    const out = await new HttpTransport().call("send_message", {
      sessionId: "sess-9",
      cwd: "/x",
      blocks: [
        { type: "text", text: "hello" },
        { type: "image", mime: "image/png", data: "..." },
        { type: "text", text: "world" },
      ],
    });
    expect(url()).toBe("/api/sessions/sess-9/send");
    expect(body()).toEqual({ text: "hello\nworld" });
    expect(out).toBe("sess-9");
  });

  it("cancel_turn maps sessionId -> session_id", async () => {
    await new HttpTransport().call("cancel_turn", { sessionId: "sess-3" });
    expect(body()).toEqual({ method: "cancel_turn", params: { session_id: "sess-3" } });
  });

  // Phone Unfreeze used to throw RemoteUnavailableError here (no case), so
  // the chat-menu item and the composer's "Send now" both dead-ended.
  it("freeze_session / unfreeze_session map sessionId -> session_id", async () => {
    await new HttpTransport().call("freeze_session", { sessionId: "sess-f" });
    expect(body()).toEqual({ method: "freeze_session", params: { session_id: "sess-f" } });
    await new HttpTransport().call("unfreeze_session", { sessionId: "sess-f" });
    expect(body(1)).toEqual({ method: "unfreeze_session", params: { session_id: "sess-f" } });
  });

  it("carries the composer's skipContinue to the unfreeze ahead of a send", async () => {
    await new HttpTransport().call("unfreeze_session", { sessionId: "sess-k", skipContinue: true });
    expect(body()).toEqual({ method: "unfreeze_session", params: { session_id: "sess-k", skip_continue: true } });
  });

  it("cancel_turn carries onlyIfStalled and answers whether it interrupted", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, interrupted: false }) });
    const out = await new HttpTransport().call("cancel_turn", { sessionId: "sess-s", onlyIfStalled: true });
    expect(body()).toEqual({ method: "cancel_turn", params: { session_id: "sess-s", only_if_stalled: true } });
    expect(out).toBe(false);
  });

  it("maps load_history_page to the rpc with reshaped (snake_case) params", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ events: [], oldest_seq: 0, newest_seq: 0, has_more: false }),
    });
    await new HttpTransport().call("load_history_page", {
      sessionId: "sess-h",
      cwd: "/work",
      messageLimit: 20,
    });
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({
      method: "load_history_page",
      // The short inline tool preview is part of the phone's request: it keeps the page small over the relay.
      params: { session_id: "sess-h", cwd: "/work", before_seq: null, message_limit: 20, tool_preview_chars: 600 },
    });
  });

  it("sends the held icon hash with get_project_icon so an unchanged icon comes back without its body", async () => {
    await new HttpTransport().call("get_project_icon", { root: "/work", machineId: null, ifHash: "abc123" });
    expect(body()).toEqual({ method: "get_project_icon", params: { root: "/work", machine_id: null, if_hash: "abc123" } });
    await new HttpTransport().call("get_project_icon", { root: "/work" });
    expect(body(1).params.if_hash).toBeNull();
  });

  // Multi-machine federation: session_id lets forward.rs route a mirrored
  // chat's render ack / attachment read to the owning peer.
  it("forwards confirm_question_rendered with id and session_id", async () => {
    await new HttpTransport().call("confirm_question_rendered", { id: "q-9", sessionId: "sess-9" });
    expect(body()).toEqual({
      method: "confirm_question_rendered",
      params: { id: "q-9", session_id: "sess-9" },
    });
  });

  it("defaults confirm_question_rendered's session_id to null when omitted", async () => {
    await new HttpTransport().call("confirm_question_rendered", { id: "q-9" });
    expect(body().params.session_id).toBeNull();
  });

  it("forwards read_attachment with path and session_id", async () => {
    await new HttpTransport().call("read_attachment", { path: "/tmp/img.png", sessionId: "sess-7" });
    expect(body()).toEqual({
      method: "read_attachment",
      params: { path: "/tmp/img.png", session_id: "sess-7" },
    });
  });

  it("defaults read_attachment's session_id to null when omitted", async () => {
    await new HttpTransport().call("read_attachment", { path: "/tmp/img.png" });
    expect(body().params.session_id).toBeNull();
  });

  // A new chat the phone aims at another machine has only a `pending-*` id, so
  // the Mac needs the machine id to forward the upload and the re-read.
  it("forwards machine_id on paste_attachment and read_attachment for a pending chat", async () => {
    await new HttpTransport().call("paste_attachment", {
      sessionId: "pending-1-ab",
      base64Data: "QQ==",
      mime: "image/png",
      machineId: "mach-win",
    });
    expect(body()).toEqual({
      method: "paste_attachment",
      params: { session_id: "pending-1-ab", base64_data: "QQ==", mime: "image/png", machine_id: "mach-win" },
    });
    await new HttpTransport().call("read_attachment", { path: "/p.png", machineId: "mach-win" });
    expect(body(1).params).toEqual({ path: "/p.png", session_id: null, machine_id: "mach-win" });
  });

  it("leaves machine_id off attachment calls that name no machine", async () => {
    await new HttpTransport().call("paste_attachment", { sessionId: "s", base64Data: "QQ==", mime: "image/png" });
    expect(body().params).not.toHaveProperty("machine_id");
    await new HttpTransport().call("read_attachment", { path: "/p.png", machineId: null });
    expect(body(1).params).not.toHaveProperty("machine_id");
  });

  // Multi-machine federation: the phone's new-chat machine picker, mirroring
  // desktop's list_machines/list_machine_projects Tauri commands.
  it("forwards list_machines to the rpc with a null param", async () => {
    await new HttpTransport().call("list_machines");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "list_machines", params: null });
  });

  it("forwards list_machine_projects, mapping machineId -> machine_id", async () => {
    await new HttpTransport().call("list_machine_projects", { machineId: "mach-b" });
    expect(body()).toEqual({
      method: "list_machine_projects",
      params: { machine_id: "mach-b" },
    });
  });

  it("forwards list_machine_accounts and set_machine_project_account with snake_case params", async () => {
    await new HttpTransport().call("list_machine_accounts", { machineId: "mach-b", cwd: "C:/p" });
    expect(body()).toEqual({
      method: "list_machine_accounts",
      params: { machine_id: "mach-b", cwd: "C:/p" },
    });
    await new HttpTransport().call("set_machine_project_account", { machineId: "mach-b", cwd: "C:/p", accountId: "a1" });
    expect(body(1)).toEqual({
      method: "set_machine_project_account",
      params: { machine_id: "mach-b", cwd: "C:/p", account_id: "a1" },
    });
  });

  it("throws RemoteUnavailableError for commands with no remote path", async () => {
    // poll_now is a CDP scrape that only the desktop app process can run.
    await expect(new HttpTransport().call("poll_now", {})).rejects.toBeInstanceOf(
      RemoteUnavailableError,
    );
  });

  it("forwards get_settings to the rpc with a null param (settings served from the daemon)", async () => {
    await new HttpTransport().call("get_settings");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "get_settings", params: null });
  });

  it("forwards get_history to the rpc with a null limit (usage history from the daemon db)", async () => {
    await new HttpTransport().call("get_history");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({
      method: "get_history",
      params: { limit: null, since: null, until: null, account_id: null },
    });
  });

  it("forwards the get_history since/until slice and the get_history_meta range", async () => {
    await new HttpTransport().call("get_history", { since: 100, until: 200 });
    expect(body()).toEqual({
      method: "get_history",
      params: { limit: null, since: 100, until: 200, account_id: null },
    });
    await new HttpTransport().call("get_history_meta", { since: 100, until: 200 });
    expect(url()).toBe("/api/rpc");
    expect(body(1)).toEqual({ method: "get_history_meta", params: { since: 100, until: 200 } });
  });

  it("forwards get_token_history to the rpc, defaulting since to all history", async () => {
    await new HttpTransport().call("get_token_history");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "get_token_history", params: { since: 0 } });
  });

  it("forwards the get_token_history since window through to the rpc", async () => {
    await new HttpTransport().call("get_token_history", { since: 1756000000 });
    expect(body()).toEqual({
      method: "get_token_history",
      params: { since: 1756000000 },
    });
  });

  it("forwards get_active_sessions to the rpc", async () => {
    await new HttpTransport().call("get_active_sessions");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "get_active_sessions", params: null });
  });

  it("forwards list_previews to the rpc with a null param", async () => {
    await new HttpTransport().call("list_previews");
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "list_previews", params: null });
  });

  it("forwards get_preview with the snapshot id", async () => {
    await new HttpTransport().call("get_preview", { id: "prev-1" });
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "get_preview", params: { id: "prev-1" } });
  });

  it("routes list_previews by session id so a mirrored chat reaches its host", async () => {
    await new HttpTransport().call("list_previews", { sessionId: "s1" });
    expect(body()).toEqual({ method: "list_previews", params: { session_id: "s1" } });
  });

  it("routes get_preview by session id too", async () => {
    await new HttpTransport().call("get_preview", { id: "prev-1", sessionId: "s1" });
    expect(body()).toEqual({ method: "get_preview", params: { id: "prev-1", session_id: "s1" } });
  });

  it("forwards the archived version a get_preview names", async () => {
    await new HttpTransport().call("get_preview", { id: "prev-1", sessionId: "s1", version: 3 });
    expect(body()).toEqual({ method: "get_preview", params: { id: "prev-1", session_id: "s1", version: 3 } });
  });

  it("forwards read_image_file with the chat's session id", async () => {
    await new HttpTransport().call("read_image_file", { path: "C:/p/a.png", sessionId: "s1" });
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "read_image_file", params: { path: "C:/p/a.png", session_id: "s1" } });
  });

  it("sends a null session id for a read_image_file with no chat", async () => {
    await new HttpTransport().call("read_image_file", { path: "C:/p/a.png" });
    expect(body()).toEqual({ method: "read_image_file", params: { path: "C:/p/a.png", session_id: null } });
  });

  it("throws on a non-ok HTTP response", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
    await expect(new HttpTransport().call("list_instances")).rejects.toThrow("403");
  });

  // Session-statusbar chips + location-picker scan (confirmed root cause of
  // the phone's forever-loading branch/commits/dirty/servers chips and the
  // "Open .claude" modal's raw exception string: these commands fell through
  // to the default branch and rejected with RemoteUnavailableError).
  it("forwards get_git_info to the rpc with cwd", async () => {
    await new HttpTransport().call("get_git_info", { cwd: "/repo" });
    expect(url()).toBe("/api/rpc");
    expect(body()).toEqual({ method: "get_git_info", params: { cwd: "/repo" } });
  });

  it("forwards get_git_dirty to the rpc with cwd", async () => {
    await new HttpTransport().call("get_git_dirty", { cwd: "/repo" });
    expect(body()).toEqual({ method: "get_git_dirty", params: { cwd: "/repo" } });
  });

  it("forwards get_commit_sync to the rpc with cwd", async () => {
    await new HttpTransport().call("get_commit_sync", { cwd: "/repo" });
    expect(body()).toEqual({ method: "get_commit_sync", params: { cwd: "/repo" } });
  });

  it("forwards list_project_servers to the rpc with cwd", async () => {
    await new HttpTransport().call("list_project_servers", { cwd: "/repo" });
    expect(body()).toEqual({ method: "list_project_servers", params: { cwd: "/repo" } });
  });

  it("forwards list_ai_todos and count_ai_todos to the rpc with cwd, session id snake-cased for a mirrored chat", async () => {
    await new HttpTransport().call("list_ai_todos", { cwd: "/repo" });
    await new HttpTransport().call("count_ai_todos", { cwd: "/repo" });
    await new HttpTransport().call("count_ai_todos", { cwd: "/repo", sessionId: "s1" });
    expect(body(0)).toEqual({ method: "list_ai_todos", params: { cwd: "/repo" } });
    expect(body(1)).toEqual({ method: "count_ai_todos", params: { cwd: "/repo" } });
    expect(body(2)).toEqual({ method: "count_ai_todos", params: { cwd: "/repo", session_id: "s1" } });
  });

  it("maps enable_skill_here to the narrow scope add, then a restart for a live chat", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ restarted: true }) });
    const restarted = await new HttpTransport().call("enable_skill_here", { projectDir: "/repo", key: "figma-tiles", sessionId: "s1" });
    expect(restarted).toBe(true);
    expect(body(0)).toEqual({
      method: "add_project_to_skill_scope",
      params: { project_dir: "/repo", key: "figma-tiles", session_id: "s1" },
    });
    expect(body(1)).toEqual({ method: "restart_session_process", params: { session_id: "s1" } });
  });

  it("enable_skill_here for a draft adds the project to the scope and restarts nothing", async () => {
    const restarted = await new HttpTransport().call("enable_skill_here", { projectDir: "/repo", key: "figma-tiles", sessionId: null });
    expect(restarted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(body(0).method).toBe("add_project_to_skill_scope");
    expect(body(0).params.session_id).toBeNull();
  });

  it("forwards the Backlog panel's reads to the same-named rpcs, session id snake-cased for a mirrored chat", async () => {
    await new HttpTransport().call("list_ai_backlog", { cwd: "/repo" });
    await new HttpTransport().call("list_ai_backlog", { cwd: "/repo", sessionId: "s1" });
    await new HttpTransport().call("read_ai_todo", { cwd: "/repo", id: "pc-0007" });
    await new HttpTransport().call("read_ai_todo", { cwd: "/repo", id: "pc-0007", sessionId: "s1" });
    expect(body(0)).toEqual({ method: "list_ai_backlog", params: { cwd: "/repo" } });
    expect(body(1)).toEqual({ method: "list_ai_backlog", params: { cwd: "/repo", session_id: "s1" } });
    expect(body(2)).toEqual({ method: "read_ai_todo", params: { cwd: "/repo", id: "pc-0007" } });
    expect(body(3)).toEqual({ method: "read_ai_todo", params: { cwd: "/repo", id: "pc-0007", session_id: "s1" } });
  });

  it("never maps the Backlog panel's writes: they are desktop-pipe only", async () => {
    for (const cmd of ["ai_todo_archive", "ai_todo_unarchive", "ai_todo_plan_move", "ai_todo_plan_reorder_groups", "ai_todo_start_chat"]) {
      await expect(new HttpTransport().call(cmd, { cwd: "/repo", id: "pc-1" })).rejects.toThrow();
    }
  });

  it("reshapes list_claude_md_scopes worktreePath -> worktree_path", async () => {
    await new HttpTransport().call("list_claude_md_scopes", { worktreePath: "/repo/wt" });
    expect(body()).toEqual({ method: "list_claude_md_scopes", params: { worktree_path: "/repo/wt" } });
  });

  // todo 1007: the daemon already allowlists push_commits as P
  // (remote_transport_table.rs:218); this case was the only missing piece.
  it("forwards push_commits to the rpc with cwd and publish", async () => {
    await new HttpTransport().call("push_commits", { cwd: "/repo", publish: true });
    expect(body()).toEqual({ method: "push_commits", params: { cwd: "/repo", publish: true } });
  });

  // todo 1007: same story as push_commits - daemon already allowlists
  // tail_waiting_log as P (remote_transport_table.rs:238).
  it("forwards tail_waiting_log to the rpc, mapping sessionId -> session_id", async () => {
    await new HttpTransport().call("tail_waiting_log", {
      sessionId: "sess-w",
      path: "/tmp/out.log",
      offset: 128,
    });
    expect(body()).toEqual({
      method: "tail_waiting_log",
      params: { session_id: "sess-w", path: "/tmp/out.log", offset: 128 },
    });
  });

  it("defaults tail_waiting_log's offset to null on the first poll", async () => {
    await new HttpTransport().call("tail_waiting_log", { sessionId: "sess-w", path: "/tmp/out.log" });
    expect(body().params.offset).toBeNull();
  });

  // todo 1022: the daemon now has a chat_drains/list_project_files RPC
  // (remote_transport_table.rs), so these cases replace the previous
  // RemoteUnavailableError degrade.
  it("forwards list_project_files to the rpc, mapping projectDir -> project_dir", async () => {
    await new HttpTransport().call("list_project_files", { projectDir: "/repo" });
    expect(body()).toEqual({ method: "list_project_files", params: { project_dir: "/repo" } });
  });

  it("forwards chat_drains to the rpc, mapping sessionIds -> session_ids", async () => {
    await new HttpTransport().call("chat_drains", { sessionIds: ["s1", "s2"] });
    expect(body()).toEqual({ method: "chat_drains", params: { session_ids: ["s1", "s2"] } });
  });

  // todo 1058: phone "Create <name>" new-project flow. The daemon resolves
  // the root server-side - the phone sends only the bare name.
  it("forwards create_project_folder to the rpc with just the name", async () => {
    await new HttpTransport().call("create_project_folder", { name: "side-quest" });
    expect(body()).toEqual({ method: "create_project_folder", params: { name: "side-quest" } });
  });

  // Todos panel (todo 1007): the daemon already allowlists these as P
  // (remote_transport_table.rs); these cases were the only missing piece.
  it("forwards list_user_todos and set_user_todo_state to the rpc", async () => {
    await new HttpTransport().call("list_user_todos", { sessionId: "s1" });
    expect(body()).toEqual({ method: "list_user_todos", params: { session_id: "s1" } });
    await new HttpTransport().call("set_user_todo_state", { sessionId: "s1", id: "t1", next: "done" });
    expect(body(1)).toEqual({
      method: "set_user_todo_state",
      params: { session_id: "s1", id: "t1", next: "done" },
    });
  });

  it("forwards mark_todos_seen, set_todo_columns and clear_archived_todos to the rpc", async () => {
    await new HttpTransport().call("mark_todos_seen", { sessionId: "s1", originSessionId: "s2" });
    expect(body()).toEqual({
      method: "mark_todos_seen",
      params: { session_id: "s1", origin_session_id: "s2" },
    });
    await new HttpTransport().call("set_todo_columns", { sessionId: "s1", columns: ["open", "done"] });
    expect(body(1)).toEqual({
      method: "set_todo_columns",
      params: { session_id: "s1", columns: ["open", "done"] },
    });
    await new HttpTransport().call("clear_archived_todos", { sessionId: "s1" });
    expect(body(2)).toEqual({ method: "clear_archived_todos", params: { session_id: "s1" } });
  });

  // Drafts panel (todo 1007): same fab-dial reachability as Todos above. A
  // different command namespace than get_session_drafts/set_composer_draft
  // (composer/AUQ draft sync, tested elsewhere in this file).
  it("forwards list_message_drafts and set_draft_body to the rpc", async () => {
    await new HttpTransport().call("list_message_drafts", { sessionId: "s1" });
    expect(body()).toEqual({ method: "list_message_drafts", params: { session_id: "s1" } });
    await new HttpTransport().call("set_draft_body", {
      sessionId: "s1",
      id: "d1",
      recipient: "slack",
      body: "hello",
    });
    expect(body(1)).toEqual({
      method: "set_draft_body",
      params: { session_id: "s1", id: "d1", recipient: "slack", body: "hello" },
    });
  });

  it("forwards set_draft_version and set_draft_state to the rpc", async () => {
    await new HttpTransport().call("set_draft_version", { sessionId: "s1", id: "d1", recipient: "slack", n: 2 });
    expect(body()).toEqual({
      method: "set_draft_version",
      params: { session_id: "s1", id: "d1", recipient: "slack", n: 2 },
    });
    await new HttpTransport().call("set_draft_state", { sessionId: "s1", id: "d1", next: "archived" });
    expect(body(1)).toEqual({
      method: "set_draft_state",
      params: { session_id: "s1", id: "d1", next: "archived" },
    });
  });

  // Multi-machine federation (H1): start_session forwards the picker's chosen
  // machineId (null = spawn on this/the daemon's own machine, same as omitting it).
  it("forwards start_session's machineId as machine_id, and a follow-up send_message for the prompt", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ session_id: "new-1" }) });
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    const out = await new HttpTransport().call("start_session", {
      cwd: "/proj",
      prompt: "hi",
      model: "opus",
      effort: "high",
      remote: true,
      placeholderId: "pending-1",
      accountId: null,
      machineId: "peer-1",
      autoAccept: true,
    });
    expect(body(0)).toEqual({
      method: "start_session",
      params: {
        cwd: "/proj", model: "opus", effort: "high", remote: true,
        placeholder_id: "pending-1", account_id: null, machine_id: "peer-1",
        auto_accept: true, subchats_on: false,
      },
    });
    expect(out).toBe("new-1");
  });

  it("forwards a draft's Use subchats choice in the start_session RPC itself", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ session_id: "new-3" }) });
    await new HttpTransport().call("start_session", {
      cwd: "/proj", model: "opus", effort: "high", remote: true,
      placeholderId: "pending-3", accountId: null, autoAccept: true, subchatsOn: true,
    });
    expect(body().params.subchats_on).toBe(true);
  });

  it("defaults start_session's machine_id to null when machineId is omitted (local machine)", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ session_id: "new-2" }) });
    await new HttpTransport().call("start_session", {
      cwd: "/proj", model: "opus", effort: "high", remote: true,
      placeholderId: "pending-2", accountId: null, autoAccept: true,
    });
    expect(body().params.machine_id).toBeNull();
  });

  // The pairing/identity mutators stay desktop-pipe only (Tauri app-process
  // wrappers, absent from remote_transport_table.rs) - the phone/HttpTransport
  // has no route to them. list_machines/list_machine_projects are now P in
  // the daemon's allowlist (the machine picker's own read path) and are
  // covered by their own mapping tests above instead.
  it.each(["pair_machine", "unpair_machine", "set_machine_label"])(
    "throws RemoteUnavailableError for %s (desktop-pipe only)",
    async (cmd) => {
      await expect(new HttpTransport().call(cmd, {})).rejects.toBeInstanceOf(RemoteUnavailableError);
    },
  );
});

describe("HttpTransport.listen", () => {
  it("opens an authed per-session WebSocket for chat:<id> and delivers parsed payloads", async () => {
    const received = [];
    const unlisten = await new HttpTransport().listen("chat:abc-123", (p) => received.push(p));
    expect(lastWs.url).toBe(
      "wss://pc.tail.ts.net/api/sessions/abc-123/stream?token=tok123&hb=1",
    );
    lastWs.onmessage({ data: JSON.stringify({ type: "assistant_message" }) });
    lastWs.onmessage({ data: "not json" }); // ignored, no throw
    expect(received).toEqual([{ type: "assistant_message" }]);
    unlisten();
    expect(lastWs.close).toHaveBeenCalledTimes(1);
    unlisten(); // idempotent
    expect(lastWs.close).toHaveBeenCalledTimes(1);
  });

  it("no-ops (no WebSocket) for unknown global channels", async () => {
    const unlisten = await new HttpTransport().listen("some-other-channel", () => {});
    expect(lastWs).toBeUndefined();
    expect(() => unlisten()).not.toThrow();
  });

  it("skips the WS for external/automated (read-only) sessions, opens it for interactive", async () => {
    const t = new HttpTransport();
    // A list_instances result teaches the transport which sessions can't stream
    // (external/automated aren't in the daemon's hosted registry -> /stream 404s).
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { session_id: "live-1", kind: "interactive" },
        { session_id: "ext-1", kind: "external" },
        { session_id: "auto-1", kind: "automated" },
      ],
    });
    await t.call("list_instances");

    // External + automated: no WebSocket opened (would 404-loop forever).
    const u1 = await t.listen("chat:ext-1", () => {});
    expect(lastWs).toBeUndefined();
    const u2 = await t.listen("chat:auto-1", () => {});
    expect(lastWs).toBeUndefined();
    expect(() => { u1(); u2(); }).not.toThrow();

    // Interactive (daemon-hosted): WS opens as before.
    const u3 = await t.listen("chat:live-1", () => {});
    expect(lastWs).toBeDefined();
    expect(lastWs.url).toContain("/api/sessions/live-1/stream");
    u3();
  });

  it("opens the WS for a session never seen in a list (no false-skip / live regression)", async () => {
    const unlisten = await new HttpTransport().listen("chat:unseen-9", () => {});
    expect(lastWs).toBeDefined();
    expect(lastWs.url).toContain("/api/sessions/unseen-9/stream");
    unlisten();
  });
});

describe("HttpTransport.listen — instances-changed poll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires cb immediately on subscribe with a list_instances fetch", async () => {
    const instances = [{ session_id: "s1" }];
    fetchMock.mockResolvedValue({ ok: true, json: async () => instances });

    const received = [];
    const unlisten = await new HttpTransport().listen("instances-changed", (p) => received.push(p));

    // Let the immediate poll's promise resolve (advance 0ms, drain microtasks).
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalled();
    expect(body()).toEqual({ method: "list_instances", params: null });
    // cb is called (payload is undefined — consumers ignore it and call refreshSessions).
    expect(received).toHaveLength(1);

    unlisten();
  });

  it("does not poll again while the global WS is still fresh", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    const received = [];
    const unlisten = await new HttpTransport().listen("instances-changed", () => received.push(1));

    // Flush the immediate call.
    await vi.advanceTimersByTimeAsync(0);
    const afterImmediate = received.length;
    expect(afterImmediate).toBe(1);

    // 34s sits just under GLOBAL_WATCHDOG_STALE_MS (35s): every watchdog tick up
    // to 30s reads an age under the limit, so the degrade poll never starts.
    // Under the old 20s limit the 25s tick trips it and its first 3.5s poll
    // tick fires at 28.5s, so this advance is what pins the 35s limit.
    await vi.advanceTimersByTimeAsync(34000);

    expect(received.length).toBe(afterImmediate);

    unlisten();
  });

  it("a quiet socket that gets the daemon's 15s heartbeat is never closed or degraded", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    const unlisten = await new HttpTransport().listen("instances-changed", () => {});
    await vi.advanceTimersByTimeAsync(0);
    const ws = lastWs;
    ws.onopen();
    const fetchesAfterImmediate = fetchMock.mock.calls.length;

    // A healthy quiet socket's frame age peaks just under 15s; the old 10s
    // watchdog limit closed it and started the degrade poll every cycle.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15000);
      ws.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: {} }) });
    }

    expect(ws.close).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.length).toBe(fetchesAfterImmediate);

    unlisten();
  });

  it("degrade-polls and invokes cb once the global WS goes stale", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    const received = [];
    const unlisten = await new HttpTransport().listen("instances-changed", () => received.push(1));

    // Flush the immediate call.
    await vi.advanceTimersByTimeAsync(0);
    const afterImmediate = received.length;
    expect(afterImmediate).toBe(1);

    // The mock WS never opens/frames, so the watchdog (ticking every 5s) trips
    // at the 40s tick (age 35s is not yet over GLOBAL_WATCHDOG_STALE_MS),
    // starts the degrade poll, and that poll's first 3.5s tick fires at 43.5s.
    await vi.advanceTimersByTimeAsync(45000);

    expect(received.length).toBeGreaterThan(afterImmediate);

    unlisten();
  });

  it("unlisten stops further polls", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    const received = [];
    const unlisten = await new HttpTransport().listen("instances-changed", () => received.push(1));

    // Flush immediate call.
    await vi.advanceTimersByTimeAsync(0);
    const countBeforeStop = received.length;

    unlisten();

    // Advance well past the interval — no more calls.
    await vi.advanceTimersByTimeAsync(10000);

    expect(received.length).toBe(countBeforeStop);
  });

  it("skips a tick when the previous fetch is still in flight (no overlap)", async () => {
    let resolveFirst;
    // First call hangs indefinitely.
    fetchMock.mockImplementationOnce(
      () => new Promise((res) => { resolveFirst = res; })
    );
    // Subsequent calls resolve normally.
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    const received = [];
    const unlisten = await new HttpTransport().listen("instances-changed", () => received.push(1));

    // Immediate poll is in-flight (not resolved yet); no microtask flush yet.
    // Advance past the interval — the interval tick should see inFlight=true and skip.
    await vi.advanceTimersByTimeAsync(3500);

    // Only the first (unresolved) fetch should have been called so far.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Resolve the first fetch — cb fires once.
    resolveFirst({ ok: true, json: async () => [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(received.length).toBe(1);

    unlisten();
  });
});
