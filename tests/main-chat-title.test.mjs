// @vitest-environment jsdom
// asserts: src/views/sessions/project-main-chats.ts, src/views/sessions/sessions-helpers.ts, src/views/sessions/sidebar-hover-card.ts, src/views/sessions/chat-heads.ts, src/views/sessions/chat-menu-items.ts
//
// A main chat is called by its project, never by a chat name. A sub has no sounds of its
// own: its menu offers no Change sounds (the silent close is in sub-card-menu-close).

import { describe, it, expect, beforeAll, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (cmd) => {
    if (cmd === "list_projects") return [{ id: "p", path: "C:/Projects/rodge", name: "rodge", main_chat_id: "main" }];
    return null;
  }),
}));
vi.mock("../src/shared/ipc", () => ({ invoke }));

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
if (!globalThis.CSS) globalThis.CSS = window.CSS ?? { escape: (s) => s };

const { loadProjectMainChats } = await import("../src/views/sessions/project-main-chats.ts");
const { sessionSubtitle } = await import("../src/views/sessions/sessions-helpers.ts");
const { rowCardHtml } = await import("../src/views/sessions/sidebar-hover-card.ts");
const { buildHeadEntries } = await import("../src/views/sessions/chat-heads.ts");
const { buildConfigureItems } = await import("../src/views/sessions/chat-menu-items.ts");
const { state } = await import("../src/views/sessions/state.ts");
const { adoptSubchatsOn } = await import("../src/views/sessions/permission-modal/gating.ts");

const chat = (session_id, name, over = {}) => ({
  session_id, name, cwd: "C:/Projects/rodge", project_id: "p", kind: "interactive", model: "claude-sonnet-4-5",
  effort: "medium", busy: true, started_at: "2026-11-05T10:00:00Z", progress: { plan: null, state_since: null }, ...over,
});
const box = (html) => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
};
const byId = (id) => state.sessions.find((s) => s.session_id === id);

beforeAll(async () => {
  state.sessions = [
    chat("main", "CV redesign"),
    chat("second", "Release planning"),
    chat("plain", "Fix the footer"),
    chat("sub", "Footer", { subchat_of: "main", pinned_to_sidebar: true }),
  ];
  adoptSubchatsOn("main");
  adoptSubchatsOn("second");
  await loadProjectMainChats();
});

describe("a main chat's name", () => {
  it("is its project's name; every other chat keeps its own", () => {
    expect(sessionSubtitle(byId("main"))).toBe("rodge");
    expect(sessionSubtitle(byId("second"))).toBe("Release planning");
    expect(sessionSubtitle(byId("plain"))).toBe("Fix the footer");
    expect(sessionSubtitle(byId("sub"))).toBe("Footer");
  });

  it("titles its hover card, which does not name the project a second time", () => {
    const { entries } = buildHeadEntries(new Map(), new Set(), () => {});
    const list = box(`<ul>${entries.map((e) => e.html).join("")}</ul>`);
    const head = list.querySelector('[data-session-id="main"]');
    const card = box(rowCardHtml(head, "main"));
    expect(card.querySelector(".hc-title").textContent).toBe("rodge");
    expect(card.querySelector(".hc-sub").textContent).toBe("Sonnet medium");
    expect(head.outerHTML).toContain("rodge, main chat");
    expect(head.outerHTML).not.toContain("CV redesign");
    const plain = box(rowCardHtml(list.querySelector('[data-session-id="plain"]'), "plain"));
    expect(plain.querySelector(".hc-sub").textContent).toBe("Sonnet medium · rodge");
  });
});

describe("a sub's sounds", () => {
  it("are not offered in its menu", () => {
    const labels = (over) => buildConfigureItems({
      kind: "live", sessionId: "main", cwd: "C:/Projects/rodge", pid: 1, readOnly: false, autoAcceptOn: false,
      subchatsOn: true, isHidden: false, ...over,
    }).map((i) => i.label);
    expect(labels({})).toContain("Change sounds");
    expect(labels({ sessionId: "sub", isSub: true })).not.toContain("Change sounds");
  });
});
