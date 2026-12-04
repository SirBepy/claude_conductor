// @vitest-environment jsdom
//
// The draft editor's Revise menu sends a one-click instruction to the chat
// that wrote the draft. The prompt must carry the full current text (the
// per-turn injection only has an excerpt) and, when text was highlighted,
// confine the change to that span.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// sendRevision's own send path (sessionEvents + sendWithFailureRecovery) is
// exercised for real; only the daemon-facing leaf is mocked. The Revise menu's
// open/scope/send wiring (`ReviseMenuController`) now lives in drafts-revise.ts
// itself, so a prior version of this test that mocked `sendRevision` as seen
// by drafts-editor.ts's import no longer intercepts anything: the controller
// calls the module-local `sendRevision` directly, not through its own export.
const { invokeMock, sendWithFailureRecoveryMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  sendWithFailureRecoveryMock: vi.fn().mockResolvedValue(true),
}));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));
vi.mock("../src/views/sessions/send-with-failure-recovery.ts", () => ({
  sendWithFailureRecovery: (...a) => sendWithFailureRecoveryMock(...a),
}));

const { buildRevisionPrompt, buildLearnPrompt, presetAsk, REVISE_PRESETS } = await import("../src/views/sessions/drafts-revise.ts");
const { state } = await import("../src/views/sessions/state.ts");

const target = {
  topic: "Deploy slip",
  handle: "Bruno #2",
  version: 3,
  body: "Hey Bruno.\n\nThe backfill is slow.",
  selection: "",
};

describe("buildRevisionPrompt", () => {
  it("names the draft, carries the instruction and the full quoted body", () => {
    const p = buildRevisionPrompt(target, "Make it shorter.");
    expect(p.split("\n")[0]).toBe("[re: draft Bruno #2 v3 - Deploy slip]");
    expect(p).toContain("Make it shorter.");
    expect(p).toContain("> Hey Bruno.\n> \n> The backfill is slow.");
    expect(p).toContain('write_draft (action revise, id "Bruno #2")');
    expect(p).not.toContain("Only change this part");
  });

  it("confines the change to the highlighted span when there is one", () => {
    const p = buildRevisionPrompt({ ...target, selection: "The backfill is slow." }, "Explain it better.");
    expect(p).toContain("Only change this part, leave the rest as it is:\n> The backfill is slow.");
  });
});

describe("buildLearnPrompt", () => {
  const learn = {
    topic: "Deploy slip",
    handle: "Bruno #3",
    recipient: "Bruno Kecman",
    mine: { n: 3, body: "Bruno, it slips to Thursday." },
    claudes: { n: 2, body: "Hey Bruno, the backfill is slow." },
  };

  it("asks for a fact-check that writes any fix back as a new version", () => {
    const p = buildLearnPrompt(learn);
    expect(p.split("\n")[0]).toBe("[re: draft Bruno #3 v3 - Deploy slip] Check & learn");
    expect(p).toContain('write_draft (action revise, id "Bruno #3")');
  });

  it("carries both versions and says where each kind of lesson is saved, without asking", () => {
    const p = buildLearnPrompt(learn);
    expect(p).toContain("Your last version (v2):\n> Hey Bruno, the backfill is slow.");
    expect(p).toContain("My version (v3):\n> Bruno, it slips to Thursday.");
    expect(p).toContain("about Bruno Kecman only");
    expect(p).toContain('People/<their name>.md, under a "## Writing to them" heading');
    expect(p).toContain("~/.claude/refs/message-drafting.md");
    expect(p).toContain("without asking");
  });

  it("learns only, with no fact-check or rewrite, when the message is finished", () => {
    const p = buildLearnPrompt({ ...learn, learnOnly: true });
    expect(p.split("\n")[0]).toBe("[re: draft Bruno #3 v3 - Deploy slip] Learn");
    expect(p).toContain("Do not fact-check or rewrite it.");
    expect(p).not.toContain("write_draft");
    expect(p).toContain("Your last version (v2):\n> Hey Bruno, the backfill is slow.");
    expect(p).toContain("My version (v3):\n> Bruno, it slips to Thursday.");
    expect(p).toContain("~/.claude/refs/message-drafting.md");
  });

  it("still works when Claude never wrote a version", () => {
    const p = buildLearnPrompt({ ...learn, claudes: null });
    expect(p).not.toContain("Your last version");
    expect(p).toContain("My version (v3):");
  });
});

describe("presets", () => {
  it("offers the five quick revisions Joe picked", () => {
    expect(REVISE_PRESETS.map((p) => p.label)).toEqual([
      "Shorter",
      "Explain better",
      "More casual",
      "More direct",
      "Check accuracy",
    ]);
  });

  it("the accuracy check asks for subagents", () => {
    expect(presetAsk("accuracy")).toMatch(/subagents/);
    expect(presetAsk("nope")).toBeUndefined();
  });
});

describe("DraftsEditor Revise menu", () => {
  const priorSessions = state.sessions;

  beforeEach(() => {
    invokeMock.mockReset().mockResolvedValue(undefined);
    sendWithFailureRecoveryMock.mockReset().mockResolvedValue(true);
    // The draft's origin_session_id ("origin") is deliberately absent, so
    // sendRevision must fall back to the editor's own sessionId ("here") -
    // exercising the same fallback this test exercised when `sendRevision`
    // itself was mocked, before the Revise wiring moved into drafts-revise.ts.
    state.sessions = [{ session_id: "here", cwd: "/tmp" }];
    document.body.innerHTML = "";
  });

  afterEach(() => {
    state.sessions = priorSessions;
  });

  async function mountEditor(versions, current = 1, deps = {}) {
    const { DraftsEditor } = await import("../src/views/sessions/drafts-editor.ts");
    const root = document.createElement("div");
    document.body.appendChild(root);
    const draft = {
      id: "d1",
      topic: "Deploy slip",
      brief: "",
      receipts: [],
      variants: [
        {
          recipient: "Bruno",
          handle_n: 2,
          current,
          versions: versions ?? [{ n: 1, body: "Hey Bruno.", author: "ai", note: "", created_at: "2026-10-01T00:00:00Z" }],
        },
      ],
      state: "needs-you",
      origin_session_id: "origin",
      origin_label: "chat A",
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      seen_by_origin: true,
    };
    const editor = new DraftsEditor(root, draft, { sessionId: "here", onBack() {}, onChanged() {}, ...deps });
    root.redraw = () => editor.update(draft);
    root.editor = editor;
    return root;
  }

  it("puts a refused ask back in the box even when the editor redrew meanwhile", async () => {
    let refuse;
    sendWithFailureRecoveryMock.mockImplementation(() => new Promise((resolve) => { refuse = () => resolve(false); }));
    const root = await mountEditor();
    const input = root.querySelector("[data-revise-free]");
    input.value = "Mention the Thursday date";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(refuse).toBeTypeOf("function"));
    root.redraw();
    expect(root.querySelector("[data-revise-free]")).not.toBe(input);
    refuse();
    await vi.waitFor(() => expect(root.querySelector("[data-revise-free]").value).toBe("Mention the Thursday date"));
  });

  const menuRows = () => [...document.querySelectorAll(".composer-menu-popover [data-idx]")];

  /** The presets sit behind the footer box's "+", under the attach rows. */
  function openQuickChanges(root) {
    root.querySelector(".dr-foot .composer-plus").click();
    menuRows().find((b) => b.textContent.trim() === "Quick changes").click();
  }

  it("offers attaching and the quick changes behind the footer box's +", async () => {
    const root = await mountEditor();
    root.querySelector(".dr-foot .composer-plus").click();
    expect(menuRows().map((b) => b.textContent.trim())).toEqual(["Attach image", "Attach file", "Quick changes"]);
  });

  it("opens the quick changes and sends a preset to the authoring chat, falling back to this one", async () => {
    const root = await mountEditor();
    openQuickChanges(root);
    const items = root.querySelectorAll("[data-revise-preset]");
    expect(items.length).toBe(5);

    root.querySelector('[data-revise-preset="shorter"]').click();
    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    const [sessionId, , blocks] = sendWithFailureRecoveryMock.mock.calls[0];
    expect(sessionId).toBe("here");
    const text = blocks[0].text;
    expect(text).toContain("[re: draft Bruno #2 v1 - Deploy slip]");
    expect(text).toContain("Make it shorter.");
    expect(root.querySelector(".dr-rv-menu")).toBeNull();
  });

  it("sends free text typed in the footer box on Enter, and clears the box", async () => {
    const root = await mountEditor();
    const input = root.querySelector(".dr-foot [data-revise-free]");
    input.value = "Mention the Thursday date";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    expect(sendWithFailureRecoveryMock.mock.calls[0][2][0].text).toContain("Mention the Thursday date");
    expect(input.value).toBe("");
  });

  it("the presets menu carries no text box of its own", async () => {
    const root = await mountEditor();
    openQuickChanges(root);
    expect(root.querySelector(".dr-rv-menu [data-revise-free]")).toBeNull();
    expect(root.querySelectorAll("[data-revise-free]").length).toBe(1);
  });

  it("the footer box keeps a highlighted span as the scope", async () => {
    const root = await mountEditor();
    const body = root.querySelector(".dr-body");
    const textNode = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, "Hey".length);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);

    const input = root.querySelector("[data-revise-free]");
    input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    input.value = "Warmer greeting";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    expect(sendWithFailureRecoveryMock.mock.calls[0][2][0].text).toContain("Only change this part, leave the rest as it is:\n> Hey");
  });

  it("keeps the span captured by the box when + is pressed afterwards", async () => {
    const root = await mountEditor();
    const textNode = document.createTreeWalker(root.querySelector(".dr-body"), NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, "Hey".length);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    const input = root.querySelector("[data-revise-free]");
    input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    // Focusing the box takes the highlight away.
    input.focus();
    window.getSelection().removeAllRanges();

    root.querySelector(".dr-foot .composer-plus").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    openQuickChanges(root);
    root.querySelector('[data-revise-preset="shorter"]').click();

    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    expect(sendWithFailureRecoveryMock.mock.calls[0][2][0].text).toContain("Only change this part, leave the rest as it is:\n> Hey");
  });

  it("closes on an outside click", async () => {
    const root = await mountEditor();
    openQuickChanges(root);
    expect(root.querySelector(".dr-rv-menu")).not.toBeNull();

    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(root.querySelector(".dr-rv-menu")).toBeNull();
  });

  it("scopes the prompt to the highlighted span, captured before the click collapses it", async () => {
    const root = await mountEditor();
    const body = root.querySelector(".dr-body");
    const textNode = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, "Hey".length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const plus = root.querySelector(".dr-foot .composer-plus");
    const press = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    plus.dispatchEvent(press);
    // Held off, so a real browser keeps the highlight while the menus are used.
    expect(press.defaultPrevented).toBe(true);
    openQuickChanges(root);
    root.querySelector('[data-revise-preset="shorter"]').click();

    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    const text = sendWithFailureRecoveryMock.mock.calls[0][2][0].text;
    expect(text).toContain("Only change this part, leave the rest as it is:\n> Hey");
  });

  it("offers Check & learn only once the shown version is the user's own edit", async () => {
    const untouched = await mountEditor();
    expect(untouched.querySelector("[data-learn]")).toBeNull();

    document.body.innerHTML = "";
    const edited = await mountEditor(
      [
        { n: 1, body: "Hey Bruno, the backfill is slow.", author: "ai", note: "first pass", created_at: "2026-10-01T00:00:00Z" },
        { n: 2, body: "Bruno, it slips.", author: "user", note: "your edit", created_at: "2026-10-01T00:00:00Z" },
      ],
      2,
    );
    const btn = edited.querySelector("[data-learn]");
    expect(btn).not.toBeNull();
    btn.click();

    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    const text = sendWithFailureRecoveryMock.mock.calls[0][2][0].text;
    expect(text).toContain("Check & learn");
    expect(text).toContain("Your last version (v1):\n> Hey Bruno, the backfill is slow.");
    expect(text).toContain("My version (v2):\n> Bruno, it slips.");
    await vi.waitFor(() => expect(edited.querySelector(".dr-learn").textContent).toBe("Sent to Claude"));
  });

  const EDITED = [
    { n: 1, body: "Hey Bruno, the backfill is slow.", author: "ai", note: "first pass", created_at: "2026-10-01T00:00:00Z" },
    { n: 2, body: "Bruno, it slips.", author: "user", note: "your edit", created_at: "2026-10-01T00:00:00Z" },
  ];
  const calls = () => invokeMock.mock.calls.map((c) => c[0]).filter((c) => c.startsWith("set_draft"));

  it("Learn & archive sends the lesson request, then archives and leaves the card", async () => {
    const onBack = vi.fn();
    let accept;
    sendWithFailureRecoveryMock.mockImplementation(() => new Promise((resolve) => { accept = () => resolve(true); }));
    const root = await mountEditor(EDITED, 2, { onBack });
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    const text = sendWithFailureRecoveryMock.mock.calls[0][2][0].text;
    expect(text).toContain("] Learn\n");
    expect(text).toContain("My version (v2):\n> Bruno, it slips.");
    // Nothing is put away until the request is out.
    expect(calls()).toEqual([]);
    expect(root.querySelector("[data-learn-archive]").disabled).toBe(true);
    accept();
    await vi.waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith("set_draft_state", { sessionId: "here", id: "d1", next: "archived" });
  });

  it("Learn & archive keeps the draft open when the send failed", async () => {
    sendWithFailureRecoveryMock.mockResolvedValue(false);
    const onBack = vi.fn();
    const root = await mountEditor(EDITED, 2, { onBack });
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(root.querySelector("[data-learn-archive]").disabled).toBe(false));
    expect(onBack).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
  });

  it("an edit pressed straight into Learn & archive is saved once, before the archive", async () => {
    let land;
    invokeMock.mockImplementation((cmd) => (cmd === "set_draft_body" ? new Promise((r) => { land = r; }) : Promise.resolve()));
    // The panel destroys the editor on back, which flushes once more.
    let root;
    root = await mountEditor(EDITED, 2, { onBack: () => root.editor.destroy() });
    root.querySelector(".dr-body").innerHTML = "<p>Bruno, Thursday.</p>";
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(land).toBeTypeOf("function"));
    expect(sendWithFailureRecoveryMock).not.toHaveBeenCalled();
    land();
    await vi.waitFor(() => expect(calls()).toEqual(["set_draft_body", "set_draft_state"]));
    expect(sendWithFailureRecoveryMock.mock.calls[0][2][0].text).toContain("My version (v2):\n> Bruno, Thursday.");
  });

  it("text typed while Learn & archive is sending is saved before the archive", async () => {
    let accept;
    sendWithFailureRecoveryMock.mockImplementation(() => new Promise((resolve) => { accept = () => resolve(true); }));
    let root;
    root = await mountEditor(EDITED, 2, { onBack: () => root.editor.destroy() });
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    root.querySelector(".dr-body").innerHTML = "<p>Bruno, one more thing.</p>";
    accept();
    await vi.waitFor(() => expect(calls()).toEqual(["set_draft_body", "set_draft_state"]));
  });

  /** A mounted editor whose one autosave just failed. */
  async function afterFailedSave(deps) {
    let down = true;
    invokeMock.mockImplementation((cmd) => (cmd === "set_draft_body" && down ? Promise.reject(new Error("down")) : Promise.resolve()));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const root = await mountEditor(EDITED, 2, deps);
    const untouched = root.querySelector(".dr-body").innerHTML;
    root.querySelector(".dr-body").innerHTML = "<p>Bruno, Thursday.</p>";
    await root.editor.flush();
    down = false;
    return { root, undo: () => { root.querySelector(".dr-body").innerHTML = untouched; } };
  }
  const archived = () => expect(invokeMock).toHaveBeenCalledWith("set_draft_state", { sessionId: "here", id: "d1", next: "archived" });

  it("Learn & archive is not blocked by a failed save the user then undid", async () => {
    const onBack = vi.fn();
    const { root, undo } = await afterFailedSave({ onBack });
    undo();
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    archived();
  });

  it("Learn & archive is not blocked by a failed save a redraw replaced", async () => {
    const onBack = vi.fn();
    const { root } = await afterFailedSave({ onBack });
    root.redraw();
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    archived();
  });

  it("Learn & archive still archives after the card was left, past an undone failed save", async () => {
    let accept;
    sendWithFailureRecoveryMock.mockImplementation(() => new Promise((resolve) => { accept = () => resolve(true); }));
    const { root, undo } = await afterFailedSave();
    undo();
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    root.editor.destroy();
    accept();
    await vi.waitFor(archived);
  });

  it("text typed while the last save is on its way is saved before the archive", async () => {
    const lands = [];
    invokeMock.mockImplementation((cmd) => (cmd === "set_draft_body" ? new Promise((r) => lands.push(r)) : Promise.resolve()));
    let accept;
    sendWithFailureRecoveryMock.mockImplementation(() => new Promise((resolve) => { accept = () => resolve(true); }));
    let root;
    root = await mountEditor(EDITED, 2, { onBack: () => root.editor.destroy() });
    root.querySelector("[data-learn-archive]").click();
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    root.querySelector(".dr-body").innerHTML = "<p>one more thing</p>";
    accept();
    await vi.waitFor(() => expect(lands).toHaveLength(1));
    root.querySelector(".dr-body").innerHTML = "<p>and another</p>";
    lands[0]();
    await vi.waitFor(() => expect(lands).toHaveLength(2));
    expect(calls()).toEqual(["set_draft_body", "set_draft_body"]);
    lands[1]();
    await vi.waitFor(() => expect(calls()).toEqual(["set_draft_body", "set_draft_body", "set_draft_state"]));
  });

  it("the Archive icon does not archive over a save that failed", async () => {
    invokeMock.mockImplementation((cmd) => (cmd === "set_draft_body" ? Promise.reject(new Error("down")) : Promise.resolve()));
    const root = await mountEditor(EDITED, 2);
    root.querySelector(".dr-body").innerHTML = "<p>Bruno, Thursday.</p>";
    root.querySelector("[data-archive]").click();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls()).toEqual(["set_draft_body"]);
  });

  it("the Archive icon never lets a pending save land after it", async () => {
    let land;
    invokeMock.mockImplementation((cmd) => (cmd === "set_draft_body" ? new Promise((r) => { land = r; }) : Promise.resolve()));
    let root;
    root = await mountEditor(EDITED, 2, { onBack: () => root.editor.destroy() });
    root.querySelector(".dr-body").innerHTML = "<p>Bruno, Thursday.</p>";
    root.querySelector("[data-archive]").click();
    expect(calls()).toEqual(["set_draft_body"]);
    land();
    await vi.waitFor(() => expect(calls()).toEqual(["set_draft_body", "set_draft_state"]));
  });

  it("never reads Sent to Claude when the send failed", async () => {
    sendWithFailureRecoveryMock.mockResolvedValue(false);
    const edited = await mountEditor(
      [
        { n: 1, body: "Hey Bruno, the backfill is slow.", author: "ai", note: "first pass", created_at: "2026-10-01T00:00:00Z" },
        { n: 2, body: "Bruno, it slips.", author: "user", note: "your edit", created_at: "2026-10-01T00:00:00Z" },
      ],
      2,
    );
    edited.querySelector("[data-learn]").click();
    await vi.waitFor(() => expect(sendWithFailureRecoveryMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(edited.querySelector(".dr-learn").textContent).not.toBe("Sent to Claude");
  });
});
