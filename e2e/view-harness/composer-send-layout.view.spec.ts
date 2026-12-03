// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// Joe, 2026-10-30: Send leaves the input field and sits beside it as its own
// chip (same on desktop and phone). Joe, 2026-12-02: one "+" button sits inside
// the field's right end while the message is one line, and moves above Send as
// soon as the field resizes. All of it is geometry, so it is measured rather
// than screenshotted.
// asserts: src/shared/chat/composer.css, src/shared/chat/composer-field.ts

const PHONE = { width: 393, height: 852 };
const DESKTOP = { width: 1280, height: 800 };
const SESSION = sessionInstance();
const LONG =
  "Ship it, and tag the release. Also double check the changelog reads right and that nothing from the earlier branch slipped in. " +
  "Then write the release note, post it, and tell me which of the open tickets it closes.";

// The chat's own box: the side panels' boxes are the same component, hidden in the same pane.
const BAR = "#session-pane .session-composer > .composer-row";
const FIELD = `${BAR} .composer-input-wrap`;
const INPUT = `${BAR} .composer-textarea`;
const SEND = `${BAR} .composer-send`;
const PLUS_IN = `${BAR} .composer-plus-in`;
const PLUS_UP = `${BAR} .composer-plus-up`;

async function mountSession(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
  await page.locator("#sessions-list li[data-session-id='s1']").click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
}

const box = async (page: Page, sel: string) => (await page.locator(sel).boundingBox())!;

for (const [name, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test.describe(`view-harness / composer send layout (${name})`, () => {
    test("Send sits outside the field and is exactly as tall as it", async ({ page }) => {
      await mountSession(page, size);
      const field = await box(page, FIELD);
      const send = await box(page, SEND);

      expect(send.x).toBeGreaterThanOrEqual(field.x + field.width);
      expect(Math.abs(send.height - field.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(send.y + send.height - (field.y + field.height))).toBeLessThanOrEqual(1);
      await expect(page.locator("#session-pane .composer-send-chevron")).toHaveCount(0);
    });

    test("an empty field is exactly one control height, with text clear of the rounded edge", async ({ page }) => {
      await mountSession(page, size);
      const want = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--control-h")));
      const field = await box(page, FIELD);
      expect(field.height).toBeCloseTo(want, 0);
      const padLeft = await page.locator(INPUT).evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
      expect(padLeft).toBeGreaterThanOrEqual(12);
    });

    test("an empty Send keeps a visible chip, and a draft fills it with the accent", async ({ page }) => {
      await mountSession(page, size);
      const send = page.locator(SEND);
      const style = () => send.evaluate((el) => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, shadow: s.boxShadow };
      });

      const empty = await style();
      expect(empty.shadow).not.toBe("none");
      expect(empty.bg).not.toBe("rgba(0, 0, 0, 0)");

      await page.locator(INPUT).fill("hello");
      await expect(send).toHaveClass(/composer-send--ready/);
      // Transition runs 150ms; wait it out rather than sampling mid-fade.
      await page.waitForTimeout(250);
      const ready = await style();
      expect(ready.bg).not.toBe(empty.bg);
    });

    // Joe, 2026-12-03 picked "Accent edge" over a flat fill that vanished inside the field.
    test("hover: the + and Send take an edge and glyph in the accent colour", async ({ page }) => {
      await mountSession(page, size);
      const primary = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement("i"));
        probe.style.color = "var(--color-primary)";
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      const look = (sel: string, pseudo?: string) =>
        page.locator(sel).evaluate((el, p) => {
          const own = getComputedStyle(el);
          return { color: own.color, edge: getComputedStyle(el, p ?? null).boxShadow };
        }, pseudo);
      const hovered = async (sel: string, edge: RegExp, pseudo?: string) => {
        await page.locator(sel).hover();
        await expect.poll(async () => (await look(sel, pseudo)).edge).toMatch(edge);
      };
      const INSET = /0px 0px 0px 1px inset/;

      // Empty Send first: its glyph takes the accent.
      await hovered(SEND, INSET);
      await expect.poll(async () => (await look(SEND)).color).toBe(primary);

      await page.locator(INPUT).fill("short");
      await hovered(PLUS_IN, INSET, "::before");
      await expect.poll(async () => (await look(PLUS_IN)).color).toBe(primary);
      // The tint layer sits under the glyph, not over it.
      await expect(page.locator(`${PLUS_IN} i`)).toHaveCSS("position", "relative");
      await hovered(SEND, /0px 0px 0px 3px(?! inset)/);

      await page.locator(INPUT).fill(LONG);
      await page.waitForTimeout(300);
      await hovered(PLUS_UP, INSET);
      await expect.poll(async () => (await look(PLUS_UP)).color).toBe(primary);
    });

    test("one line: the + sits inside the field's right end", async ({ page }) => {
      await mountSession(page, size);
      await page.locator(INPUT).fill("short");

      const field = await box(page, FIELD);
      const plus = await box(page, PLUS_IN);
      await expect(page.locator(PLUS_UP)).toBeHidden();
      expect(plus.x).toBeGreaterThanOrEqual(field.x);
      expect(plus.x + plus.width).toBeLessThanOrEqual(field.x + field.width + 1);
      expect(field.x + field.width - (plus.x + plus.width)).toBeLessThanOrEqual(8);
    });

    test("wrapped: the + leaves the field and stacks above Send", async ({ page }) => {
      await mountSession(page, size);
      await page.locator(INPUT).fill(LONG);

      await expect(page.locator(BAR)).toHaveClass(/composer-row--tall/);
      await expect(page.locator(PLUS_IN)).toBeHidden();
      await expect(page.locator(PLUS_UP)).toBeVisible();
      // The move is animated; measure once it has landed.
      await page.waitForTimeout(300);
      const field = await box(page, FIELD);
      const plus = await box(page, PLUS_UP);
      const send = await box(page, SEND);
      expect(plus.x).toBeGreaterThanOrEqual(field.x + field.width);
      expect(plus.y + plus.height).toBeLessThanOrEqual(send.y + 1);
    });

    // Joe, 2026-12-03: typing on after the wrap made the + jitter, each key restarting its move.
    test("typing on while the + moves up does not restart the move", async ({ page }) => {
      await mountSession(page, size);
      const same = await page.locator(INPUT).evaluate((el, long) => {
        const input = el as HTMLTextAreaElement;
        const type = (value: string) => {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const plus = input.closest(".composer-row")!.querySelector(".composer-actions .composer-plus-up")!;
        type(long);
        // One task, so no time passes: a restarted CSS animation shows up as a new object.
        const first = plus.getAnimations()[0];
        type(`${long} and`);
        type(`${long} and more`);
        return !!first && plus.getAnimations()[0] === first;
      }, LONG);
      expect(same).toBe(true);
    });

    test("clearing a long message puts the + back inside the field", async ({ page }) => {
      await mountSession(page, size);
      const input = page.locator(INPUT);
      await input.fill(LONG);
      await expect(page.locator(BAR)).toHaveClass(/composer-row--tall/);
      await input.fill("");
      await expect(page.locator(BAR)).not.toHaveClass(/composer-row--tall/);
      await expect(page.locator(PLUS_IN)).toBeVisible();
      await expect(page.locator(PLUS_UP)).toBeHidden();
    });
  });
}
