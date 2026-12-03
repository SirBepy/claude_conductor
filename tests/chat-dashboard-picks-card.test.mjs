// @vitest-environment jsdom
//
// The Autopilot picks card's click behaviour (pc-1750) against a deferred daemon:
// a second click on Send to chat while the first is still saving sends nothing
// more, and an empty box saves nothing.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("../src/shared/transport.ts", () => ({ getTransport: () => ({ listen: async () => () => {} }), isRemote: () => false }));
vi.mock("../src/shared/toast.ts", () => ({ showToast: vi.fn() }));

const { PicksCard } = await import("../src/views/sessions/chat-dashboard/picks-card.ts");
const { derivePicks, normalisePicks } = await import("../src/shared/chat/dashboard/picks-model.ts");

const pick = (over = {}) => ({
  id: "P1", date: "2026-11-15T03:00:00+01:00", who: "Footer", sub: null, question: "Which colour?",
  options: ["Teal", "Navy"], pick: "Teal", reason: "logo", landed: "", status: "unreviewed", instead: null, corrected_note: null, ...over,
});

let host;
let card;
let send;

function mount(picks, { viewing = "main", sendResult = true } = {}) {
  host = document.createElement("div");
  document.body.append(host);
  send = vi.fn().mockResolvedValue(sendResult);
  card = new PicksCard({ sessionId: () => viewing, schedule: () => {}, send });
  // The dashboard hands the card the list it read; `adopt` is what a daemon read ends in.
  card.adopt({ owner: "main", picks });
  card.update(host, derivePicks(normalisePicks({ owner: "main", picks })));
}

const click = (sel) => host.querySelector(sel).click();

// The overrule box lists skills when it opens, so saves are told apart by command.
const saves = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "picks_review");
/** Answers each save with the next reply, repeating the last; an Error rejects. */
function onSave(...replies) {
  invokeMock.mockImplementation(async (cmd) => {
    if (cmd !== "picks_review") return [];
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    return reply;
  });
}
const overruled = () => ({ owner: "main", picks: [pick({ status: "overruled", instead: "Navy" })] });

beforeEach(() => {
  document.body.innerHTML = "";
  invokeMock.mockReset();
});

describe("PicksCard overrule", () => {
  it("a second click while the first is saving sends one review and one message", async () => {
    let release;
    invokeMock.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ owner: "main", picks: [pick({ status: "overruled", instead: "Navy" })] }); }),
    );
    mount([pick()]);
    click('[data-pk-act="overrule-open"]');
    const box = host.querySelector("textarea");
    box.value = "Navy";
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
    click(".pk-send");
    click(".pk-send");
    // The correction goes out first, then the row is saved.
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(saves()).toHaveLength(1);
  });

  it("Change answer sends the prefilled earlier answer when the box is left untouched", async () => {
    onSave(overruled());
    mount([pick({ status: "overruled", instead: "Navy" })]);
    click('[data-pk-act="overrule-open"]');
    expect(host.querySelector("textarea").value).toBe("Navy");
    click(".pk-send");
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    expect(send).toHaveBeenCalledTimes(1);
    expect(saves()[0][1]).toMatchObject({ id: "P1", action: "overrule", instead: "Navy" });
  });

  it("on a sub's dashboard the correction goes to the main chat that owns the list", async () => {
    invokeMock.mockResolvedValue({ owner: "main", picks: [pick({ status: "overruled", instead: "Navy" })] });
    mount([pick()], { viewing: "sub-1" });
    click('[data-pk-act="overrule-open"]');
    host.querySelector("textarea").value = "Navy";
    host.querySelector("textarea").dispatchEvent(new window.Event("input", { bubbles: true }));
    click(".pk-send");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][1]).toBe("main");
  });

  it("a refused send leaves the row unmarked, the box open and says so", async () => {
    mount([pick()], { sendResult: false });
    click('[data-pk-act="overrule-open"]');
    host.querySelector("textarea").value = "Navy";
    host.querySelector("textarea").dispatchEvent(new window.Event("input", { bubbles: true }));
    // A click moves the focus to the button, so the held redraw may land.
    host.querySelector("textarea").blur();
    click(".pk-send");
    await vi.waitFor(() => expect(host.querySelector(".pk-send-failed")).not.toBeNull());
    expect(saves()).toHaveLength(0);
    expect(host.querySelector(".pk-chip").textContent).toBe("To review");
    expect(host.querySelector("textarea").value).toBe("Navy");
  });

  it("a failed save after the chat got the correction is retried without sending it twice", async () => {
    onSave(new Error("daemon said no"), overruled());
    mount([pick()]);
    click('[data-pk-act="overrule-open"]');
    host.querySelector("textarea").value = "Navy";
    host.querySelector("textarea").dispatchEvent(new window.Event("input", { bubbles: true }));
    host.querySelector("textarea").blur();
    click(".pk-send");
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    await vi.waitFor(() => expect(host.querySelector(".pk-send").disabled).toBe(false));
    expect(send).toHaveBeenCalledTimes(1);
    // The retry saves the row; the chat is not told again.
    click(".pk-send");
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the refused-send line goes away when the box is cancelled", async () => {
    mount([pick()], { sendResult: false });
    click('[data-pk-act="overrule-open"]');
    host.querySelector("textarea").value = "Navy";
    host.querySelector("textarea").dispatchEvent(new window.Event("input", { bubbles: true }));
    host.querySelector("textarea").blur();
    click(".pk-send");
    await vi.waitFor(() => expect(host.querySelector(".pk-send-failed")).not.toBeNull());
    click('[data-pk-act="overrule-cancel"]');
    expect(host.querySelector(".pk-send-failed")).toBeNull();
  });

  it("Send again sends once on a double click and shows a refused send on the row", async () => {
    let finish;
    mount([pick({ status: "overruled", instead: "Navy" })]);
    send.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    click('[data-pk-act="resend"]');
    click('[data-pk-act="resend"]');
    expect(send).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-pk-act="resend"]').disabled).toBe(true);
    finish(false);
    await vi.waitFor(() => expect(host.querySelector(".pk-send-failed")).not.toBeNull());
    expect(host.querySelector('[data-pk-act="resend"]').disabled).toBe(false);
  });

  it("Change answer shows the earlier answer's files as chips, not as markup", async () => {
    const instead = 'Navy\n<pasted-log id="ab12" name="pasted_log.txt">\nline one\n</pasted-log:ab12>\n<file:/data/brief.pdf::brief.pdf>';
    onSave(overruled());
    mount([pick({ status: "overruled", instead })]);
    click('[data-pk-act="overrule-open"]');
    expect(host.querySelector("textarea").value).toBe("Navy");
    expect([...host.querySelectorAll(".pk-form .att-name")].map((e) => e.textContent)).toEqual(["brief.pdf", "pasted_log.txt"]);
    click(".pk-send");
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    const sent = saves()[0][1].instead;
    expect(sent).toContain("<file:/data/brief.pdf::brief.pdf>");
    expect(sent).toContain("line one");
  });

  it("holds a redraw while an overrule waits for its upload, then sends it", async () => {
    let upload;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "paste_attachment") return new Promise((resolve) => { upload = () => resolve("/data/u.png"); });
      return cmd === "picks_review" ? overruled() : [];
    });
    mount([pick()]);
    click('[data-pk-act="overrule-open"]');
    const box = host.querySelector("textarea");
    const input = host.querySelector(".pk-form .composer-file-input");
    const file = new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new window.Event("change"));
    await vi.waitFor(() => expect(upload).toBeTypeOf("function"));
    box.value = "Navy";
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
    box.blur();
    click(".pk-send");

    card.update(host, derivePicks(normalisePicks({ owner: "main", picks: [pick({ reason: "changed" })] })));
    expect(host.querySelector("textarea")).toBe(box);
    upload();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  // Enter leaves the focus in the box, which holds every other redraw.
  const overruleWithEnter = () => {
    click('[data-pk-act="overrule-open"]');
    const box = host.querySelector("textarea");
    box.focus();
    box.value = "Navy";
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
    box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };

  it("closes the box after an overrule sent with Enter", async () => {
    onSave(overruled());
    mount([pick()]);
    overruleWithEnter();
    await vi.waitFor(() => expect(host.querySelector(".pk-form")).toBeNull());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows a refused send while the box keeps the focus and the words", async () => {
    onSave(overruled());
    mount([pick()], { sendResult: false });
    overruleWithEnter();
    await vi.waitFor(() => expect(host.querySelector(".pk-send-failed")).not.toBeNull());
    const box = host.querySelector("textarea");
    expect(box.value).toBe("Navy");
    expect(document.activeElement).toBe(box);
  });

  it("an empty box saves nothing", async () => {
    mount([pick()]);
    click('[data-pk-act="overrule-open"]');
    expect(host.querySelector(".pk-send").disabled).toBe(true);
    click(".pk-send");
    host.querySelector("textarea").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(saves()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
});
