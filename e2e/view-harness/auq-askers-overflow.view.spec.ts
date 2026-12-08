// asserts: src/views/sessions/permission-modal/askers-strip.ts, src/views/sessions/permission-modal/card-menu.ts
//
// The total beside the chat tabs shows only while a tab is out of view, and on
// desktop it opens a dialog in the middle of the window (Joe, 2026-12-08).
import { expect, test, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

async function open(page: Page, subs: number, stem = "build-a-longish-job"): Promise<void> {
  const ids = ["main", ...Array.from({ length: subs }, (_, i) => `s${i + 1}`)];
  const sessions = ids.map((id, i) =>
    sessionInstance({ session_id: id, name: id === "main" ? "Main chat" : `${stem}-${i}`, pid: 100 + i, ...(id === "main" ? {} : { subchat_of: "main" }) }));
  const asks = ids.map((id, i) => ({
    id: `p-${id}`, session_id: id, ...(id === "main" ? {} : { display_session_id: "main", sub_name: `${stem}-${i}`, sub_task: "A job" }),
    seq: i + 1, questions: [{ question: "Keep it?", options: [{ label: "Keep it" }, { label: "Change it" }] }],
  }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: sessions,
      get_active_sessions: sessions,
      list_pending_prompts: asks.map((p) => ({ id: p.id, event: "question-requested", durable: true, payload: p })),
      get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      confirm_question_rendered: null,
    },
  });
  await page.locator('#sessions-list li[data-session-id="main"]').click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
  await page.locator(".prompt-asker").first().waitFor();
}

test("tabs that all fit have no total beside them", async ({ page }) => {
  await open(page, 2);
  await expect(page.locator(".prompt-askers__count")).toBeHidden();
});

test("overflowing tabs bring the total, which opens a centred dialog that Escape closes", async ({ page }) => {
  await open(page, 9);
  const total = page.locator(".prompt-askers__count");
  await expect(total).toBeVisible();
  await total.click();
  const list = page.locator("dialog.prompt-menu-modal[open] .prompt-menu--chats");
  await expect(list.locator(".prompt-menu__row")).toHaveCount(10);
  // Centred in the window, not inside the card's box.
  await expect.poll(async () => {
    const box = (await list.boundingBox())!;
    return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
  }).toEqual([640, 400]);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.prompt-menu-modal")).toHaveCount(0);
  await expect(total).toBeFocused();
});

test("the total goes away when the window grows wide enough for every tab", async ({ page }) => {
  await open(page, 5, "build-job");
  await page.setViewportSize({ width: 800, height: 800 });
  await expect(page.locator(".prompt-askers__count")).toBeVisible();
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect(page.locator(".prompt-askers__count")).toBeHidden();
});
