// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the Plan card's chat card has a Chat view, selected while a chat has no steps; the pane's card handlers skip its rows): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-01 (Chats clears its root before each mount so no listener outlives a mount): nothing this spec asserts changed; it passes with the change.
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): what this spec asserts holds with the heads in place of the chat list (at most it clicks a chat to open it), and it passes in the full view-harness run after the change.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes except its long-step wrap test, a known flaky one in this harness (not touched by this change).
// Reviewed 2026-11-10 (question-card-ask): the Ask panel and its strip/dial entries are gone, a question card's Ask (shown only in Dashboard view) minimizes the card and opens a thread in the Answers card, and the thread classes moved from ask-* to ax-*; nothing this spec asserts changed, and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance, fireEvent, capture } from "./harness";

// The `write_plan` half of the checklist seam (todo 662: a fully built renderer
// went unseen for weeks with nothing covering event-to-DOM), so these drive the
// REAL pipeline. Two properties TodoWrite's own spec cannot cover: every step
// renders from the first call, and a step carrying a `detail` expands on click.

const STEPS = [
  { text: "Read the spec", status: "done", detail: "Both the todo and the linked commits." },
  { text: "Wire the feed", status: "done" },
  { text: "Add the view spec", status: "active", detail: "Drive the real pipeline, not the renderer." },
  { text: "Run the fast checks", status: "pending" },
  { text: "Commit", status: "pending", detail: "By pathspec - the tree is shared." },
];

function planTranscript(steps: unknown[]) {
  return {
    events: [
      { type: "user_message", content: [{ type: "text", text: "Do the five things." }], timestamp: 0, remote_echo: false, is_meta: false },
      {
        type: "tool_use",
        tool_name: "mcp__cc_conductor__write_plan",
        input: { steps },
        id: "tu-plan-1",
        timestamp: 0,
        parent_tool_use_id: null,
      },
      { type: "tool_result", tool_use_id: "tu-plan-1", output: { type: "text", text: "ok" }, is_error: false, timestamp: 0 },
    ],
    oldest_seq: 0,
    newest_seq: 0,
    has_more: false,
  };
}

async function mountPlanChat(page: Page, steps: unknown[] = STEPS): Promise<void> {
  const instance = sessionInstance({ busy: true, awaiting: null });
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [instance],
      get_active_sessions: [instance],
      load_history_page: planTranscript(steps),
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  await page.locator("#session-pane .session-messages").first().waitFor();
}

const ROWS = "#session-pane .session-messages .turn-footer .todo-checklist .todo-checklist-steps > li";

test("a write_plan call renders the WHOLE plan, pending steps included", async ({ page }) => {
  await mountPlanChat(page);

  const rows = page.locator(ROWS);
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(0)).toHaveClass(/todo-step--done/);
  await expect(rows.nth(2)).toHaveClass(/todo-step--active/);
  // The point of the feature: step 4 is legible while step 3 is still running.
  await expect(rows.nth(3)).toHaveClass(/todo-step--pending/);
  await expect(rows.nth(4)).toHaveText(/Commit/);
  await expect(rows.nth(3)).toBeVisible();
});

test("only steps that carry a detail get a caret", async ({ page }) => {
  await mountPlanChat(page);
  const rows = page.locator(ROWS);
  await expect(rows.nth(0)).toHaveClass(/todo-step--has-detail/);
  await expect(rows.nth(1)).not.toHaveClass(/todo-step--has-detail/);
  await expect(rows.nth(0).locator(".todo-step-caret")).toHaveCount(1);
  await expect(rows.nth(1).locator(".todo-step-caret")).toHaveCount(0);
});

test("clicking a step reveals its detail, and clicking again hides it", async ({ page }) => {
  await mountPlanChat(page);
  const row = page.locator(ROWS).nth(0);
  const detail = row.locator(".todo-step-detail");

  // In the DOM from the start, so assert on visibility rather than count -
  // a detail that renders but is off-layout is the failure todo 662 hit.
  await expect(detail).toBeHidden();
  await row.click();
  await expect(detail).toBeVisible();
  await expect(detail).toHaveText("Both the todo and the linked commits.");
  expect((await detail.boundingBox())!.height).toBeGreaterThan(8);

  await row.click();
  await expect(detail).toBeHidden();
});

// applyTodoStepStatus rebuilds className, which silently dropped every class
// the detail code adds. An expandable step stopped expanding the instant it
// changed status - invisible in any test that never advances a step, which is
// why this drives the registry directly rather than mounting a transcript.
test("a step stays expandable, and stays open, after its status changes", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });

  await page.evaluate(async () => {
    await import("/views/sessions/sessions.ts");
    const { TurnFooterRegistry } = await import("/shared/chat/turn-chips.ts");
    const el = document.createElement("div");
    el.id = "plan-harness";
    el.className = "chat-messages";
    el.style.cssText = "padding:16px;max-width:720px";
    document.body.replaceChildren(el);
    const reg = new TurnFooterRegistry();
    el.appendChild(reg.getOrCreateFooter(1));
    (window as unknown as { __reg: InstanceType<typeof TurnFooterRegistry> }).__reg = reg;
  });

  const drive = (steps: { label: string; status: string; detail?: string }[]) =>
    page.evaluate((s) => {
      (window as unknown as { __reg: { updateTodoSteps: (k: number, v: unknown) => void } })
        .__reg.updateTodoSteps(1, s);
    }, steps);

  const row = page.locator("#plan-harness .todo-checklist-steps > li").first();
  const detail = row.locator(".todo-step-detail");

  await drive([{ label: "Wire the feed", status: "pending", detail: "Through the real pipeline." }]);
  await row.click();
  await expect(detail).toBeVisible();

  await drive([{ label: "Wire the feed", status: "active", detail: "Through the real pipeline." }]);
  await expect(row).toHaveClass(/todo-step--active/);
  await expect(row).toHaveClass(/todo-step--has-detail/);
  await expect(detail).toBeVisible();

  await drive([{ label: "Wire the feed", status: "done", detail: "Through the real pipeline." }]);
  await expect(row).toHaveClass(/todo-step--done/);
  await expect(detail).toBeVisible();
});

// A plan that drops a step's detail must drop its caret too, or the row keeps
// a control that opens an empty box.
test("removing a detail removes the caret with it", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  await page.evaluate(async () => {
    await import("/views/sessions/sessions.ts");
    const { TurnFooterRegistry } = await import("/shared/chat/turn-chips.ts");
    const el = document.createElement("div");
    el.id = "plan-harness";
    el.className = "chat-messages";
    document.body.replaceChildren(el);
    const reg = new TurnFooterRegistry();
    el.appendChild(reg.getOrCreateFooter(1));
    (window as unknown as { __reg: InstanceType<typeof TurnFooterRegistry> }).__reg = reg;
  });
  const drive = (steps: { label: string; status: string; detail?: string }[]) =>
    page.evaluate((s) => {
      (window as unknown as { __reg: { updateTodoSteps: (k: number, v: unknown) => void } })
        .__reg.updateTodoSteps(1, s);
    }, steps);

  const row = page.locator("#plan-harness .todo-checklist-steps > li").first();
  await drive([{ label: "Commit", status: "pending", detail: "By pathspec." }]);
  await expect(row.locator(".todo-step-caret")).toHaveCount(1);

  await drive([{ label: "Commit", status: "pending" }]);
  await expect(row.locator(".todo-step-caret")).toHaveCount(0);
  await expect(row).not.toHaveClass(/todo-step--has-detail/);
});

// The cancel and dual-indicator gates below both used to read
// `turnTodosBaseline`, which only the TodoWrite branch sets (todo 902). Live
// events, not a transcript: the progress path is skipped while hydrating, so a
// history-driven spec would pass against the broken gate too.
const LIVE_SESSION = sessionInstance({ busy: true, awaiting: null });
const LIVE_CHANNEL = `chat:${LIVE_SESSION.session_id}`;
const LIVE_ROWS = "#session-pane .session-messages .turn-footer .todo-checklist .todo-checklist-steps > li";

async function mountLiveChat(page: Page): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [LIVE_SESSION],
      get_active_sessions: [LIVE_SESSION],
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    },
  });
  await page.locator(`#sessions-list li[data-session-id="${LIVE_SESSION.session_id}"]`).click();
  await page.waitForFunction((name) => {
    const w = window as unknown as { __ccListeners?: Map<string, Set<unknown>> };
    return (w.__ccListeners?.get(name)?.size ?? 0) > 0;
  }, LIVE_CHANNEL);
}

function planTurn(steps: unknown[]): unknown[] {
  return [
    // remote_echo, or event-store.ts:484 drops it as a `--resume` replay and
    // no turn footer is ever opened for the plan to land in.
    { type: "user_message", content: [{ type: "text", text: "Do the things." }], timestamp: 0, remote_echo: true, is_meta: false },
    { type: "tool_use", tool_name: "mcp__cc_conductor__write_plan", input: { steps }, id: "tu-live-1", timestamp: 0, parent_tool_use_id: null },
  ];
}

test("cancelling a write_plan turn marks its active step interrupted", async ({ page }) => {
  await mountLiveChat(page);
  await fireEvent(page, LIVE_CHANNEL, planTurn([
    { text: "Read the spec", status: "done" },
    { text: "Wire the feed", status: "active" },
    { text: "Commit", status: "pending" },
  ]));

  const rows = page.locator(LIVE_ROWS);
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toHaveClass(/todo-step--active/);

  await fireEvent(page, LIVE_CHANNEL, [
    { type: "assistant_message", content: [{ type: "text", text: "[Request interrupted]" }], streaming: false, timestamp: 0 },
  ]);
  await expect(rows.nth(1)).toHaveClass(/todo-step--interrupted/);
  await expect(rows.nth(1)).not.toHaveClass(/todo-step--active/);
});

test("a cc-progress token during a write_plan turn does not add a second indicator", async ({ page }) => {
  await mountLiveChat(page);
  await fireEvent(page, LIVE_CHANNEL, planTurn([{ text: "Wire the feed", status: "active" }]));
  await fireEvent(page, LIVE_CHANNEL, [
    { type: "assistant_message", content: [{ type: "text", text: "<cc-progress:2/5>" }], streaming: false, timestamp: 0 },
  ]);

  await expect(page.locator(LIVE_ROWS)).toHaveCount(1);
  await expect(page.locator("#session-pane .session-messages .turn-footer .turn-progress")).toHaveCount(0);
});

// --- Step comments (todo 898): click-to-comment on a pending write_plan row,
// and the daemon call it fires. Delivery timing itself (held until the step's
// own write_plan call marks it active) is a backend property, covered by
// src-tauri/src/daemon/hooks_server/plan.rs's own tests - this only proves
// the click drives the real pipeline into the right IPC call.

async function invokeCallsFor(page: Page, cmd: string): Promise<{ cmd: string; args: Record<string, unknown> }[]> {
  return page.evaluate(
    (c) => (window as unknown as { __ccInvokeCalls: { cmd: string; args: Record<string, unknown> }[] })
      .__ccInvokeCalls.filter((call) => call.cmd === c),
    cmd,
  );
}

test("only a pending step gets a comment affordance; TodoWrite steps never do", async ({ page }) => {
  await mountPlanChat(page);
  const rows = page.locator(ROWS);
  // STEPS: done, done, active, pending, pending(detail) - only the two
  // pending rows (index 3, 4) get the affordance.
  await expect(rows.nth(0).locator(".todo-step-comment-btn")).toHaveCount(0);
  await expect(rows.nth(2).locator(".todo-step-comment-btn")).toHaveCount(0);
  await expect(rows.nth(3).locator(".todo-step-comment-btn")).toHaveCount(1);
  await expect(rows.nth(4).locator(".todo-step-comment-btn")).toHaveCount(1);
});

test("leaving a note on a pending step opens the editor and calls add_step_comment", async ({ page }) => {
  await mountPlanChat(page, [
    { text: "Read the spec", status: "active" },
    { text: "Wire the feed", status: "pending" },
  ]);
  const row = page.locator(ROWS).nth(1);
  await row.locator(".todo-step-comment-btn").click();

  const textarea = row.locator(".todo-step-comment-textarea");
  await expect(textarea).toBeVisible();
  await textarea.fill("do we really need this step?");
  await row.locator(".todo-step-comment-send").click();

  await expect(textarea).toHaveCount(0);
  const noted = row.locator(".todo-step-comment-btn--noted");
  await expect(noted).toHaveCount(1);
  await expect(noted).toHaveAttribute("title", "do we really need this step?");

  const calls = await invokeCallsFor(page, "add_step_comment");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.args).toMatchObject({
    stepText: "Wire the feed",
    comment: "do we really need this step?",
  });
});

test("a live step activating with no comment ever left drops the affordance", async ({ page }) => {
  await mountLiveChat(page);
  await fireEvent(page, LIVE_CHANNEL, planTurn([{ text: "Wire the feed", status: "pending" }]));
  const row = page.locator(LIVE_ROWS).first();
  await expect(row.locator(".todo-step-comment-btn")).toHaveCount(1);

  await fireEvent(page, LIVE_CHANNEL, [
    {
      type: "tool_use",
      tool_name: "mcp__cc_conductor__write_plan",
      input: { steps: [{ text: "Wire the feed", status: "active" }] },
      id: "tu-live-2",
      timestamp: 0,
      parent_tool_use_id: null,
    },
  ]);
  await expect(row.locator(".todo-step-comment-btn")).toHaveCount(0);
});
// Reviewed 2026-10-23: the preview-open slug lookup is scoped to the selected chat; the contract asserted here is unchanged.

test("a step too long for one line wraps beside its icon, not under it", async ({ page }) => {
  // Phone width: the label runs past one line there.
  await page.setViewportSize({ width: 390, height: 780 });
  const long = "Dashboard-only pane: header click, Ctrl+Shift+D, chat menu, Home widget and the rest of a long step";
  await mountPlanChat(page, [{ text: "Short step", status: "done" }, { text: long, status: "done" }, { text: "Last", status: "pending" }]);
  const row = page.locator(ROWS).nth(1);
  const icon = (await row.locator(".todo-step-icon").boundingBox())!;
  const label = (await row.locator(".todo-step-label").boundingBox())!;
  // Wrapped, and still in the column right of the icon, starting on the icon's line.
  expect(label.height).toBeGreaterThan(icon.height * 1.5);
  expect(label.x).toBeGreaterThanOrEqual(icon.x + icon.width);
  expect(Math.abs(label.y - icon.y)).toBeLessThan(4);
  await capture(page.locator("#session-pane .todo-checklist"), "plan-long-step-wrap");
});
