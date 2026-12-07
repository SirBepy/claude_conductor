// asserts: src/shared/toast.css
// asserts: src/shared/toast.ts
import { test, expect } from "@playwright/test";
import { mountView, mountViewPhone, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// Joe, 2026-12-07: a toast never sits in the centre of the screen and can always be dismissed.
for (const [name, size] of [["desktop", { width: 1280, height: 780 }], ["phone", { width: 393, height: 820 }]] as const) {
  test(`a toast sits bottom right, just above the message box, and closes (${name})`, async ({ page }) => {
    const session = sessionInstance();
    await page.setViewportSize(size);
    // The phone path (no Tauri global) draws no FAB, as on a real phone.
    await (name === "phone" ? mountViewPhone : mountView)(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [session],
        get_active_sessions: [session],
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      },
    });
    await page.locator("#sessions-list li[data-session-id='s1']").click();
    const composer = page.locator("#session-pane .session-composer");
    await composer.waitFor();
    await waitForPaneSettled(page);
    await page.evaluate(async () =>
      (await import("/shared/toast.ts" as string)).showToast("RAM is 90% full.", { ttlMs: 60_000 }),
    );
    const toast = page.locator("#toastStack .toast");
    await expect(toast).toHaveCSS("opacity", "1");
    await expect.poll(async () => Math.round(size.width - (await toast.boundingBox())!.x - (await toast.boundingBox())!.width)).toBe(name === "phone" ? 12 : 56);
    const box = (await toast.boundingBox())!;
    expect(box.y).toBeGreaterThan(size.height / 2);
    const gapToBox = async () => Math.round((await composer.boundingBox())!.y - (await toast.boundingBox())!.y - (await toast.boundingBox())!.height);
    await expect.poll(gapToBox).toBe(8);
    // A long message makes the box taller, and the toast moves up with it.
    await page.locator("#session-pane .session-composer textarea.composer-textarea:visible").fill(["one", "two", "three", "four", "five"].join(String.fromCharCode(10)));
    await expect.poll(gapToBox).toBe(8);
    // No button is under it.
    const covered = await page.evaluate(({ x, y, width, height }) =>
      [...document.querySelectorAll<HTMLElement>("button, [role=button], .sp-strip li")]
        .filter((el) => !el.closest(".toast-stack"))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.left < x + width && r.right > x && r.top < y + height && r.bottom > y;
        })
        .map((el) => el.className), (await toast.boundingBox())!);
    expect(covered).toEqual([]);

    await toast.getByRole("button", { name: "Dismiss" }).click();
    await expect(toast).toHaveCount(0);
  });
}
