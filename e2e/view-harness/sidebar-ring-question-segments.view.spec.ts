// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the open header's type icon follows a rename, and Change character no longer redraws the chat list): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// asserts: src/views/sessions/sidebar-ring.ts, src/views/sessions/chat-heads.ts, src/views/sessions/chat-heads-model.ts
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, capture, fireEvent } from "./harness";

// A parked question card puts its chat in the "needs permission" state. A head draws no status ring
// for it (V2 priority badge): the chat wears one red number, however many questions the card holds
// (Joe, 2026-11-04: a 6-question chat showed a full ring; the ring is gone, the number is the one card).

const q = (n: number) => ({ question: `Question ${n}?`, header: `Q${n}`, options: [{ label: "Yes" }, { label: "No" }] });
const SESSIONS = [
  sessionInstance({ session_id: "s-six", name: "Six questions", pid: 101 }),
  sessionInstance({ session_id: "s-one", name: "One question", pid: 102 }),
];
const prompt = (sessionId: string, count: number) => ({
  id: `prompt-${sessionId}`, session_id: sessionId, seq: 1, questions: Array.from({ length: count }, (_, i) => q(i + 1)),
});

async function mountSessions(page: Page): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: SESSIONS,
      get_active_sessions: SESSIONS,
      list_pending_prompts: [],
      get_session_drafts: {},
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
  await fireEvent(page, "question-requested", [prompt("s-six", 6), prompt("s-one", 1)]);
  await expect.poll(() => page.locator("#sessions-list .row-entering").count()).toBe(0);
}

const badge = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"] .chat-head-tag .ht-n`);

test.describe("view-harness / chat head parked question card", () => {
  test("a six-question card is one red number and no ring", async ({ page }) => {
    await mountSessions(page);
    await expect(badge(page, "s-six")).toHaveText("1");
    await expect(badge(page, "s-six")).toHaveClass(/is-red/);
    await expect(page.locator("#sessions-list .avatar-ring")).toHaveCount(0);
    await capture(page.locator("#sessions-list"), "chat-heads-parked-question-badge");
  });

  test("a single question is one red number too", async ({ page }) => {
    await mountSessions(page);
    await expect(badge(page, "s-one")).toHaveText("1");
    await expect(badge(page, "s-one")).toHaveClass(/is-red/);
  });
});
