// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-01 (Chats clears its root before each mount so no listener outlives a mount): nothing this spec asserts changed; it passes with the change.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-12 (quotes as reply bubbles): renderMarkdown tags every blockquote .md-quote and lifts a leading **Name:** onto a speaker line, the transcript no longer wraps a quote in a copy card (.card-block is gone), and the draft editor's blockquote rule moved into the shared one; nothing this spec asserts changed, and it passes (chat-message-cards and subchat-passed fail their phone-width overflow tests on pristine HEAD too).
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: renderMessage gained a "passed" row kind (the quiet "Passed to X" line); every other kind renders as before - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
import { test, expect, type Page } from "@playwright/test";
import { mountView, capture } from "./harness";
import type { RenderedMessage } from "../../src/shared/chat/chat-transforms";

// The /respawn chain boundary through the real chat-messages CSS cascade. The
// rules are real spans, not ::before/::after, because .msg[data-ts]:hover::after
// is already the shared hover-timestamp label - this shot is what proves the
// two don't collide.

const ROWS = [
  { kind: "assistant", content: [{ type: "text", text: "Handed the daemon half over. Closing out now." }], ts: 0 },
  { kind: "system", text: "Previous chat", chainDivider: true, ts: 0 },
  { kind: "user", content: [{ type: "text", text: "We're continuing the respawn seam work." }], ts: 0 },
] satisfies RenderedMessage[];

async function mountChain(page: Page, width = 720) {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(
    async ({ rows, width }) => {
      await import("/views/sessions/sessions.ts");
      const { renderMessage } = await import("/shared/chat/chat-transforms.ts");
      const host = document.createElement("div");
      host.id = "chain-harness";
      host.className = "session-messages";
      host.style.cssText = `padding:16px;width:${width}px;max-width:${width}px`;
      host.innerHTML = rows.map((m) => renderMessage(m)).join("");
      // buildMessageEl stamps this on every row; the divider must survive it.
      host.querySelectorAll<HTMLElement>(".msg").forEach((el) => { el.dataset.ts = "10:42"; });
      document.body.replaceChildren(host);
    },
    { rows: ROWS, width },
  );
  return page.locator("#chain-harness");
}

test.describe("@shot", () => {
  test.skip(!process.env.CC_SHOTS, "capture-only, run it with CC_SHOTS=1");

  test("the chain divider renders as a labelled rule between two transcripts", async ({ page }) => {
    const host = await mountChain(page);
    const divider = host.locator(".msg.system.chain-divider");
    await expect(divider).toHaveCount(1);
    await expect(divider).toHaveText("Previous chat");

    // Both rules must actually draw - a flex child with no width is the
    // failure this asserts against, and it is invisible in a screenshot.
    const rules = divider.locator(".chain-rule");
    await expect(rules).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      const box = (await rules.nth(i).boundingBox())!;
      expect(box.width).toBeGreaterThan(40);
      expect(box.height).toBeGreaterThan(0);
    }

    // Centered: the two rules take equal space either side of the label.
    const [left, right] = [(await rules.nth(0).boundingBox())!, (await rules.nth(1).boundingBox())!];
    expect(Math.abs(left.width - right.width)).toBeLessThan(2);

    await capture(host, "chain-divider");
  });

  test("hovering the divider shows no timestamp label", async ({ page }) => {
    await mountChain(page);
    await page.hover("#chain-harness .msg.system.chain-divider");
    const content = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>("#chain-harness .msg.system.chain-divider")!;
      return getComputedStyle(el, "::after").content;
    });
    expect(content).toBe("none");
  });
});
// Reviewed 2026-10-23: the preview-open slug lookup is scoped to the selected chat; the contract asserted here is unchanged.
