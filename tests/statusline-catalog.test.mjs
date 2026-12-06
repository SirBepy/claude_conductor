import { describe, it, expect } from "vitest";
import {
  DEFAULT_ROWS, MAX_ROWS, isToolChip, chipToolName, isKnownChip, STATIC_CHIPS,
} from "../src/views/sessions/statusline-catalog.ts";
import { migrateLegacyFields, withForcedAccountChip, withForcedModelEffortChip } from "../src/views/sessions/session-statusbar-helpers.ts";

describe("the desktop's model and effort chip", () => {
  it("stands next to the account chip, or first where there is none", () => {
    expect(withForcedModelEffortChip([["account", "git"]], "desktop")).toEqual([["account", "model_effort", "git"]]);
    expect(withForcedModelEffortChip([["git"], ["messages"]], "desktop")).toEqual([["model_effort", "git"], ["messages"]]);
  });
  it("leaves an emptied bar empty", () => {
    expect(withForcedModelEffortChip([], "desktop")).toEqual([]);
    expect(withForcedModelEffortChip([["account"]], "desktop")).toEqual([["account"]]);
  });
  it("is not added to the phone, or beside a layout that already says model or effort", () => {
    expect(withForcedModelEffortChip([["git"]], "mobile")).toEqual([["git"]]);
    for (const own of ["model", "effort", "model_effort"]) {
      expect(withForcedModelEffortChip([[own]], "desktop")).toEqual([[own]]);
    }
  });
});

describe("statusline catalog", () => {
  it("DEFAULT_ROWS is one row within the cap", () => {
    expect(DEFAULT_ROWS.length).toBe(1);
    expect(DEFAULT_ROWS.length).toBeLessThanOrEqual(MAX_ROWS);
  });
  it("every DEFAULT_ROWS chip is known", () => {
    for (const row of DEFAULT_ROWS) for (const c of row) expect(isKnownChip(c)).toBe(true);
  });
  it("tool chip helpers round-trip", () => {
    expect(isToolChip("tool:Read")).toBe(true);
    expect(isToolChip("model")).toBe(false);
    expect(chipToolName("tool:Read")).toBe("Read");
  });
  it("context variants both exist", () => {
    expect(STATIC_CHIPS.context_pct).toBeTruthy();
    expect(STATIC_CHIPS.context_tokens).toBeTruthy();
  });
});

describe("legacy migration", () => {
  it("puts enabled fields on row 1 and visible tools on row 2", () => {
    const rows = migrateLegacyFields(
      ["model", "branch", "context", "messages"], // legacy statuslineFields (legacy "context" => context_pct)
      ["AskUserQuestion", "TodoWrite"],            // legacy tallyHiddenTools
    );
    expect(rows[0]).toEqual(["model", "branch", "context_pct", "messages"]);
    expect(rows[1]).toContain("tool:Read");
    expect(rows[1]).not.toContain("tool:AskUserQuestion");
    expect(rows[1]).not.toContain("tool:TodoWrite");
  });
  it("drops unknown legacy fields", () => {
    const rows = migrateLegacyFields(["model", "bogus"], []);
    expect(rows[0]).toEqual(["model"]);
  });
});

describe("withForcedAccountChip", () => {
  it("leaves rows untouched with fewer than 2 accounts", () => {
    const rows = [["git", "context_pct"]];
    expect(withForcedAccountChip(rows, 1)).toBe(rows);
    expect(withForcedAccountChip(rows, 0)).toBe(rows);
  });
  it("prepends account to the first row once 2+ accounts exist", () => {
    const rows = [["git", "context_pct"], ["tool:Read"]];
    expect(withForcedAccountChip(rows, 2)).toEqual([["account", "git", "context_pct"], ["tool:Read"]]);
  });
  it("doesn't duplicate an account chip already placed in the rows", () => {
    const rows = [["account", "git"]];
    expect(withForcedAccountChip(rows, 2)).toBe(rows);
    const rows2 = [["git"], ["account"]];
    expect(withForcedAccountChip(rows2, 3)).toBe(rows2);
  });
  it("handles an empty rows layout", () => {
    expect(withForcedAccountChip([], 2)).toEqual([["account"]]);
  });
});
