// @vitest-environment jsdom
// "Turn into main chat": who the chat menu offers it to, and the lines the dialog shows. The
// dialog and its daemon calls are in e2e/view-harness/turn-into-main.view.spec.ts.

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  defaultHandOff, handOffLine, hasCoveringMain, movesLine, turnOffer,
} from "../src/views/sessions/turn-into-main-model.ts";
import { buildChatItems } from "../src/views/sessions/chat-menu-items.ts";
import { state } from "../src/views/sessions/state.ts";
import { hydrateSubchatsOn } from "../src/views/sessions/permission-modal/gating.ts";
import { SUBCHATS_API_CREDIT_REASON } from "../src/views/sessions/subchats-gate.ts";

const daemon = vi.hoisted(() => ({ mains: [] }));
vi.mock("../src/shared/ipc.ts", () => ({
  invoke: vi.fn(async (cmd) => (cmd === "list_subchats_on" ? daemon.mains : null)),
}));

/** The daemon's list of chats with the mode on, read the way the app reads it. */
async function mainChats(...ids) {
  daemon.mains = ids;
  await hydrateSubchatsOn();
}

const VAULT = "C:\\Users\\joe\\Documents\\ObsidianVault";
const CV = "C:/Projects/cv";

const inst = (over = {}) => ({
  session_id: "s", pid: 1, cwd: CV, project_id: "p-cv", kind: "interactive", is_remote: false,
  started_at: "2026-12-04T10:00:00Z", transcript_path: null, name: "chat", ended_at: null, end_reason: null,
  busy: false, awaiting: null, closing: false, subchat_of: null, subchat_finished: false, progress: { plan: null, state_since: null },
  ...over,
});

const GROUPS = [{ id: "g", name: "Shop", home_repo_id: "p-home", repos: ["p-home", "p-cv"] }];

// The desktop shell is what makes isRemote() false; the phone page has no __TAURI__.
beforeEach(() => {
  window.__TAURI__ = {};
});

describe("hasCoveringMain", () => {
  const isMain = (id) => id === "m";

  it("is true when the project has an open main chat", () => {
    const chat = inst();
    expect(hasCoveringMain(chat, [chat, inst({ session_id: "m" })], isMain, [])).toBe(true);
  });

  it("counts a project group's main chat for the group's other repos", () => {
    const chat = inst();
    const home = inst({ session_id: "m", project_id: "p-home", cwd: "C:/Projects/home" });
    expect(hasCoveringMain(chat, [chat, home], isMain, GROUPS)).toBe(true);
    expect(hasCoveringMain(chat, [chat, home], isMain, [])).toBe(false);
  });

  it("ignores another project's main chat, an ended one, a sub and a mirrored one", () => {
    const chat = inst();
    const others = [
      { project_id: "p-other" },
      { ended_at: "2026-12-04T11:00:00Z" },
      { subchat_of: "x" },
      { machine: { id: "m2", label: "Studio", online: true } },
      { kind: "external" },
    ];
    for (const over of others) {
      expect(hasCoveringMain(chat, [chat, inst({ session_id: "m", ...over })], isMain, [])).toBe(false);
    }
  });

  it("is never true in the No project folder, where every main chat stands alone", () => {
    const chat = inst({ cwd: VAULT, project_id: "vault" });
    const other = inst({ session_id: "m", cwd: VAULT, project_id: "vault" });
    expect(hasCoveringMain(chat, [chat, other], isMain, [])).toBe(false);
  });
});

describe("turnOffer", () => {
  it("offers a main chat to an uncovered chat and nothing to a covered one", () => {
    expect(turnOffer(inst(), CV, false, false)).toBe("main");
    expect(turnOffer(inst(), CV, false, true)).toBeNull();
  });

  it("offers a No project main chat the move into a project, on the desktop only", () => {
    const vault = inst({ cwd: VAULT });
    expect(turnOffer(vault, VAULT, true, false)).toBe("project");
    delete window.__TAURI__;
    expect(turnOffer(vault, VAULT, true, false)).toBeNull();
    expect(turnOffer(vault, VAULT, false, false)).toBe("main");
  });

  it("offers nothing to a project's own main chat, a sub, a worker or an ended chat", () => {
    expect(turnOffer(inst(), CV, true, false)).toBeNull();
    expect(turnOffer(inst({ subchat_of: "m" }), CV, false, false)).toBeNull();
    expect(turnOffer(inst({ worker_of: "j" }), CV, false, false)).toBeNull();
    expect(turnOffer(inst({ ended_at: "2026-12-04T11:00:00Z" }), CV, false, false)).toBeNull();
    expect(turnOffer(undefined, CV, false, false)).toBeNull();
  });
});

describe("the dialog's lines", () => {
  it("starts the hand-off switch on from 50% context, and never without a conversation", () => {
    expect(defaultHandOff({ forks: true, context_pct: 49 })).toBe(false);
    expect(defaultHandOff({ forks: true, context_pct: 50 })).toBe(true);
    expect(defaultHandOff({ forks: true, context_pct: null })).toBe(false);
    expect(defaultHandOff({ forks: false, context_pct: 80 })).toBe(false);
  });

  it("says what each switch position does, in place and when moving", () => {
    const p = { forks: true, context_pct: 62 };
    expect(handOffLine(p, true, false)).toBe("62% context used: this chat writes it, then closes into History");
    expect(handOffLine(p, false, false)).toBe("62% context used: this chat stays");
    expect(handOffLine(p, true, true)).toBe("62% context used: a hand-off is written, then a fresh chat carries on");
    expect(handOffLine(p, false, true)).toBe("62% context used: the new main chat gets a full copy");
    expect(handOffLine({ forks: false, context_pct: null }, false, false)).toContain("nothing to hand off");
    expect(handOffLine({ forks: true, context_pct: null }, false, false)).toContain("Context use unknown");
  });

  it("counts subs and cards in the move only when there are some", () => {
    const some = movesLine({ subs: 2, remote_subs: 1, cards: 1 }, true);
    expect(some).toContain("Moves with it: 3 subs, 1 sub card, the decisions log");
    expect(some).toContain("This chat ends in History");
    expect(movesLine({ subs: 0, remote_subs: 0, cards: 0 }, true)).not.toContain("Moves with it");
    expect(movesLine({ subs: 0, remote_subs: 0, cards: 0 }, false)).toContain("starts empty");
  });
});

describe("the chat menu item", () => {
  beforeEach(async () => {
    await mainChats();
    state.putAway = [];
    state.sessions = [inst()];
  });
  const ctx = (over) => ({
    kind: "live", sessionId: "s", cwd: CV, pid: 1, readOnly: false, autoAcceptOn: false,
    subchatsOn: false, isHidden: false, ...over,
  });
  const items = (over) => buildChatItems(ctx(over));
  const item = (over, label = "Turn into main chat") => items(over).find((i) => i.label === label);

  it("is offered on a chat whose project has no main chat, and runs", () => {
    expect(item({})?.run).toBeTypeOf("function");
  });

  it("is absent, not disabled, when the project has a main chat", async () => {
    state.sessions = [inst(), inst({ session_id: "m" })];
    await mainChats("m");
    expect(item({})).toBeUndefined();
  });

  it("is absent when that main chat is put away", async () => {
    state.putAway = [inst({ session_id: "m", hidden_at: "2026-12-04T09:00:00Z" })];
    await mainChats("m");
    expect(item({})).toBeUndefined();
  });

  it("is absent from a main chat, a draft and a sub", () => {
    expect(item({ subchatsOn: true })).toBeUndefined();
    expect(item({ kind: "draft", sessionId: null })).toBeUndefined();
    state.sessions = [inst({ subchat_of: "m" })];
    expect(item({ isSub: true })).toBeUndefined();
  });

  it("reads Turn into a project on a No project main chat", () => {
    state.sessions = [inst({ cwd: VAULT, project_id: "vault" })];
    expect(item({ cwd: VAULT, subchatsOn: true }, "Turn into a project")?.run).toBeTypeOf("function");
    expect(item({ cwd: VAULT }, "Turn into a project")).toBeUndefined();
    expect(item({ cwd: VAULT })?.run).toBeTypeOf("function");
  });

  it("is disabled with the reason on a put-away, mirrored or API-credit chat", () => {
    expect(item({ putAway: true })).toMatchObject({ run: undefined, disabledReason: expect.stringContaining("reopen") });
    expect(item({ mirrored: true })?.run).toBeUndefined();
    expect(item({ subchatsBlockedReason: SUBCHATS_API_CREDIT_REASON }))
      .toMatchObject({ run: undefined, disabledReason: SUBCHATS_API_CREDIT_REASON });
  });
});
