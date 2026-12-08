// Reviewed 2026-12-08 (each animated list keeps its own closing rows, and the chat list popover closes when the pill is rebuilt): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-11-09: the desktop header no longer renders the three-dots (#viewMoreBtn, phone only now); this spec waits on the header and opens things with the keyboard instead.
// asserts: src/views/sessions/when-done-chip.ts, src/views/sessions/when-done-chip.css
import { test, expect } from "@playwright/test";
import { mountView, capture, SESSIONS_BASE_INVOKE } from "./harness";

// The header chip for an armed sleep/shutdown-when-done run: visible in the
// Chats header without opening any menu, with the postpone presets one click away.

const ARMED = {
  action: "shutdown",
  phase: "watching",
  countdown_remaining_secs: null,
  waiting_on: ["a", "b"],
  gave_up_reason: null,
  snoozed_until_unix_ms: null,
};

const BASE_INVOKE = {
  ...SESSIONS_BASE_INVOKE,
  list_instances: [],
  get_active_sessions: [],
};

test.describe("view-harness / when-done header chip", () => {
  test("an armed run shows in the header and opens the postpone card", async ({ page }) => {
    await mountView(page, { view: "sessions", invoke: { ...BASE_INVOKE, get_when_done_state: ARMED } });

    const chip = page.locator("#when-done-chip-host");
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("Shutdown when idle · 2 chats");
    await capture(page.locator(".view-sessions .view-header"), "when-done-chip-armed");

    await chip.locator("[data-when-done-chip]").click();
    const pop = page.locator(".when-done-popover");
    await expect(pop).toBeVisible();
    await expect(pop.locator(".wd-card-btn:visible")).toHaveText(["+30 min", "Pick time", "Don't shut down"]);
    await capture(page, "when-done-chip-popover");
    await pop.locator("[data-wd-pick]").click();
    await expect(pop).toContainText("Postpone until");
    await capture(page, "when-done-chip-picktime");
  });

  test("the countdown pill counts the seconds", async ({ page }) => {
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...BASE_INVOKE,
        get_when_done_state: { ...ARMED, phase: "countingDown", countdown_remaining_secs: 28, waiting_on: [] },
      },
    });
    const chip = page.locator("#when-done-chip-host");
    await expect(chip).toContainText("until shutdown");
    await capture(page.locator(".view-sessions .view-header"), "when-done-chip-countdown");
  });

  test("nothing armed shows no chip", async ({ page }) => {
    await mountView(page, { view: "sessions", invoke: { ...BASE_INVOKE, get_when_done_state: { ...ARMED, action: null, phase: "disarmed" } } });
    await page.locator(".view-sessions .view-header").waitFor();
    await expect(page.locator("#when-done-chip-host")).toBeHidden();
  });
});
