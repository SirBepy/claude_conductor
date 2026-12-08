// asserts: src/shared/question-icon.ts, src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/permission-modal/permission-card.ts
// Reviewed 2026-12-07 (new card top): the corner icon is gone from the live card and from the replay; the transcript's question row keeps it.
// The stacked chat-bubble question mark marks a question row in the transcript. The
// card itself shows the question's type instead.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";

test("the live question card shows its type and no corner icon", async ({ page }) => {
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
  await expect(page.locator(".prompt-card__header .prompt-who__type")).toHaveText("Question");
  await expect(page.locator(".prompt-card__header .q-icon")).toHaveCount(0);
});

test("the read-only replay card has the same top and the transcript summary icon is primary-coloured", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(async () => {
    const mod = await import("/views/sessions/permission-modal/permission-card.ts");
    mod.showQuestionReplay({
      kind: "question",
      input: { questions: [{ question: "Which approach?", header: "Approach", options: [{ label: "A", description: "a" }] }] },
    } as never);
  });
  await expect(page.locator(".prompt-card__header .prompt-who__type")).toHaveText("Question");
  await expect(page.locator(".prompt-card__header .q-icon")).toHaveCount(0);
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
