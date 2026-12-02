// @vitest-environment jsdom
// "Move into main chat": which chats the picker offers, the menu item's gating, and
// the phone transport case.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mainChatCandidates, moveIntoMain, pickMainTarget, splitCandidates } from "../src/views/sessions/move-into-main.ts";
import { buildChatItems } from "../src/views/sessions/chat-menu-items.ts";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/ipc", async (original) => ({ ...(await original()), invoke }));
vi.mock("../src/views/sessions/sidebar", () => ({ refreshSessions: vi.fn() }));

const inst = (over = {}) => ({
  session_id: "s", pid: 1, cwd: "/p/cv", project_id: "p", kind: "interactive", is_remote: false,
  started_at: "2026-11-05T10:00:00Z", transcript_path: null, name: "chat", ended_at: null, end_reason: null,
  busy: false, awaiting: null, closing: false, subchat_of: null, subchat_finished: false, progress: { plan: null, state_since: null },
  ...over,
});

describe("mainChatCandidates", () => {
  const on = new Set(["a", "b", "sub", "gone", "peer", "self"]);
  const rows = [
    inst({ session_id: "self" }),
    inst({ session_id: "a" }),
    inst({ session_id: "b" }),
    inst({ session_id: "off" }),
    inst({ session_id: "sub", subchat_of: "a" }),
    inst({ session_id: "gone", ended_at: "2026-11-05T11:00:00Z" }),
    inst({ session_id: "peer", machine: { id: "m2", label: "Studio", online: true } }),
  ];

  it("offers live main chats only: not itself, a sub, an ended chat, a mirrored one or one with the mode off", () => {
    expect(mainChatCandidates(rows, "self", (id) => on.has(id)).map((s) => s.session_id)).toEqual(["a", "b"]);
  });

  it("puts the chat's previous main chat first", () => {
    expect(mainChatCandidates(rows, "self", (id) => on.has(id), "b").map((s) => s.session_id)).toEqual(["b", "a"]);
  });

  it("ignores a previous main chat that no longer qualifies", () => {
    expect(mainChatCandidates(rows, "self", (id) => on.has(id), "off").map((s) => s.session_id)).toEqual(["a", "b"]);
  });
});

describe("pickMainTarget", () => {
  const on = () => true;
  const chat = inst({ session_id: "c", project_id: "zng" });
  const ids = (r) => r?.session_id ?? null;

  it("picks the one main chat of the same project", () => {
    const rows = [chat, inst({ session_id: "m", project_id: "zng" })];
    expect(ids(pickMainTarget(rows, chat, on))).toBe("m");
  });

  it("returns null when the project has none, so the picker opens", () => {
    expect(pickMainTarget([chat], chat, on)).toBeNull();
    expect(pickMainTarget([chat, inst({ session_id: "x", project_id: "other" })], chat, on)).toBeNull();
    expect(pickMainTarget([chat], undefined, on)).toBeNull();
  });

  it("never picks a main chat of another project, even the previous one", () => {
    const rows = [chat, inst({ session_id: "o", project_id: "other" }), inst({ session_id: "z", project_id: "zng" })];
    expect(ids(pickMainTarget(rows, chat, on, "o"))).toBe("z");
  });

  it("prefers the previous main chat, else the newest", () => {
    const old = inst({ session_id: "old", project_id: "zng", started_at: "2026-11-01T10:00:00Z" });
    const fresh = inst({ session_id: "fresh", project_id: "zng", started_at: "2026-11-10T10:00:00Z" });
    expect(ids(pickMainTarget([chat, old, fresh], chat, on, "old"))).toBe("old");
    expect(ids(pickMainTarget([chat, old, fresh], chat, on))).toBe("fresh");
  });
});

describe("pickMainTarget in the No project folder", () => {
  const VAULT = "C:/Users/tecno/Documents/ObsidianVault";
  const chat = inst({ session_id: "c", project_id: "pv", cwd: VAULT });
  const a = inst({ session_id: "a", project_id: "pv", cwd: VAULT, started_at: "2026-11-01T10:00:00Z" });
  const b = inst({ session_id: "b", project_id: "pv", cwd: VAULT, started_at: "2026-11-10T10:00:00Z" });
  const on = () => true;

  it("asks which main chat when there are several, since each one stands alone", () => {
    expect(pickMainTarget([chat, a, b], chat, on)).toBeNull();
  });

  it("still goes straight to the only one, or to the one the chat came from", () => {
    expect(pickMainTarget([chat, a], chat, on)?.session_id).toBe("a");
    expect(pickMainTarget([chat, a, b], chat, on, "a")?.session_id).toBe("a");
  });
});

describe("splitCandidates", () => {
  const chat = inst({ session_id: "c", project_id: "zng" });
  const z = inst({ session_id: "z", project_id: "zng" });
  const o = inst({ session_id: "o", project_id: "other" });
  const f = inst({ session_id: "f", project_id: "else" });

  it("shows the same-project main chats and tucks the rest away", () => {
    const r = splitCandidates([o, z], chat);
    expect(r.top.map((s) => s.session_id)).toEqual(["z"]);
    expect(r.rest.map((s) => s.session_id)).toEqual(["o"]);
  });

  it("counts the previous main chat as likely", () => {
    const r = splitCandidates([o, f], chat, "f");
    expect(r.top.map((s) => s.session_id)).toEqual(["f"]);
    expect(r.rest.map((s) => s.session_id)).toEqual(["o"]);
  });

  it("hides nothing when no candidate is likely", () => {
    const r = splitCandidates([o, f], chat);
    expect(r.top.map((s) => s.session_id)).toEqual(["o", "f"]);
    expect(r.rest).toEqual([]);
  });
});

describe("the picker card", () => {
  // #modal-host-card-slot is display:contents and a bare .modal-card has no position, so
  // without a positioned card class the picker lands in flow below the app, behind the
  // z-index 2500 backdrop: dimmed and unclickable (seen 2026-11-08).
  it("carries the fixed-centre card class every other host-card picker uses", () => {
    const src = readFileSync(join(process.cwd(), "src/views/sessions/move-into-main.ts"), "utf8");
    expect(src).toMatch(/class="modal-card wt-picker-modal"[^>]*data-move-into-main/);
  });
});

describe("the chat menu item", () => {
  const ctx = (over = {}) => ({
    kind: "live", sessionId: "c", cwd: "/p", pid: 1, readOnly: false, autoAcceptOn: false,
    subchatsOn: false, isHidden: false, ...over,
  });
  const item = (label, over) => buildChatItems(ctx(over)).find((i) => i.label === label);

  it("offers Move into main chat on an ordinary chat and Pin to sidemenu on a sub, never both", () => {
    expect(item("Move into main chat", {})?.run).toBeTypeOf("function");
    expect(item("Pin to sidemenu", {})).toBeUndefined();
    expect(item("Pin to sidemenu", { isSub: true })?.run).toBeTypeOf("function");
    expect(item("Move into main chat", { isSub: true })).toBeUndefined();
    expect(item("Move to sidebar", { isSub: true })).toBeUndefined();
  });

  it("offers Unpin from sidemenu on a pinned sub, and disables the pin for a mirrored one", () => {
    expect(item("Unpin from sidemenu", { isSub: true, isPinned: true })?.run).toBeTypeOf("function");
    expect(item("Pin to sidemenu", { isSub: true, isPinned: true })).toBeUndefined();
    expect(item("Pin to sidemenu", { isSub: true, mirrored: true })?.run).toBeUndefined();
  });

  it("disables it, with the reason, for a main chat, a mirrored chat and a draft", () => {
    expect(item("Move into main chat", { subchatsOn: true })).toMatchObject({ run: undefined, disabledReason: expect.stringContaining("main chat cannot be a sub") });
    expect(item("Move into main chat", { mirrored: true })?.run).toBeUndefined();
    expect(item("Move into main chat", { kind: "draft", sessionId: null })?.run).toBeUndefined();
  });
});

describe("what Joe sees after clicking Move into main chat", () => {
  const main = inst({ session_id: "m", name: "Main plan" });
  const toasts = () => [...document.querySelectorAll(".toast .toast-msg")].map((n) => n.textContent);
  beforeEach(() => {
    document.body.innerHTML = '<div id="toastStack"></div>';
    invoke.mockReset();
  });
  const answer = (reply) => invoke.mockImplementation(async (cmd) => (cmd === "move_chat_into_main" ? reply : undefined));

  it("says a chat mid-turn moved and switches over when its work ends, and a click undoes it", async () => {
    answer({ ok: true, pending: true });
    await moveIntoMain("c", main);
    expect(toasts()).toEqual([expect.stringMatching(/^Moved into .*when its current work ends\. Click to undo\.$/)]);
    document.querySelector(".toast").click();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("move_sub_to_sidebar", { sessionId: "c" }));
    await vi.waitFor(() => expect(toasts()).toContain("Move undone: it stays in the sidebar"));
  });

  it("keeps the short toast for an idle chat", async () => {
    answer({ ok: true, pending: false });
    await moveIntoMain("c", main);
    expect(toasts()).toEqual([expect.stringMatching(/^Moved into [^.]*$/)]);
  });

  it("shows the daemon's refusal in its own words", async () => {
    answer({ ok: false, refused: "this chat has ended, so it cannot become a sub" });
    await moveIntoMain("c", main);
    expect(toasts()).toEqual(["Could not move it into the main chat: this chat has ended, so it cannot become a sub"]);
  });

  it("never shows a raw error string", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    invoke.mockRejectedValue("rpc error: code=-32603 message=7769f90f-76c9-4bd3-a61f-c1aca8133de9 broke");
    await moveIntoMain("c", main);
    expect(toasts()).toEqual(["Could not move it into the main chat. Try again in a moment."]);
  });
});

describe("HttpTransport - move_chat_into_main", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
    globalThis.fetch = fetchMock;
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    globalThis.location = { protocol: "https:", host: "pc.tail.ts.net" };
  });

  it("reaches the daemon RPC with snake_case params", async () => {
    const { HttpTransport } = await import("../src/shared/http-transport.ts");
    await new HttpTransport().call("move_chat_into_main", { sessionId: "c", mainId: "m" });
    await new HttpTransport().call("former_main_chat", { sessionId: "c" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      method: "move_chat_into_main",
      params: { session_id: "c", main_id: "m" },
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      method: "former_main_chat",
      params: { session_id: "c" },
    });
  });
});
