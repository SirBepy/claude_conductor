// asserts: src/shared/chat/dashboard/subs-model.ts, src/views/sessions/chat-dashboard/subs-source.ts, src/views/sessions/sidebar-row-visuals.ts

// The rules about a chat's subs: the sub list's one-hour fold of finished ones, the
// words for a sub that is not progressing, and the model + effort text every surface renders.

import { describe, it, expect } from "vitest";

const { isFolded, FINISHED_KEEP_MS, formatRunTime, subWhy } = await import("../src/shared/chat/dashboard/subs-model.ts");
const { modelEffortTextHtml } = await import("../src/views/sessions/sidebar-row-visuals.ts");

const NOW = 1_800_000_000_000;
const item = (id, kind, extra = {}) => ({
  id, name: id, kind, closing: false, model: "claude-sonnet-4-6", effort: "high",
  progress: "", startedAt: null, finishedAt: null, ring: { kind: "none" }, ...extra,
});

describe("the one-hour fold", () => {
  const fold = (kind, extra) => isFolded(item("f", kind, extra), NOW);

  it("keeps a finished sub for exactly one hour, then folds it", () => {
    expect(fold("finished", { finishedAt: NOW - FINISHED_KEEP_MS + 1 })).toBe(false);
    expect(fold("finished", { finishedAt: NOW - FINISHED_KEEP_MS })).toBe(true);
  });

  it("never folds a working, queued or asking sub, however long it has run", () => {
    for (const k of ["working", "queued", "asking"]) expect(fold(k, { finishedAt: NOW - 5 * FINISHED_KEEP_MS })).toBe(false);
  });

  it("keeps a closing sub in view: it is not finished yet", () => {
    expect(fold("finished", { closing: true, finishedAt: NOW - 3 * FINISHED_KEEP_MS })).toBe(false);
  });

  it("folds a finished sub nothing dates, rather than showing it for ever", () => {
    expect(fold("finished", {})).toBe(true);
  });
});

describe("model + effort text", () => {
  it("names the family and the effort as words", () => {
    expect(modelEffortTextHtml("claude-sonnet-4-5", "high")).toContain("Sonnet high");
    expect(modelEffortTextHtml("claude-sonnet-4-5", "high")).toContain('class="session-model-text"');
  });

  it("keeps an Endpoint account's model id verbatim, with the effort", () => {
    expect(modelEffortTextHtml("k3.1-pro", "medium")).toContain("k3.1-pro medium");
  });

  it("names the model alone when no effort is recorded", () => {
    expect(modelEffortTextHtml("claude-opus-4-8")).toContain("Opus");
    expect(modelEffortTextHtml("claude-opus-4-8")).not.toContain("data-tip=\"Opus \"");
  });

  it("draws nothing without a model", () => {
    expect(modelEffortTextHtml("", "max")).toBe("");
  });
});

describe("run time", () => {
  it("reads mm:ss under an hour and h:mm:ss after", () => {
    expect(formatRunTime(0)).toBe("00:00");
    expect(formatRunTime(65_000)).toBe("01:05");
    expect(formatRunTime(3_725_000)).toBe("1:02:05");
    expect(formatRunTime(-5)).toBe("00:00");
  });
});

describe("why a sub is not progressing", () => {
  it("says in one line why each such sub is not progressing", () => {
    const hover = (over) => ({ stateWord: "", step: null, action: null, queue: null, resetsAt: null, gaming: false, ...over });
    const now = Date.UTC(2026, 10, 14, 12, 0, 0);
    expect(subWhy(item("a", "asking"), now)).toBe("Needs your answer");
    expect(subWhy(item("q", "queued", { hover: hover({ queue: { waitingFor: "Footer", place: 2, behind: null } }) }), now)).toBe("Waits for Footer, 2 in line");
    expect(subWhy(item("q", "queued", { hover: hover({ queue: { waitingFor: null, place: 1, behind: "Auth" } }) }), now)).toBe("Waits for Auth, next in line");
    expect(subWhy(item("q", "queued"), now)).toBe("Queued");
    expect(subWhy(item("p", "paused", { hover: hover({ gaming: true }) }), now)).toBe("Paused while you game");
    expect(subWhy(item("p", "paused"), now)).toBe("Paused");
    expect(subWhy(item("l", "limited", { hover: hover({ resetsAt: now + 3_600_000 }) }), now)).toMatch(/^Usage limit, back at \d/);
    expect(subWhy(item("l", "limited", { hover: hover({ resetsAt: now - 1 }) }), now)).toBe("At its usage limit");
    expect(subWhy(item("s", "stopped"), now)).toBe("Stopped without finishing");
    expect(subWhy(item("w", "working", { hover: hover({ action: { text: "Editing footer.css", at: now } }) }), now)).toBe("Editing footer.css");
  });
});
