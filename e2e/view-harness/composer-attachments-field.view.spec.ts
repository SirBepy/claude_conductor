// Reviewed 2026-12-03 (hover on the "+" and Send draws an accent edge): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
import { expect, test, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE } from "./harness";
import { conductorHistory, conductorSnapshot } from "./project-dashboard-fixtures";

// Joe, 2026-12-03: attachments live inside the field. Images are 56px square
// thumbnails, other files are cards of the same height, and a field that grew for
// them moves its "+" above Send. It replaces the row that floated over the pane.
// asserts: src/shared/chat/composer.css, src/shared/chat/composer-attachments.ts

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const BAR = "#session-pane .session-composer > .composer-row";
const field = (page: Page) => page.locator(`${BAR} .composer-input-wrap`);
const strip = (page: Page) => page.locator(`${BAR} .composer-input-wrap > .composer-attachments`);
// The composer drops an image whose bytes equal one already attached, so every file
// carries its own trailing byte (ignored by the PNG decoder) to stay a distinct attachment.
const images = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    name: `shot${i}.png`, mimeType: "image/png", buffer: Buffer.concat([PNG, Buffer.from([i])]),
  }));
const attach = (page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) =>
  page.locator(`${BAR} .composer-file-input`).setInputFiles(files);

async function mountDraft(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE, list_instances: [], get_active_sessions: [],
      dashboard_list_targets: [], dashboard_snapshot: conductorSnapshot(), dashboard_history: conductorHistory(),
      paste_attachment: "C:/tmp/pasted.png",
    },
  });
  await page.waitForFunction(() => {
    document.querySelector(".view-sessions")?.setAttribute("data-mobile-pane", "chat");
    const pane = document.querySelector<HTMLElement>("#session-pane");
    return !!pane && pane.offsetParent !== null;
  });
  await page.evaluate(async () => {
    const flow = await import("/views/sessions/pending-flow.ts");
    const pane = document.querySelector<HTMLElement>("#session-pane")!;
    await flow.launchNewSession(
      pane,
      { path: "C:/Projects/alpha", name: "Alpha" },
      { model: "claude-opus-5", effort: "high", accountId: null, characterId: null, autoAccept: true },
    );
  });
  await field(page).waitFor();
}

for (const [label, width] of [["desktop", 1032], ["phone width", 390]] as const) {
  test(`attachments sit inside the field, which grows for them, ${label}`, async ({ page }) => {
    await mountDraft(page, width);
    const before = (await field(page).boundingBox())!;
    await attach(page, [...images(2), { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") }]);
    const items = strip(page).locator(".attachment");
    await expect(items).toHaveCount(3);
    await expect(strip(page).locator(".attachment.uploading")).toHaveCount(0);
    await expect(page.locator(`${BAR} .composer-plus-up`)).toBeVisible();
    await expect(page.locator(`${BAR} .composer-plus-in`)).toBeHidden();
    // Chips and the "+" animate in; measure once they have landed.
    await page.waitForTimeout(400);

    const f = (await field(page).boundingBox())!;
    expect(f.height).toBeGreaterThan(before.height + 40);
    const sizes = await items.evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }));
    for (const s of sizes) {
      expect(s.h).toBe(56);
      expect(s.left).toBeGreaterThanOrEqual(f.x);
      expect(s.right).toBeLessThanOrEqual(f.x + f.width + 1);
      expect(s.top).toBeGreaterThanOrEqual(f.y);
      expect(s.bottom).toBeLessThanOrEqual(f.y + f.height);
    }
    expect(sizes.filter((s) => s.w === 56)).toHaveLength(2);
    await capture(page, `composer-attachments-in-field-${label.replace(" ", "-")}`);

    // Removing them gives the field its one-line height back.
    for (let left = 3; left > 0; left--) {
      await items.first().locator(".rm").click();
      await expect(items).toHaveCount(left - 1);
    }
    await expect(page.locator(`${BAR} .composer-plus-in`)).toBeVisible();
    await expect.poll(async () => (await field(page).boundingBox())!.height).toBeCloseTo(before.height, 0);
  });
}
