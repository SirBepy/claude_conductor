// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
import { test, expect, type Page } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// The merged git chip and the overflow chip both depend on the real cascade, so
// jsdom cannot see what breaks them: the git chip's segments are coloured and
// divided by rules from session-statusbar.css, and the overflow chip's
// reachability rests on `position: sticky` inside a scrolling row.

const SPAWN = "C:/Projects/zng-app";
const SESSIONS = [sessionInstance({ cwd: SPAWN, name: "Reply to Lenar on claim state" })];

async function mount(page: Page, over: Record<string, unknown> = {}, ready = "#session-pane .sb-git"): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: SESSIONS,
      get_active_sessions: SESSIONS,
      get_settings: { theme: "glacier", statuslineRowsV2Applied: true },
      session_live_cwd: SPAWN,
      get_git_info: { branch: "master", repo: "zng-app", ahead: 2, behind: 4, sha: "abc1234", insertions: null, deletions: null },
      count_ai_todos: 1,
      get_commit_sync: { ahead: [{ short_sha: "a41c9d20", message: "one" }], behind: [], has_upstream: true },
      get_recent_branches: [
        { name: "master", current: true, short_sha: "08828e1c", upstream: "origin/master" },
        { name: "feat/claim-state", current: false, short_sha: "3f77b021", upstream: null },
      ],
      ...over,
    },
  });
  await page.locator(`#sessions-list li[data-session-id="s1"]`).click();
  await page.locator(ready).waitFor();
}

test.describe("view-harness / merged statusline chips", () => {
  test("the git chip renders one chip of divided segments, not three chips", async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    await mount(page);

    const chip = page.locator("#session-pane .sb-git");
    await expect(chip.locator(".sb-git-seg")).toHaveText(["master", "\u21912", "\u21934"]);
    // Two segments meet at one rule, three at two - the divider is what makes
    // the merge read as one fact rather than as crowded chips.
    await expect(chip.locator(".sb-git-rule")).toHaveCount(2);

    const ruleWidth = await chip.locator(".sb-git-rule").first().evaluate((el) => el.getBoundingClientRect().width);
    expect(ruleWidth).toBeGreaterThan(0);

    // The branch and the behind-count must not resolve to the same colour: the
    // whole point of the segments is that they say different things.
    const colours = await chip.locator(".sb-git-seg").evaluateAll((els) => els.map((e) => getComputedStyle(e).color));
    expect(new Set(colours).size).toBeGreaterThan(1);

    // There is no separate branch/repo/commits chip left to click.
    await expect(page.locator("#session-pane .sb-branch, #session-pane .sb-commits")).toHaveCount(0);
  });

  test("the overflow chip stays inside the row even when the row is scrolled", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    // The drift state is the widest the chip gets: it adds the repo name and a
    // long branch on top of the two counts, which is what overflows a phone.
    await mount(page, {
      session_live_cwd: "C:/Projects/zng-api",
      get_git_info: { branch: "release/2026-09-claim-state", repo: "zng-api", ahead: 2, behind: 4, sha: "abc1234", insertions: null, deletions: null },
    });

    const row = page.locator("#session-pane .sb-row").first();
    const chip = page.locator("#session-pane .sb-overflow");
    await expect(row).toHaveClass(/sb-row-scroll/);

    for (const scrollLeft of [0, 9999]) {
      await row.evaluate((el, x) => { el.scrollLeft = x; }, scrollLeft);
      const box = await row.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const c = el.querySelector(".sb-overflow")!.getBoundingClientRect();
        return { rowRight: r.right, rowLeft: r.left, chipRight: c.right, chipLeft: c.left };
      });
      expect(box.chipRight).toBeLessThanOrEqual(box.rowRight + 1);
      expect(box.chipLeft).toBeGreaterThanOrEqual(box.rowLeft - 1);
    }
    await expect(chip).toBeVisible();
  });

  test("the git chip opens the commit list, pushed and unpushed marked", async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    await mount(page, {
      get_commit_history: {
        entries: [
          { short_sha: "a41c9d20", message: "one", pushed: false, timestamp: 2 },
          { short_sha: "08828e1c", message: "zero", pushed: true, timestamp: 1 },
        ],
        has_more: false,
        has_upstream: true,
      },
    });

    await page.locator("#session-pane .sb-git-btn").click();
    await expect(page.locator(".cp-popover .cp-row")).toHaveCount(2);
    await expect(page.locator(".code-mode")).toHaveCount(0);
  });

  test("the ahead/behind chip opens Code mode on what a push would send, with its branch list", async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    const row = ["model", "branch", "commits"];
    await mount(page, {
      get_settings: { theme: "glacier", statuslineRowsV2Applied: true, statuslineRows: [row], statuslineRowsMobile: [row] },
      get_range_files: [{ path: "src/a.ts", status: "M", added: 2, removed: 1, old_path: null }],
      get_git_dirty: [],
      list_instances: SESSIONS,
    }, "#session-pane .sb-commits-btn");

    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");
    await expect(code.locator(".cm-qtitle")).toContainText("Unpushed");
    await expect(code.locator(".cm-fold .cm-qn")).toHaveText("1 unpushed");
    await expect(code.locator('[data-act="push"]')).toContainText("Push 1 commit");

    await code.locator(".cm-branchbtn").click();
    const input = code.locator(".cm-bmenu .bs-search input");
    await expect(input).toBeVisible();
    await expect(code.locator(".cm-bmenu .sb-git-pop-row")).toHaveCount(2);
    // The filter box sits in its own bordered wrapper; the input itself must
    // not pick up widgets.css's input chrome on top of it.
    const bg = await input.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).toBe("rgba(0, 0, 0, 0)");
  });

  test("the overflow panel opens with the tiles and the tool key, and no drain meters (token tracker hidden)", async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    await mount(page, { chat_drain: { sessionId: "s1", tokens: 34, fiveHourPct: 50, weeklyPct: 12, messages: [] } });

    // The tally reaches the bar from the chat renderer, which the harness does
    // not drive; push one in so the mix strip has something to say.
    await page.evaluate(async () => {
      const { state } = await import("/views/sessions/state.ts");
      (state as unknown as { statusbar: { updateToolTally: (t: unknown) => void } }).statusbar.updateToolTally({
        byType: [{ tool: "Read", count: 12 }, { tool: "Bash", count: 9 }, { tool: "Grep", count: 6 }],
      });
    });

    await page.locator("#session-pane .sb-overflow-btn").click();
    const panel = page.locator(".sb-overflow-popover");
    await expect(panel.locator(".ov-tile")).toHaveCount(3);
    await expect(panel.locator(".ov-meter-fill")).toHaveCount(0);
    await expect(panel.locator(".ov-mixrow div")).toHaveCount(7);
  });
});
