// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { chatsByProject } from "../src/views/sessions/chats-by-project-model.ts";
import { adoptSubchatsOn } from "../src/views/sessions/permission-modal/gating.ts";
import { toggleChatsByProjectPopover } from "../src/views/sessions/chats-by-project.ts";
import { SIDEBAR_RENDERED_EVENT } from "../src/views/sessions/chats-by-project-model.ts";
import { state } from "../src/views/sessions/state.ts";
import { markSessionExiting, reconcileList } from "../src/views/sessions/sidebar-anim.ts";

const chat = (id, over = {}) => ({
  session_id: id,
  name: id,
  kind: "interactive",
  project_id: "p1",
  cwd: "C:/work/alpha",
  busy: false,
  started_at: "2026-12-08T00:00:00Z",
  ...over,
});
const sub = (id, main, over = {}) => chat(id, { subchat_of: main, ...over });
const rows = (p) => p.chats.map((c) => [c.name, c.state]);

describe("chatsByProject", () => {
  it("lists a main chat's open subs by state, asking first, and leaves finished ones out", () => {
    adoptSubchatsOn("main");
    const [p, ...rest] = chatsByProject([
      chat("main", { busy: true }),
      sub("stopped", "main"),
      sub("busy", "main", { busy: true, cwd: "C:/work/other", project_id: "p2" }),
      sub("asks", "main", { awaiting: "question" }),
      sub("done", "main", { subchat_finished: true }),
      sub("closing", "main", { closing: true }),
      sub("ended", "main", { ended_at: "2026-12-08T01:00:00Z" }),
    ], new Set());
    expect(rest).toEqual([]);
    expect(p.name).toBe("alpha");
    expect(p.mainWorking).toBe(true);
    expect(rows(p)).toEqual([["asks", "asking"], ["Main chat", "working"], ["busy", "working"], ["stopped", "idle"]]);
  });

  it("drops a project with nothing open and keeps a plain chat only while it is busy", () => {
    adoptSubchatsOn("main");
    const list = chatsByProject([
      chat("main"),
      sub("done", "main", { subchat_finished: true }),
      chat("idle", { project_id: "p2", cwd: "C:/work/beta" }),
      chat("waits", { project_id: "p3", cwd: "C:/work/gamma", awaiting: "waiting" }),
    ], new Set());
    expect(list.map((p) => [p.name, rows(p)])).toEqual([["gamma", [["waits", "waiting"]]]]);
  });

  it("puts a plain busy chat under its project's main chat", () => {
    adoptSubchatsOn("main");
    const list = chatsByProject([chat("main"), sub("a", "main", { busy: true }), chat("plain", { busy: true })], new Set());
    expect(list).toHaveLength(1);
    expect(rows(list[0])).toEqual([["a", "working"], ["plain", "working"]]);
  });

  it("sorts put-away projects after live ones, then by how many chats are open", () => {
    for (const id of ["m1", "m2", "m3"]) adoptSubchatsOn(id);
    const main = (id, project) => chat(id, { project_id: project, cwd: `C:/work/${project}` });
    const list = chatsByProject([
      main("m1", "away"), sub("a1", "m1", { busy: true }), sub("a2", "m1", { busy: true }), sub("a3", "m1", { busy: true }),
      main("m2", "small"), sub("b1", "m2", { busy: true }),
      main("m3", "big"), sub("c1", "m3", { busy: true }), sub("c2", "m3", { busy: true }),
    ], new Set(["m1"]));
    expect(list.map((p) => [p.name, p.putAway])).toEqual([["big", false], ["small", false], ["away", true]]);
  });
});

describe("a second animated list", () => {
  it("does not bring back a row that is closing in the first", () => {
    globalThis.CSS ??= { escape: (s) => s };
    const row = { key: "s:x", html: `<li data-session-id="x">x</li>` };
    const first = document.body.appendChild(document.createElement("ul"));
    const second = document.body.appendChild(document.createElement("ul"));
    reconcileList(first, [row], true);
    markSessionExiting(first, "x");
    reconcileList(second, [], true);
    // The backend still lists the closing chat.
    reconcileList(first, [row], true);
    expect(first.querySelectorAll("li:not(.row-exiting)")).toHaveLength(0);
    first.remove();
    second.remove();
  });
});

describe("an open list", () => {
  it("follows the chats without replacing the rows that stayed", () => {
    window.__TAURI__ = { core: { invoke: async () => null } };
    adoptSubchatsOn("main");
    state.sessions = [chat("main"), sub("a", "main", { busy: true }), sub("b", "main", { busy: true })];
    const anchor = document.body.appendChild(document.createElement("button"));
    toggleChatsByProjectPopover(anchor);
    const row = (id) => document.querySelector(`.cbp-popover [data-row-key="cbp:c:${id}"]:not(.row-exiting)`);
    const kept = row("a");
    const face = document.querySelector(".cbp-popover .proj-face");

    state.sessions = [chat("main"), sub("a", "main")];
    document.dispatchEvent(new Event(SIDEBAR_RENDERED_EVENT));

    expect(row("a")).toBe(kept);
    expect(kept.dataset.state).toBe("idle");
    expect(row("b")).toBe(null);
    expect(document.querySelector(".cbp-popover .proj-face")).toBe(face);
    toggleChatsByProjectPopover(anchor);
    expect(document.querySelector(".cbp-popover")).toBe(null);
  });
});
