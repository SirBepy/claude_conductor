// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (the Feed's Dismiss all is now Recap & dismiss, which opens a recap window and then dismisses): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (a failed Feed read no longer delays the next chat, and the card's own Done and brief reads are background ones): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (Joe's pause on Plan lines: a pause mark where the age was, and a queued sub Joe paused says so): what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-30 (the dashboard body loses its bottom fade while a question card is open): nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-29 (the Feed replaced the Answers and Result cards): the empty-chat, dismissed-report, ended-job and last-job tests read Feed rows (and the eye) where they read those cards; the Plan card's own tests are unchanged.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-24 (running line of a main chat styled above the message box, dead pf-host rule gone, icon-only variant above the box): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-24 (main chat Plan card trimmed to the header and the lines, merged card always drawn, Done card always open): nothing this spec asserts changed, and it passes in the run of every dependent spec.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-23 (Plan card follow-ups): a main chat counts as a main chat only while a sub has not finished (so an all-finished chat keeps its Attachments card), and the Plan card keeps the chat Joe is writing to only while its box has text or focus; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-23 (merged Plan card): a main chat's Plan card now lists its subs as feature lines and drops the Subchats and Attachments cards, and SubCardItem gained a steps list; nothing this spec asserts changed, and it passes in the run of every dependent spec.
// Reviewed 2026-11-21 (bottom edge): .cdash-body trades its 18px bottom padding for a 24px sticky ::after that fades into the message box; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-17: the chat dashboard's Finished subchats tray became the Done card (one row per task); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-15: the chat dashboard gained an Autopilot picks zone that draws only once a chat recorded a pick; nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-14 (pc-1745, the Links and files card is a tabbed, scrollable list of rows with its tab kept in the dashboard's own state): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-14 (answer detail chips): the Answers card keeps the answer's data-details on its shell and thread bubble so a #d: link is a chip; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-13 (From subs): the dashboard gained a From subs zone in the left column that draws sub reports which are not answers; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-13 (stale blockers): Waiting on you drops an own blocker once the chat sends a later report, answer, plan or same-target blocker, each Waiting card gains a written time and a hover x (Clear all once two can go) kept per chat in localStorage, and the card copy button is hidden there; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (shown badly): chat-dashboard.ts adds a contextmenu listener for the card menu's "Shown badly" item (chat-shown-badly.view.spec.ts covers it); nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (honest sub states): subs gained queued/paused/usage-limit/stopped kinds with a dim ring and glyph, an avatar hover card, the Plan foot's sub counts and a glowing main-chat ring; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (forever chat B2): the dashboard adds rows rebuilt from the transcript digest above the loaded page, only when the page reports older history, and the drafts store read names those rows' drafts too; this spec loads its whole chat in one page, nothing it asserts changed, and it passes.
// Reviewed 2026-11-12 (per-chat previews): the Preview card lists only the previews this chat pushed (newest big, the rest as a thumbnail strip) and folds the family's others behind "N more by other chats"; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11 (Send thread to chat): an Answers-card thread with a follow-up gains a hand-off button under its latest reply, the dashboard wires its send through sendRevision, and AnswerAuthor carries the sub's id; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11 (answers pending row): answers-model.ts adds a row per question handed to a sub (spawn_chat, read-only, report_back) until its answer fills it, and the dashboard passes the sub list only once it holds this chat; this spec has no hand-off, nothing it asserts changed, and it passes.
// Reviewed 2026-11-11 (dashboard Drafts card): a new left-column zone draws write_draft drafts and the dashboard reads the drafts store; nothing this spec asserts changed, and it passes.
// asserts: src/views/sessions/chat-dashboard/plan-card.ts, src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/chat-dashboard/chat-dashboard.css, src/views/sessions/chat-dashboard/feed-card.ts, src/views/sessions/session-thinking-bar.ts, src/shared/chat/dashboard/dashboard-model.ts
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { capture, installFeedMarks, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The Plan card across a chat's life (docs/chat-dashboard-design.md "Plan card
// across a chat's life"), one real chat per moment: a brand-new chat, a plan
// running, the job ended, the last job kept after a follow-up, a new plan with
// the old one a step back, an earlier plan open, the list of earlier plans, and
// the status line saying what Claude is doing. Each moment is captured.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const SEND = "mcp__cc_conductor__send_message";
const PLAN = "mcp__cc_conductor__write_plan";
const STATUS = "mcp__cc_conductor__report_turn_status";

let n = 0;
const T0 = Date.UTC(2026, 10, 10, 13, 40);
const min = (m: number) => T0 + m * 60_000;
const tool = (tool_name: string, input: Record<string, unknown>, ts = 0, id = `t${++n}`) => [
  { type: "tool_use", tool_name, input, id, timestamp: ts, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: ts },
];
const user = (text: string, ts = 0) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: ts });
const steps = (labels: string[], done: number) => labels.map((text, i) => ({ text, status: i < done ? "done" : i === done ? "active" : "pending" }));

/** One job: Joe asks at `at` minutes, Claude plans, ticks a step a minute, reports. */
function job(at: number, ask: string, lead: string, labels: string[], verdict: string, text: string): unknown[] {
  const out: unknown[] = [user(ask, min(at)), ...tool(SEND, { kind: "plan", text: lead }, min(at))];
  for (let d = 0; d <= labels.length; d++) out.push(...tool(PLAN, { steps: steps(labels, d) }, min(at + 1 + d)));
  out.push(...tool(SEND, { kind: "report", verdict, tone: "good", text }, min(at + labels.length + 2)));
  out.push(...tool(STATUS, { status: "done" }, min(at + labels.length + 2)));
  return out;
}

const TRELLO = job(0, "sync trello cards into the todo list", "Read the tracker code, add a Trello source, then test it.",
  ["Read the tracker code", "Add the Trello source", "Map labels to tags", "Write tests", "Commit"], "Built, not pushed", "Trello cards land in Todos every 5 minutes.");
const FOLLOW_UP = [
  user("does it skip archived cards?", min(12)),
  ...tool(SEND, { kind: "answer", verdict: "Yes", question: "Does the sync skip archived Trello cards?", text: "Archived cards never reach Todos." }, min(13)),
  ...tool(STATUS, { status: "done" }, min(13)),
];
const DUE_DATES = [
  user("also show each card's due date", min(25)),
  ...tool(SEND, { kind: "plan", text: "Add a due date chip to Trello todos." }, min(25)),
  ...tool(PLAN, { steps: steps(["Read the card fields", "Add the due date chip", "Test it"], 0) }, min(26)),
  ...tool(PLAN, { steps: steps(["Read the card fields", "Add the due date chip", "Test it"], 1) }, min(28)),
];
const MANY = Array.from({ length: 9 }, (_, i) => job(i * 20, `job number ${i + 1}`, i === 3 ? "Add the Trello board id." : `Plan number ${i + 1}.`, ["Read", "Change", "Test"], `Done ${i + 1}`, "ok")).flat();

async function openChat(page: Page, history: unknown[], session = SESSION): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mountView(page, {
    view: "sessions",
    chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [session],
      get_active_sessions: [session],
      load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
    },
  });
  await installFeedMarks(page);
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
}

const pane = (page: Page) => page.locator("#session-pane");
const plan = (page: Page) => page.locator("#session-pane .cdash-right .cdash-plan");

test.describe("the Plan card across a chat's life", () => {
  test("a brand-new chat: no Feed card and an empty Plan card", async ({ page }) => {
    await openChat(page, []);
    await expect(plan(page).locator(".cdash-pnone")).toHaveText("Nothing planned yet.");
    // The Feed draws only once Claude has sent something.
    await expect(page.locator("#session-pane .cdash-left .cdash-feed")).toHaveCount(0);
    await capture(pane(page), "plan-1-new-chat");
  });

  test("a plan running, then a step opened for when it ran", async ({ page }) => {
    await openChat(page, [...TRELLO.slice(0, 12)]);
    await expect(plan(page).locator(".cdash-h-t")).toHaveText("Plan");
    await expect(plan(page).locator(".cdash-step--active")).toHaveCount(1);
    await capture(pane(page), "plan-2-running");
    await plan(page).locator("button.cdash-step").first().click();
    await expect(plan(page).locator(".cdash-step-t")).toHaveText(/ to /);
    await expect(plan(page).locator(".cdash-step-len")).toHaveText("1 min");
    await capture(plan(page), "plan-3-step-opened");
  });

  test("dismissing the report row leaves the Plan card as it was, and the eye brings the report back", async ({ page }) => {
    await openChat(page, TRELLO);
    const left = page.locator("#session-pane .cdash-left");
    const report = left.locator(".fd-row[data-kind='report']");
    await expect(report.locator(".fd-verdict")).toHaveText("Built, not pushed");
    await report.click();
    await expect(report.locator(".fd-text")).toContainText("Trello cards land in Todos every 5 minutes.");
    await report.locator(".fd-x").click();
    await expect(report).toHaveCount(0);
    await expect(plan(page).locator(".cdash-step--done")).toHaveCount(5);
    await expect(plan(page).locator(".cdash-result")).toHaveCount(0);
    await capture(pane(page), "plan-14-report-dismissed");
    await left.locator(".fd-eye").click();
    await expect(left.locator(".fd-row.is-off .fd-verdict")).toHaveText("Built, not pushed");
    await expect(left.locator(".fd-row.is-off .fd-reason")).toHaveText("Dismissed");
    await capture(pane(page), "plan-15-report-behind-the-eye");
  });

  test("the job ended: the steps stay on the Plan card and the report is a Feed row", async ({ page }) => {
    await openChat(page, TRELLO);
    await expect(plan(page).locator(".cdash-h-t")).toHaveText("Plan");
    await expect(plan(page).locator(".cdash-result")).toHaveCount(0);
    await expect(page.locator("#session-pane .cdash-left .fd-row[data-kind='report'] .fd-verdict")).toHaveText("Built, not pushed");
    await expect(plan(page).locator(".cdash-step--done")).toHaveCount(5);
    await expect(plan(page).locator(".cdash-pstatus")).toContainText("Idle since");
    await capture(pane(page), "plan-4-result");
  });

  test("a job that ended with steps never ticked off draws them as left open, not running", async ({ page }) => {
    const labels = ["Read the tracker code", "Add the Trello source", "Map labels to tags", "Write tests", "Commit"];
    await openChat(page, [
      user("sync trello cards into the todo list", min(0)),
      ...tool(PLAN, { steps: steps(labels, 0) }, min(1)),
      ...tool(PLAN, { steps: steps(labels, 3) }, min(4)),
      ...tool(STATUS, { status: "done" }, min(6)),
    ]);
    await expect(plan(page).locator(".cdash-step--active")).toHaveCount(0);
    await expect(plan(page).locator(".cdash-step--left")).toHaveCount(2);
    await expect(plan(page).locator(".cdash-step--left i.ph-circle-dashed")).toHaveCount(2);
    await capture(pane(page), "plan-12-left-open");
  });

  test("a plan message's lines after its headline stay on the card, so a plan with no write_plan steps can be read", async ({ page }) => {
    await openChat(page, [
      user("build the Greek release", min(0)),
      ...tool(SEND, { kind: "plan", text: "Proposed plan for the Greek build:\n\n- Commit the signing-team change\n- Bump to +15 and upload to TestFlight" }, min(1)),
    ]);
    await expect(plan(page).locator(".cdash-plan-lead")).toHaveText("Proposed plan for the Greek build:");
    await expect(plan(page).locator(".cdash-plan-body li")).toHaveText(["Commit the signing-team change", "Bump to +15 and upload to TestFlight"]);
    await capture(plan(page), "plan-13-message-body");
  });

  test("a follow-up with no new plan keeps the job, dimmed, as the last job", async ({ page }) => {
    await openChat(page, [...TRELLO, ...FOLLOW_UP]);
    await expect(plan(page)).toHaveClass(/is-last/);
    await expect(plan(page).locator(".cdash-h-t")).toHaveText(/^Last job/);
    // Joe wrote since, so the report row went behind the eye with its reason; the answer to his follow-up stands.
    const left = page.locator("#session-pane .cdash-left");
    await expect(left.locator(".fd-row[data-kind='report']")).toHaveCount(0);
    await left.locator(".fd-eye").click();
    await expect(left.locator(".fd-row.is-off[data-kind='report'] .fd-reason")).toHaveText("You replied");
    await capture(pane(page), "plan-5-last-job");
  });

  test("a new plan takes the card; the old one is a step back, and the foot leads home", async ({ page }) => {
    await openChat(page, [...TRELLO, ...FOLLOW_UP, ...DUE_DATES]);
    await expect(plan(page).locator(".cdash-h-t")).toHaveText("Plan");
    await expect(plan(page).locator(".cdash-pnav-mid")).toHaveText("1");
    await capture(pane(page), "plan-6-new-plan");
    // The pager's three slots never move as Joe steps back.
    const before = (await plan(page).locator("[data-act='plan-prev']").boundingBox())!;
    await plan(page).locator("[data-act='plan-prev']").click();
    await expect(plan(page)).toHaveClass(/is-earlier/);
    await expect(plan(page).locator(".cdash-pnav-mid")).toHaveText("1 / 2");
    const after = (await plan(page).locator("[data-act='plan-prev']").boundingBox())!;
    expect(Math.abs(after.x - before.x)).toBeLessThan(1);
    await expect(plan(page).locator(".cdash-status.is-away")).toBeVisible();
    await page.waitForTimeout(500);
    await capture(pane(page), "plan-7-earlier-plan");
    await plan(page).locator(".cdash-status.is-away").click();
    await expect(plan(page).locator(".cdash-h-t")).toHaveText("Plan");
  });

  test("the list of earlier plans fills the card, searchable, with no scrollbar", async ({ page }) => {
    await openChat(page, [...MANY, user("one more", min(200)), ...tool(PLAN, { steps: steps(["Go"], 0) }, min(201))]);
    await plan(page).locator("[data-act='plan-list']").click();
    await expect(plan(page)).toHaveClass(/is-list/);
    await expect(plan(page).locator(".cdash-pl-row")).toHaveCount(9);
    await expect(plan(page).locator(".cdash-pl-search input")).toBeFocused();
    const bar = await plan(page).locator(".cdash-pl").evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth);
    expect(bar).toBe(0);
    await page.waitForTimeout(500);
    await capture(pane(page), "plan-8-list");
    await page.keyboard.type("trello");
    await expect(plan(page).locator(".cdash-pl-row:visible")).toHaveCount(1);
    await capture(plan(page), "plan-9-list-search");
    await page.keyboard.press("Escape");
    await expect(plan(page)).not.toHaveClass(/is-list/);
  });

  test("a turn running: the status line says what Claude is doing, and opens to the turn's calls", async ({ page }) => {
    const running = [
      ...TRELLO, ...FOLLOW_UP,
      user("also show each card's due date"),
      ...tool(PLAN, { steps: steps(["Read the card fields", "Add the due date chip", "Test it"], 1) }),
      ...tool("Read", { file_path: "C:/repo/src/trello/card.ts" }),
      ...tool("Grep", { pattern: "dueDate" }),
      { type: "tool_use", tool_name: "Edit", input: { file_path: "C:/repo/src/trello/todo-chip.ts", old_string: "a", new_string: "b" }, id: "live-edit", timestamp: 0, parent_tool_use_id: null },
    ];
    await openChat(page, running, sessionInstance({ busy: true, awaiting: null }));
    const bar = plan(page).locator("[data-slot='status'] .session-thinking");
    await expect(bar).toBeVisible();
    await expect(bar.locator(".thinking-text")).toContainText("todo-chip.ts");
    await expect(bar.locator(".thinking-icon")).toHaveClass(/ph-pencil-simple/);
    await capture(pane(page), "plan-10-status-line");
    await bar.locator(".thinking-main").click();
    await expect(bar.locator(".thinking-counts")).toContainText("This turn:");
    await expect(bar.locator(".thinking-trail-row")).toHaveCount(2);
    await capture(plan(page), "plan-11-status-opened");
  });
});
// Reviewed 2026-11-30 against the Feed's context change (a sub row's Joe message, Joe-only fold, list markers): this spec's contract is unchanged.
