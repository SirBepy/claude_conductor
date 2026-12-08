// Reviewed 2026-12-08 (new card top: type and name left, number right, progress line, pictures first): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-19: a question card pick now carries the card body's scrollTop across its rebuild (question-ui-render.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the question card gained an `ordered` question type (tap options in sequence to number them); nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-12: the card header's asker chip became an avatar for a sub and a "Main chat" chip for a main chat (C5, asker-face.ts); this spec's contract is unchanged and it passes.
// Reviewed 2026-11-11: the Undo hold on sends and card answers is gone (a send or answer goes out at once); nothing this spec asserts depends on it, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// Reviewed 2026-10-29: question cards now re-expand from their collapsed bar on re-open/re-announce, a parked question is shown only while the daemon still lists it, and an already-answered one is dropped (answered-gate.ts) - this spec's contract is unchanged and it passes.
// asserts: src/views/sessions/permission-modal/question-ui.ts, src/views/sessions/permission-modal/question-ui-render.ts
// Reviewed 2026-10-25: the phone question page moved Skip into the header and its answer arrow became Next/Submit (live without typed text) - the answer bar's rebuild across the breakpoint is unchanged and this spec passes.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, waitForPaneSettled } from "./harness";

// The answer bar's markup (phone page composer vs desktop field) is chosen
// when it is built, while the CSS that lays it out follows the live 768px
// query. Crossing the breakpoint with a question open must rebuild the bar,
// keeping the typed text.

const PHONE = { width: 393, height: 852 };
const DESKTOP = { width: 1200, height: 852 };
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
  await page.locator("#sessions-list li[data-session-id='s1']").click();
  await page.locator("#session-pane .session-composer").waitFor();
  await waitForPaneSettled(page);
}

test("the answer bar follows a live 768px crossing and keeps the typed text", async ({ page }) => {
  await mountPhoneSession(page);
  await page.evaluate(async () => {
    const qm = await import("/views/sessions/permission-modal/index.ts");
    qm.handleQuestionRequested({
      id: "q-1",
      session_id: "s1",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] as never,
    });
  });
  const bar = page.locator(".prompt-card__answer-bar");
  await expect(bar.locator(".pv-composer")).toHaveCount(1);
  await bar.locator("textarea").fill("half-typed answer");

  await page.setViewportSize(DESKTOP);
  await expect(bar.locator(".pv-composer")).toHaveCount(0);
  await expect(bar.locator(".composer-field")).toHaveCount(1);
  await expect(bar.locator("textarea")).toHaveValue("half-typed answer");

  await page.setViewportSize(PHONE);
  await expect(bar.locator(".pv-composer")).toHaveCount(1);
  await expect(bar.locator("textarea")).toHaveValue("half-typed answer");
});
// Reviewed 2026-10-23: question card now passes its session id to the option-preview image reader; the contract asserted here is unchanged.
