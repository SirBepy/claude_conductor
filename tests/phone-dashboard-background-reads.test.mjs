// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/done-history.ts, src/views/sessions/chat-dashboard/sub-kinds.ts, src/views/sessions/chat-dashboard/preview-tiles.ts, src/views/sessions/chat-kind-glyph.ts

// The reads the dashboard fires by itself pass `background`, so a slow one never raises the phone's
// "Waiting for your PC" strip. The Full history window's read, which Joe waits on, stays tracked.

import { describe, it, expect, beforeEach, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn(async () => null) }));
vi.mock("../src/shared/ipc", () => ({ invoke }));

const { DoneHistory, readDoneHistory } = await import("../src/views/sessions/chat-dashboard/done-history.ts");
const { SubKinds } = await import("../src/views/sessions/chat-dashboard/sub-kinds.ts");
const { PreviewTiles } = await import("../src/views/sessions/chat-dashboard/preview-tiles.ts");
const { chatKindIcon } = await import("../src/views/sessions/chat-kind-glyph.ts");

const optsOf = (cmd) => invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[2]);

describe("the dashboard's own reads", () => {
  beforeEach(() => invoke.mockClear());

  it("reads the Done history in the background for the card", () => {
    const history = new DoneHistory({ sessionId: () => "main", changed: () => {} });
    history.ensure("");
    expect(optsOf("list_done_history")).toEqual([{ background: true }]);
    history.dispose();
  });

  it("keeps the Full history read tracked", async () => {
    await readDoneHistory("main");
    expect(optsOf("list_done_history")).toEqual([undefined]);
  });

  it("reads sub briefs in the background", () => {
    const kinds = new SubKinds(() => {});
    kinds.ensure(["sub-a"]);
    chatKindIcon("sub-b", "Footer sub", true);
    expect(optsOf("get_sub_brief")).toEqual([{ background: true }, { background: true }]);
    kinds.dispose();
  });

  it("reads the preview list in the background", () => {
    const tiles = new PreviewTiles({ sessionId: () => "main", schedule: () => {} });
    tiles.ensureLoaded();
    expect(optsOf("list_previews")).toEqual([{ background: true }]);
    tiles.dispose();
  });
});
