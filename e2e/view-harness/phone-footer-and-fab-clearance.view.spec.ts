// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// Reviewed 2026-10-08: index.ts's confirmQuestionRendered calls now also thread the prompt's sessionId (multi-machine prompt routing, docs/multi-machine.md) - additive, no UI-behavior change for this spec's contract.
// Reviewed 2026-10-08: index.ts gained a `secret-requested` prompt route and queue (the request_secret MCP tool's masked-value card) alongside the existing permission/question routes - additive, no change to this spec's AUQ contract.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// Joe, 2026-09-04, from two phone screenshots: the AUQ footer split 2 + 1
// (flex-wrap stranded Submit alone on line two), and the FAB parked on the
// composer's Send split, winning the hit test at z-index 30. Both are
// geometry, so both get measured here rather than screenshotted.

const PHONE = { width: 393, height: 852 };

const SESSION = sessionInstance();

async function mountPhoneSession(page: Page): Promise<void> {
  await page.setViewportSize(PHONE);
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

const QUESTION = [{
  question: "Do you want the live screenshot before I close?",
  header: "Close",
  options: [
    { label: "Close anyway", description: "The item gets filed as a todo so it is not lost." },
    { label: "Screenshot first", description: "Stage a held message and capture the real state." },
  ],
}];

async function openQuestionCard(page: Page): Promise<void> {
  await page.evaluate(async (q) => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({ id: "q-1", session_id: "s1", questions: q as never });
  }, QUESTION);
  await page.locator(".prompt-card").waitFor();
  await page.locator(".prompt-card__answer-bar .prompt-q__other-input").waitFor();
  await page.waitForTimeout(250); // settle the card's 0.22s entrance transition
}

test.describe("view-harness / phone footer + FAB clearance", () => {
  // Joe, 2026-10-25: the question page's footer is only the Preview-style
  // answer box; Skip moved to the header and the box's arrow is Next/Submit.
  test("the answer bar is the whole footer, with no button row above it", async ({ page }) => {
    await mountPhoneSession(page);
    await openQuestionCard(page);

    const footer = page.locator(".prompt-card__footer");
    await expect(footer.locator('[data-act="cancel"]')).toBeHidden();
    await expect(footer.locator('[data-act="primary"]')).toBeHidden();
    const footerBox = (await footer.boundingBox())!;
    const bar = (await footer.locator(".prompt-card__answer-bar").boundingBox())!;
    // Flush with the footer's top edge: no empty padding strip left behind.
    expect(Math.abs(bar.y - footerBox.y)).toBeLessThanOrEqual(1);
  });

  test("the bar spans the footer's full width", async ({ page }) => {
    await mountPhoneSession(page);
    await openQuestionCard(page);

    const footer = (await page.locator(".prompt-card__footer").boundingBox())!;
    const bar = (await page.locator(".prompt-card__answer-bar").boundingBox())!;
    expect(bar.x).toBe(footer.x);
    expect(bar.width).toBe(footer.width);
  });

  // The fullscreen card is z-index 20 against this host's 30, so the FAB
  // painted over its Submit button - visible in the very shot taken to prove
  // the footer fix.
  test("the FAB is gone entirely while a question card is up", async ({ page }) => {
    await mountPhoneSession(page);
    await expect(page.locator(".fab-dial-fab")).toBeVisible();
    await openQuestionCard(page);
    await expect(page.locator(".fab-dial-fab")).toBeHidden();
  });

  test("the FAB clears the composer instead of sitting on Send", async ({ page }) => {
    await mountPhoneSession(page);

    const fab = page.locator(".fab-dial-fab");
    await expect(fab).toBeVisible();
    const fabBox = (await fab.boundingBox())!;
    const shellBox = (await page.locator(".composer-shell").boundingBox())!;
    const sendBox = (await page.locator(".session-composer > .composer-row .composer-send").boundingBox())!;

    // Horizontally they still share the pane's right edge, which is why the
    // vertical clearance is the whole fix.
    expect(fabBox.x + fabBox.width).toBeGreaterThan(shellBox.x);
    expect(fabBox.y + fabBox.height).toBeLessThanOrEqual(shellBox.y);
    expect(fabBox.y + fabBox.height).toBeLessThanOrEqual(sendBox.y);
  });

  // Send is now the rightmost control (no schedule chevron beside it), so it
  // is the one the FAB's resting spot used to cover.
  test("the tap at Send's centre reaches Send", async ({ page }) => {
    await mountPhoneSession(page);

    const sendBox = (await page.locator(".session-composer > .composer-row .composer-send").boundingBox())!;
    const hit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      if (el?.closest(".fab-dial-fab")) return "fab";
      if (el?.closest(".composer-send")) return "send";
      return el?.className ?? "none";
    }, { x: sendBox.x + sendBox.width / 2, y: sendBox.y + sendBox.height / 2 });
    expect(hit).toBe("send");
  });
});
