// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-19: a question card pick now carries the card body's scrollTop across its rebuild (question-ui-render.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-12: the card header's asker chip became an avatar for a sub and a "Main chat" chip for a main chat (C5, asker-face.ts); this spec's contract is unchanged and it passes.
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// asserts: src/shared/question-icon.ts, src/views/sessions/permission-modal/question-ui-render.ts
// The question card's icon is a chat bubble with a question mark stacked inside
// it, drawn by the live question card; the Answers card keeps the dotted bubble.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

test("the live question card draws a question mark inside a chat bubble", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    mod.renderQuestionUI({
      questions: [{ question: "Which approach?", header: "Approach", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }],
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: () => {},
      onCancel: () => {},
    });
  });
  const icon = page.locator(".prompt-card__title .q-icon");
  await expect(icon).toHaveCount(1);
  await expect(icon.locator(".ph-chat-circle")).toHaveCount(1);
  await expect(icon.locator(".ph-question-mark")).toHaveCount(1);
  await expect(page.locator(".prompt-card__title .ph-chat-circle-dots")).toHaveCount(0);

  // Stacked, not side by side: the mark's box sits inside the bubble's box.
  const bubble = (await icon.locator(".ph-chat-circle").boundingBox())!;
  const mark = (await icon.locator(".ph-question-mark").boundingBox())!;
  expect(mark.x).toBeGreaterThanOrEqual(bubble.x - 1);
  expect(mark.y).toBeGreaterThanOrEqual(bubble.y - 1);
  expect(mark.x + mark.width).toBeLessThanOrEqual(bubble.x + bubble.width + 1);
  expect(mark.y + mark.height).toBeLessThanOrEqual(bubble.y + bubble.height + 1);
});

test("the read-only replay card draws the stacked icon and the transcript summary icon is primary-coloured", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/permission-card.ts");
    mod.showQuestionReplay({
      kind: "question",
      input: { questions: [{ question: "Which approach?", header: "Approach", options: [{ label: "A", description: "a" }] }] },
    } as never);
  });
  const title = page.locator(".prompt-card__title .q-icon");
  await expect(title).toHaveCount(1);
  await expect(title.locator(".ph-question-mark")).toHaveCount(1);
  // The summary icon's colour comes from question-icon.css now that the old `.ph:first-child` rule is gone.
  const summary = page.locator(".question-card-summary > .q-icon");
  await expect(summary).toHaveCount(1);
  const [iconColor, primary] = await page.evaluate(() => {
    const probe = document.createElement("i");
    probe.style.color = "var(--color-primary)";
    document.body.appendChild(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return [getComputedStyle(document.querySelector(".question-card-summary > .q-icon")!).color, expected];
  });
  expect(iconColor).toBe(primary);
});
