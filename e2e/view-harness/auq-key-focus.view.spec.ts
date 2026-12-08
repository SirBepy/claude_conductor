// asserts: src/views/sessions/permission-modal/card-keys.ts
// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
import { test, expect, type Page } from "@playwright/test";
import { mountView } from "./harness";

// A prompt card listens on `document`, so a key typed into some other box (the
// chat's composer, a Doing card's Chat tab) reaches it too and must be ignored.

declare global {
  interface Window {
    __auqResult?: { submitted?: Record<string, string | string[]>; cancelled?: boolean; extra?: string };
    __otherSent?: string[];
    __invoked?: string[];
  }
}

/** A text box outside the card, wired like every message box (composer-core). */
async function mountOtherBox(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { ComposerCore } = await import("/shared/chat/composer-core/core.ts");
    const box = document.createElement("textarea");
    box.id = "other-box";
    box.style.cssText = "position:fixed;top:0;left:0;z-index:9999";
    document.body.appendChild(box);
    window.__otherSent = [];
    const send = (): void => { window.__otherSent!.push(box.value); };
    new ComposerCore({ textarea: box, onEnter: send, onCtrlEnter: send, features: { highlight: false } });
  });
}

async function openQuestion(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    window.__auqResult = {};
    mod.renderQuestionUI({
      questions: [{ question: "Deploy now?", header: "Deploy", options: [{ label: "Yes" }, { label: "No" }] }],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: (answers) => { window.__auqResult!.submitted = answers; },
      onCancel: () => { window.__auqResult!.cancelled = true; },
    });
  });
}

test.describe("view-harness / card shortcuts follow the focused box", () => {
  test("Ctrl+Enter in another box sends that box and leaves an answered card alone", async ({ page }) => {
    await mountView(page);
    await openQuestion(page);
    await mountOtherBox(page);
    const card = page.locator(".prompt-card");
    await card.locator('input[data-label="Yes"]').click();

    await page.locator("#other-box").fill("a message to the chat");
    await page.locator("#other-box").press("Control+Enter");

    expect(await page.evaluate(() => window.__otherSent)).toEqual(["a message to the chat"]);
    expect(await page.evaluate(() => window.__auqResult?.submitted)).toBeUndefined();
    await expect(card).toHaveCount(1);
  });

  test("Escape in another box does not deny a permission request", async ({ page }) => {
    await mountView(page);
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/permission-modal/permission-card.ts");
      mod.showPermissionCard({ id: "perm-1", tool_name: "Bash", input: { command: "ls" } } as never);
    });
    await mountOtherBox(page);
    const card = page.locator(".prompt-card");
    await expect(card).toBeVisible();

    await page.locator("#other-box").focus();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(1);

    // With nothing else focused the key is still the card's.
    await page.locator("#other-box").blur();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
  });
});
