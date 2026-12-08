// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// asserts: src/styles/scrollbar.css, src/shared/scrollbar-reveal.js
//
// The one scrollbar, on real painted pixels (the theme's accent dusted with its
// muted tone): nothing at rest, a thumb while the user scrolls, nothing again after the idle, and no layout shift either way.
// (Script-less frames use a CSS hover fallback, covered in tests/scrollbar.test.mjs.)

import { expect, test, type Locator } from "@playwright/test";
import path from "node:path";
import { SESSIONS_BASE_INVOKE, assistantMsg, mountView, sessionInstance, userMsg } from "./harness";
import { shotDir } from "./shot-dir";

// Playwright's headless Chromium hides every scrollbar unless told not to.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const SESSION = sessionInstance();

const HISTORY = Array.from({ length: 30 }, (_, i) => [
  userMsg(`question ${i}`),
  assistantMsg(`answer ${i}\n\nA second paragraph so the transcript is far taller than its pane.`),
]).flat();

const strip = async (box: Locator): Promise<Buffer> => {
  const r = await box.evaluate((el) => {
    const b = el.getBoundingClientRect();
    return { x: b.right - 10, y: b.top, width: 10, height: b.height };
  });
  return box.page().screenshot({ clip: r });
};

for (const theme of ["void:dark", "void:light", "ember:dark", "nord:light"]) {
  const [name, mode] = theme.split(":") as [string, string];
  test(`${name} ${mode}: the thumb paints only while the transcript is being scrolled`, async ({ page }) => {
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        get_settings: { theme: name, mode },
        list_instances: [SESSION],
        get_active_sessions: [SESSION],
        load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
    await expect(page.locator("#session-pane .session-messages")).toContainText("answer 29");
    await page.waitForTimeout(600);
    await page.evaluate(([t, m]) => {
      document.documentElement.setAttribute("data-theme", t!);
      document.documentElement.setAttribute("data-mode", m!);
    }, [name, mode]);
    const box = page.locator("[data-cc-test-scroller]");
    await page.evaluate(() => {
      const all = [...document.querySelectorAll<HTMLElement>("#session-pane *")];
      const el = all.find((e) => e.scrollHeight > e.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(e).overflowY))!;
      el.setAttribute("data-cc-test-scroller", "");
    });
    const width = () => box.evaluate((el) => ({ bar: (el as HTMLElement).offsetWidth - el.clientWidth, text: el.clientWidth }));

    await page.mouse.move(0, 0);
    await page.waitForTimeout(1600);
    await expect(box).not.toHaveAttribute("data-sb-visible");
    const idle = await strip(box);
    const before = await width();
    expect(before.bar).toBe(10);
    await page.screenshot({ path: path.join(shotDir(), `scrollbar-${name}-${mode}-idle.png`) });

    const b = (await box.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.wheel(0, -300);
    await expect(box).toHaveAttribute("data-sb-visible", "");
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(shotDir(), `scrollbar-${name}-${mode}-scrolling.png`) });
    expect((await strip(box)).equals(idle)).toBe(false);
    expect(await width()).toEqual(before);

    await expect(box).not.toHaveAttribute("data-sb-visible", { timeout: 4000 });
    await page.waitForTimeout(450);
    // Same scroll position, thumb gone: the strip is one flat colour again, as
    // it was before the wheel (the thumb is the only thing that can paint there).
    const faded = await strip(box);
    await box.evaluate((el) => el.setAttribute("data-sb-visible", ""));
    await page.waitForTimeout(100);
    expect((await strip(box)).equals(faded)).toBe(false);
  });
}
