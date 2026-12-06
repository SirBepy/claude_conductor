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

// Todo 577: shots of the long-system-note collapse (commit d50103e2), plus the
// short-note non-regression, through the real chat-messages CSS cascade.

const LONG_NOTE = [
  "[repo-coordination-channel] relayed 4 messages while this session was auto-continued:",
  "session-b (claude_usage_in_taskbar): claiming todo 612, touching src-tauri/src/daemon/pump.rs and stt.rs - do not run cargo, shared target-dir lock is held until roughly 14:20.",
  "session-c (worktree wt-android): bootstrap done, running the aarch64 apk build; will post again when adb install finishes.",
  "session-d: asked whether the usage chip should stay remote-only; answered yes, no desktop quota UI.",
  "session-e: reminder that master already carries the AUQ pagination fix, rebase before pushing.",
].join("\n");

const ROWS = [
  { kind: "system", text: LONG_NOTE, ts: 0 },
  { kind: "system", text: "Continuing session...", ts: 0 },
] satisfies RenderedMessage[];

async function mountNotes(page: Page, width = 720) {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(
    async ({ rows, width }) => {
      await import("/views/sessions/sessions.ts");
      const { renderMessage } = await import("/shared/chat/chat-transforms.ts");
      const host = document.createElement("div");
      host.id = "note-harness";
      host.className = "chat-messages";
      host.style.cssText = `padding:16px;width:${width}px;max-width:${width}px`;
      host.innerHTML = rows.map((m) => renderMessage(m)).join("");
      document.body.replaceChildren(host);
    },
    { rows: ROWS, width },
  );
  return page.locator("#note-harness");
}

/** Rendered summary height vs its own line-height - the strict one-line check. */
async function summaryLineMetrics(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(
      "#note-harness details.msg.system.system-long > summary",
    )!;
    const cs = getComputedStyle(el);
    const lineHeight =
      cs.lineHeight === "normal"
        ? parseFloat(cs.fontSize) * 1.2
        : parseFloat(cs.lineHeight);
    return { height: el.getBoundingClientRect().height, lineHeight };
  });
}

test.describe("@shot", () => {
  test.skip(!process.env.CC_SHOTS, "capture-only, run it with CC_SHOTS=1");

  test("a long system note collapses to one summary line and expands intact", async ({ page }) => {
    const host = await mountNotes(page);

    const long = host.locator("details.msg.system.system-long");
    await expect(long).toHaveCount(1);
    await expect(long).not.toHaveAttribute("open", /.*/);
    const summary = long.locator("summary");
    await expect(summary).toBeVisible();
    await expect(summary).toContainText("repo-coordination-channel");
    await expect(long.locator(".system-note-full")).not.toBeVisible();

    const closedBox = (await long.boundingBox())!;
    expect(closedBox.height).toBeLessThan(60);
    await capture(long, "system-note-collapsed");

    await page.click("#note-harness details.msg.system.system-long > summary");
    await expect(long).toHaveAttribute("open", /.*/);
    const full = long.locator(".system-note-full");
    await expect(full).toBeVisible();
    await expect(full).toContainText("adb install");
    await expect(full).toContainText("rebase before pushing");
    expect((await long.boundingBox())!.height).toBeGreaterThan(closedBox.height);
    await capture(long, "system-note-expanded");

    const short = host.locator(".msg.system").filter({ hasText: "Continuing session" });
    await expect(short).toHaveCount(1);
    await expect(short).toBeVisible();
    await expect(short).toHaveJSProperty("tagName", "DIV");
    await expect(short).toHaveCSS("font-style", "italic");
    await capture(short, "system-note-short-unchanged");
  });

  for (const width of [720, 390]) {
    test(`the collapsed summary is a strict single line at ${width}px`, async ({ page }) => {
      await mountNotes(page, width);
      const { height, lineHeight } = await summaryLineMetrics(page);
      expect(lineHeight).toBeGreaterThan(0);
      expect(height).toBeLessThanOrEqual(lineHeight + 1);

      // overflow:hidden must not eat the disclosure caret.
      const caretVisible = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>(
          "#note-harness details.msg.system.system-long > summary",
        )!;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + 4, r.top + r.height / 2);
        return el.contains(hit) && el.scrollWidth > 0;
      });
      expect(caretVisible).toBe(true);
    });
  }
});
// Reviewed 2026-10-23: the preview-open slug lookup is scoped to the selected chat; the contract asserted here is unchanged.
