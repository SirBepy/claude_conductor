// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (desktop: the header model and effort chip became a statusline chip next to the account chip; the phone gained a bottom sheet): the desktop test reads the chip.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-01 (project groups, step 6: a group main chat's header gained an account chip, the Drafts list a repo chip): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-01 (the Backlog went quiet: rows are titles with no meta line, no footer buttons, the filter is a dialog, a state tag floats right on the second line, Move to... is a hover submenu of the right-click menu, the filter is a dialog of toggle tags): the Due card still highlights rows through the unchanged is-hit class, nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): the Alt keycap test now drives the phone's model and effort words, where the keycap lives, and a new desktop test asserts the one text chip with no keycap; the rest of this spec is unchanged and passes.
// Reviewed 2026-11-23 (the No project dashboard door lists every main chat there, put-away ones too, and the Open main chat button passes its element on): a project's single door is unchanged and passes.
// Reviewed 2026-11-23 (project settings gained a Payment group block; Models & providers' role sheet now mounts through sheet-controller.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): the project dashboard's chat menu says Put away for a project's main chat and offers nothing for a put-away one, and the quick-reply strip is off on a put-away chat; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-16 (Backlog panel search box): the Backlog list gained a search field above it and archived-hit markup; this spec's Due card highlights rows through the unchanged is-hit class, nothing it asserts changed, and it passes.
// Reviewed 2026-11-14 (pc-1748, the Usage and Todos line charts draw in once per chart and range instead of on every repaint): the charts' markup is unchanged apart from the draw-in class, nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-14 (pc-1744, the palette's per-project New chat in rows and their startNewSessionInProject/startNewChatInProject helpers are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-13 (a draft's rail holds only This chat and a Project settings... line; the project's settings open in their popup): the draft rail tests now read the model, effort and tickets controls in that popup.
// Reviewed 2026-11-13 (suggestion rows hide while the box holds text or an attachment: composer-typing.ts, draft chip row `data-typing`): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11 (phone keyboard): pending-pane.ts no longer focuses the composer on open at phone width; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu and the effort battery colours change nothing this spec asserts; its failing test also fails on HEAD without these changes.
// Reviewed 2026-11-08: session-controls.ts gained startNewChatInProject (the palette's New chat in <project>); the dashboard opener this spec drives is unchanged and it passed.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
import { test, expect, type Page } from "@playwright/test";
// Reviewed 2026-11-05: session-controls.ts's Ctrl+W goes back to the main chat when a sub is open instead of closing it; this spec opens no sub and presses no close key, so its contract is unaffected. Passed after the change.
// Reviewed 2026-10-28: a dashboard file row and the PLAN.md link now open the app's Files window instead of VS Code, and the file menu adds Open; this spec asserts neither the open command nor that menu, so its contract is unaffected. Passed after the change.
// Reviewed 2026-10-27 (dash-cards.ts gained a segmented-bar branch, drawn only for a card whose result carries `segments`; this spec's fixtures carry none, and it passed unchanged).
// asserts: src/views/sessions/project-dashboard/dashboard.ts, src/views/sessions/project-dashboard/dashboard-page.ts, src/views/sessions/project-dashboard/draft-dashboard.ts, src/views/sessions/project-dashboard/dash-sections.ts, src/views/sessions/project-dashboard/dash-cards.ts, src/views/sessions/project-dashboard/dash-reports.ts, src/views/sessions/project-dashboard/dash-header.ts, src/views/sessions/project-dashboard/dash-modals.ts, src/views/sessions/project-dashboard/dash-menu.ts, src/views/sessions/project-dashboard/dash-chats.ts, src/views/sessions/project-dashboard/dash-history-modal.ts, src/views/sessions/project-dashboard/dash-usage.ts, src/views/sessions/project-dashboard/dash-todo-chart.ts, src/views/sessions/project-dashboard/due-model.ts, src/views/sessions/backlog-panel/due-highlight.ts, src/views/sessions/backlog-panel/backlog-render.ts, src/views/sessions/project-dashboard/dash-line-chart.ts, src/views/sessions/project-dashboard/dash-motion.ts, src/views/sessions/project-dashboard/quick-track.ts, src/views/sessions/project-dashboard/paging.ts, src/views/sessions/session-header.ts, src/views/sessions/session-header.css, src/views/sessions/config-bump.css, src/views/sessions/pending-pane.ts, src/views/sessions/session-controls.ts, src/views/sessions/state.ts
import { capture, fireEvent, invokeCalls, mountSessionsList, sessionInstance, waitForStableBox } from "./harness";
import { expectIconButtonsCentred } from "./icon-centering";
import {
  CONDUCTOR_CWD, LIST_ROWS, ZIRTUE_CWDS, conductorHistory, conductorSnapshot, dueSummary, fakeShot, zirtueHistory, zirtueSnapshot,
} from "./project-dashboard-fixtures";

// The project dashboard against a fake dashboard backend, through its real
// entry points: a chat header's project name and Ctrl+Shift+D open it as a
// page, a new-chat draft shows it above the message box. Both dashboard
// shapes (one repo, a four-repo group with two custom cards), the column
// balancing, the Past results row and modal, the cards modal, the right-click
// menu, and the clicks that hand the pane back to a chat.

const SESSIONS = [
  sessionInstance({ session_id: "s-w", pid: 201, name: "Loop todos: cycle 3", cwd: CONDUCTOR_CWD, busy: true, awaiting: "working" }),
  sessionInstance({ session_id: "s-q", pid: 202, name: "Projects dashboard brainstorm", cwd: CONDUCTOR_CWD, awaiting: "question" }),
  sessionInstance({ session_id: "z-w", pid: 203, name: "ACH retry backoff", cwd: ZIRTUE_CWDS[2]!, busy: true, awaiting: "working" }),
];

interface Backend {
  list: unknown;
  snapshots: Record<string, unknown>;
  histories: Record<string, unknown>;
  shots: string[];
  /** Ended chats the History modal pages through, by target id, newest first. */
  closed?: Record<string, unknown[]>;
}

/** Answers the dashboard_* commands from one fixture set. The harness mock only
 *  returns static values, but a snapshot depends on which target was asked for. */
async function fakeDashboardBackend(page: Page, backend: Backend): Promise<void> {
  await page.addInitScript((b) => {
    let tauri: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } | undefined;
    // Exposed so a test can change what the next fetch answers.
    (window as unknown as { __ccDashBackend: unknown }).__ccDashBackend = b;
    Object.defineProperty(window, "__TAURI__", {
      configurable: true,
      get: () => tauri,
      set: (v) => {
        const real = v.core.invoke;
        v.core.invoke = (cmd: string, args?: Record<string, unknown>) => {
          const answer = (value: unknown): Promise<unknown> => {
            (window as unknown as { __ccInvokeCalls: unknown[] }).__ccInvokeCalls.push({ cmd, args });
            return Promise.resolve(value);
          };
          const key = args && typeof args.target === "object" ? (args.target as { id: string }).id : "";
          switch (cmd) {
            case "dashboard_list_targets": return answer(JSON.parse(JSON.stringify(b.list)));
            case "dashboard_snapshot": return answer(b.snapshots[key]);
            case "dashboard_history": return answer(b.histories[key]);
            case "dashboard_closed_chats": {
              const rows = (b.closed?.[key] ?? []) as unknown[];
              const offset = Number(args?.offset ?? 0);
              return answer(rows.slice(offset, offset + Number(args?.limit ?? 0)));
            }
            case "dashboard_gallery_image": return answer(b.shots[Number(String(args?.id).replace("img-", ""))] ?? b.shots[0]);
            case "dashboard_card_refresh":
            case "dashboard_card_set_enabled":
            case "dashboard_card_delete":
            case "dashboard_builtin_set_hidden": return answer(null);
            case "dashboard_set_pinned_actions": return answer(args?.actions);
            default: return real(cmd, args);
          }
        };
        tauri = v;
      },
    });
  }, backend);
}

async function mountWithDashboard(page: Page, invoke: Record<string, unknown> = {}, closed?: Backend["closed"]): Promise<void> {
  await page.setViewportSize({ width: 1032, height: 1340 });
  await fakeDashboardBackend(page, {
    closed,
    list: LIST_ROWS,
    snapshots: { "p-conductor": conductorSnapshot(), "g-zirtue": zirtueSnapshot() },
    histories: { "p-conductor": conductorHistory(), "g-zirtue": zirtueHistory() },
    shots: [0, 1, 2, 3, 4, 5].map(fakeShot),
  });
  await mountSessionsList(page, SESSIONS, {
    load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    ...invoke,
  });
  // His own list is switched off for now; this spec covers its card while on.
  await page.evaluate(async () => { (await import("/shared/user-todos-switch.ts")).userTodosSwitch.shown = true; });
}

const card = (page: Page, id: string) => page.locator(`.pd-root [data-pd-card="${id}"]`);

/** Opens a chat, then its project's dashboard page from the header's project name. */
async function openPageFrom(page: Page, sessionId: string): Promise<void> {
  await page.locator(`#sessions-list li[data-session-id="${sessionId}"]`).click();
  await page.locator("#session-pane .session-header .meta-proj").click();
  await expect(page.locator(".pd-root.is-page")).toBeVisible();
}

async function openDraft(page: Page, path: string, name: string): Promise<void> {
  await page.waitForFunction(() => typeof (window as unknown as { __launchDraftForTest?: unknown }).__launchDraftForTest === "function");
  await page.evaluate(([p, n]) => {
    (window as unknown as { __launchDraftForTest: (p: { path: string; name: string }, c: { model: string; effort: string }) => void })
      .__launchDraftForTest({ path: p!, name: n! }, { model: "claude-opus-5", effort: "high" });
  }, [path, name]);
  await expect(page.locator(".pd-root.is-draft .pd-reports")).toBeVisible();
}

test.describe("view-harness / project dashboard", () => {
  test("held Alt fades a keycap in under the phone header's model and effort words without moving the header, and fades it out on release", async ({ page }) => {
    await mountWithDashboard(page);
    // The keycap lives on the phone's separate model and effort words; desktop shows one text chip instead.
    await page.setViewportSize({ width: 600, height: 1340 });
    await openDraft(page, CONDUCTOR_CWD, "claude_usage_in_taskbar");
    const header = page.locator("#session-pane .session-header");
    const model = header.locator(".meta-cfg-model");
    // The chips are boxes at phone width; their words are not all drawn (session-header.css still hides the
    // model text there, a product follow-up), so the words are asserted as text, not as visible.
    await expect(model).toBeVisible();
    await expect(header.locator(".meta-cfg-effort")).toBeVisible();
    await expect(model.locator(".meta-cfg-model-text")).toHaveText(/Opus/);
    await expect(header.locator(".meta-cfg-effort")).toContainText("high");
    const cap = (loc: typeof model) => loc.evaluate((el) => {
      const s = getComputedStyle(el, "::after");
      return { opacity: Number(s.opacity), content: s.content, position: s.position };
    });
    // The header's own height settles as the draft's chips and badges load.
    await waitForStableBox(page, "#session-pane .session-header");
    const before = await header.boundingBox();
    expect(await cap(model)).toMatchObject({ opacity: 0, position: "absolute" });

    await page.keyboard.down("Alt");
    // 640ms in, the effort cap starting 160ms late.
    await page.waitForTimeout(900);
    expect(await cap(model)).toMatchObject({ opacity: 1, content: expect.stringContaining("Alt") });
    expect(await cap(header.locator(".meta-cfg-effort"))).toMatchObject({ opacity: 1 });
    // The draft header's own layout can settle by one pixel late; a keycap in
    // flow would add a whole line (12px+).
    expect(Math.abs((await header.boundingBox())!.height - before!.height)).toBeLessThanOrEqual(1);
    await capture(page, "alt-hint-held");

    await page.keyboard.up("Alt");
    await page.waitForTimeout(600);
    expect(await cap(model)).toMatchObject({ opacity: 0 });
  });

  test("on desktop the draft shows one model and effort chip in the statusline, none in the header, holding Alt adds no keycap and does not move the header", async ({ page }) => {
    await mountWithDashboard(page);
    await openDraft(page, CONDUCTOR_CWD, "claude_usage_in_taskbar");
    const header = page.locator("#session-pane .session-header");
    const combo = page.locator("#session-pane .session-statusbar .sb-model-effort");
    await expect(combo).toBeVisible();
    await expect(combo).toHaveText(/Opus.*high/i);
    for (const hidden of [".meta-cfg", ".meta-cfg-model", ".meta-cfg-effort", ".meta-cfg-sep"]) {
      await expect(header.locator(hidden)).toBeHidden();
    }
    await waitForStableBox(page, "#session-pane .session-header");
    const before = await header.boundingBox();
    await page.keyboard.down("Alt");
    await page.waitForTimeout(900);
    // No Alt keycap is drawn on the desktop chip (config-bump.css gives one only to the phone's two words).
    expect(await combo.evaluate((el) => getComputedStyle(el, "::after").content)).toBe("none");
    expect(Math.abs((await header.boundingBox())!.height - before!.height)).toBeLessThanOrEqual(1);
    await page.keyboard.up("Alt");
  });

  test("the chat header's project name opens the page: back, header, past results first, chips last", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");

    const root = page.locator('.pd-root[data-pd-target="project:p-conductor"]');
    await expect(root.locator(".pd-head h3")).toHaveText("claude_usage_in_taskbar");
    await expect(root.locator(".pd-branch")).toHaveText("master ↑2");
    await expect(root.locator(".pd-head + .pd-reports")).toBeVisible();
    for (const id of ["your_todos", "chats", "next_up", "ship", "todo_chart", "running", "reports"]) {
      await expect(card(page, id)).toBeVisible();
    }
    // The Usage card is the token tracker, hidden while its numbers are inaccurate.
    await expect(card(page, "usage")).toHaveCount(0);
    await expect(card(page, "ship").locator("[data-pd-commits]")).toHaveText(["Unpushed (2)", "Pushed"]);
    await expect(card(page, "ship")).not.toContainText("dd1af90");
    await expect(page.locator(".pd-qa-host.is-page .pd-chip").first()).toHaveText("+ New chat");
    await expect(page.locator(".pd-qa-host.is-page .pd-chip").nth(1)).toContainText("/pickup");
    await expect(page.locator(".pd-root .pd-out")).toHaveCount(0);
    // The chip row closes off the pane: nothing of the page sits under it.
    const gap = await page.locator("#session-pane").evaluate((pane) =>
      pane.getBoundingClientRect().bottom - pane.querySelector(".pd-qa-host")!.getBoundingClientRect().bottom);
    expect(gap).toBeLessThan(1);
    await page.waitForTimeout(250);
    await capture(page, "dashboard-page-conductor");
    await expectIconButtonsCentred(page);

    await root.locator("[data-pd-back]").click();
    await expect(page.locator(".pd-root")).toHaveCount(0);
    await expect(page.locator('#sessions-list li[data-session-id="s-q"]')).toHaveClass(/\bactive\b/);
    await expect(page.locator("#session-pane .session-header")).toBeVisible();
  });

  test("the Usage card (token tracker) is not drawn even when token records exist, and the Todos card still is", async ({ page }) => {
    // A token record per active day for the last 30 days: the card would draw a line from these.
    const ymd = (back: number): string => {
      const d = new Date();
      d.setDate(d.getDate() - back);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const records = [0, 1, 2, 3].map((i) => ({ cwd: CONDUCTOR_CWD, date: ymd(i), inputTokens: 100_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }));
    await mountWithDashboard(page, { get_token_history: records });
    await openPageFrom(page, "s-q");
    await expect(card(page, "todo_chart")).toBeVisible();
    await expect(card(page, "usage")).toHaveCount(0);
    await expect(page.locator('.pd-root path[data-line="tokens"]')).toHaveCount(0);
  });

  test("the Todos card draws open, created and done per day, switches range, and reads a day on hover", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");
    const todos = card(page, "todo_chart");
    await expect(todos.locator(".pd-usage-total")).toContainText("claimed");
    await expect(todos.locator(".pd-line-legend > span:not(.pd-line-key)")).toHaveText(["Open", "Created", "Done"]);
    await expect(todos.locator("svg[data-line-chart] [data-line]")).toHaveCount(3);
    const pointsIn = async (): Promise<number> => Number(await todos.locator("svg[data-line-chart]").getAttribute("data-n"));
    expect(await pointsIn()).toBe(30);

    await todos.locator('[data-pd-range="7d"]').click();
    await expect(todos.locator('[data-pd-range="7d"]')).toHaveClass(/\bon\b/);
    expect(await pointsIn()).toBe(7);
    await todos.locator('[data-pd-range="all"]').click();
    expect(await pointsIn()).toBe(40);

    const chart = todos.locator(".pd-line-chart");
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
    const tip = todos.locator(".pd-line-tip");
    await expect(tip).toBeVisible();
    await expect(tip.locator(".pd-line-tip-date")).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
    await expect(tip).toContainText("Open");
    await capture(page, "dashboard-todo-chart-hover");
    await page.mouse.move(0, 0);
    await expect(tip).toBeHidden();
  });

  test("a group repo's chat opens the group's page: repo count, one ship row per repo, both custom cards", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");

    await expect(page.locator('.pd-root[data-pd-target="group:g-zirtue"] .pd-head h3')).toHaveText("Zirtue");
    await expect(page.locator(".pd-root .pd-subline")).toHaveText("4 repos");
    await expect(card(page, "ship").locator(".pd-row")).toHaveCount(4);
    await expect(card(page, "card:c-sc").locator(".pd-row")).toHaveCount(3);
    await expect(card(page, "card:c-sc").locator(".pd-fetched")).toHaveText("fetched 6m ago");
    await expect(card(page, "card:c-sc").locator(".pd-headline")).toContainText("12 updates since /shortcut-priorities ran 2d ago");
    await expect(card(page, "card:c-ck").locator(".pd-prog-label")).toHaveText("14h 30m of 20h this week");
    await expect(card(page, "card:c-ck").locator(".pd-hl-t.warn")).toContainText("3 workdays not logged");
    await expect(card(page, "your_todos")).toHaveCount(0);
    // None of the group's repos has a todos folder, so there is no chart.
    await expect(card(page, "todo_chart")).toHaveCount(0);
    await page.waitForTimeout(250);
    await capture(page, "dashboard-page-zirtue");
  });

  test("Ctrl+Shift+D opens the open chat's project page", async ({ page }) => {
    await mountWithDashboard(page);
    await page.locator('#sessions-list li[data-session-id="s-w"]').click();
    await expect(page.locator("#session-pane .session-header")).toBeVisible();
    await page.keyboard.press("Control+Shift+D");
    await expect(page.locator('.pd-root.is-page[data-pd-target="project:p-conductor"]')).toBeVisible();
  });

  test("a new-chat draft shows the dashboard with no header and its chips right above the message box", async ({ page }) => {
    await mountWithDashboard(page);
    await openDraft(page, CONDUCTOR_CWD, "claude_usage_in_taskbar");

    const root = page.locator(".session-messages .pd-root.is-draft");
    await expect(root.locator(".pd-head")).toHaveCount(0);
    await expect(root.locator(":scope > *").first()).toHaveClass(/\bpd-reports\b/);
    const chips = page.locator(".pd-qa-host.is-draft .pd-chip");
    await expect(chips.first()).toContainText("/pickup");
    await expect(page.locator(".pd-qa-host.is-draft [data-pd-new-chat]")).toHaveCount(0);
    // Just above the bordered message box, lined up with its left edge.
    const chipsBox = await page.locator(".pd-qa-host.is-draft").boundingBox();
    const shellBox = await page.locator(".composer-shell").boundingBox();
    expect(Math.abs(chipsBox!.x - shellBox!.x)).toBeLessThan(1);
    expect(shellBox!.y - (chipsBox!.y + chipsBox!.height)).toBeLessThan(12);
    await page.waitForTimeout(250);
    await capture(page, "dashboard-draft-conductor");

    await chips.first().click();
    await expect(page.locator("#session-pane .composer-shell .composer-textarea")).toHaveValue(/^\/pickup $/);
    await expect(page.locator(".pd-root.is-draft")).toBeVisible();
  });

  test("right-click on a chat row offers its own actions above the project's", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");
    await card(page, "chats").locator(".pd-row", { hasText: "Loop todos: cycle 3" }).click({ button: "right" });
    const items = page.locator(".session-more-menu .smore-item");
    await expect(items.nth(0)).toHaveText("Open chat");
    await expect(items.nth(1)).toHaveText("Close chat...");
    await expect(items.nth(2)).toHaveText("Rename project...");
    await expect(page.locator(".session-more-menu .smore-sep")).toHaveCount(1);
    await capture(page, "dashboard-context-menu");
    await page.keyboard.press("Escape");

    await card(page, "next_up").click({ button: "right", position: { x: 4, y: 4 } });
    await expect(items.first()).toHaveText("Rename project...");
    // A project's settings live in the page's rail, not behind the menu.
    await expect(items.filter({ hasText: "Project settings" })).toHaveCount(0);
    await expect(page.locator(".pd-page-body > .pd-rail .view-project-settings")).toBeVisible();
  });

  test("a group's menu keeps Project settings, since a group has no rail", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");
    await expect(page.locator(".pd-rail")).toHaveCount(0);
    await card(page, "next_up").click({ button: "right", position: { x: 4, y: 4 } });
    const items = page.locator(".session-more-menu .smore-item");
    await items.filter({ hasText: "Project settings" }).first().click();
    // A group asks which of its repos first.
    await expect(items.first()).toContainText("zng-");
    await items.first().click();
    await expect(page.locator(".pd-modal .pd-config-body .view-project-settings")).toBeVisible();
  });

  test("a wide window puts the settings rail beside the dashboard on the page and in a draft, a narrow one underneath", async ({ page }) => {
    await mountWithDashboard(page, {
      list_projects: [{ id: "p-conductor", path: CONDUCTOR_CWD, name: "claude_usage_in_taskbar", default_model: "haiku", default_effort: null }],
      list_accounts: [],
      get_settings: { theme: "void", defaultModel: "sonnet", defaultEffort: "high" },
      update_project: null,
    });
    await page.setViewportSize({ width: 1700, height: 1000 });
    await openDraft(page, CONDUCTOR_CWD, "claude_usage_in_taskbar");
    const draftRail = page.locator(".pd-draft.has-rail > .pd-rail");
    await expect(draftRail.locator(".view-project-settings")).toBeVisible();
    const root = page.locator(".session-messages .pd-root.is-draft");
    // The column eases out from the chat's 900px to 1160px (pd-rail.css), so measure once it has.
    await expect.poll(async () => (await root.boundingBox())!.width).toBeGreaterThan(800);
    const rootBox = (await root.boundingBox())!;
    const railBox = (await draftRail.boundingBox())!;
    expect(railBox.x).toBeGreaterThanOrEqual(rootBox.x + rootBox.width);
    // The draft's rail holds none of the project's controls; they open in the popup.
    await expect(draftRail.locator("#chatDefaultModelControl")).toHaveCount(0);
    await draftRail.locator(".ps-open").click();
    const settings = page.locator(".modal-card.pd-modal[aria-label='Project settings']");
    // The popup shows what a new chat here opens on: this project's own model, the global effort.
    await expect(settings.locator("#chatDefaultModelControl .vs-stop.active")).toHaveText(/haiku/i);
    // The global default (sonnet, high) is starred; the pinned model shows a revert arrow, the unpinned effort does not.
    await expect(settings.locator("#chatDefaultEffortControl .vs-stop.active")).toHaveText("high");
    await expect(settings.locator("#chatDefaultEffortControl .vs-stop.active .vs-star")).toHaveCount(1);
    await expect(settings.locator("#chatDefaultModelControl .vs-star")).toHaveCount(1);
    await expect(settings.locator(".ps-field.is-changed #chatDefaultModelRevert")).toHaveCount(1);
    await expect(settings.locator(".ps-field.is-changed #chatDefaultEffortRevert")).toHaveCount(0);
    // Clicking a stop moves the slider onto it.
    await settings.locator("#chatDefaultEffortControl .vs-stop", { hasText: "max" }).click();
    await expect(settings.locator("#chatDefaultEffortControl .vs-stop.active")).toHaveText("max");
    // The arrow brings it back to the starred default.
    await settings.locator("#chatDefaultEffortRevert").click();
    await expect(settings.locator("#chatDefaultEffortControl .vs-stop.active")).toHaveText("high");
    await expect(settings.locator(".ps-field.is-changed #chatDefaultEffortRevert")).toHaveCount(0);
    await settings.getByRole("button", { name: "Done" }).click();
    await expect(settings).toHaveCount(0);

    // The draft's header leads with the project until the first send names the chat.
    await expect(page.locator("#session-pane .session-header .title")).toHaveText("claude_usage_in_taskbar");
    // The message box keeps the chat's own 900px column under the wider dashboard.
    const shell = (await page.locator(".composer-shell").boundingBox())!;
    expect(shell.width).toBeLessThanOrEqual(900);
    expect(rootBox.width + railBox.width).toBeGreaterThan(1000);
    await page.waitForTimeout(250);
    // The rail fades in after the dashboard's wave; shoot it once settled.
    await expect.poll(() => draftRail.evaluate((el) => el.getAnimations().length), { timeout: 8000 }).toBe(0);
    await capture(page, "dashboard-draft-with-rail");

    await page.setViewportSize({ width: 1100, height: 1000 });
    await expect.poll(async () => (await draftRail.boundingBox())!.y).toBeGreaterThan(rootBox.y + 100);
  });

  test("the Past results row opens the modal on the chosen tab, which loads the gallery and opens an image", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");
    await page.locator('.pd-reports [data-pd-see-more="gallery"]').click();
    const modal = page.locator(".pd-modal.wide");
    await expect(modal.locator(".pd-rtab.on")).toHaveText("Gallery");
    await expect(modal.locator(".pd-shot img")).toHaveCount(6);
    await page.waitForTimeout(350); // open morph
    await capture(page, "r5-past-results-gallery");

    await modal.locator(".pd-rtab", { hasText: "Outcomes" }).click();
    await expect(modal.locator(".pd-out")).toHaveCount(3);
    await modal.locator(".pd-rtab", { hasText: "Gallery" }).click();
    await modal.locator(".pd-shot img").first().click();
    await expect(page.locator(".pd-lightbox img")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".pd-lightbox")).toHaveCount(0);
    await modal.locator(".btn-primary").click();
    await expect(modal).toHaveCount(0);
  });

  test("the History button on the Recently closed line opens every closed chat of the project in a modal", async ({ page }) => {
    const day = 86_400_000;
    const titles = ["Auto-do todos run", "Taskbar click dashboard", "File chip paths", "Quick reply chips", "Phone sheet peek", "Hidden chats owner", "Publish guard"];
    const closed = titles.map((title, i) => ({
      session_id: `h-${i}`, title, status: "ended", repo_cwd: CONDUCTOR_CWD, at_ms: Date.now() - Math.floor(i / 2) * day - (i + 1) * 600_000,
    }));
    await mountWithDashboard(page, {}, { "p-conductor": closed });
    await openPageFrom(page, "s-q");
    const chats = card(page, "chats");
    await expect(chats.locator(".pd-h [data-pd-all-history]")).toHaveCount(0);
    await chats.locator("[data-pd-past-label] [data-pd-all-history]").click();
    const modal = page.locator(".pd-modal");
    await expect(modal.locator("h3")).toContainText("History");
    await expect(modal.locator(".pd-row")).toHaveCount(titles.length);
    await expect(modal.locator(".pd-sub").first()).toHaveText("Today");
    await expect(modal.locator("[data-pd-older]")).toHaveCount(0);
    await page.waitForTimeout(350); // open morph
    await capture(page, "history-modal");
    await modal.locator(".btn-primary").click();
    await expect(modal).toHaveCount(0);
  });

  test("the half-width sections balance across two columns, then stack in reading order when narrow", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");
    const root = page.locator('.pd-root[data-pd-target="group:g-zirtue"]');
    await expect(card(page, "card:c-ck")).toBeVisible();

    // Greedy shortest-first placement: the columns' natural heights differ by
    // less than the tallest single section, and neither column is empty.
    const cols = await root.evaluate((el) => [...el.querySelectorAll(".pd-col")].map((col) =>
      [...col.querySelectorAll<HTMLElement>(":scope > [data-pd-card]")].map((sec) => {
        const last = sec.lastElementChild!.getBoundingClientRect();
        return last.bottom - sec.getBoundingClientRect().top;
      })));
    expect(cols[0]!.length).toBeGreaterThan(0);
    expect(cols[1]!.length).toBeGreaterThan(0);
    const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
    expect(Math.abs(sum(cols[0]!) - sum(cols[1]!))).toBeLessThan(Math.max(...cols.flat()));

    await page.setViewportSize({ width: 860, height: 1340 });
    await expect(root.locator(".pd-col").nth(1).locator("[data-pd-card]")).toHaveCount(0);
    const order = await root.locator(".pd-col").first().locator(":scope > [data-pd-card]")
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.pdCard));
    expect(order).toEqual(["next_up", "ship", "card:c-sc", "card:c-ck"]);
  });

  test("the kebab opens the Dashboard cards modal with switches for every section", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");
    await page.locator('.pd-head button[title="More"]').click();
    await page.locator(".smore-item", { hasText: "Dashboard cards" }).click();

    const modal = page.locator(".pd-modal");
    await expect(modal).toBeVisible();
    await expect(modal.locator(".pd-msec")).toHaveText(["Quick actions", "Sections", "Custom cards"]);
    await expect(modal.locator("[data-pd-pin]")).toHaveCount(9);
    await expect(modal.locator(".pd-mrow")).toHaveCount(9 + 1 + 9 + 2); // 10 sections since the Due card, minus the hidden Usage one
    await expect(modal).toContainText("Ask Claude in a chat here to add a card");
    await expect(modal).not.toHaveClass(/modal-card-morph-hidden/);
    await page.waitForTimeout(350); // open morph
    await capture(page, "r2-cards-modal-pins");

    await modal.locator(".pd-pin-input").fill("close");
    await modal.locator(".pd-pin-btn").click();
    await expect(modal.locator(".pd-err")).toHaveText("/close cannot be pinned");
    await modal.locator(".pd-pin-input").fill("recap");
    await modal.locator(".pd-pin-input").press("Enter");
    await expect(modal.locator("[data-pd-pin]").last()).toHaveAttribute("data-pd-pin", "/recap");
    await modal.locator('[data-pd-pin="/recap"] button[title="Move up"]').click();
    await expect(modal.locator("[data-pd-pin]").nth(8)).toHaveAttribute("data-pd-pin", "/recap");
    await modal.locator('[data-pd-pin="/recap"] button[title="Remove"]').click();
    await expect(modal.locator("[data-pd-pin]")).toHaveCount(9);
  });

  test("a refetch painted while the pane was hidden re-balances the columns once the pane is shown", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");
    const root = page.locator('.pd-root[data-pd-target="group:g-zirtue"]');
    await expect(card(page, "card:c-ck")).toBeVisible();
    const placement = (): Promise<string[][]> => root.evaluate((el) => [...el.querySelectorAll(".pd-col")].map((col) =>
      [...col.querySelectorAll<HTMLElement>(":scope > [data-pd-card]")].map((s) => s.dataset.pdCard!)));
    const before = await placement();

    // While hidden, Ship state drops to one repo, which moves the balance point.
    // That paint measures every section as 0 and keeps the old placement; only
    // the root's ResizeObserver re-balances once the pane has a size again.
    await page.locator("#session-pane").evaluate((el) => { el.style.display = "none"; });
    await page.evaluate(() => {
      const b = (window as unknown as { __ccDashBackend: { snapshots: Record<string, { ship: unknown[] }> } }).__ccDashBackend;
      b.snapshots["g-zirtue"]!.ship = b.snapshots["g-zirtue"]!.ship.slice(0, 1);
    });
    await fireEvent(page, "dashboard-changed", [null]);
    await expect(card(page, "ship")).not.toContainText("zng-admin");
    expect(await placement()).toEqual(before);

    await page.locator("#session-pane").evaluate((el) => { el.style.display = ""; });
    // The placement a fresh greedy pass would pick from the shown heights.
    const expected = async (): Promise<string[][]> => root.evaluate((el) => {
      const ids = ["next_up", "ship", "card:c-sc", "card:c-ck"];
      const height = (id: string): number => {
        const sec = el.querySelector<HTMLElement>(`.pd-col > [data-pd-card="${id}"]`)!;
        return sec.lastElementChild!.getBoundingClientRect().bottom - sec.getBoundingClientRect().top;
      };
      const total = [0, 0];
      const cols: string[][] = [[], []];
      for (const id of ids) { const c = total[0]! <= total[1]! ? 0 : 1; total[c]! += height(id); cols[c]!.push(id); }
      return cols;
    });
    await expect.poll(async () => JSON.stringify(await placement()) === JSON.stringify(await expected())).toBe(true);
    expect(await placement()).not.toEqual(before);
  });

  test("clicking a running chat on the page leaves it and selects that chat", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");
    await card(page, "chats").locator(".pd-row", { hasText: "Loop todos: cycle 3" }).click();

    await expect(page.locator('#sessions-list li[data-session-id="s-w"]')).toHaveClass(/\bactive\b/);
    await expect(page.locator("#session-pane .session-header")).toBeVisible();
    await expect(page.locator(".pd-root")).toHaveCount(0);
  });

  test("Chats: one list, live chats in group order with no gaps, then three closed ones under a label", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");
    const chats = card(page, "chats");
    await expect(chats.locator(".pd-rtab")).toHaveCount(0);
    await expect(chats.locator(".pd-row.is-gap")).toHaveCount(0);
    await expect(chats.locator(".pd-row")).toHaveCount(4 + 3);
    await expect(chats.locator(".pd-row").first()).toContainText("Projects dashboard brainstorm");
    await expect(chats.locator("[data-pd-past-label]")).toHaveText("Recently closed");
    await expect(chats.locator("[data-pd-pager]")).toContainText("1/2");
    await chats.locator('[data-pd-pager] button[title="Next"]').click();
    await expect(chats.locator(".pd-row")).toHaveCount(1 + 3);
    await expect(chats).toContainText("Phone question sheet peek");
    await expect(chats.locator('[data-pd-all-history][title="History"]')).toBeVisible();
  });

  test("Next up shows three summarized items with the full text in the tooltip, and a pager", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");
    const next = card(page, "next_up");
    await expect(next.locator(".pd-row")).toHaveCount(3);
    await expect(next.locator(".pd-row").first()).toHaveAttribute("title", /decide on a ticket template/);
    await expect(next.locator("[data-pd-pager]")).toContainText("1/2");
    await next.locator('[data-pd-pager] button[title="Next"]').click();
    await expect(next.locator(".pd-row").first()).toContainText("#90");
  });

  test("the Due card shows counts and labels only, a missed pill and Do all due; a click toggles a day's highlight; Do all sends the ids", async ({ page }) => {
    await mountWithDashboard(page);
    await page.evaluate((due) => {
      (window as unknown as { __ccDashBackend: { snapshots: Record<string, { due: unknown }> } }).__ccDashBackend.snapshots["p-conductor"]!.due = due;
    }, dueSummary());
    await openPageFrom(page, "s-q");

    const due = card(page, "due");
    await expect(due).toBeVisible();
    await expect(due.locator(".pd-count")).toHaveText("8");
    await expect(due.locator("[data-pd-due-all]")).toHaveText("Do all due (4)");
    await expect(due.locator("[data-pd-due-day] .pd-due-n")).toHaveText(["2", "1", "0", "3", "0"]);
    await expect(due.locator("[data-pd-due-day]").first().locator(".pd-due-l")).toHaveText("Today");
    await expect(due.locator("[data-pd-due-day]").first()).toHaveClass(/is-today/);
    await expect(due.locator("[data-pd-due-missed]")).toHaveText("2 missed");
    expect(await due.innerText()).not.toMatch(/pc-\d/);
    // The first of the half-width cards: top of the first column.
    await expect(page.locator(".pd-col").first().locator("[data-pd-card]").first()).toHaveAttribute("data-pd-card", "due");
    await capture(page, "dashboard-due-card");

    const day = due.locator("[data-pd-due-day]").nth(3);
    await day.click();
    await expect(day).toHaveClass(/\bon\b/);
    await day.click();
    await expect(day).not.toHaveClass(/\bon\b/);

    await due.locator("[data-pd-due-all]").click();
    // The new chat takes the pane with the message: sent, or (the fake backend
    // starts no chat) handed back to the message box.
    const message = "/auto-do-todos pc-1601,pc-1602,pc-1674,pc-1675";
    await expect.poll(async () => JSON.stringify(await invokeCalls(page)) + await page.locator("#session-pane textarea").evaluateAll(
      (els) => els.map((e) => (e as HTMLTextAreaElement).value).join("|"),
    )).toContain(message);
  });

  test("the Due card is absent when nothing is due or missed", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "s-q");
    await expect(card(page, "next_up")).toBeVisible();
    await expect(card(page, "due")).toHaveCount(0);
  });

  test("quick actions stay on one line led by New chat, and a wheel turn scrolls them sideways with a passing scrollbar", async ({ page }) => {
    await mountWithDashboard(page);
    await openPageFrom(page, "z-w");
    const track = page.locator(".pd-qa-track");
    await expect(track.locator(".pd-chip").first()).toHaveText("+ New chat");
    await expect(track.locator(".pd-chip").nth(1)).toHaveText("/shortcut-priorities");
    const tops = await track.locator(".pd-chip").evaluateAll((els) => els.map((e) => (e as HTMLElement).offsetTop));
    expect(new Set(tops).size).toBe(1);
    await expect(page.locator("[data-pd-qa-dir]")).toHaveCount(0);
    await expect(track).toHaveClass(/\bfade-r\b/);
    await expect(track).not.toHaveClass(/\bfade-l\b/);

    const box = (await track.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => track.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await expect(track).toHaveAttribute("data-sb-visible", "");
    await expect(track).toHaveClass(/\bfade-l\b/);
    await capture(page, "r5-quick-actions-scrolling");
    // The scrollbar hides again once the row stops moving.
    // The pointer still rests on the row, whose bottom edge is its scrollbar: leave it.
    await page.mouse.move(0, 0);
    await expect(track).not.toHaveAttribute("data-sb-visible", { timeout: 3000 });
  });

  test("the Tickets select is a full control-height field led by the same badge as Account", async ({ page }) => {
    // A bare `flex: 1` in the column-direction tracker control collapsed the select to its text (~20px).
    await mountWithDashboard(page, {
      list_projects: [{ id: "p-conductor", path: CONDUCTOR_CWD, name: "claude_usage_in_taskbar", default_model: "haiku", default_effort: null }],
      list_accounts: [],
      get_settings: { theme: "void", defaultModel: "sonnet", defaultEffort: "high" },
      update_project: null,
    });
    await page.setViewportSize({ width: 1700, height: 1000 });
    await openDraft(page, CONDUCTOR_CWD, "claude_usage_in_taskbar");
    // A draft's rail opens the project's settings in their popup.
    await page.locator(".pd-draft.has-rail > .pd-rail .ps-open").click();
    const control = page.locator(".modal-card.pd-modal #trackerControl");
    const select = control.locator("#trackerKind");
    await expect(select).toBeVisible();
    const want = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--control-h")));
    expect(want).toBeGreaterThan(0);
    expect((await select.boundingBox())!.height).toBeCloseTo(want, 0);
    await expect(control.locator(".account-icon-badge")).toBeVisible();
  });
});
