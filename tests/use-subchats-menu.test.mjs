// @vitest-environment jsdom
// "Use subchats" in a main chat's ... menu: sits next to "Auto-accept" and only turns the mode
// off. Turning it on is "Turn into main chat" (tests/turn-into-main.test.mjs).
import { describe, it, expect, vi, beforeEach } from "vitest";

const { setSubchatsOnMock, rerenderMock } = vi.hoisted(() => ({
  setSubchatsOnMock: vi.fn(async () => {}),
  rerenderMock: vi.fn(),
}));

vi.mock("../src/shared/ipc.ts", () => ({ invoke: vi.fn() }));
vi.mock("../src/shared/http-transport.ts", () => ({
  RemoteUnavailableError: class RemoteUnavailableError extends Error {},
}));
vi.mock("../src/shared/transport.ts", () => ({ isRemote: () => false }));
vi.mock("../src/views/sessions/permission-modal", () => ({
  isAutoAccept: () => false,
  setAutoAccept: () => {},
  autoAcceptParked: () => {},
  isSubchatsOn: () => false,
  setSubchatsOn: setSubchatsOnMock,
  rerenderSidebar: rerenderMock,
}));
vi.mock("../src/views/sessions/sessions-helpers.ts", () => ({
  loadHiddenSessions: () => new Set(),
  saveHiddenSessions: () => {},
}));
vi.mock("../src/shared/chat/message-filter-pref.ts", () => ({
  isRawViewEnabled: () => false,
  setRawViewEnabled: () => {},
}));
vi.mock("../src/views/sessions/state.ts", () => ({
  state: { renderer: null, statusbar: null, selectedId: "s1", sessions: [], putAway: [] },
}));
vi.mock("../src/views/sessions/active-session-account.ts", () => ({
  changeCharacterForSession: vi.fn(),
  changeAccountForSession: vi.fn(),
}));
vi.mock("../src/views/sessions/send-with-failure-recovery.ts", () => ({
  sendWithFailureRecovery: vi.fn(),
}));
vi.mock("../src/shared/chat/event-store.ts", () => ({
  sessionEvents: { pushSynthetic: vi.fn(), removeSynthetic: vi.fn() },
}));

const { buildConfigureItems } = await import("../src/views/sessions/chat-menu-items.ts");
const { subchatsBlockedReason, SUBCHATS_API_CREDIT_REASON } = await import("../src/views/sessions/subchats-gate.ts");
const { setCachedAccounts } = await import("../src/shared/accounts-cache.ts");

const ctx = (over = {}) => ({
  kind: "live", sessionId: "s1", cwd: "C:/p", pid: 1, readOnly: false, autoAcceptOn: false,
  subchatsOn: true, isHidden: false, ...over,
});
const find = (items) => items.find((i) => i.label === "Use subchats");

beforeEach(() => {
  setSubchatsOnMock.mockReset().mockResolvedValue(undefined);
  rerenderMock.mockReset();
  vi.stubGlobal("alert", vi.fn());
  setCachedAccounts([]);
});

describe("Use subchats menu item", () => {
  it("is listed right after Auto-accept on a main chat", () => {
    const labels = buildConfigureItems(ctx()).map((i) => i.label);
    expect(labels.indexOf("Use subchats")).toBe(labels.indexOf("Auto-accept") + 1);
  });

  it("is not there to turn the mode on", () => {
    expect(find(buildConfigureItems(ctx({ subchatsOn: false })))).toBeUndefined();
    expect(find(buildConfigureItems(ctx({ kind: "draft", sessionId: null, subchatsOn: false })))).toBeUndefined();
  });

  it("is not offered to a sub, which cannot have subs of its own", () => {
    expect(find(buildConfigureItems(ctx({ isSub: true })))).toBeUndefined();
    const labels = buildConfigureItems(ctx({ isSub: true })).map((i) => i.label);
    expect(labels).toContain("Auto-accept");
  });

  it("shows the check dot and turns the mode off", async () => {
    const item = find(buildConfigureItems(ctx()));
    expect(item.checkDot).toBe(true);
    await item.run();
    expect(setSubchatsOnMock).toHaveBeenLastCalledWith("s1", false);
    expect(rerenderMock).toHaveBeenCalledTimes(1);
  });

  it("can still be turned off on a chat that moved to API credit while it was on", async () => {
    const item = find(buildConfigureItems(ctx({ subchatsBlockedReason: SUBCHATS_API_CREDIT_REASON })));
    expect(item.disabledReason).toBeUndefined();
    await item.run();
    expect(setSubchatsOnMock).toHaveBeenLastCalledWith("s1", false);
  });

  it("tells Joe when the daemon refuses the flip", async () => {
    setSubchatsOnMock.mockRejectedValue("refused: busy");
    await find(buildConfigureItems(ctx())).run();
    expect(globalThis.alert).toHaveBeenCalledWith(expect.stringContaining("refused: busy"));
  });
});

describe("subchatsBlockedReason (reads the session's account kind)", () => {
  const acct = (id, kind) => ({ id, label: id, icon: "x", colour: "#fff", kind });

  it("names the reason for an API-credit account only", () => {
    setCachedAccounts([acct("api", "api_credit"), acct("sub", "subscription")]);
    expect(subchatsBlockedReason("api")).toBe(SUBCHATS_API_CREDIT_REASON);
    expect(subchatsBlockedReason("sub")).toBeUndefined();
  });

  it("lets an unknown or missing account through; the daemon decides", () => {
    setCachedAccounts([acct("api", "api_credit")]);
    expect(subchatsBlockedReason("ghost")).toBeUndefined();
    expect(subchatsBlockedReason(null)).toBeUndefined();
    expect(subchatsBlockedReason(undefined)).toBeUndefined();
  });
});
