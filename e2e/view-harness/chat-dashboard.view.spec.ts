// Reviewed 2026-12-08 (Recap & dismiss puts merged cards into the Feed, no pop-up): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (a resolved red sub message stays listed in the Feed until dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (Joe's pause on Plan lines: a pause mark where the age was, and a queued sub Joe paused says so): what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-30 (the dashboard body loses its bottom fade while a question card is open): nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-29 (the Feed replaced the Answers, Waiting on you, Result and Notes cards): the left column is one Feed zone of colour-edged rows, so the mid-job, finished and every-title tests assert its rows instead of those cards.
// Reviewed 2026-11-25 (model and effort are words not battery glyphs, the desktop header is one line, a Who does what row shows its model level): what this spec asserts does not depend on any of that, and it passes in the run of every spec that depends on chat-dashboard.ts.
// Reviewed 2026-11-24 (running line of a main chat styled above the message box, dead pf-host rule gone, icon-only variant above the box): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-24 (main chat Plan card trimmed to the header and the lines, merged card always drawn, Done card always open): nothing this spec asserts changed, and it passes in the run of every dependent spec.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-11-23 (Plan card follow-ups): a main chat counts as a main chat only while a sub has not finished (so an all-finished chat keeps its Attachments card), and the Plan card keeps the chat Joe is writing to only while its box has text or focus; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-23 (merged Plan card): a main chat's Plan card now lists its subs as feature lines and drops the Subchats and Attachments cards, and SubCardItem gained a steps list; nothing this spec asserts changed, and it passes in the run of every dependent spec.
// Reviewed 2026-11-23 (merged Plan card, tracker marks): dashboard-zones.ts draws a ticket link row with its tracker's outline mark; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-21 (bottom edge): .cdash-body trades its 18px bottom padding for a 24px sticky ::after that fades into the message box; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-17: the chat dashboard's Finished subchats tray became the Done card (one row per task); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-15: the chat dashboard gained an Autopilot picks zone that draws only once a chat recorded a pick; nothing this spec asserts changed, and it passes (full run of the dependent specs).
// Reviewed 2026-11-14 (pc-1745, the Links and files card is a tabbed, scrollable list of rows with its tab kept in the dashboard's own state): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-13 (chat view toggle): shortcuts.ts gains an unbound toggle-chat-view def (palette row "Toggle Dashboard / Messages", desktop-only, registered in sessions-dom-wiring.ts) and chat-defaults saves the Chat view through chat-view-pref's saveChatView; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-13 (From subs): the dashboard gained a From subs zone in the left column that draws sub reports which are not answers; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-13 (stale blockers): Waiting on you drops an own blocker once the chat sends a later report, answer, plan or same-target blocker, each Waiting card gains a written time and a hover x (Clear all once two can go) kept per chat in localStorage, and the card copy button is hidden there; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (plan body): the Plan card draws a plan message's lines after its headline under it, muted; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (shown badly): chat-dashboard.ts adds a contextmenu listener for the card menu's "Shown badly" item (chat-shown-badly.view.spec.ts covers it); nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (honest sub states): subs gained queued/paused/usage-limit/stopped kinds with a dim ring and glyph, an avatar hover card, the Plan foot's sub counts and a glowing main-chat ring; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12 (forever chat B2): the dashboard adds rows rebuilt from the transcript digest above the loaded page, only when the page reports older history, and the drafts store read names those rows' drafts too; this spec loads its whole chat in one page, nothing it asserts changed, and it passes.
// Reviewed 2026-11-12 (per-chat previews): the Preview card lists only the previews this chat pushed (newest big, the rest as a thumbnail strip) and folds the family's others behind "N more by other chats"; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11 (Send thread to chat): an Answers-card thread with a follow-up gains a hand-off button under its latest reply, the dashboard wires its send through sendRevision, and AnswerAuthor carries the sub's id; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11 (plan-close): a finished job's never-ticked steps draw as `.cdash-step--left` (plan-card.ts, chat-dashboard.css); this spec's finished job ticks every step, so nothing it asserts changed, and it passes.
// Reviewed 2026-11-11 (answers pending row): answers-model.ts adds a row per question handed to a sub (spawn_chat, read-only, report_back) until its answer fills it, and the dashboard passes the sub list only once it holds this chat; this spec has no hand-off, nothing it asserts changed, and it passes.
// Reviewed 2026-11-11 (dashboard Drafts card): a new left-column zone draws write_draft drafts, the draft card takes an optional version and Edit form, and the dashboard reads the drafts store; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (pane rebuild): the transcript-hiding rule now also needs the .cdash node before .session-messages, which every dashboard this spec opens has; nothing asserted changed, and it passes.
// Reviewed 2026-11-10 (stale question cards): the answer card announces itself so the dashboard leaves the question open by the message box out of Waiting on you, Skip settles its transcript card in place, a reopen swaps to the daemon prompt only when it asks the same, and Skip marks naming an old daemon id fall back to time matching; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (dash lane 3): the Subchats zone is now the Subchats card fed by the instance list instead of the transcript's sub cards; no spec here has a sub, so nothing asserted changed and it passes.
// Reviewed 2026-11-10 (dash-extras): the Links and files, Preview window and Changes zones join ZONES, a Links card draws once a chat has a plan, and a question carries its message figures; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (dash-answers): the Answers zone is now the Answers card (answers-card.ts) drawing its verdict in .ax-face, so `.cdash-answers .mc-verdict` still holds; a kindless message moved to Notes. Passes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// asserts: src/views/sessions/chat-dashboard/chat-dashboard.ts, src/views/sessions/chat-dashboard/dashboard-zones.ts, src/views/sessions/chat-dashboard/plan-card.ts, src/views/sessions/chat-dashboard/chat-dashboard.css, src/views/sessions/chat-dashboard/chat-view-pref.ts, src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/active-session-mount.ts
// Reviewed 2026-12-04 (the phone pages tidy up after a pane rebuild and keep focus and pinned cards in place): what this spec asserts is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// A real chat opened in Dashboard view draws its zones from its own history:
// Joe's latest message in the strip under the title, the Feed (Claude's answers,
// blockers and reports as rows) in the left column, Plan in the right one,
// the transcript hidden but still built underneath, and the composer where it
// always is. In Messages view the same chat is the plain transcript.

const SESSION = sessionInstance();
const CHANNEL = `chat:${SESSION.session_id}`;
const SEND = "mcp__cc_conductor__send_message";

let n = 0;
const tool = (tool_name: string, input: Record<string, unknown>, id = `t${++n}`) => [
  { type: "tool_use", tool_name, input, id, timestamp: 0, parent_tool_use_id: null },
  { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
];
const user = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0 });

const MID_JOB = [
  user("we should support trello as an option here"),
  ...tool("mcp__cc_conductor__report_turn_status", { status: "done" }),
  user("does it link tr- numbers like the shortcut ones? Also the hover card, and the board id should live next to the Shortcut one in project settings, not in a separate modal. And a pasted trello.com/c link from another board, does that get the same hover card, or does it stay a plain link until someone adds that board to the project? I would rather it stayed plain than showed the wrong card."),
  ...tool(SEND, { kind: "answer", verdict: "Yes, once the board confirms", tone: "good", text: "tr-12 becomes a link only after Trello confirms card 12 is on that board.\nA wrong board id stays plain text." }),
  ...tool("mcp__cc_conductor__write_plan", { steps: [
    { text: "Read the Shortcut tracker code", status: "done", detail: "How the Shortcut tracker reads ids and links." },
    { text: "Add Trello with a board id", status: "done" },
    { text: "Link tr- numbers once the board confirms", status: "active", detail: "tr-12 becomes a link only after Trello confirms card 12." },
    { text: "Run frontend and Rust tests", status: "pending" },
  ] }),
  ...tool(SEND, { kind: "blocker", verdict: "Stuck on the API key", text: "The Trello key is not in the key modal yet." }),
];
const FINISHED = [
  ...MID_JOB,
  user("the key is in now"),
  ...tool("mcp__cc_conductor__write_plan", { steps: [
    { text: "Read the Shortcut tracker code", status: "done" },
    { text: "Add Trello with a board id", status: "done" },
    { text: "Link tr- numbers once the board confirms", status: "done" },
    { text: "Run frontend and Rust tests", status: "done" },
  ] }),
  ...tool(SEND, {
    kind: "report", verdict: "Trello is in", tone: "good", text: "Trello works as a ticket tracker next to Shortcut and Linear.",
    done: ["Board id per project", "tr- links after the board confirms"], your_move: ["Try a tr- link in a chat"],
    visuals: [{ type: "table", title: "Trackers", columns: ["Tracker", "Link form"], rows: [["Shortcut", "sc-12"], ["Trello", "tr-12"]] }],
  }),
  ...tool("mcp__cc_conductor__report_turn_status", { status: "done" }),
];

async function openChat(page: Page, history: unknown[], chatView: "dashboard" | "messages", session = SESSION): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mountView(page, {
    view: "sessions",
    chatView,
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [session],
      get_active_sessions: [session],
      load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
    },
  });
  await page.locator(`#sessions-list li[data-session-id="${SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, CHANNEL);
}

const pane = (page: Page) => page.locator("#session-pane");
const dash = (page: Page) => page.locator("#session-pane .cdash");

test.describe("chat dashboard", () => {
  test("a chat mid-job: strip and Feed on the left, Plan on the right, transcript hidden", async ({ page }) => {
    await openChat(page, MID_JOB, "dashboard");
    await expect(dash(page)).toBeVisible();
    await expect(page.locator("#session-pane .session-messages")).toBeHidden();
    // The composer stays where it always is, below the dashboard.
    await expect(page.locator("#session-pane .session-composer")).toBeVisible();

    const strip = dash(page).locator(".cdash-strip");
    await expect(strip.locator(".cdash-strip-msg")).toContainText("does it link tr- numbers");
    await expect(strip.locator("[data-act='strip-earlier']")).toHaveText(/1 earlier/);
    // Clamped at rest, whole once clicked.
    const clamped = await strip.locator(".cdash-strip-text").evaluate((el) => el.scrollHeight > el.clientHeight + 1);
    expect(clamped).toBe(true);

    const left = dash(page).locator(".cdash-left");
    const right = dash(page).locator(".cdash-right");
    await expect(left.locator(".cdash-slot")).toHaveCount(1);
    await expect(left.locator(".cdash-slot").nth(0)).toHaveAttribute("data-zone", "feed");
    await expect(left.locator(".cdash-feed .fd-h .cdash-h-t")).toHaveText("Feed");
    // Newest first: the standing blocker, then the answer, each closed with a kind-coloured edge.
    await expect(left.locator(".fd-row")).toHaveCount(2);
    await expect(left.locator(".fd-row").nth(0)).toHaveAttribute("data-kind", "blocker");
    await expect(left.locator(".fd-row").nth(0)).toHaveAttribute("data-tone", "danger");
    await expect(left.locator(".fd-row").nth(0).locator(".fd-verdict")).toHaveText("Stuck on the API key");
    await expect(left.locator(".fd-row").nth(1)).toHaveAttribute("data-kind", "answer");
    await expect(left.locator(".fd-row").nth(1).locator(".fd-verdict")).toHaveText("Yes, once the board confirms");
    await expect(left.locator(".fd-row.is-open")).toHaveCount(0);
    await expect(right.locator(".cdash-plan .cdash-h-t")).toHaveText("Plan");
    await expect(right.locator(".cdash-plan .cdash-step")).toHaveCount(4);

    // Left column is what Joe must look at, so it sits left of the plan.
    const lb = (await left.boundingBox())!;
    const rb = (await right.boundingBox())!;
    expect(lb.x + lb.width).toBeLessThanOrEqual(rb.x);
    expect(Math.abs(lb.y - rb.y)).toBeLessThan(2);

    // A click opens a row to its whole message.
    await left.locator(".fd-row").nth(1).click();
    await expect(left.locator(".fd-row.is-open .fd-text")).toContainText("A wrong board id stays plain text.");

    await right.locator("button.cdash-step", { hasText: "Link tr- numbers" }).click();
    await expect(right.locator(".cdash-step-d")).toHaveText("tr-12 becomes a link only after Trello confirms card 12.");
    await capture(pane(page), "chat-dashboard-mid-job");

    await strip.locator(".cdash-strip-msg").click();
    await expect(strip.locator(".cdash-strip-msg")).toHaveClass(/open/);
    await strip.locator("[data-act='strip-earlier']").click();
    await expect(strip.locator(".cdash-pop-row")).toHaveCount(2);
    await capture(pane(page), "chat-dashboard-earlier-open");
  });

  test("a finished job: the report is a green Feed row, the answered blocker is gone, and the Plan card keeps the finished steps", async ({ page }) => {
    await openChat(page, FINISHED, "dashboard");
    const right = dash(page).locator(".cdash-right");
    const left = dash(page).locator(".cdash-left");
    const report = left.locator(".fd-row[data-kind='report']");
    await expect(report.locator(".fd-verdict")).toHaveText("Trello is in");
    await expect(report).toHaveAttribute("data-tone", "success");
    // Joe wrote after the blocker, so it no longer waits on him: it sits behind the eye, not in the list.
    await expect(left.locator(".fd-row[data-kind='blocker']")).toHaveCount(0);
    await expect(left.locator(".fd-eye")).toBeVisible();
    await expect(right.locator(".fd-row")).toHaveCount(0);
    await expect(right.locator(".cdash-plan .cdash-h-t")).toHaveText("Plan");
    await expect(right.locator(".cdash-plan .cdash-step--done")).toHaveCount(4);
    await expect(right.locator(".cdash-plan .cdash-result")).toHaveCount(0);
    await capture(pane(page), "chat-dashboard-result");
  });

  test("a running turn: the status line sits at the foot of the Plan card, not above the message box", async ({ page }) => {
    await openChat(page, [user("we should support trello as an option here")], "dashboard", sessionInstance({ busy: true, awaiting: null }));
    const plan = dash(page).locator(".cdash-right .cdash-plan");
    await expect(plan.locator("[data-slot='status'] .session-thinking")).toBeVisible();
    await expect(plan.locator(".thinking-text")).not.toHaveText("");
    await expect(page.locator("#session-pane .composer-shell > .session-thinking")).toHaveCount(0);
    await capture(pane(page), "chat-dashboard-running");
  });

  // Every card's title sits inside its own framed card, never as a label above
  // the cards it holds.
  for (const [name, history, zones] of [
    ["mid-job", MID_JOB, ["feed", "plan", "links"]],
    ["finished", FINISHED, ["feed", "plan", "links"]],
  ] as const) {
    test(`every card's title is inside its card (${name})`, async ({ page }) => {
      await openChat(page, history as unknown[], "dashboard");
      for (const z of zones) await expect(dash(page).locator(`.cdash-slot[data-zone='${z}'] .cdash-zone`)).toBeVisible();
      const problems = await dash(page).evaluate((root) => {
        const out: string[] = [];
        for (const zone of root.querySelectorAll<HTMLElement>(".cdash-zone")) {
          const id = zone.closest<HTMLElement>(".cdash-slot")?.dataset.zone ?? zone.className;
          const title = zone.querySelector<HTMLElement>(".cdash-h .cdash-h-t");
          if (!title) { out.push(`${id}: no title`); continue; }
          // A zone without the .cdash-card frame has no border, so its title floats above the cards it holds.
          const cs = getComputedStyle(zone);
          if (parseFloat(cs.borderTopWidth) < 1 || cs.borderTopColor === "rgba(0, 0, 0, 0)") out.push(`${id}: frame has no visible border`);
          const f = zone.getBoundingClientRect();
          const t = title.getBoundingClientRect();
          if (t.top < f.top || t.left < f.left || t.bottom > f.bottom || t.right > f.right) out.push(`${id}: title outside its frame`);
        }
        return out;
      });
      expect(problems).toEqual([]);
      await capture(pane(page), `chat-dashboard-titles-inside-${name}`);
    });
  }

  test("Messages view is the plain transcript with no dashboard", async ({ page }) => {
    await openChat(page, MID_JOB, "messages");
    await expect(page.locator("#session-pane .session-messages .mc-root").first()).toBeVisible();
    await expect(dash(page)).toHaveCount(0);
    await expect(pane(page)).not.toHaveAttribute("data-chat-view", /.*/);
  });
});
// Reviewed 2026-11-30 against the Feed's context change (a sub row's Joe message, Joe-only fold, list markers): this spec's contract is unchanged.
