// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// A right-click on the enlarged picture opens the shared image menu (src/shared/image-menu).
// Reviewed 2026-11-19 (pc-1789, the lightbox steps through a group of images with arrows, buttons and a swipe): run after the change and it passes.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

// Regression (commit 7c355cf9): the phone hardware back button used to skip
// straight past an open lightbox/gallery to the view stack (or exit), instead
// of closing the topmost overlay first.
//
// Reviewed 2026-10-19: lightbox.ts's caption box now sends+closes on Ctrl/Cmd+Enter,
// a desktop-keyboard-only path with no phone back-button counterpart - no change to
// this spec's contract.

declare global {
  interface Window {
    __backNavCalls?: string[];
  }
}

async function primeViewStack(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(async () => {
    const backButton = await import("/shared/back-button.ts");
    window.__backNavCalls = [];
    (window as unknown as { navigateTo: (n: string) => void }).navigateTo = (n: string) => {
      window.__backNavCalls!.push(n);
    };
    backButton.noteNavigation("dashboard");
    backButton.noteNavigation("sessions");
  });
}

test.describe("view-harness / phone back button closes an overlay before the view (todo 471)", () => {
  test("lightbox: first press closes it, view stack untouched", async ({ page }) => {
    await mountView(page);
    await primeViewStack(page);
    await page.evaluate(async () => {
      const lightbox = await import("/shared/chat/lightbox.ts");
      lightbox.openLightbox({ type: "text", content: "hello", filename: "note.txt" });
    });

    await expect(page.locator(".lightbox-overlay")).toBeVisible();
    await page.evaluate(async () => (await import("/shared/back-button.ts")).handleBack());
    await expect(page.locator(".lightbox-overlay")).toHaveCount(0);
    expect(await page.evaluate(() => window.__backNavCalls)).toEqual([]);

    // Second press now falls through to the view stack.
    await page.evaluate(async () => (await import("/shared/back-button.ts")).handleBack());
    expect(await page.evaluate(() => window.__backNavCalls)).toEqual(["dashboard"]);
  });

  test("chat image gallery: first press closes it, view stack untouched", async ({ page }) => {
    await mountView(page);
    await primeViewStack(page);
    await page.evaluate(async () => {
      const gallery = await import("/shared/chat/chat-image-gallery.ts");
      const collection = {
        images: [
          { index: 0, kind: "attachment", mime: "image/png", data: "", title: "a.png", agentKind: "user", agentTag: "user", agentLabel: "You", entryIndex: 0 },
        ],
        entries: [{ turnNumber: 1, name: "Turn 1", images: [0] }],
      };
      gallery.openChatImageGallery(collection as never, 0);
    });

    await expect(page.locator(".chat-image-gallery-overlay")).toBeVisible();
    await page.evaluate(async () => (await import("/shared/back-button.ts")).handleBack());
    await expect(page.locator(".chat-image-gallery-overlay")).toHaveCount(0);
    expect(await page.evaluate(() => window.__backNavCalls)).toEqual([]);
  });
});
