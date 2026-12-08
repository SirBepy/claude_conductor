// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (opened sub tabs): the composer's idle placeholder is now "Type a message"; the cases here pass unchanged.
// asserts: src/views/sessions/permission-modal/question-defer.ts, src/views/sessions/permission-modal/question-submit.ts, src/views/sessions/permission-modal/index.ts, src/views/sessions/permission-modal/question-ui-render.ts, src/shared/chat/composer.ts
import { test, expect, type Page } from "@playwright/test";
import { mountView, invokeCalls, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";
import { shotDir } from "./shot-dir";

// Joe, 2026-12-02: a question that arrives while he is writing a message waits as
// its bar (the minimized card), and opens when he sends, after 10 s with no
// keystroke, or when he clicks it. The message he was writing stays in the box, and
// answering the card never sends it. With nothing being typed the card opens at once.

const DESKTOP = { width: 1280, height: 800 };
const SHOTS = shotDir();
const SESSION = sessionInstance();
const DRAFT = "half a message about the migration";

const QUESTIONS = [{
  question: "Which approach fits the migration best?",
  header: "Approach",
  domain: "arch",
  options: [
    { label: "Big bang", description: "Cut over in one release." },
    { label: "Incremental", description: "Move one module at a time behind a flag." },
  ],
}];

const COMPOSER_BOX = "#session-pane .session-composer .composer-textarea:not(#prompt-card-host *)";

async function mountDesktopSession(page: Page): Promise<void> {
  await page.clock.install();
  await page.setViewportSize(DESKTOP);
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

async function ask(page: Page): Promise<void> {
  await page.evaluate(async (q) => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({ id: "q-1", session_id: "s1", questions: q as never });
  }, QUESTIONS);
}

async function typeDraft(page: Page): Promise<void> {
  await page.locator(COMPOSER_BOX).click();
  await page.keyboard.type(DRAFT);
}

test.describe("view-harness / question card waits while Joe types", () => {
  test("a card that arrives mid-message waits as its bar, opens after 10 s of quiet, and answering leaves the draft unsent", async ({ page }) => {
    await mountDesktopSession(page);
    await typeDraft(page);
    await ask(page);

    await expect(page.locator(".prompt-collapsed")).toBeVisible();
    await expect(page.locator(".prompt-card")).toHaveCount(0);
    await expect(page.locator(COMPOSER_BOX)).toHaveValue(DRAFT);
    await page.screenshot({ path: `${SHOTS}/auq-defer-waiting-bar.png` });

    await page.clock.runFor(8_000);
    await expect(page.locator(".prompt-card")).toHaveCount(0);
    await page.clock.runFor(2_500);
    await expect(page.locator(".prompt-card")).toBeVisible();
    // The card covers the chat input: one box on screen, the draft still inside it.
    await expect(page.locator(COMPOSER_BOX)).toBeHidden();
    await expect(page.locator(COMPOSER_BOX)).toHaveValue(DRAFT);
    // The card's entry animation runs on the compositor clock, not the faked one.
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${SHOTS}/auq-defer-card-only.png` });

    await page.locator(".prompt-card .prompt-opt").first().click();
    await page.locator(".prompt-card .prompt-answer-send").click();
    await expect(page.locator(".prompt-card")).toHaveCount(0);
    await expect(page.locator(COMPOSER_BOX)).toBeVisible();
    await expect(page.locator(COMPOSER_BOX)).toHaveValue(DRAFT);
    const sent = (await invokeCalls(page)).filter((c) => c.cmd === "send_message" && JSON.stringify(c.args).includes(DRAFT));
    expect(sent).toEqual([]);
  });

  test("sending the message opens the card", async ({ page }) => {
    await mountDesktopSession(page);
    await typeDraft(page);
    await ask(page);
    await expect(page.locator(".prompt-collapsed")).toBeVisible();

    await page.locator(COMPOSER_BOX).focus();
    await page.keyboard.press("Enter");
    await page.clock.runFor(600);
    await expect(page.locator(".prompt-card")).toBeVisible();
    await expect(page.locator(COMPOSER_BOX)).toBeHidden();
  });

  test("clicking the bar opens the card at once, with the draft kept", async ({ page }) => {
    await mountDesktopSession(page);
    await typeDraft(page);
    await ask(page);

    await page.locator(".prompt-collapsed").click();
    await expect(page.locator(".prompt-card")).toBeVisible();
    await page.clock.runFor(15_000);
    await expect(page.locator(".prompt-card")).toBeVisible();
    await expect(page.locator(COMPOSER_BOX)).toHaveValue(DRAFT);
  });

  test("a card that arrives while nothing is being typed opens at once and covers the input", async ({ page }) => {
    await mountDesktopSession(page);
    await ask(page);

    await expect(page.locator(".prompt-card")).toBeVisible();
    await expect(page.locator(".prompt-collapsed")).toHaveCount(0);
    await expect(page.locator(COMPOSER_BOX)).toBeHidden();
  });
});
