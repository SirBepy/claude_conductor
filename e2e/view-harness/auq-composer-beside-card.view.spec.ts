// Reviewed 2026-11-19: a question card pick now carries the card body's scrollTop across its rebuild (question-ui-render.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-12: the card header's asker chip became an avatar for a sub and a "Main chat" chip for a main chat (C5, asker-face.ts); this spec's contract is unchanged and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-12-01: this spec was auq-covers-composer; the desktop card no longer covers the composer (see the first test).
// asserts: src/views/sessions/permission-modal-shell.css, src/views/sessions/permission-modal-question.css, src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/permission-modal/question-ui-answer-bar.ts, src/shared/chat/composer-stray-input.ts
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";
import { shotDir } from "./shot-dir";

// Joe, 2026-12-01: an open question card no longer covers the chat input, so he
// can click the blank area above and write the next message while the card
// stays open. Pasted images sit above the card's answer box instead of under
// the options (2026-11-03), and minimize plays an exit.
// Mounts the real sessions view at a desktop width, so the card lands in
// --composer mode.

const DESKTOP = { width: 1280, height: 800 };
const SHOTS = shotDir();
const SESSION = sessionInstance();

const QUESTIONS = [{
  question: "Which approach fits the migration best?",
  header: "Approach",
  domain: "arch",
  options: [
    { label: "Big bang", description: "Cut over in one release." },
    { label: "Incremental", description: "Move one module at a time behind a flag." },
    { label: "Strangler", description: "Route new traffic to the new path." },
  ],
}];

async function mountDesktopSession(page: Page, size = DESKTOP): Promise<void> {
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

async function openCard(page: Page): Promise<void> {
  await page.evaluate(async (q) => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({ id: "q-1", session_id: "s1", questions: q as never });
  }, QUESTIONS);
  await page.locator(".prompt-card").waitFor();
  await page.waitForTimeout(400);
}

test.describe("view-harness / question card beside the chat input", () => {
  test("the open card sits above a usable composer; typing after a click above lands in the composer", async ({ page }) => {
    await mountDesktopSession(page);
    await openCard(page);

    const composer = page.locator("#session-pane .session-composer");
    const input = composer.locator(".composer-textarea:not(#prompt-card-host *)");
    const card = page.locator(".prompt-card");
    await expect(input).toBeVisible();
    await expect(input).toBeEnabled();
    const inputBox = (await input.boundingBox())!;
    const cardBox = (await card.boundingBox())!;
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(inputBox.y + 1);

    // A click on the card's blank context area leaves focus on no field; the
    // keystroke is then the chat's next message, never the card's answer.
    await card.locator(".prompt-zone--ctx, .prompt-card__header").first().click({ position: { x: 4, y: 4 } });
    await page.keyboard.type("next message");
    await expect(input).toHaveValue("next message");
    await expect(page.locator(".prompt-q__other-input")).toHaveValue("");
    await page.screenshot({ path: `${SHOTS}/auq-composer-beside-card-typing.png` });

    // Answering the card leaves the typed draft in the box (question-submit.ts).
    await card.locator(".prompt-q__opts input").first().check({ force: true });
    await expect(input).toHaveValue("next message");

    await card.locator('[data-act="minimize"]').click();
    await expect(page.locator(".prompt-card--leaving")).toHaveCount(1);
    const bar = page.locator(".prompt-collapsed");
    await expect(bar).toBeVisible();
    await page.waitForTimeout(400);
    await expect(input).toBeVisible();
    await expect(input).toHaveValue("next message");
    const barBox = (await bar.boundingBox())!;
    const composerAfter = (await composer.boundingBox())!;
    expect(barBox.y + barBox.height).toBeLessThanOrEqual(composerAfter.y + 1);
    await page.screenshot({ path: `${SHOTS}/auq-composer-beside-card-minimized.png` });
  });

  test("a tall card scrolls to its last option with nothing cut off", async ({ page }) => {
    await mountDesktopSession(page, { width: 1280, height: 720 });
    const long = Array.from({ length: 20 }, (_, i) => `- Context line ${i + 1} that explains the situation in some detail.`).join("\n");
    await page.evaluate(async (ctx) => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      qm.handleQuestionRequested({
        id: "q-tall",
        session_id: "s1",
        questions: [{
          question: `${ctx}\n\nIs this the look you want?`,
          header: "Look",
          options: [
            { label: "Good", description: "Ship this look." },
            { label: "Change something", description: "Tell me what to adjust." },
          ],
        }] as never,
      });
    }, long);
    await page.locator(".prompt-card").waitFor();
    await page.waitForTimeout(500);
    const body = page.locator(".prompt-card__body");
    await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const last = page.locator(".prompt-q__opts > *").last();
    const lastBox = (await last.boundingBox())!;
    const bodyBox = (await body.boundingBox())!;
    await page.screenshot({ path: `${SHOTS}/auq-composer-beside-card-tall.png` });
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height + 1);
    // The card's height used to pad the transcript beyond its own flex height,
    // which pushed the composer (and the card anchored on it) off the window.
    const composerBox = (await page.locator("#session-pane .session-composer").boundingBox())!;
    expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(720);
  });

  test("a pasted image shows above the answer box without scrolling", async ({ page }) => {
    await mountDesktopSession(page);
    await openCard(page);

    await page.evaluate(() => {
      const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
      const file = new File([png], "paste.png", { type: "image/png" });
      const evt = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(evt, "clipboardData", {
        value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }], getData: () => "" },
      });
      document.querySelector(".prompt-q__other-input")!.dispatchEvent(evt);
    });

    const thumb = page.locator(".prompt-card__answer-bar .prompt-attachments img");
    await expect(thumb).toBeVisible();
    const thumbBox = (await thumb.boundingBox())!;
    const fieldBox = (await page.locator(".prompt-q__other-input").boundingBox())!;
    expect(thumbBox.y + thumbBox.height).toBeLessThanOrEqual(fieldBox.y);
    await page.locator(".prompt-card").screenshot({ path: `${SHOTS}/auq-covers-composer-image.png` });
  });
});
