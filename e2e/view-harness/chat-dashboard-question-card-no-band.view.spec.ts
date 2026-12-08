// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// asserts: src/views/sessions/chat-dashboard/chat-dashboard.css, src/views/sessions/permission-modal/question-ui-layout.ts, src/views/sessions/permission-modal-shell.css
import { expect, test, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// Joe, 2026-11-30: "weird black line above the question card". An open question card pads the
// dashboard body by its overlap, and the body's sticky bottom fade rode the edge of that padded
// area: 12px over the card's top, mid-content, so its gradient to the pane colour cut a dark band
// across the rows just above the card. With a card open the fade is gone and those rows stay flat.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;

async function open(page: Page, theme: string): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 640 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      get_settings: { theme, chatView: "dashboard" },
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
  await page.locator("#session-pane .session-composer").first().waitFor();
  // One tall, plain card in the left column: the sticky box lands on it wherever the body is scrolled.
  await page.evaluate(() => {
    const d = document.createElement("div");
    d.id = "band-filler";
    d.style.cssText = "min-height:1200px;border:1px solid var(--color-border);border-radius:10px;background:var(--color-surface)";
    document.querySelector("#session-pane .cdash-left")!.appendChild(d);
  });
}

async function openCard(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({
      id: "q-1",
      session_id: "s1",
      questions: [{ question: "Which approach?", header: "A", options: [{ label: "One", description: "d" }, { label: "Two", description: "d" }] }] as never,
    });
  });
  await page.locator(".prompt-card").waitFor();
  // The card's rise and the body's padding settle.
  await page.waitForTimeout(600);
}

/** Mean RGB of a one-pixel-high strip at `y` across [x0, x1) of the page screenshot. */
async function rowColour(page: Page, y: number, x0: number, x1: number): Promise<number[]> {
  const buf = await page.screenshot({ clip: { x: x0, y, width: x1 - x0, height: 1 } });
  return page.evaluate(async (b64) => {
    // atob, not fetch(data:): the page's CSP refuses a data: connect.
    const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/png" });
    const bmp = await createImageBitmap(blob);
    const cv = document.createElement("canvas");
    cv.width = bmp.width; cv.height = bmp.height;
    const ctx = cv.getContext("2d")!;
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    const sum = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) { for (let c = 0; c < 3; c++) sum[c] = (sum[c] ?? 0) + (d[i + c] ?? 0); }
    const px = d.length / 4;
    return sum.map((v) => v / px);
  }, buf.toString("base64"));
}
const dist = (a: number[], b: number[]): number => Math.hypot(...a.map((v, i) => v - b[i]!));

for (const theme of ["void", "void-light"]) {
  test.describe(`question card over the dashboard (${theme})`, () => {
    test("the rows above the card are not covered by a fade band", async ({ page }) => {
      await open(page, theme);
      await openCard(page);
      await page.evaluate(() => { (document.querySelector("#session-pane .cdash-body") as HTMLElement).scrollTop = 150; });
      await page.waitForTimeout(200);

      const g = await page.evaluate(() => {
        const body = document.querySelector("#session-pane .cdash-body") as HTMLElement;
        const after = getComputedStyle(body, "::after");
        const filler = document.getElementById("band-filler")!.getBoundingClientRect();
        return {
          bg: after.backgroundImage,
          height: after.height,
          padBottom: parseFloat(getComputedStyle(body).paddingBottom),
          bodyBottom: body.getBoundingClientRect().bottom,
          cardLeft: document.querySelector(".prompt-card")!.getBoundingClientRect().left,
          fillerLeft: filler.left,
        };
      });
      // The box keeps its 24px of room; only the gradient is gone.
      expect(g.bg).toBe("none");
      expect(g.height).toBe("24px");
      expect(g.padBottom).toBeGreaterThan(100);

      // The sticky box's own span sits on the plain filler card to the card's left: the top and
      // the bottom row of it are one colour (a fade to the pane colour would differ).
      const boxBottom = g.bodyBottom - g.padBottom;
      const x0 = Math.round(g.fillerLeft + 8), x1 = Math.round(Math.min(g.cardLeft - 8, g.fillerLeft + 80));
      expect(x1 - x0).toBeGreaterThan(20);
      const top = await rowColour(page, Math.floor(boxBottom) - 22, x0, x1);
      const bottom = await rowColour(page, Math.floor(boxBottom) - 2, x0, x1);
      expect(dist(top, bottom)).toBeLessThan(2);
      await capture(page, `chat-dashboard-question-card-no-band-${theme}`);
    });

    test("with no card open the dashboard still fades into the message box", async ({ page }) => {
      await open(page, theme);
      const bg = await page.locator("#session-pane .cdash-body").evaluate((el) => getComputedStyle(el, "::after").backgroundImage);
      expect(bg).toContain("linear-gradient");
    });
  });
}
