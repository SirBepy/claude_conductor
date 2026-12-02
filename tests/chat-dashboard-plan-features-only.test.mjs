// @vitest-environment jsdom
// asserts: src/views/sessions/chat-dashboard/plan-card.ts, src/shared/chat/dashboard/dashboard-model.ts

// A main chat's Plan card is only the header and the merged feature lines (Joe, 2026-11-29: "it was
// just meant to be the new plan items components"). The old run-plan block (run title, Running pill,
// progress bar, step chips) is gone: a run handed to the model or to the renderer draws nothing.

import { describe, it, expect } from "vitest";

const { renderPlan, initialPlanUi } = await import("../src/views/sessions/chat-dashboard/plan-card.ts");
const { deriveDashboard } = await import("../src/shared/chat/dashboard/dashboard-model.ts");

const planOf = (input) => deriveDashboard({ messages: [], plans: [], now: 1, ...input }).right.find((z) => z.id === "plan").state;
const ctx = () => ({ ui: initialPlanUi(), busy: false, idleAt: null, card: () => "" });
const row = { key: "todo:pc-1", title: "Pre-release todos", chats: [] };

describe("Plan card draws only the merged feature lines", () => {
  it("derives no run, whatever the caller still passes", () => {
    const s = planOf({ mainChat: true, run: { id: "run-1", title: "Pre-release todo fixes", chains: [], end: [], done: 3, total: 5, phase: "running", wakes: "" } });
    expect(s).not.toHaveProperty("run");
  });

  it("a state that still carries a run draws no run host, title, pill or progress bar", () => {
    const s = { ...planOf({ mainChat: true }), features: { rows: [row] }, run: { title: "Pre-release todo fixes", phase: "running", done: 3, total: 5 } };
    const html = renderPlan(s, ctx());
    expect(html).toContain("pf-host");
    expect(html).not.toContain("rn-");
    expect(html).not.toContain("Pre-release todo fixes");
  });

  it("an idle main chat's card is the switch host and the lines host only", () => {
    const box = document.createElement("div");
    box.innerHTML = renderPlan(planOf({ mainChat: true }), ctx());
    expect([...box.querySelector(".cdash-plan.is-features").children].map((el) => el.className)).toEqual(["cdash-h pf-top", "pf-host"]);
  });
});
