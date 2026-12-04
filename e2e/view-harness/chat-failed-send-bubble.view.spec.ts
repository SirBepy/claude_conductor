import { test, expect, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// asserts: src/shared/chat/failed-sends.ts, src/views/sessions/send-with-failure-recovery.ts
// The failed-send strip with real CSS - jsdom coverage
// (tests/chat-failed-send-bubble.test.mjs) asserts classes only. Forces the
// failure by making send_message reject once, then screenshots the bubble.

async function mountChatRejectingOnce(page: Page): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [sessionInstance()],
      get_active_sessions: [sessionInstance()],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      list_slash_commands: [],
      send_message: null,
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  await page.locator(".session-composer .composer-textarea").waitFor();

  // First send_message call rejects, every call after succeeds - Retry must
  // re-fire the same command, not a different recovery path.
  await page.evaluate(() => {
    const tauri = (window as unknown as { __TAURI__: any }).__TAURI__;
    const passthrough = tauri.core.invoke;
    let failed = false;
    tauri.core.invoke = (cmd: string, args: any) => {
      if (cmd === "send_message" && !failed) {
        failed = true;
        return Promise.reject(new Error("daemon client not connected"));
      }
      return passthrough(cmd, args);
    };
  });
}

async function sendText(page: Page, text: string): Promise<void> {
  const textarea = page.locator(".session-composer .composer-textarea");
  await textarea.fill(text);
  await page.locator(".session-composer .composer-send").click();
}

test("a failed send renders the danger-tinted bubble and Retry re-fires send_message", async ({ page }) => {
  await mountChatRejectingOnce(page);
  await sendText(page, "do not lose this");

  const bubble = page.locator(".msg.user").last();
  await expect(bubble).toHaveClass(/send-failed/);
  await expect(bubble).toContainText("do not lose this");
  await expect(bubble.locator(".failed-chip")).toHaveAttribute("title", /daemon client not connected/);

  const retryBtn = bubble.locator(".api-retry-btn");
  await expect(retryBtn).toBeVisible();

  await capture(page, "chat-failed-send-bubble-short", { fullPage: false });

  await retryBtn.click();
  await expect(bubble).not.toHaveClass(/send-failed/);
  await expect(page.locator(".send-failed-strip")).toHaveCount(0);

  const calls = await page.evaluate(
    () => (window as unknown as { __ccInvokeCalls: Array<{ cmd: string }> }).__ccInvokeCalls,
  );
  const sendCalls = calls.filter((c) => c.cmd === "send_message");
  expect(sendCalls.length).toBe(2);
});

test("a multi-line failed send keeps the strip clear of the bubble's own text", async ({ page }) => {
  await mountChatRejectingOnce(page);
  const longText = [
    "Here is a longer message that wraps across several lines,",
    "so the failed-send strip has to sit below real body text",
    "instead of a single short line.",
    "- first point",
    "- second point",
  ].join("\n");
  await sendText(page, longText);

  const bubble = page.locator(".msg.user.send-failed");
  await expect(bubble).toBeVisible();
  await expect(bubble).toContainText("first point");

  const strip = bubble.locator(".send-failed-strip");
  await expect(strip).toBeVisible();

  const stripBox = (await strip.boundingBox())!;
  const bubbleBox = (await bubble.boundingBox())!;
  // The strip must sit inside the bubble's own box, below the wrapped text -
  // never clipped off the bottom or overlapping the message content.
  expect(stripBox.y).toBeGreaterThan(bubbleBox.y);
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(bubbleBox.y + bubbleBox.height + 1);

  await capture(page, "chat-failed-send-bubble-multiline", { fullPage: false });
});

test("a failed send with attachments keeps the strip inside the red bubble, above the tray", async ({ page }) => {
  await mountChatRejectingOnce(page);
  // read_attachment is not stubbed here, so the chips stay unhydrated in the
  // tray, which is all the layout needs.
  await sendText(page, "look at this\n<file:C:/shots/step-1.png::step-1.png>");

  const msg = page.locator(".msg.user.send-failed");
  await expect(msg).toBeVisible();
  const bubble = msg.locator(":scope > .msg-bubble");
  const tray = msg.locator(":scope > .msg-tray");
  await expect(tray).toBeVisible();
  const strip = bubble.locator(".send-failed-strip");
  await expect(strip).toBeVisible();
  await expect(msg.locator(":scope > .send-failed-strip")).toHaveCount(0);

  const stripBox = (await strip.boundingBox())!;
  const bubbleBox = (await bubble.boundingBox())!;
  const trayBox = (await tray.boundingBox())!;
  expect(stripBox.y).toBeGreaterThan(bubbleBox.y);
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(bubbleBox.y + bubbleBox.height + 1);
  expect(trayBox.y).toBeGreaterThanOrEqual(bubbleBox.y + bubbleBox.height - 1);

  // The red tint is on the bubble, not the transparent wrapper.
  const bubbleBg = await bubble.evaluate((e) => getComputedStyle(e).backgroundColor);
  const wrapperBg = await msg.evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(wrapperBg).toBe("rgba(0, 0, 0, 0)");
  expect(bubbleBg).not.toBe("rgba(0, 0, 0, 0)");

  await capture(page, "chat-failed-send-bubble-tray", { fullPage: false });
});
