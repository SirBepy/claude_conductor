// @vitest-environment jsdom
// asserts: src/views/sessions/permission-modal/asker-face.ts, src/views/sessions/permission-modal/question-ui-templates.ts

import { describe, it, expect, beforeEach } from "vitest";
import { state } from "../src/views/sessions/state.ts";
import { adoptSubchatsOn } from "../src/views/sessions/permission-modal/gating.ts";
import { askerFaceOf } from "../src/views/sessions/permission-modal/asker-face.ts";
import { fromChipHtml } from "../src/views/sessions/permission-modal/question-ui-templates.ts";

const row = (session_id, name, extra = {}) => ({ session_id, name, model: "claude-sonnet-4-5", effort: "high", ...extra });

describe("who a card says it comes from (C5)", () => {
  beforeEach(() => {
    state.sessions = [row("main", "CV redesign"), row("sub-a", "Review session code", { subchat_of: "main" }), row("solo", "Solo chat")];
    adoptSubchatsOn("main");
  });

  it("a sub's own card, even alone, is that sub with its model and job", () => {
    const face = askerFaceOf({ session_id: "sub-a", display_session_id: "main", sub_name: "Review session code", sub_task: "Review it" });
    expect(face).toEqual({ id: "sub-a", name: "Review session code", task: "Review it", model: "claude-sonnet-4-5", effort: "high" });
  });

  it("the main chat's own card is the Main chat, and a plain chat's is nobody", () => {
    expect(askerFaceOf({ session_id: "main" })).toEqual({ id: "main", name: "Main chat", main: true });
    expect(askerFaceOf({ session_id: "solo" })).toBeUndefined();
  });

  it("a daemon card about a sub names that sub, taking the row's name when the daemon sent none", () => {
    const card = { session_id: "main", display_session_id: "main", daemon_card: true, sub_id: "sub-a" };
    expect(askerFaceOf({ ...card, sub_name: "Header" })?.name).toBe("Header");
    expect(askerFaceOf(card)?.name).toBe("Review session code");
    // A daemon card about no sub (a close approval) is not the main chat asking.
    expect(askerFaceOf({ ...card, sub_id: undefined })).toBeUndefined();
  });
});

describe("fromChipHtml", () => {
  it("draws a sub as its chat type icon left of its name: no avatar, ring, model words or native tooltip", () => {
    const html = fromChipHtml({ id: "sub-a", name: "Review session code", model: "claude-sonnet-4-5", effort: "high" });
    const box = document.createElement("div");
    box.innerHTML = html;
    expect(box.querySelector(".prompt-from--sub").textContent).toBe("Review session code");
    const chip = box.querySelector(".prompt-from--sub");
    expect(chip.firstElementChild.className).toBe("ph ph-magnifying-glass chat-kind-glyph");
    expect(box.querySelectorAll("i")).toHaveLength(1);
    expect(box.querySelector("svg, img, .session-model-text")).toBeNull();
    expect(box.querySelector("[title]")).toBeNull();
  });

  it("draws the main chat as its name alone, and nothing without a name", () => {
    const html = fromChipHtml({ name: "Main chat", main: true });
    expect(html).toContain("prompt-from--main");
    expect(html).not.toContain("<i ");
    expect(fromChipHtml(undefined)).toBe("");
    expect(fromChipHtml({})).toBe("");
  });
});
