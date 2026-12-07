// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): run after the change and it passes.
// Reviewed 2026-12-01: the Backlog went quiet (rows are titles, no footer buttons: a filter dialog of toggle tags beside the search box, and Start, Move to... and Archive in a right-click or "..." menu, Move to... opening a hover submenu beside it); the id, difficulty and author are a faint line above the reader's title, a search always reads finished todos; the archive, search and drag steps below drive those controls and the contract of the layout is unchanged (rechecked after a pointer leaving the groups started keeping keyboard focus on Move to...).
// Reviewed 2026-11-10: a Backlog row wears is-hit while the project dashboard Due card points at it (backlog-render.ts takes a cwd); this spec highlights nothing, its contract is unchanged and it passes.
// Reviewed 2026-11-05: the preview panel gained the shared-mockup row, popover and a grouped picker (only for a shared preview); this spec has none, its contract is unchanged and it passes.
// asserts: src/views/sessions/backlog-panel/backlog-panel.ts, src/views/sessions/backlog-panel/backlog-drag.ts, src/views/sessions/backlog-panel/backlog-render.ts, src/views/sessions/backlog-panel/backlog-panel.css, src/views/sessions/split-panels/split.ts
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { mountView } from "./harness";
import { expectIconButtonsCentred } from "./icon-centering";
import { shotDir } from "./shot-dir";

const SCREENSHOT_DIR = shotDir();

// The Backlog panel in the real desktop split: reader next to the chat on the
// left, a 230px list on the right, collapsing to list -> reader below ~560px
// of PANEL width. Real pointer input on the real strip, rows and drag handles;
// only the backend (list_ai_backlog / read_ai_todo / the writes) is mocked.

const VIEWER = "sess-A";
const ENTRY = (over: Record<string, unknown>) => ({
  name: "x.md", path: "C:\\proj\\.claude\\todos\\x.md", id: "pc-0000", title: "", summary: null, origin: "ai", todo_type: "task",
  worth: null, complexity: null, claimed: false, group: null, plan_index: null, mtime_ms: 0, ...over,
});

const TODOS = [
  ENTRY({ id: "pc-1264", title: "Hyperfocus the mobile / Android todos with Joe's phone on USB", origin: "dev", worth: 2, complexity: "EASY", group: "Joe's own priorities", plan_index: 0, summary: "Next session works only the phone-path todos, starting with the ones that need the real device." }),
  ENTRY({ id: "pc-0926", title: "Answering a question queues the answer and wedges the chat", origin: "dev", worth: 7, complexity: "HARD", claimed: true, group: "Joe's own priorities", plan_index: 1, summary: "Answering a question card sends the answer, and the chat can still send afterwards." }),
  ENTRY({ id: "pc-1441", title: "Inline show_preview cards often fail to load", origin: "dev", worth: 8, complexity: "MEDIUM", group: "v0.2.140", plan_index: 2, summary: "Inline preview cards render, or fail loudly so the session falls back." }),
  ENTRY({ id: "pc-1407", title: "Find why re-shown windows paint white and ignore input", origin: "dev", worth: 7, complexity: "HARD", group: "v0.2.140", plan_index: 3, summary: "A hidden window that comes back paints and takes input, every time." }),
  ENTRY({ id: "pc-1211", title: "Other phone apps can ride the tunnel's fixed 127.0.0.1:27184 port", origin: "dev", worth: 6, complexity: "HARD", mtime_ms: 5, summary: "Only Conductor's own WebView can use the phone-to-PC tunnel." }),
  ENTRY({ id: "pc-1440", title: "Any WebView script can stretch the phone app lock's relock window", origin: "ai", mtime_ms: 4, summary: "Every setter that weakens the app lock needs the same auth as turning it off." }),
  ENTRY({ id: "pc-1449", title: "Preview frame copies the cursor-hidden class", origin: "ai", worth: 3, complexity: "EASY", mtime_ms: 3, summary: "Typing in the app never hides the cursor inside a preview frame." }),
];
const BACKLOG = { groups: ["Joe's own priorities", "v0.2.140", "Parked"], todos: TODOS };

const SECTIONS = [
  { heading: "Goal", markdown: "A hidden window that comes back paints and takes input, every time." },
  { heading: "Context", markdown: "- Screenshots 2026-10-27 15:24, CPU at 100%.\n- Tray \"Open\" recovers it (`show` + `unminimize` + `set_focus`).\n- UNVERIFIED: controller `IsVisible` never set on a show path that sends no `WM_SHOWWINDOW`." },
  { heading: "Approach", markdown: "Reproduce in `scripts/live-verify.ps1`, re-show the hidden pop-out through each path." },
  { heading: "Acceptance", markdown: "- A repro is recorded, or every hypothesis is ruled out with evidence." },
  { heading: "Verify", markdown: "Run the repro twice." },
];
const DOC = (id: string) => {
  const entry = TODOS.find((t) => t.id === id)!;
  return {
    entry,
    why: id === "pc-1407" ? "Joe still sometimes sees the Preview pop-out and the dashboard return fully white and frozen." : null,
    sections: SECTIONS,
  };
};

// What the daemon's search_ai_todos answers for any query: pc-1407 holds the
// text in its body, and one finished todo sits in done/.
const ARCHIVED = ENTRY({
  name: "pc-1757-archive-search.md", path: "C:\\proj\\.claude\\todos\\done\\pc-1757-archive-search.md", id: "pc-1757",
  title: "Add a search box to the Todos panel", origin: "dev", summary: "Find a todo by id, title or text, finished ones too.", mtime_ms: 9,
});
const SEARCH = {
  live_ids: ["pc-1407"],
  archived: [{ entry: ARCHIVED, why: null, sections: [{ heading: "Goal", markdown: "Typing in a search field filters the backlog live and reaches archived todos." }] }],
  archived_truncated: false,
};

/** The real FAB host (and so the real split) on a chat column, with the backlog mocked.
 *  `fraction` is the divider's remembered position: 0.5 gives ~640px of panel at 1334. */
async function mountPane(page: Page, width: number, fraction: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await mountView(page, { invoke: { list_slash_commands: [], list_previews: [], list_message_drafts: { drafts: [] }, ai_todo_plan_move: null, ai_todo_plan_reorder_groups: null } });
  await page.evaluate(
    async ({ backlog, docs, viewer, fraction, search }) => {
      localStorage.clear();
      // The Backlog is switched off for now; this spec covers what it does when on.
      (await import("/shared/backlog-switch.ts")).backlogSwitch.shown = true;
      localStorage.setItem("cc.split.fraction", String(fraction));
      const tauri = (window as any).__TAURI__;
      const passthrough = tauri.core.invoke;
      tauri.core.invoke = (cmd: string, args: any) => {
        if (cmd === "list_ai_backlog") return Promise.resolve(backlog);
        if (cmd === "read_ai_todo") return Promise.resolve(docs[args.id]);
        if (cmd === "search_ai_todos") {
          (window as any).__ccInvokeCalls.push({ cmd, args });
          // Like the daemon: archived todos only when asked for, a body hit only for the words that are in it.
          return Promise.resolve({
            ...search,
            archived: args.includeArchived && /1757|search/i.test(args.query) ? search.archived : [],
            live_ids: /phone/i.test(args.query) ? search.live_ids : [],
          });
        }
        if (cmd === "ai_todo_archive") {
          (window as any).__ccInvokeCalls.push({ cmd, args });
          return Promise.resolve({ id: args.id, done_path: "d", original_path: "o", original_content: "c", plan_line: null, plan_line_index: null });
        }
        return passthrough(cmd, args);
      };
      const pane = document.createElement("main");
      pane.className = "session-pane";
      pane.style.cssText = "position:fixed;inset:0;z-index:1;box-sizing:border-box";
      pane.innerHTML = `<div id="chat-col" style="flex:1"></div>`;
      document.body.appendChild(pane);
      const pv = await import("/views/sessions/preview-panel.ts");
      const mod = await import("/views/sessions/fab-dial.ts");
      const fab = mod.mountFabDial(pane, { onCode: () => {}, mountPreview: pv.mountPreviewTab });
      fab.setSessionScope(viewer, "C:\\proj");
    },
    { backlog: BACKLOG, docs: Object.fromEntries(TODOS.map((t) => [t.id, DOC(t.id)])), viewer: VIEWER, fraction, search: SEARCH },
  );
}

const tab = (page: Page) => page.locator('.sp-tab[data-sp-k="backlog"]');
const row = (page: Page, id: string) => page.locator(`.bl-row[data-bl-id="${id}"]`);
/** The open todo's actions, the way a user reaches them: the reader's "..." button, then an item. */
async function menuAct(page: Page, act: string): Promise<void> {
  await page.locator('.bl-rtop [data-bl-act="menu"]').click();
  await page.locator(`.bl-menu [data-bl-act="${act}"]`).click();
}
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => ((window as any).__ccInvokeCalls as { cmd: string; args: any }[]).filter((x) => x.cmd === c).map((x) => x.args), cmd);

async function openBacklog(page: Page): Promise<void> {
  await expect(tab(page).locator(".sp-count")).toHaveText(String(TODOS.length));
  await tab(page).click();
  await expect(page.locator(".bl-panel")).toBeVisible();
  await expect(row(page, "pc-1264")).toBeVisible();
}

test("wide: the strip tab carries the count, the reader sits left of a 230px list on the right, and nothing is clipped", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);

  const panel = (await page.locator(".sp-panel").boundingBox())!;
  expect(panel.width).toBeGreaterThan(600);
  const list = (await page.locator(".bl-list-col").boundingBox())!;
  const reader = (await page.locator(".bl-reader-col").boundingBox())!;
  expect(Math.round(list.width)).toBe(230);
  expect(reader.x + reader.width).toBeLessThanOrEqual(list.x + 1);
  expect(Math.round(list.x + list.width)).toBe(Math.round(panel.x + panel.width));

  // Plan groups in PLAN order (the empty "Parked" one included), Backlog last.
  const heads = await page.locator(".bl-group-name").allTextContents();
  expect(heads).toEqual(["Joe's own priorities", "v0.2.140", "Parked", "Backlog"]);
  // Unplanned: newest first.
  const unplanned = await page.locator(".bl-group.is-unplanned .bl-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.blId));
  expect(unplanned).toEqual(["pc-1211", "pc-1440", "pc-1449"]);
  // A row is its title: a todo a chat is on says so in words, floating right on the line where a group puts the repo name, and none shows an id, a dot or a pill.
  await expect(row(page, "pc-0926").locator(".bl-sub .bl-tag")).toHaveText("In progress");
  await expect(row(page, "pc-0926").locator(".bl-sub .bl-repo")).toHaveCount(0);
  await expect(row(page, "pc-1264").locator(".bl-tag")).toHaveCount(0);
  await expect(row(page, "pc-1264")).not.toContainText("pc-1264");
  await expect(row(page, "pc-1264")).toHaveAttribute("title", "pc-1264 · easy");

  await row(page, "pc-1407").click();
  await expect(page.locator(".bl-doc-title")).toHaveText("Find why re-shown windows paint white and ignore input");
  await expect(row(page, "pc-1407")).toHaveClass(/is-on/);
  await expect(page.locator(".bl-why")).toBeVisible();
  // Goal, Context and Approach open; Done when and Verify folded.
  const open = await page.locator(".bl-sec").evaluateAll((els) => els.map((e) => [e.querySelector("summary")!.textContent, (e as HTMLDetailsElement).open]));
  expect(open).toEqual([["Goal", true], ["Context", true], ["Approach", true], ["Done when", false], ["Verify", false]]);

  // Id, difficulty and author are one faint line above the title that firms up on hover, and no action sits under the reader.
  await expect(page.locator(".bl-doc-meta")).toHaveCount(0);
  const info = page.locator(".bl-doc-head > .bl-doc-info");
  await expect(info).toContainText("pc-1407");
  await expect(info).toContainText("hard");
  const faint = Number(await info.evaluate((el) => getComputedStyle(el).opacity));
  expect(faint).toBeLessThan(0.6);
  await page.locator(".bl-doc-head").hover();
  await expect.poll(async () => Number(await info.evaluate((el) => getComputedStyle(el).opacity))).toBeGreaterThan(0.8);
  await page.mouse.move(0, 0);
  await expect(page.locator(".bl-actions")).toHaveCount(0);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-quiet-wide.png") });

  await menuAct(page, "archive");
  await expect(page.locator(".bl-note")).toBeVisible();
  // The note box sits inside the panel.
  const foot = (await page.locator(".bl-archive").boundingBox())!;
  expect(foot.x + foot.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
  expect(foot.y + foot.height).toBeLessThanOrEqual(panel.y + panel.height + 1);
  const overflow = await page.locator(".bl-reader-col").evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(overflow).toBe(false);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-wide.png") });
  await expectIconButtonsCentred(page);

  await page.locator('[data-bl-act="archive-cancel"]').click();
  await expect(page.locator(".bl-note")).toBeHidden();
});

test("narrow: the list fills the panel, a row opens the reader full width, Back returns", async ({ page }) => {
  await mountPane(page, 1334, 0.31);
  await openBacklog(page);

  const panel = (await page.locator(".sp-panel").boundingBox())!;
  expect(panel.width).toBeGreaterThan(380);
  expect(panel.width).toBeLessThan(420);
  await expect(page.locator(".bl-reader-col")).toBeHidden();
  const list = (await page.locator(".bl-list-col").boundingBox())!;
  expect(Math.round(list.width)).toBe(Math.round(panel.width));
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-narrow-list.png") });

  await row(page, "pc-1407").click();
  await expect(page.locator(".bl-list-col")).toBeHidden();
  await expect(page.locator(".bl-doc-title")).toBeVisible();
  const reader = (await page.locator(".bl-reader-col").boundingBox())!;
  expect(Math.round(reader.width)).toBe(Math.round(panel.width));
  await expect(page.locator(".bl-back")).toBeVisible();

  await menuAct(page, "archive");
  await expect(page.locator(".bl-note")).toBeVisible();
  const foot = (await page.locator(".bl-archive").boundingBox())!;
  expect(foot.x + foot.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
  expect(foot.y + foot.height).toBeLessThanOrEqual(panel.y + panel.height + 1);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-narrow.png") });

  await page.locator(".bl-back").click();
  await expect(page.locator(".bl-reader-col")).toBeHidden();
  await expect(page.locator(".bl-list-col")).toBeVisible();
});

test("archiving sends the trimmed note, then a quiet toast offers Undo", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);
  await row(page, "pc-1407").click();
  await menuAct(page, "archive");
  await page.locator(".bl-note").fill("  superseded  ");
  await page.locator('[data-bl-act="archive-go"]').click();
  await expect(page.locator(".bl-toast")).toBeVisible();
  await expect(page.locator(".bl-toast")).toContainText("Archived pc-1407");
  expect(await calls(page, "ai_todo_archive")).toEqual([{ cwd: "C:\\proj", id: "pc-1407", note: "superseded" }]);
  // Closing the toast never runs its Undo.
  await page.locator(".bl-toast").getByRole("button", { name: "Dismiss" }).click();
  await expect(page.locator(".bl-toast")).toBeHidden();
  expect(await calls(page, "ai_todo_unarchive")).toEqual([]);
});

test("a right-click opens Start, Move to and Archive on that row, and Move to writes the todo's plan", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);

  // Opening a todo (a right-click opens it) never re-wraps or moves any row of the list.
  const layout = () => page.locator(".bl-row").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; }));
  const before = await layout();
  await row(page, "pc-1441").click({ button: "right" });
  const menu = page.locator(".bl-menu:not(.bl-submenu)");
  await expect(menu).toBeVisible();
  expect(await layout()).toEqual(before);
  await expect(menu.locator('[data-bl-act="start"]')).toHaveText("Start working on this");
  await expect(menu).not.toContainText("Open");
  // The menu is actions only; which todo it is lives in the faint line above the reader's title.
  await expect(menu.locator(".bl-id")).toHaveCount(0);
  await expect(page.locator(".bl-doc-info")).toContainText("pc-1441");
  // The todo the menu is for is the one the reader opens.
  await expect(page.locator(".bl-doc-title")).toHaveText("Inline show_preview cards often fail to load");
  const panel = (await page.locator(".bl-panel").boundingBox())!;
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(panel.x);
  expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(panel.y + panel.height + 1);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-quiet-menu.png") });

  // The menu is three rows; hovering Move to opens the plan groups in a second menu beside it.
  const sub = page.locator(".bl-submenu");
  await expect(sub).toHaveCount(0);
  await menu.locator('[data-bl-act="move-open"]').hover();
  await expect(sub).toBeVisible();
  const mbox = (await menu.boundingBox())!;
  const sbox = (await sub.boundingBox())!;
  // Beside the menu, overlapping its border by 2px so the pointer never crosses a gap.
  expect(sbox.x + sbox.width <= mbox.x + 3 || sbox.x >= mbox.x + mbox.width - 3).toBe(true);
  expect(sbox.x).toBeGreaterThanOrEqual(panel.x);
  expect(sbox.x + sbox.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-quiet-move.png") });
  await sub.locator('[data-bl-act="move-to"][data-bl-group="Parked"]').click();
  await expect(sub).toHaveCount(0);
  await expect(menu).toBeHidden();
  await expect.poll(() => calls(page, "ai_todo_plan_move")).toEqual([{ cwd: "C:\\proj", id: "pc-1441", group: "Parked", index: 0 }]);

  // Escape steps back from the second menu to the first, then closes it.
  await row(page, "pc-1407").click({ button: "right" });
  await menu.locator('[data-bl-act="move-open"]').click();
  await expect(sub).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sub).toHaveCount(0);
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // Escape and a press elsewhere both close it.
  await row(page, "pc-1407").click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.locator(".bl-panel")).toBeVisible();
});

test("the filter button opens one dialog; unticking a slice hides it, drag goes off, Reset brings it back", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);
  const ids = () => page.locator(".bl-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.blId));

  await expect(page.locator(".bl-fbtn")).not.toHaveClass(/has/);
  await page.locator('[data-bl-act="filter"]').click();
  const pop = page.locator(".bl-fmodal");
  await expect(pop).toBeVisible();
  // A compact dialog of tags, not a 230px popover and not a wide gap between label and control.
  const popWidth = (await pop.boundingBox())!.width;
  expect(popWidth).toBeGreaterThan(380);
  expect(popWidth).toBeLessThanOrEqual(445);
  // One project, not a group: no repo rows.
  await expect(pop.locator('[data-bl-act="f-repo"]')).toHaveCount(0);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-quiet-filter.png") });

  // Every slice is a tag that toggles on its own: filled = shown, outline = hidden.
  const tagOf = (act: string, v: string) => pop.locator(`.bl-ftag[data-bl-act="${act}"][data-bl-v="${v}"]`);
  const flip = (act: string, v: string) => tagOf(act, v).click();
  await expect(tagOf("f-origin", "ai")).toHaveAttribute("aria-pressed", "true");
  await flip("f-origin", "ai");
  await expect(tagOf("f-origin", "ai")).toHaveAttribute("aria-pressed", "false");
  expect(await ids()).toEqual(["pc-1264", "pc-0926", "pc-1441", "pc-1407", "pc-1211"]);
  await expect(page.locator(".bl-fbtn")).toHaveClass(/has/);
  await expect(page.locator(".bl-grip")).toHaveCount(0);
  await flip("f-diff", "HARD");
  expect(await ids()).toEqual(["pc-1264", "pc-1441"]);
  await flip("f-status", "running");
  expect(await ids()).toEqual(["pc-1264", "pc-1441"]);

  await pop.locator('[data-bl-act="f-reset"]').click();
  expect((await ids()).length).toBe(TODOS.length);
  await expect(page.locator(".bl-fbtn")).not.toHaveClass(/has/);
  await expect(page.locator(".bl-grip").first()).toBeAttached();

  // Escape closes the dialog and nothing more: the panel stays open and focus returns to the button.
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await expect(page.locator(".bl-panel")).toBeVisible();
  await expect(page.locator(".bl-fbtn")).toBeFocused();
});

test("dragging a row into another group calls ai_todo_plan_move with that group and slot", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);

  // pc-1264 (first in "Joe's own priorities") dropped onto the top half of pc-1441
  // in "v0.2.140": group v0.2.140, index 0 (in front of it).
  const from = (await row(page, "pc-1264").boundingBox())!;
  const to = (await row(page, "pc-1441").boundingBox())!;
  await page.mouse.move(from.x + 40, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + from.height / 2 + 12, { steps: 3 });
  await page.mouse.move(to.x + 40, to.y + 4, { steps: 8 });
  await expect(row(page, "pc-1441")).toHaveClass(/is-drop-before/);
  await page.mouse.up();

  await expect.poll(() => calls(page, "ai_todo_plan_move")).toEqual([{ cwd: "C:\\proj", id: "pc-1264", group: "v0.2.140", index: 0 }]);
});

test("dragging a row onto the Backlog group unplans it, and a plain click still selects", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);

  await row(page, "pc-1264").click();
  await expect(page.locator(".bl-doc-title")).toContainText("Hyperfocus");

  const from = (await row(page, "pc-1441").boundingBox())!;
  const end = (await page.locator(".bl-group.is-unplanned .bl-group-end").boundingBox())!;
  await page.mouse.move(from.x + 40, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 20, { steps: 3 });
  await page.mouse.move(end.x + 40, end.y + 2, { steps: 8 });
  await page.mouse.up();

  await expect.poll(() => calls(page, "ai_todo_plan_move")).toEqual([{ cwd: "C:\\proj", id: "pc-1441", group: null, index: 3 }]);
  // The drag's trailing click did not select the row it was dropped on.
  await expect(row(page, "pc-1264")).toHaveClass(/is-on/);
});

test("dragging a plan heading reorders the groups", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);

  const head = (await page.locator('.bl-group[data-group="v0.2.140"] .bl-group-h').boundingBox())!;
  const first = (await page.locator('.bl-group[data-group="Joe\'s own priorities"] .bl-group-h').boundingBox())!;
  await page.mouse.move(head.x + 60, head.y + head.height / 2);
  await page.mouse.down();
  await page.mouse.move(head.x + 60, head.y - 10, { steps: 3 });
  await page.mouse.move(first.x + 60, first.y + 2, { steps: 8 });
  await page.mouse.up();

  await expect.poll(() => calls(page, "ai_todo_plan_reorder_groups")).toEqual([{ cwd: "C:\\proj", groups: ["v0.2.140", "Joe's own priorities", "Parked"] }]);
});

test("search: id, words and body text narrow the list, a finished todo shows marked Archived, Escape restores", async ({ page }) => {
  await mountPane(page, 1334, 0.5);
  await openBacklog(page);
  const input = page.locator(".bl-search-input");
  const rows = () => page.locator(".bl-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.blId));

  // "/" from a row jumps to the box (the page body's "/" belongs to the composer).
  await row(page, "pc-1264").focus();
  await page.keyboard.press("/");
  await expect(input).toBeFocused();

  // The bare number finds the todo that is no longer in the list.
  await input.fill("1757");
  await expect(page.locator('.bl-row.is-archived[data-bl-id="pc-1757"]')).toBeVisible();
  expect(await rows()).toContain("pc-1757");
  await expect(page.locator(".bl-group.is-archived-group .bl-group-name")).toHaveText("Archived");
  await row(page, "pc-1757").click();
  await expect(page.locator(".bl-doc-meta")).toContainText("Archived");
  await expect(page.locator(".bl-doc-title")).toHaveText("Add a search box to the Todos panel");
  await expect(page.locator(".bl-rtop")).toHaveCount(0);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-search-archived.png") });
  await expectIconButtonsCentred(page);
  expect((await calls(page, "search_ai_todos")).at(-1)).toEqual({ cwd: "C:\\proj", query: "1757", includeArchived: true });

  // Words match the title; the daemon's body hit (pc-1407) rides along.
  await input.fill("phone");
  await expect.poll(rows).toEqual(expect.arrayContaining(["pc-1264", "pc-1211", "pc-1440", "pc-1407"]));
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-search-words.png") });

  // Finished todos are always searched: the filter has no switch for them.
  await input.fill("1757");
  await expect(row(page, "pc-1757")).toBeVisible();
  await page.locator('[data-bl-act="filter"]').click();
  await expect(page.locator('.bl-fmodal [data-bl-act="f-arch"]')).toHaveCount(0);
  await page.locator('[data-bl-act="f-done"]').click();
  await expect(page.locator(".bl-fmodal")).toHaveCount(0);
  await input.fill("zzz-no-such-todo");
  await expect(page.locator(".bl-nomatch")).toContainText("No todos match");
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "backlog-search-none.png") });

  await input.focus();
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue("");
  await expect(page.locator(".bl-group-name")).toHaveText(["Joe's own priorities", "v0.2.140", "Parked", "Backlog"]);
  // The reader left the archived todo it was on.
  await expect(page.locator(".bl-doc-meta")).toHaveCount(0);
});
