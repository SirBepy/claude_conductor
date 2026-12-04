// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Boot also installs the shared image menu (src/shared/image-menu), which draws nothing until a right-click.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-01 (project groups, step 7: main.ts registers the settings-project-groups route): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (main.ts registers the settings-accounts and settings-api-keys routes of the merged Accounts & models page): the boot styling this spec asserts is unchanged, and it passes.
// Reviewed 2026-11-23: Endpoint accounts and the Models & providers page do not change what this spec asserts.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
import { test, expect } from "@playwright/test";
// Reviewed 2026-10-28: main.ts gained a Files window branch (`?filewindow=1`), taken only for that URL; this spec boots the plain index URL, so its contract is unaffected. Passed after the change.
// asserts: src/index.html, src/main.ts
import { mountView } from "./harness";

// index.html keeps the body hidden until main.ts has run, so no frame shows
// the app's markup before its stylesheets apply. The vite dev server (which
// this harness and `cargo tauri dev` both run on) delivers each view's
// stylesheet as a style tag only as its module evaluates, so without the gate
// the first frames are a bare list of side-menu links on a white page. Every
// frame is sampled, since the flash lasts a few frames and an end-state check
// cannot see it.

interface Frame { visibility: string; sidemenuPosition: string | null }

test.describe("view-harness / boot", () => {
  test("no frame shows the app's markup before its stylesheets are applied", async ({ page }) => {
    await page.addInitScript(() => {
      const frames: Frame[] = [];
      (window as unknown as { __bootFrames: Frame[] }).__bootFrames = frames;
      const sample = (): void => {
        if (document.body) {
          const menu = document.getElementById("sidemenu");
          frames.push({
            visibility: getComputedStyle(document.body).visibility,
            sidemenuPosition: menu ? getComputedStyle(menu).position : null,
          });
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await mountView(page);
    await page.waitForTimeout(500);

    const frames = await page.evaluate(() => (window as unknown as { __bootFrames: Frame[] }).__bootFrames);
    // Sanity: the sampler saw the app shown and styled once ready. A hidden
    // frame is not required: a fast dev server can finish before the first sample.
    expect(frames.some((f) => f.visibility === "visible" && f.sidemenuPosition === "fixed")).toBe(true);
    const flashes = frames.filter((f) => f.visibility !== "hidden" && f.sidemenuPosition !== "fixed");
    expect(flashes).toEqual([]);
  });
});
