import path from "node:path";
import { expect, test } from "@playwright/test";
import { invokeCalls, mountView } from "./harness";
import { shotDir } from "./shot-dir";
import type { ScheduledItem } from "../../src/types/ipc.generated";

// asserts: src/views/schedule/schedule-render.ts, src/views/schedule/schedule-format.ts, src/views/schedule/schedule.ts, src/views/schedule/schedule-recurrence.ts, src/views/schedule/schedule.css

// A repeating item has an on/off switch. Switching it off opens a drawer
// asking for how long, and only a choice there calls the daemon; a switched-off
// row is dimmed with an "Off until ..." pill, and its switch turns it straight
// back on.

const SCREENSHOT_DIR = shotDir();

function at(daysFromToday: number, hour: number, minute = 0): string {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate() + daysFromToday, hour, minute, 0, 0).toISOString();
}

const BASE: ScheduledItem = {
  id: "base",
  kind: { type: "main_chat", cwd: "C:/Projects/zng-app", model: "claude-opus-5", effort: "high", account_id: null, auto_accept: false },
  prompt: "/kickoff",
  fire_at: at(0, 14),
  recurrence: { time: "14:00", rule: { type: "daily" } },
  status: { type: "pending" },
  created_at: at(-3, 9),
  last_fired_at: null,
  last_result: null,
  last_session_id: null,
  guard: null,
  last_skip: null,
};

test("switching a repeating item off asks how long, and a switched-off row is dimmed and turns back on", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.clock.install({ time: new Date(new Date().setHours(12, 0, 0, 0)) });
  await mountView(page, {
    view: "schedule",
    invoke: {
      schedule_list: [
        { ...BASE, id: "kickoff", prompt: "/kickoff" },
        {
          ...BASE,
          id: "jobhunt",
          kind: { ...BASE.kind, cwd: "C:/Projects/job-hunt" } as ScheduledItem["kind"],
          fire_at: at(0, 15),
          recurrence: { time: "15:00", rule: { type: "daily" } },
          paused: true,
          paused_until: at(3, 0),
        },
      ],
      schedule_list_external: [],
      list_instances: [],
      schedule_set_paused: null,
    },
  });

  const rows = page.locator(".agenda-list .agenda-row");
  await expect(rows).toHaveCount(2);
  const on = rows.filter({ hasText: "zng-app" });
  const off = rows.filter({ hasText: "job-hunt" });

  await expect(on.locator(".schedule-switch input")).toBeChecked();
  await expect(off).toHaveClass(/agenda-row--paused/);
  await expect(off.locator(".schedule-status-pill--paused")).toContainText("Off until");
  await expect(off.locator(".schedule-switch input")).not.toBeChecked();
  await page.locator(".agenda").screenshot({ path: path.join(SCREENSHOT_DIR, "schedule-pause-rows.png") });

  // Switching off opens the drawer and calls nothing yet.
  await on.locator(".schedule-switch").click();
  const drawer = on.locator(".schedule-pause-drawer");
  await expect(drawer).toBeVisible();
  await expect(on.locator(".schedule-switch input")).toBeChecked();
  expect((await invokeCalls(page)).filter((c) => c.cmd === "schedule_set_paused")).toHaveLength(0);
  await page.waitForTimeout(400); // let the drawer's entrance finish before the shot
  await page.locator(".agenda").screenshot({ path: path.join(SCREENSHOT_DIR, "schedule-pause-drawer.png") });

  await drawer.getByRole("button", { name: "1 week" }).click();
  const offCalls = (await invokeCalls(page)).filter((c) => c.cmd === "schedule_set_paused");
  expect(offCalls).toHaveLength(1);
  const offArgs = offCalls[0]!.args as { id: string; paused: boolean; until: string };
  expect(offArgs.id).toBe("kickoff");
  expect(offArgs.paused).toBe(true);
  const days = (new Date(offArgs.until).getTime() - Date.now()) / 86_400_000;
  expect(Math.round(days)).toBe(7);
  await expect(page.locator(".schedule-pause-drawer")).toHaveCount(0);

  // The switched-off row's switch turns it straight back on, no drawer.
  await off.locator(".schedule-switch").click();
  const onCalls = (await invokeCalls(page)).filter((c) => c.cmd === "schedule_set_paused");
  expect(onCalls).toHaveLength(2);
  expect(onCalls[1]!.args).toMatchObject({ id: "jobhunt", paused: false });
  await expect(page.locator(".schedule-pause-drawer")).toHaveCount(0);
});
