// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-03: page loads for one chat now run one at a time; a failed first load is still retried on reopen, which this spec asserts, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: prependEvents folds a subchat send result into its passed row and absorbs that result; every other event is handled as before - this spec's contract is unchanged and it passes.
import { test, expect, type Page } from "@playwright/test";
// asserts: src/shared/chat/event-store-pagination.ts, src/shared/chat/chat-pagination.ts
import { assistantMsg, mountSessionsList, sessionInstance, userMsg } from "./harness";

// Todo 1122: a chat opened before its transcript exists (a /respawn successor
// is selected the moment it spawns) gets a failed first history load. That
// failure must not be remembered as "nothing older": reopening the chat once
// the transcript is there has to offer older history again.

const A = sessionInstance({ session_id: "succ", pid: 101, name: "Successor" });
const B = sessionInstance({ session_id: "other", pid: 102, name: "Other chat" });

const PAGE = {
  events: Array.from({ length: 10 }, (_, i) => [userMsg(`q${i}`), assistantMsg(`a${i}`)]).flat(),
  oldest_seq: 40,
  newest_seq: 60,
  has_more: true,
  continues_from: null,
};

/** First load_history_page for `succ` rejects (no JSONL yet), later ones answer. */
async function transcriptAppearsLate(page: Page): Promise<void> {
  await page.addInitScript((pageData) => {
    let succCalls = 0;
    let tauri: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } | undefined;
    Object.defineProperty(window, "__TAURI__", {
      configurable: true,
      get: () => tauri,
      set: (v) => {
        const real = v.core.invoke;
        v.core.invoke = (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === "load_history_page") {
            if (args?.sessionId !== "succ") {
              return Promise.resolve({ events: [], oldest_seq: 0, newest_seq: 0, has_more: false, continues_from: null });
            }
            succCalls++;
            return succCalls === 1 ? Promise.reject(new Error("transcript not found")) : Promise.resolve(pageData);
          }
          return real(cmd, args);
        };
        tauri = v;
      },
    });
  }, PAGE);
}

test("a failed first history load is retried when the chat is reopened", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await transcriptAppearsLate(page);
  await mountSessionsList(page, [A, B], { list_slash_commands: [], get_git_dirty: null });

  const row = (id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]`);
  await row("succ").click();
  await page.waitForTimeout(500);
  await row("other").click();
  await page.waitForTimeout(500);
  await row("succ").click();

  await expect(page.locator("#session-pane .chat-top-sentinel")).toHaveCount(1);
});
