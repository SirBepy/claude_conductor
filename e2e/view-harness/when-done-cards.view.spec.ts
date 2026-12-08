// asserts: src/shared/when-done-cards.ts, src/shared/when-done-cards.css, src/views/settings/subviews/power/nightly.ts
import { test, expect } from "@playwright/test";
import { mountView, capture, SESSIONS_BASE_INVOKE } from "./harness";

const STATE = {
  action: "shutdown",
  phase: "watching",
  countdown_remaining_secs: null,
  waiting_on: [],
  gave_up_reason: null,
  nightly: true,
  rehearsal: false,
  restored: false,
  strict: true,
  forced: false,
  snoozed_until_unix_ms: null,
  off_by_unix_ms: null,
};

// The cards are driven directly: only the Chats window wires them at boot.
async function show(page: import("@playwright/test").Page, patch: object) {
  await page.evaluate(
    async (s) => {
      const mod = await import(/* @vite-ignore */ "/shared/when-done-cards.ts");
      // Plain JSON across the page boundary, so the action widens to string.
      mod.applyWhenDoneState(s as never);
    },
    { ...STATE, ...patch },
  );
}

test("the reminder and the countdown cards", async ({ page }) => {
  await mountView(page, { view: "sessions", invoke: { ...SESSIONS_BASE_INVOKE, list_instances: [], get_active_sessions: [] } });
  await page.locator(".view-sessions .view-header").waitFor();
  const now = Date.now();
  const card = page.locator("#toastStack .wd-card");

  await show(page, { snoozed_until_unix_ms: now + 3_600_000, off_by_unix_ms: now + 4 * 3_600_000 });
  await expect(card).toContainText("no matter what");
  await expect(card.locator(".wd-card-btn")).toHaveCount(2);
  await page.waitForTimeout(400);
  await capture(card, "wd-built-reminder");

  await show(page, { phase: "countingDown", countdown_remaining_secs: 24, off_by_unix_ms: now + 3 * 3_600_000 });
  await expect(page.locator("#toastStack .wd-card--count")).toContainText("24s");
  await page.waitForTimeout(1200);
  await capture(page.locator("#toastStack .wd-card--count"), "wd-built-countdown");

  await show(page, { phase: "disarmed", action: null });
  await expect(card).toHaveCount(0);
});

test("the Rehearse row", async ({ page }) => {
  await mountView(page, {
    view: "settings-power",
    invoke: { get_settings: { theme: "void", nightlyWhenDone: { enabled: true } }, get_storage_info: [], list_api_keys: [] },
  });
  const section = page.locator(".kit-section", { hasText: "Nightly" }).first();
  await expect(section.locator("#nightlyWhenDoneRehearse")).toBeVisible();
  await capture(section, "wd-built-settings");
});
