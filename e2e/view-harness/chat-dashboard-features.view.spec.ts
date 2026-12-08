// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (a failed Feed read no longer delays the next chat, and the card's own Done and brief reads are background ones): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04: the hover card now follows its anchor through a redraw before it opens as well (sub-hover.ts); nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-02 (a chat named "mockup" or "mockups" reads as the plan kind; no chat in this spec is named so, nothing it asserts changed), and it passes.
// Reviewed 2026-11-27 (an opened Plan line moves its whole trail to a second row, no +N; nothing this spec asserts changed), and it passes.
// Reviewed 2026-11-27 (a Plan line past five chats folds into +N chips, a line of up to five is unchanged, the Earlier clock is gone; nothing this spec asserts changed), and it passes.
// Reviewed 2026-11-25 (a line's title carries its full text as a tooltip, the Done line slot's grid column is minmax(0, 1fr)): what this spec asserts does not depend on either, and it passes.
// Reviewed 2026-11-25 (model and effort are words not battery glyphs, the desktop header is one line, a Who does what row shows its model level): what this spec asserts does not depend on any of that, and it passes in the run of every spec that depends on chat-dashboard.ts.
// Reviewed 2026-11-24 (running line of a main chat styled above the message box, dead pf-host rule gone): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-23 (Done card on a main chat): a main chat's finished features are now drawn as Done lines by done-lines-card.ts, and the Done zone draws a constant host for them; nothing this spec asserts changed, and it passes in the run of every dependent spec.
// asserts: src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/features-html.ts, src/views/sessions/chat-dashboard/features-card.css, src/shared/chat/dashboard/features-model.ts, src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/plan-card.ts, src/views/sessions/chat-dashboard/sub-kinds.ts, src/views/sessions/chat-dashboard/sub-composer.ts, src/views/sessions/chat-dashboard/sub-hover.ts, src/views/sessions/chat-dashboard/subs-source.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/shared/chat/chat-kinds.ts, src/shared/tracker-icons.ts
// asserts: src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/features-html.ts, src/views/sessions/chat-dashboard/features-card.css, src/views/sessions/chat-dashboard/features-popup.ts, src/views/sessions/chat-dashboard/features-wiring.ts, src/views/sessions/chat-dashboard/chat-card.ts, src/views/sessions/chat-dashboard/chat-card-html.ts, src/views/sessions/chat-dashboard/chat-card-transcript.ts, src/views/sessions/chat-dashboard/chat-card-track.ts, src/views/sessions/chat-dashboard/done-history.ts, src/views/sessions/chat-dashboard/done-history-modal.ts, src/views/sessions/chat-dashboard/done-history-modal.css, src/views/sessions/question-correct.ts, src/shared/chat/dashboard/features-model.ts, src/shared/chat/dashboard/chat-questions-model.ts, src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/plan-card.ts, src/views/sessions/chat-dashboard/dashboard-zones.ts, src/views/sessions/chat-dashboard/sub-kinds.ts, src/views/sessions/chat-dashboard/sub-composer.ts, src/views/sessions/chat-dashboard/sub-hover.ts, src/views/sessions/chat-dashboard/subs-source.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/shared/chat/chat-kinds.ts, src/shared/tracker-icons.ts
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { assistantMsg, capture, invokeCalls, mountView, SESSIONS_BASE_INVOKE, sessionInstance, userMsg } from "./harness";

// The merged Plan card on a project's main chat: a Doing | Done switch, one line per feature with a
// trail of one kind icon per chat and a short age behind a divider, and under the lines one chat card
// for the open line, with five views (Steps, Chat, Previews, Images, Questions). The Done lines end with a
// full history by day, which still lists subs the instance list dropped after 12 hours.

const CWD = "C:/Projects/cv-site";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) => sessionInstance({ session_id: id, name, pid, cwd: CWD, ...over });
const sub = (id: string, name: string, pid: number, over: Over = {}) =>
  chat(id, name, pid, { subchat_of: "main", busy: false, awaiting: null, started_at: ago(12 * MIN), ...over });

const PLAN = [
  { text: "Read the brief", status: "done" }, { text: "Write the card", status: "done" }, { text: "Render it", status: "active" },
  { text: "Verify", status: "pending" },
] as const;

const MAIN = chat("main", "CV redesign", 101);
const BUILD = sub("sub-build", "pc-1804 build lanes", 102, { subchat_finished: true, awaiting: "done", started_at: ago(50 * MIN), progress: { plan: null, state_since: ago(30 * MIN) } });
const REVIEW = sub("sub-review", "pc-1804 review lanes", 103, { busy: true, started_at: ago(20 * MIN), progress: { plan: [...PLAN] as never, state_since: ago(2 * MIN) } });
const ASKING = sub("sub-ask", "pc-1804 fix lanes", 104, { awaiting: "question", started_at: ago(5 * MIN) });
const TICKET = sub("sub-ticket", "sc-56709 invite modal", 105, { busy: true, started_at: ago(8 * MIN), progress: { plan: [...PLAN] as never, state_since: ago(MIN) } });
const QUEUED = sub("sub-queued", "Contact form", 106, { started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Invite modal" } as never });

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const HISTORY = [userMsg("build the lanes")];
const SESSIONS = [MAIN, BUILD, REVIEW, ASKING, TICKET, QUEUED];

const LONG = "Fix e2e specs owed by header battery and accounts page after the rename";
const record = (id: string, name: string, days: number, verdict: string) => ({ sub_id: id, name, finished_at: Date.now() - days * DAY, verdict, kind: "build" });
const DONE = [
  record("old-1", "pc-1700 build header", 1, "Header built"),
  record("old-2", LONG, 3, "Specs fixed"),
  record("old-3", "Footer links", 9, "Links fixed"),
];

const QUESTIONS = [
  { card_id: "q1", question: "Which tabs should the card show?", options: ["Doing and Done", "Three tabs"], answer: "Doing and Done (note: keep it small)", state: "answered", asked_at_ms: Date.now() - 20 * MIN },
  { card_id: "q2", question: "Ship the header today?", options: ["Yes", "No"], answer: "Yes", state: "answered", asked_at_ms: Date.now() - 40 * MIN },
];

function invokeFor(extra: Record<string, unknown> = {}) {
  return {
    ...SESSIONS_BASE_INVOKE,
    list_instances: SESSIONS,
    get_active_sessions: SESSIONS,
    list_subchats_on: ["main"],
    load_history_page: { events: HISTORY, oldest_seq: 0, newest_seq: HISTORY.length, has_more: false },
    load_dashboard_digest: { events: [] },
    context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
    list_subchat_cards: [],
    list_session_images: { images: [{ id: "i1", at_ms: Date.now() - MIN }, { id: "i2", at_ms: Date.now() - 2 * MIN }] },
    list_chat_questions: { questions: QUESTIONS },
    list_done_history: { subs: DONE, total: DONE.length },
    dashboard_gallery_image: PNG,
    get_sub_brief: { brief: { task: "Wire the contact form", goal: "Match the mock", done_when: "Tests green", kind: "build" } },
    list_previews: [],
    set_sub_pinned: null, freeze_session: null, unfreeze_session: null, cancel_turn: null, send_message: null, detach_window: null,
    correct_card_answer: null,
    ...extra,
  };
}

async function openMain(page: Page, extra: Record<string, unknown> = {}, width = 1280): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await mountView(page, { view: "sessions", chatView: "dashboard", invoke: invokeFor(extra) });
  await page.locator(`#sessions-list li[data-session-id="main"]`).click();
  await page.locator("#session-pane .cdash").waitFor();
  await page.locator("#session-pane .cdash-plan .pf-tabs").waitFor();
}

const plan = (page: Page) => page.locator("#session-pane .cdash-plan");
const feat = (page: Page, key: string) => plan(page).locator(`.pf-feat[data-feat="${key}"]`);
const card = (page: Page) => plan(page).locator(".pf-card");
const pickView = async (page: Page, view: string): Promise<void> => {
  await card(page).locator(".pf-dd-view").click();
  await page.locator(`.pf-pop:not(.is-out) .pf-pop-row[data-key="${view}"]`).click();
};
const tab = (page: Page, id: "doing" | "done") => plan(page).locator(`.pf-tab[data-tab="${id}"]`);
const unfold = async (page: Page): Promise<void> => {
  await plan(page).locator(".pf-qhd").click();
  await expect.poll(() => plan(page).locator(".pf-qwrap").evaluate((e) => e.getAnimations().length)).toBe(0);
};

test.describe("chat dashboard / merged Plan card on a main chat", () => {
  test("one card with a Doing | Done switch replaces the Done and Attachments cards", async ({ page }) => {
    await openMain(page);
    await expect(plan(page)).toHaveClass(/is-features/);
    await expect(page.locator("#session-pane .cdash-links, #session-pane .cdash-done")).toHaveCount(0);
    await expect(plan(page).locator(".pf-tab")).toHaveText(["Doing", "Done"]);
    await expect(tab(page, "doing")).toHaveAttribute("aria-pressed", "true");
    // The running lines by when they started, then the Queued ones, folded.
    expect(await plan(page).locator(".pf-feat").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.feat))).toEqual([
      "todo:pc-1804", "ticket:sc-56709", "task:contact form",
    ]);
    await expect(plan(page).locator(".pf-qhd")).toHaveText("Queued1");
    await expect(feat(page, "task:contact form")).toBeHidden();
    // The name is the line's only words, and it carries no ticket or todo control.
    await expect(feat(page, "todo:pc-1804").locator(".pf-rmain")).toHaveText("Build lanes");
    await expect(plan(page).locator(".pf-row a, .pf-row .pf-tk")).toHaveCount(0);
    // Nothing open: no chat card.
    await expect(card(page)).not.toHaveClass(/is-open/);
    await expect.poll(() => card(page).evaluate((e) => e.getBoundingClientRect().height)).toBe(0);
    await capture(plan(page), "merged-plan-doing");
  });

  test("lines: muted titles, a trail per chat, and a short age behind a full-height divider", async ({ page }) => {
    await openMain(page);
    const f = feat(page, "todo:pc-1804");
    const icons = f.locator(".pf-ti");
    expect(await icons.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.st))).toEqual(["done", "asking", "working"]);
    await expect(f.locator(".pf-ago")).toHaveText("50m");
    const when = await f.locator(".pf-when").evaluate((e) => {
      const before = getComputedStyle(e, "::before");
      return { width: e.getBoundingClientRect().width, line: before.borderLeftWidth, tall: e.getBoundingClientRect().height, row: e.closest(".pf-row")!.getBoundingClientRect().height };
    });
    expect(when.width).toBe(31);
    expect(when.line).toBe("1px");
    expect(when.tall).toBeGreaterThanOrEqual(when.row - 8);
    // The trail ends at one x on every running line.
    const rights = await plan(page).locator(".pf-list > .pf-feat > .pf-row").evaluateAll((rows) => rows.map((r) => (r.querySelector(".pf-trail") as HTMLElement).getBoundingClientRect().right));
    expect(Math.max(...rights) - Math.min(...rights)).toBeLessThan(1);
    // The title is muted at rest and takes the text colour on the open line.
    const colour = () => f.locator(".pf-title").evaluate((e) => getComputedStyle(e).color);
    const muted = await colour();
    await f.locator(".pf-title").click();
    await expect.poll(colour).not.toBe(muted);
    // Hover reads the chat's state and step.
    await f.locator('.pf-ti[data-chat="sub-review"]').hover();
    await expect(page.locator('.sx-hover-card[data-sub="sub-review"]')).toContainText("Step 3 of 4");
  });

  test("right-click on a line says which ticket and todo it carries, without opening it", async ({ page }) => {
    await openMain(page);
    const menu = page.locator(".pf-line-menu");
    // A capture taken during the enter animation shows a see-through menu.
    const settled = () => menu.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)).then(() => {}));
    await feat(page, "ticket:sc-56709").locator(".pf-title").click({ button: "right" });
    await expect(menu).toContainText("Shortcut sc-56709");
    await expect(card(page)).not.toHaveClass(/is-open/);
    await settled();
    await capture(page.locator("#session-pane"), "merged-plan-menu-ticket");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await feat(page, "todo:pc-1804").locator(".pf-title").click({ button: "right" });
    await expect(menu.locator("button.smore-item")).toHaveText(["Pause", "Todo pc-1804"]);
    await settled();
    await capture(page.locator("#session-pane"), "merged-plan-menu-todo");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await unfold(page);
    await feat(page, "task:contact form").locator(".pf-title").click({ button: "right" });
    await expect(menu).toHaveCount(1);
    // A queued chat can be paused too: the daemon then holds it back until Joe resumes it.
    await expect(menu.locator('[role="menuitem"]')).toHaveText(["Pause", "No ticket or todo"]);
    await settled();
    await capture(page.locator("#session-pane"), "merged-plan-menu-none");
    await page.locator("#session-pane .cdash-plan .pf-tabs").click({ position: { x: 1, y: 1 } });
    await expect(menu).toHaveCount(0);
  });

  test("right-click offers the line's latest preview and pauses or resumes its chats", async ({ page }) => {
    const preview = { id: "p1", slug: "lanes", title: "Lanes layout", source: "chat", session_id: "sub-review", version: 1, created_at: ago(MIN), published: null };
    const paused = { ...ASKING, session_id: "sub-docs", name: "pc-1804 docs lanes", pid: 107, awaiting: null, frozen: true };
    const second = sub("sub-test", "pc-1804 test lanes", 108, { busy: true, started_at: ago(3 * MIN) });
    const sessions = [...SESSIONS, paused, second];
    await openMain(page, { list_instances: sessions, get_active_sessions: sessions, list_previews: [preview], get_preview: { ...preview, html: "<p>Lanes</p>", versions: undefined }, render_preview_doc: "about:blank" });
    const menu = page.locator(".pf-line-menu");
    const settled = () => menu.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)).then(() => {}));
    const items = menu.locator('[role="menuitem"]');
    await feat(page, "todo:pc-1804").locator(".pf-title").click({ button: "right" });
    // One of Pause and Resume, never both: the paused chat on this line waits until the rest are paused.
    await expect(items).toHaveText(["Latest preview", "Pause2 chats", "Todo pc-1804"]);
    await expect(menu.locator('[role="separator"]')).toHaveCount(1);
    // The count sits at the menu's right edge, clear of the word.
    const count = (await menu.locator(".pf-menu-n").boundingBox())!;
    const box = (await menu.boundingBox())!;
    expect(box.x + box.width - (count.x + count.width)).toBeLessThan(20);
    await settled();
    await capture(page.locator("#session-pane"), "merged-plan-menu-actions");
    await items.nth(1).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "freeze_session").map((c) => (c.args as { sessionId: string }).sessionId).sort()).toEqual(["sub-review", "sub-test"]);
    await feat(page, "todo:pc-1804").locator(".pf-title").click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Latest preview" }).click();
    await expect(page.locator('.sp-panel[data-active="preview"] .pv-name')).toHaveText("lanes");
  });

  test("a line Joe paused shows a pause mark where its age was, and its menu offers Resume alone", async ({ page }) => {
    const held = sub("sub-held", "sc-56710 export report", 109, { frozen: true, progress: { plan: [...PLAN] as never, state_since: ago(MIN) } });
    const waiting = sub("sub-waiting", "Newsletter form", 110, { frozen: true, started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Invite modal" } as never });
    const sessions = [...SESSIONS, held, waiting];
    await openMain(page, { list_instances: sessions, get_active_sessions: sessions });
    const mark = (key: string) => feat(page, key).locator(".pf-when");
    await expect(mark("ticket:sc-56710")).toHaveAttribute("aria-label", "Paused");
    await expect(mark("task:newsletter form")).toHaveAttribute("aria-label", "Paused");
    await expect(mark("task:contact form")).toHaveCount(0);
    // A line with a chat still working keeps its age.
    await expect(mark("ticket:sc-56709").locator(".pf-ago")).toHaveText("1m");
    await feat(page, "task:newsletter form").locator(".pf-title").click();
    await expect(card(page).locator(".pf-in")).toHaveText("Paused. It will not start until you resume it.");
    await capture(plan(page), "merged-plan-paused");
    const menu = page.locator(".pf-line-menu");
    await feat(page, "ticket:sc-56710").locator(".pf-title").click({ button: "right" });
    await expect(menu.locator('[role="menuitem"]')).toHaveText(["Resume", "Shortcut sc-56710"]);
    await menu.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)).then(() => {}));
    await capture(page.locator("#session-pane"), "merged-plan-menu-resume");
    await menu.getByRole("menuitem", { name: "Resume" }).click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "unfreeze_session").map((c) => (c.args as { sessionId: string }).sessionId)).toEqual(["sub-held"]);
  });

  test("one line opens at a time, on its most urgent chat, in a chat card joined under the lines", async ({ page }) => {
    await openMain(page);
    await feat(page, "todo:pc-1804").locator(".pf-title").click();
    await expect(card(page)).toHaveClass(/is-open/);
    await expect(card(page).locator(".pf-dd-chat")).toHaveAttribute("aria-label", "Chat: pc-1804 fix lanes");
    // That chat has no steps, so the card opens on its messages.
    await expect(card(page).locator(".pf-dd-view")).toHaveText("Chat");
    // The band is a fixed height, so switching views never resizes the card.
    await expect.poll(() => card(page).locator(".pf-in").evaluate((e) => e.getBoundingClientRect().height)).toBe(236);
    // Joined: the card is as wide as the Plan card.
    const [p, c] = [(await plan(page).boundingBox())!, (await card(page).boundingBox())!];
    expect(Math.abs(c.width - p.width)).toBeLessThanOrEqual(2);
    // The dropdown's text starts where the line titles do.
    const lefts = await plan(page).evaluate((e) => [
      e.querySelector(".pf-list .pf-title")!.getBoundingClientRect().left,
      e.querySelector(".pf-dd-chat i")!.getBoundingClientRect().left,
    ]);
    expect(Math.abs(lefts[0]! - lefts[1]!)).toBeLessThanOrEqual(1);
    await feat(page, "ticket:sc-56709").locator(".pf-title").click();
    await expect(plan(page).locator(".pf-feat.is-open")).toHaveCount(1);
    await expect(card(page).locator(".pf-dd-chat")).toHaveAttribute("aria-label", "Chat: sc-56709 invite modal");
    await feat(page, "ticket:sc-56709").locator(".pf-title").click();
    await expect(card(page)).not.toHaveClass(/is-open/);
  });

  test("a trail icon picks the chat: its steps, read only, over its own message box", async ({ page }) => {
    await openMain(page);
    await feat(page, "todo:pc-1804").locator('.pf-ti[data-chat="sub-review"]').click();
    await expect(card(page).locator(".pf-steps .cdash-step-l")).toHaveText(["Read the brief", "Write the card", "Render it", "Verify"]);
    await expect(card(page).locator(".pf-steps .cdash-step").first()).toHaveCSS("cursor", "default");
    expect(await card(page).locator(".pf-scroll").evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
    const box = card(page).locator(".pf-foot .composer-textarea");
    await expect(box).toHaveCount(1);
    await expect(box).toHaveAttribute("placeholder", "Type a message");
    await capture(plan(page), "merged-plan-steps");
  });

  test("a queued chat says so, and a finished one ends with Finished and Open chat", async ({ page }) => {
    await openMain(page);
    await unfold(page);
    await feat(page, "task:contact form").locator(".pf-title").click();
    await expect(card(page).locator(".pf-in")).toHaveText("Waits for Invite modal. Its plan shows once it starts.");
    await expect(card(page).locator(".composer-textarea")).toHaveCount(0);
    await feat(page, "todo:pc-1804").locator('.pf-ti[data-chat="sub-build"]').click();
    await expect(card(page).locator(".pf-dd-view")).toHaveText("Chat");
    await expect(card(page).locator(".pf-msgs .msg.user")).toContainText("build the lanes");
    await expect(card(page).locator(".pf-foot")).toContainText("Finished");
    await expect(card(page).locator('.pf-foot [data-act="pf-open-chat"]')).toHaveText("Open chat");
    await expect(card(page).locator(".composer-textarea")).toHaveCount(0);
  });

  test("a chat with no steps opens on Chat: its live messages over its message box", async ({ page }) => {
    const talk = sub("sub-talk", "sc-56710 export report", 109, { busy: true, started_at: ago(3 * MIN) });
    const sessions = [...SESSIONS, talk];
    const said = (id: string, input: Record<string, unknown>) => [
      { type: "tool_use", tool_name: "mcp__cc_conductor__send_message", input, id, timestamp: 0, parent_tool_use_id: null },
      { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
    ];
    const events = [
      userMsg("Where does the export button go?"),
      ...said("s1", { kind: "answer", verdict: "In the report header", text: "It sits right of the date range." }),
      userMsg("Good. Add a CSV option too."),
      assistantMsg("Adding CSV next to PDF in the same menu. Both will use the date range you picked."),
    ];
    await openMain(page, {
      list_instances: sessions,
      get_active_sessions: sessions,
      load_history_page: { events, oldest_seq: 0, newest_seq: events.length, has_more: false },
    });
    await feat(page, "ticket:sc-56710").locator(".pf-title").click();
    await expect(card(page).locator(".pf-dd-view")).toHaveText("Chat");
    const msgs = card(page).locator(".pf-msgs");
    await expect(msgs.locator(".msg.user")).toHaveCount(2);
    // It reads as a plain chat: what Claude wrote outside send_message shows, and a card is as small as the rest.
    await expect(msgs.locator(".msg.assistant", { hasText: "Adding CSV next to PDF" })).toBeVisible();
    const sizes = await msgs.evaluate((e) => [".msg.user", ".mc-mini-row", ".msg.assistant.chat-narration"].map((q) => getComputedStyle(e.querySelector(q)!).fontSize));
    expect(new Set(sizes).size).toBe(1);
    await expect(card(page).locator(".pf-foot .composer-textarea")).toHaveCount(1);
    await expect(msgs).toHaveCSS("opacity", "1");
    // The band keeps its height and the transcript scrolls inside it, at the newest message.
    const box = await msgs.evaluate((e) => ({ height: e.getBoundingClientRect().height, over: e.scrollWidth - e.clientWidth, below: e.scrollHeight - e.scrollTop - e.clientHeight }));
    expect(box.height).toBe(236);
    expect(box.over).toBeLessThanOrEqual(0);
    expect(box.below).toBeLessThan(8);
    await capture(plan(page), "merged-plan-chat");
    await capture(page.locator("#session-pane"), "merged-plan-chat-pane");
    await msgs.evaluate((e) => { e.scrollTop = 0; });
    await capture(page.locator("#session-pane"), "merged-plan-chat-scrolled-up");
    await msgs.evaluate((e) => { e.scrollTop = e.scrollHeight; });
    // A message that arrives while it is shown is drawn.
    await page.evaluate((live) => {
      const w = window as unknown as { __ccListeners?: Map<string, Set<(e: unknown) => void>> };
      for (const event of live) for (const fn of w.__ccListeners?.get("chat:sub-talk") ?? []) fn({ payload: event });
    }, said("s3", { kind: "report", verdict: "CSV is in", text: "CSV is in." }));
    await expect(msgs).toContainText("CSV is in.");
    const verdict = msgs.locator(".mc-root", { hasText: "CSV is in." }).locator(".mc-verdict");
    await expect(verdict).toHaveCSS("font-size", sizes[0]!);
    await card(page).locator(".pf-dd-view").click();
    await expect(page.locator(".pf-pop .pf-pop-n")).toHaveText(["Steps", "Chat", "Previews", "Images", "Questions"]);
    await page.locator(".pf-pop").evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)).then(() => {}));
    await capture(page.locator("#session-pane"), "merged-plan-chat-views");
    await page.locator('.pf-pop .pf-pop-row[data-key="steps"]').click();
    await expect(card(page).locator(".pf-in")).toHaveText("No plan yet.");
  });

  test("the views: an empty one is dimmed and still opens, pictures are slides at three fifths, the view is kept", async ({ page }) => {
    await openMain(page);
    await feat(page, "ticket:sc-56709").locator(".pf-title").click();
    await card(page).locator(".pf-dd-view").click();
    const previews = page.locator('.pf-pop .pf-pop-row[data-key="previews"]');
    await expect(previews).toHaveClass(/is-dim/);
    await expect(previews).toContainText("none");
    await previews.click();
    await expect(card(page).locator(".pf-in")).toHaveText("No previews yet.");
    await pickView(page, "images");
    // The footer fades in with the content it belongs to.
    await expect(card(page).locator(".pf-foot")).toHaveCSS("animation-name", "pf-swap");
    const slides = card(page).locator(".pf-mslide");
    await expect(slides).toHaveCount(2);
    const ratio = await slides.first().evaluate((e) => e.getBoundingClientRect().width / e.parentElement!.getBoundingClientRect().width);
    expect(ratio).toBeGreaterThan(0.58);
    expect(ratio).toBeLessThan(0.62);
    await expect(slides.first().locator("img")).toHaveAttribute("src", PNG);
    await expect(card(page).locator('.pf-foot [data-act="pf-open"]')).toHaveText("Open");
    await expect(card(page).locator('.pf-foot [data-act="pf-prev"]')).toBeDisabled();
    await capture(plan(page), "merged-plan-images");
    await feat(page, "todo:pc-1804").locator('.pf-ti[data-chat="sub-review"]').click();
    await expect(card(page).locator(".pf-dd-view")).toHaveText("Images");
  });

  test("reduced motion keeps a fade where the content slid in", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openMain(page);
    await feat(page, "ticket:sc-56709").locator(".pf-title").click();
    await expect(card(page).locator(".pf-in")).toHaveCSS("animation-name", "pf-fade");
    await expect(card(page).locator(".pf-foot")).toHaveCSS("animation-name", "pf-fade");
    await card(page).locator(".pf-dd-view").click();
    await expect(page.locator(".pf-pop")).toHaveCSS("animation-name", "pf-fade");
  });

  // A slide for a question nothing holds open (dead: no radio marks, no button) is pinned in tests/features-card.test.mjs.
  test("Questions: one card per slide with the pick and the note, and Correct brings the card back", async ({ page }) => {
    await openMain(page);
    await feat(page, "ticket:sc-56709").locator(".pf-title").click();
    await pickView(page, "questions");
    const slides = card(page).locator(".pf-qs");
    await expect(slides).toHaveCount(2);
    await expect(slides.first().locator(".pf-opt.is-pick")).toHaveText("Doing and Done");
    await expect(slides.first().locator(".pf-jnote")).toContainText("keep it small");
    await expect(page.locator(".pf-pop")).toHaveCount(0);
    await capture(plan(page), "merged-plan-questions");
    await card(page).locator('.pf-foot [data-act="pf-next"]').click();
    await expect(card(page).locator('.pf-foot [data-act="pf-correct"]')).toHaveAttribute("data-card", "q2");
    await card(page).locator('.pf-foot [data-act="pf-prev"]').click();
    await expect(card(page).locator('.pf-foot [data-act="pf-correct"]')).toHaveAttribute("data-card", "q1");
    await card(page).locator('.pf-foot [data-act="pf-correct"]').click();
    // The card comes back filled in, its answer box's arrow carrying the submit.
    const send = page.locator(".prompt-answer-send");
    await expect(send).toHaveAttribute("title", "Send correction");
    await expect(page.getByRole("radio", { name: /Doing and Done/ })).toBeChecked();
    await capture(page.locator("#session-pane"), "merged-plan-correct-card");
    await page.locator(".prompt-opt", { hasText: "Three tabs" }).click();
    await send.click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "correct_card_answer").length).toBe(1);
    const sent = (await invokeCalls(page)).find((c) => c.cmd === "send_message")!;
    expect(JSON.stringify(sent.args)).toContain("Correction to my earlier answer");
    expect(JSON.stringify(sent.args)).toContain("Three tabs");
    const logged = (await invokeCalls(page)).find((c) => c.cmd === "correct_card_answer")!;
    expect(JSON.stringify(logged.args)).toContain('"previous"');
    // The view shows the new answer at once, marked, while the transcript still holds the old one.
    await expect(slides.first().locator(".pf-opt.is-pick")).toHaveText("Three tabs");
    await expect(slides.first().locator(".pf-qstate")).toHaveText("Corrected");
    await capture(plan(page), "merged-plan-corrected");
  });

  test("right-click on a trail icon opens the same chat menu a sub has everywhere", async ({ page }) => {
    await openMain(page);
    await feat(page, "todo:pc-1804").locator('.pf-ti[data-chat="sub-review"]').click({ button: "right" });
    await expect(page.locator(".sx-menu .smore-item", { hasText: "Pause" })).toBeVisible();
    await page.locator(".sx-menu .smore-item", { hasText: "Pause" }).click();
    await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "freeze_session").length).toBe(1);
  });

  test("Done lists subs older than the 12 hour auto-close, and the full history groups them by day", async ({ page }) => {
    await openMain(page, { list_done_history: { subs: DONE, total: 400 } });
    await tab(page, "done").click();
    await expect(tab(page, "done")).toHaveAttribute("aria-pressed", "true");
    await expect(plan(page).locator(".pf-tdot")).toHaveClass(/is-on/);
    await expect(plan(page).locator(".pf-dl .pf-feat")).toHaveCount(3);
    await expect(plan(page).locator(".pf-dl .pf-ago")).toHaveText(["1d", "3d", "9d"]);
    await capture(plan(page), "merged-plan-done");
    await plan(page).locator(".pf-hist").click();
    const modal = page.locator(".pf-hm");
    await expect(modal.locator(".pf-hm-day")).toHaveCount(3);
    await expect(modal.locator(".pf-hm-day").first()).toHaveText("Yesterday");
    await modal.locator(".pf-hm-search input").fill("links");
    await expect(modal.locator(".pf-hm-feat")).toHaveCount(1);
    await modal.locator(".pf-hm-search input").fill("zzz");
    await expect(modal.locator(".pf-none")).toHaveText("No matching features.");
    await modal.locator(".pf-hm-search input").fill("");
    await modal.locator(".pf-hm-feat .pf-title").first().click();
    await expect(modal.locator(".pf-hm-feat.is-open .pf-hm-chat")).toContainText("Header built");
    // The line unfolds: the whole chat row has to end up showing, not clipped.
    await expect(modal.locator(".pf-hm-feat.is-open .pf-hm-chat")).toBeInViewport({ ratio: 0.99 });
    await capture(modal, "merged-plan-history");
    // A line's menu opens above the history, and Escape shuts the menu alone.
    await modal.locator(".pf-hm-feat .pf-title").first().click({ button: "right" });
    const item = page.locator(".pf-line-menu button.smore-item");
    await expect(item).toHaveText("Todo pc-1700");
    // On top where it is drawn: a menu under the modal's card would not be what a click there hits.
    expect(await item.evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.locator(".pf-line-menu")).toHaveCount(0);
    await expect(modal).toHaveCount(1);
    await modal.getByRole("button", { name: "Done" }).click();
    await expect(modal).toHaveCount(0);
  });

  for (const [label, width, cardWidth] of [["wide", 1280, null], ["narrow card", 1280, 300], ["phone", 390, null]] as const) {
    test(`a long Done title is cut, never pushing the trail or the age out of the card (${label})`, async ({ page }) => {
      await openMain(page, {}, width);
      // A fixed card width stands in for a narrow column; the rows must fit whatever the card is.
      if (cardWidth !== null) await plan(page).evaluate((e, w) => { (e as HTMLElement).style.width = `${w}px`; (e as HTMLElement).style.flex = "none"; }, cardWidth);
      await tab(page, "done").click();
      const row = plan(page).locator(".pf-dl .pf-row").nth(1);
      await expect(row.locator(".pf-ago")).toHaveText("3d");
      const c = (await plan(page).boundingBox())!;
      for (const sel of [".pf-ti", ".pf-ago", ".pf-title"]) {
        const b = (await row.locator(sel).first().boundingBox())!;
        expect(b.x, `${sel} left`).toBeGreaterThanOrEqual(c.x - 0.5);
        expect(b.x + b.width, `${sel} right`).toBeLessThanOrEqual(c.x + c.width + 0.5);
      }
      await expect(row.locator(".pf-title")).toHaveAttribute("title", /Fix e2e specs owed/);
      await expect(row.locator(".pf-title")).toHaveCSS("text-overflow", "ellipsis");
    });
  }

  test("a Done list that is the whole history has no Full history row", async ({ page }) => {
    await openMain(page);
    await tab(page, "done").click();
    await expect(plan(page).locator(".pf-dl .pf-feat")).toHaveCount(3);
    await expect(plan(page).locator(".pf-hist")).toHaveCount(0);
    await capture(plan(page), "merged-plan-done-whole");
  });

  test("a main chat whose subs have all finished selects Done by itself, and an empty Doing stays reachable", async ({ page }) => {
    const only = [MAIN, BUILD];
    // A picture in the chat is what the Attachments card lists.
    const withLink = [userMsg("the login screen as it is now", PNG)];
    const history = { events: withLink, oldest_seq: 0, newest_seq: withLink.length, has_more: false };
    await openMain(page, { load_history_page: history, list_instances: only, get_active_sessions: only, list_done_history: { subs: [], total: 0 } });
    await expect(tab(page, "done")).toHaveAttribute("aria-pressed", "true");
    await expect(plan(page).locator(".pf-dl .pf-feat")).toHaveCount(1);
    await expect(page.locator("#session-pane .cdash-links, #session-pane .cdash-done")).toHaveCount(0);
    await expect(tab(page, "doing").locator("i")).toHaveClass("ph ph-circle-dashed");
    await expect(tab(page, "doing")).toHaveCSS("opacity", "0.55");
    await capture(plan(page), "chat-dashboard-plan-empty");
    await tab(page, "doing").click();
    await expect(tab(page, "doing")).toHaveCSS("opacity", "1");
    await expect(plan(page).locator(".pf-feat")).toHaveCount(0);
    await expect(plan(page).locator(".pf-none")).toHaveText("No chats in progress.");
  });

  test("the Plan card is the switch and the lines only; the resting line sits above the message box", async ({ page }) => {
    await openMain(page);
    await expect(plan(page).locator(".cdash-pnav, .cdash-plan-lead, .cdash-result, .cdash-rsum, .cdash-status, .cdash-pstatus")).toHaveCount(0);
    const idle = page.locator("#session-pane .cdash-idle");
    await expect(idle).toBeVisible();
    await expect(idle).toContainText(/Idle|Waiting on your answer/);
    // Above the message box, in the pane's own column, not inside the dashboard.
    expect(await idle.evaluate((e) => !e.closest(".cdash") && e.nextElementSibling?.classList.contains("session-composer"))).toBe(true);
  });
});
