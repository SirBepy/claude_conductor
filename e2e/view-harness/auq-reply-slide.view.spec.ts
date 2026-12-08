// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { capture, installFeedMarks, mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";
import { shotDir } from "./shot-dir";

// asserts: src/views/sessions/permission-modal/question-ui-render.ts, src/views/sessions/permission-modal/question-ui-templates.ts, src/views/sessions/permission-modal/question-ui-layout.ts, src/views/sessions/permission-modal-track.css, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/chat-dashboard/feed-card.css
// A question card that carries the chat's reply: the reply is the first slide, drawn whole, and
// the questions come after it. The Feed keeps it dismissed.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const ASK = "mcp__cc_conductor__ask_user_question";

const PICTURE = `<div class="probe" style="padding:14px 16px;background:var(--color-surface-2, var(--color-surface));color:var(--color-text);font-size:13px;line-height:1.7"><div><b>chat-input.ts</b> merged</div><div><b>composer-field.ts</b> merged</div><div style="color:var(--color-danger)"><b>send-key.ts</b> clashed, 2 hunks</div></div>`;

const REPLY = {
  text: [
    "## The merge stopped on one file",
    "",
    "Two of the three branches are in. The third one, **send-key.ts**, changed the same lines as the key handling that landed this morning.",
    "",
    "- Keeping this morning's version loses the new Ctrl+Enter rule",
    "- Keeping the branch loses the focus fix",
    "- Combining them is about ten lines by hand",
    "",
    "```",
    "if (!isFocused(box)) return;",
    "send(box);",
    "```",
    "",
    "Nothing is pushed, and the other two merges stay as they are whichever you pick.",
  ].join("\n"),
  preview: PICTURE,
};
const QUESTIONS = [
  { question: "How should the clash be settled?", options: [{ label: "Combine them", description: "Keep both behaviours" }, { label: "Keep this morning's", description: "Drop the branch" }] },
  { question: "Tell the other chat?", options: [{ label: "Yes" }, { label: "No" }] },
];

const DESKTOP = { width: 1280, height: 860 };
const PHONE = { width: 393, height: 852 };

const history = [
  { type: "user_message", content: [{ type: "text", text: "merge the three branches" }], timestamp: 0 },
  { type: "tool_use", tool_name: ASK, input: { reply: REPLY, questions: QUESTIONS }, id: "q1", timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: "q1", output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];

async function openChat(page: Page, size: { width: number; height: number }, chatView: "dashboard" | "messages"): Promise<void> {
  await page.setViewportSize(size);
  await mountView(page, {
    view: "sessions",
    chatView,
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [SESSION],
      get_active_sessions: [SESSION],
      load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
    },
  });
  await installFeedMarks(page);
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
  await waitForPaneSettled(page);
}

async function openCard(page: Page): Promise<void> {
  await page.evaluate(async ({ reply, questions }) => {
    const mod = await import("/views/sessions/permission-modal/question-ui.ts");
    mod.renderQuestionUI({
      id: "p1",
      reply,
      questions,
      submitLabel: "Submit",
      submitIcon: "ph-paper-plane-right",
      cancelLabel: "Skip",
      onSubmit: () => {},
      onCancel: () => {},
    });
  }, { reply: REPLY, questions: QUESTIONS });
  await page.locator(".prompt-card").waitFor();
}

const active = (page: Page) => page.locator(".prompt-panel.is-active");

async function expectReplyThenQuestion(page: Page, size: { width: number }): Promise<void> {
  await expect(active(page)).toHaveAttribute("data-panel", "-1");
  await expect(active(page).locator(".prompt-reply h2")).toHaveText("The merge stopped on one file");
  await expect(page.frameLocator('.prompt-panel[data-panel="-1"] .prompt-qpic__frame').locator(".probe")).toContainText("send-key.ts");
  // The panel in view is the reply, not question 1 sitting where the track left it.
  const card = (await page.locator(".prompt-card").boundingBox())!;
  const reply = (await active(page).locator(".prompt-reply").boundingBox())!;
  expect(reply.x).toBeGreaterThanOrEqual(card.x);
  expect(reply.x + reply.width).toBeLessThanOrEqual(card.x + card.width + 1);
  expect(card.width).toBeLessThanOrEqual(size.width);
  await expect(page.locator(".prompt-card__answer-bar textarea")).toHaveCount(0);
}

// Top level because playwright refuses it inside a describe. The clips are the proof of the motion.
test.use({ video: { mode: "on", size: DESKTOP } });

test.describe("view-harness / AUQ reply slide", () => {
  test.use({ viewport: DESKTOP });
  // A cold sessions view, a recording and the paced holds of the clip do not fit 30s on a busy PC.
  test.slow();

  test("desktop: the reply is the first slide and Next goes to question 1", async ({ page }) => {
    await openChat(page, DESKTOP, "dashboard");
    await openCard(page);
    await expectReplyThenQuestion(page, DESKTOP);
    await page.waitForTimeout(900);
    await capture(page, "reply-slide-desktop");
    await page.locator('.prompt-card__footer [data-act="primary"]').click();
    await expect(active(page)).toHaveAttribute("data-panel", "0");
    await expect(page.locator(".prompt-card__answer-bar textarea")).toBeVisible();
    await page.waitForTimeout(900);
    await capture(page, "reply-slide-desktop-question");
    await page.locator('.prompt-pager [data-nav="-1"]').click();
    await expect(active(page)).toHaveAttribute("data-panel", "-1");
    await page.waitForTimeout(900);
    const video = page.video()!;
    await page.close();
    await video.saveAs(path.join(shotDir(), "reply-slide-desktop.webm"));
  });

  test("the Feed keeps the reply dismissed, and its row opens with the picture", async ({ page }) => {
    await openChat(page, DESKTOP, "dashboard");
    const feed = page.locator("#session-pane .cdash-left .cdash-feed");
    await expect(feed.locator(".fd-row")).toHaveCount(0);
    await feed.locator('[data-act="fd-eye"]').click();
    const row = feed.locator(".fd-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Dismissed");
    // A closed row's folded picture adds no height under the text.
    const spare = () => row.evaluate((el) => {
      const pic = el.querySelector<HTMLElement>(".fd-pic")!;
      return pic.getBoundingClientRect().bottom - pic.previousElementSibling!.getBoundingClientRect().bottom;
    });
    await expect.poll(spare).toBeLessThanOrEqual(0.5);
    await page.waitForTimeout(700);
    await row.click();
    await expect(row).toHaveClass(/is-open/);
    await expect(page.frameLocator(".fd-pic-frame").locator(".probe")).toContainText("send-key.ts");
    await page.waitForTimeout(900);
    await capture(page, "reply-feed-dismissed");
    await row.click();
    await page.waitForTimeout(900);
    const video = page.video()!;
    await page.close();
    await video.saveAs(path.join(shotDir(), "reply-feed.webm"));
  });
});

test.describe("view-harness / AUQ reply slide on the phone", () => {
  test.use({ hasTouch: true, viewport: PHONE });

  test("the reply fills the first page and a finger swipe reaches question 1 and back", async ({ page }) => {
    await page.setViewportSize(PHONE);
    await mountView(page);
    await openCard(page);
    await expectReplyThenQuestion(page, PHONE);
    await page.waitForTimeout(700);
    await capture(page, "reply-slide-phone");
    const cdp = await page.context().newCDPSession(page);
    const swipe = async (from: number, to: number) => {
      // The card is shorter on a question than on the reply, so aim at where it is now.
      const body = (await page.locator(".prompt-card__body").boundingBox())!;
      const y = body.y + 30;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
      for (let i = 1; i <= 6; i++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from + ((to - from) * i) / 6, y }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await swipe(320, 80);
    await expect(active(page)).toHaveAttribute("data-panel", "0");
    await page.waitForTimeout(700);
    await capture(page, "reply-slide-phone-question");
    await swipe(80, 320);
    await expect(active(page)).toHaveAttribute("data-panel", "-1");
  });
});
