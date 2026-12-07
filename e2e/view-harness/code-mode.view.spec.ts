// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-02 (one shared scrollbar, src/styles/scrollbar.css, replaces the per-surface scrollbar rules): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-01 (project groups, step 6: a group main chat's header gained an account chip, the Drafts list a repo chip): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-16 (chat heads, pc-1769): the chat list is the .chat-heads nav now; Code mode still covers it.
// Reviewed 2026-11-12 (pc-1570 control-height sweep): the Push, Pull and branch buttons and the branch popover rows snap to the two control heights (24px), the branch filter field is 36px; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-11: branch-switcher.ts now takes its two warning texts and the peer-session test from branch-warnings.ts (shared with the command palette); the words and markup are unchanged and this spec passes.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu (replacing Move to sidebar in the chat menu) and the effort battery colours change nothing this spec asserts; it passes.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// asserts: src/views/sessions/code-mode/code-mode.ts, src/views/sessions/code-mode/events.ts, src/views/sessions/code-mode/git-fold.ts, src/views/sessions/code-mode/explorer-html.ts, src/views/sessions/code-mode/code-mode-shell.css, src/views/sessions/code-mode/code-mode-explorer.css, src/views/sessions/code-mode/code-mode-commits.css, src/views/sessions/code-mode/code-mode-tabs.css, src/shared/chat/file-surface.ts, src/views/sessions/session-header.ts, src/views/sessions/code-mode/branch-switcher.ts, src/views/sessions/code-mode/branch-switcher.css, src/views/sessions/code-mode/data.ts, src/views/sessions/session-statusbar-popovers.ts, src/shared/chat/file-refs.ts, src/views/sessions/code-mode/entry.ts, src/shared/chat/file-surface.css
// Reviewed 2026-10-29: session-header.ts gained playTextSwap() (a draft's title crossfade on its first send); this spec never calls it, so its contract is unaffected. Passed after the change.
// Reviewed 2026-10-23: session-header.ts's model/effort markup changed (words on desktop, rank battery + short effort on the phone); this spec never touches .meta-cfg, so its contract is unaffected.
// Reviewed 2026-10-08: code-mode/entry.ts now also refuses to open for a mirrored chat (`Instance.machine != null`), and session-header.ts gained setMirrored() to hide the `</>` button for one; every fixture here is a locally-hosted session (machine: null via sessionInstance's default), so this spec's contract is unaffected.
// Reviewed 2026-10-08: tick() now also reloads the "all" scope on an edit-count change, not just "chat" - a timing-only addition this spec never asserted against (no test here drives the chat's edit count or waits out the 1s tick), so its contract is unaffected.
// Reviewed 2026-10-13 (G10 follow-up, docs/multi-machine.md): Code mode's reads now thread an optional `sessionId` through every invoke call (data.ts, git-fold.ts, branch-switcher.ts) so a session mirrored from a paired peer machine proxies through the daemon instead of reading local disk; every fixture here is a locally-hosted session (`sessionInstance`'s default has no `machine`), so `sessionId` is always sent alongside the same `cwd` this spec already asserts against - no call shape this spec checks changed. Re-ran this spec file directly (`npx playwright test e2e/view-harness/code-mode.view.spec.ts`): 11/11 pass.
// Reviewed 2026-10-18: session-header.ts's setRemote() (the "Started from phone" badge) was removed outright - this spec never asserted that badge, so its contract is unaffected.
// Reviewed 2026-10-20 (Mac-mirrored project icon fix): session-header.ts's SessionHeaderBindOpts/setAvatar gained an optional `machineId` so the project-face badge can ask a peer's filesystem instead of this one's; every fixture here is a locally-hosted session, so machineId is always undefined/null and the badge markup is byte-identical to before.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";
import { expectIconButtonsCentred } from "./icon-centering";

// Code mode in a real browser at Joe's maximized Chats window size: the mode
// covers the chat list and the chat, the back pill names the chat, the explorer
// shows each scope's states, and typing never reaches the hidden composer.

const SIZE = { width: 1359, height: 860 };
const SPAWN = "C:/Projects/alpha";
const SESSIONS = [sessionInstance({ cwd: SPAWN, name: "Code mode review", busy: true })];
// The ahead/behind chip is the statusbar's way into Code mode on what a push
// would send; the merged git chip opens the commit list instead.
const ROW = ["model", "git", "commits"];

const FILES = [
  { path: "src/views/sessions/git-card.ts", status: "M", added: 3, removed: 1, old_path: null },
  { path: "src/shared/chat/unpushed-range.ts", status: "A", added: 9, removed: 0, old_path: null },
  { path: "src/shared/shortcuts.ts", status: "M", added: 3, removed: 8, old_path: null },
  { path: "tests/fab-dial-drafts-autoopen.test.mjs", status: "D", added: 0, removed: 40, old_path: null },
];

const DIFF = [
  "diff --git a/src/shared/shortcuts.ts b/src/shared/shortcuts.ts",
  "@@ -47,6 +47,4 @@ const SHORTCUT_DEFS = [",
  " ",
  ' const LS_KEY = "cc_shortcuts_bindings";',
  '-const LS_SLOT_MODE = "cc_chat_slot_mode";',
  '-const LS_SLOT_ASSIGNMENTS = "cc_chat_slot_assignments";',
  " ",
  "+export function newChatFromFavorite(slot: number): void {",
  "+  void openFavoriteSlot(slot);",
  "+}",
  " let _bindingsCache = null;",
].join("\n");

async function mount(page: Page): Promise<void> {
  await page.setViewportSize(SIZE);
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: SESSIONS,
      get_active_sessions: SESSIONS,
      session_live_cwd: SPAWN,
      get_settings: { theme: "void", statuslineRowsV2Applied: true, statuslineRows: [ROW], statuslineRowsMobile: [ROW] },
      get_git_info: { branch: "master", repo: "alpha", ahead: 2, behind: 0, sha: "abc1234", insertions: null, deletions: null },
      get_commit_sync: {
        ahead: [
          { short_sha: "8b3cb30", message: "FIX: a new draft no longer pops the Drafts panel open" },
          { short_sha: "80b6247", message: "FEAT: Ctrl+Shift+1-9 starts a new chat from a favorite slot" },
        ],
        behind: [],
        has_upstream: true,
      },
      get_recent_branches: [{ name: "master", current: true, short_sha: "8b3cb30", upstream: "origin/master" }],
      get_git_dirty: [" M src/views/sessions/git-card.ts".slice(3)],
      get_range_files: FILES,
      get_file_diff: DIFF,
      get_file_at_rev: { content: "export const x = 1;\n", truncated: false },
      list_project_files: [...FILES.map((f) => f.path), "README.md", "src/main.ts"],
    },
  });
  await page.locator(`#sessions-list li[data-session-id="s1"]`).click();
  await page.locator("#session-pane .sp-tab[data-sp-code]").waitFor();
  await page.mouse.move(1300, 800);
}

/** Code mode's entry is the Code button atop the panel strip. */
async function openCodeMode(page: Page): Promise<void> {
  await page.locator("#session-pane .sp-tab[data-sp-code]").click();
}

/** Folders start closed; open every one so a nested file's row exists. */
async function expandAll(code: Locator): Promise<void> {
  const closed = code.locator('.cm-dir[aria-expanded="false"]');
  while (await closed.count()) await closed.first().click();
}

async function shot(target: Parameters<typeof capture>[0], label: string): Promise<void> {
  if (process.env.CC_SHOTS) await capture(target, label);
}

test.describe("view-harness / Code mode", () => {
  test("the header button covers the chat list and the chat; Esc returns", async ({ page }) => {
    await mount(page);
    await openCodeMode(page);

    const code = page.locator(".code-mode");
    await expect(code).toBeVisible();
    await expect(page.locator(".chat-heads")).toBeHidden();
    await expect(page.locator("#session-pane")).toBeHidden();

    // The back pill: which chat, and that Claude is writing.
    const pill = code.locator(".cm-backchat");
    await expect(pill.locator(".cm-bc-title")).toHaveText("Code mode review");
    await expect(pill.locator(".cm-live")).toHaveClass(/on/);
    // Opens on the whole repo (Joe, 2026-10-07), unchanged files included.
    await expect(code.locator(".cm-qtitle")).toContainText("All files");
    await expect(code.locator('[data-file="README.md"]')).toBeVisible();
    await code.locator(".cm-qtitle").click();
    await code.locator('.cm-mi[data-scope="chat"]').click();
    await expect(code.locator(".cm-qtitle")).toContainText("This chat");
    await expect(code.locator(".cm-note")).toContainText("hasn't edited any files");
    await shot(page, "code-mode-this-chat-empty");

    await page.keyboard.press("Escape");
    await expect(code).toHaveCount(0);
    await expect(page.locator("#session-pane")).toBeVisible();
  });

  test("Unpushed: badges, WT, the commits fold, Push, then Show older commits as the last row", async ({ page }) => {
    await mount(page);
    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");

    await expect(code.locator(".cm-qtitle")).toContainText("Unpushed");
    await expect(code.locator(".cm-qtitle .n")).toHaveText("4");
    await expandAll(code);
    const wt = code.locator('[data-file="src/views/sessions/git-card.ts"]');
    await expect(wt).toHaveClass(/wt/);
    await expect(wt.locator(".cm-wt")).toHaveText("WT");
    await expect(code.locator('[data-file="tests/fab-dial-drafts-autoopen.test.mjs"] .pr-file-status')).toHaveText("D");

    await expect(code.locator(".cm-commit[data-commit]")).toHaveCount(2);
    const rows = code.locator(".cm-commits > .cm-commit");
    const push = rows.nth((await rows.count()) - 2);
    await expect(push).toHaveClass(/cm-pushrow/);
    await expect(push).toContainText("Push 2 commits");
    await expect(push.locator(".cm-branchbtn")).toContainText("origin/master");
    const last = rows.last();
    await expect(last).toHaveClass(/cm-older-trigger/);
    await expect(last).toContainText("Show older commits");
    await shot(page, "code-mode-unpushed");
  });

  test("Show older commits pages in pushed history below Push; clicking a row opens that commit", async ({ page }) => {
    await mount(page);
    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");

    // The raw log interleaves the still-unpushed commit with older pushed
    // ones - the already-shown "80b6247" must not repeat below.
    await page.evaluate(() => {
      const w = window as unknown as { __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } };
      const orig = w.__TAURI__.core.invoke;
      w.__TAURI__.core.invoke = (cmd, args) => {
        if (cmd === "get_commit_history") {
          return Promise.resolve({
            entries: [
              { short_sha: "80b6247", message: "FEAT: Ctrl+Shift+1-9 starts a new chat from a favorite slot", pushed: false, timestamp: 2 },
              { short_sha: "deadbee", message: "REFACTOR: split the usage poller out of boot", pushed: true, timestamp: 1 },
            ],
            has_more: false,
            has_upstream: true,
          });
        }
        if (cmd === "get_range_files" && args?.to === "deadbee") {
          return Promise.resolve([{ path: "src/daemon/boot.rs", status: "M", added: 2, removed: 0, old_path: null }]);
        }
        return orig(cmd, args);
      };
    });

    await code.locator('[data-act="older-commits"]').click();
    const older = code.locator('[data-commit="deadbee"]');
    await expect(older).toBeVisible();
    await expect(older).toHaveClass(/cm-older/);
    // Deduped: the unpushed commit the history page re-listed stays singular.
    await expect(code.locator('[data-commit="80b6247"]')).toHaveCount(1);
    // Exhausted (has_more: false) - the trigger is gone.
    await expect(code.locator('[data-act="older-commits"]')).toHaveCount(0);
    await shot(page, "code-mode-older-commits");

    await older.click();
    await expect(code.locator(".cm-ctitle")).toHaveText("REFACTOR: split the usage poller out of boot");
    await expandAll(code);
    await expect(code.locator('[data-file="src/daemon/boot.rs"]')).toBeVisible();
  });

  test("a file opens as a tab with icon-only diff tools in the tab row", async ({ page }) => {
    await mount(page);
    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");
    await expandAll(code);
    await code.locator('[data-file="src/shared/shortcuts.ts"]').click();

    await expect(code.locator(".cm-tab.on")).toContainText("shortcuts.ts");
    await expect(code.locator(".fs-path .fs-leaf")).toHaveText("shortcuts.ts");
    await expect(code.locator("table.fs-udiff tr.fs-add")).toHaveCount(3);
    // Diff controls live at the right end of the tab row, not a toolbar row.
    await expect(code.locator(".cm-tabs .cm-tools .fs-split-btn")).toBeVisible();
    await code.locator(".fs-split-btn").click();
    await expect(code.locator("table.fs-sdiff")).toBeVisible();

    // The tab close target is bigger than its icon.
    const box = await code.locator(".cm-tab.on .cm-x").boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(24);
    await shot(page, "code-mode-diff-tab");
    await expectIconButtonsCentred(page);
  });

  test("opening a commit swaps the header for its title and hash", async ({ page }) => {
    await mount(page);
    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");
    await code.locator('[data-commit="80b6247"]').click();

    await expect(code.locator(".cm-ctitle")).toHaveText("FEAT: Ctrl+Shift+1-9 starts a new chat from a favorite slot");
    await expect(code.locator(".cm-csha")).toContainText("80b6247");
    // Opening a commit opens its first file; inside it M badges hide.
    await expect(code.locator(".cm-tab.on")).toHaveCount(1);
    await expandAll(code);
    await expect(code.locator('[data-file="src/shared/shortcuts.ts"] .pr-file-status')).toHaveCount(0);
    await shot(page, "code-mode-commit");

    await code.locator('[data-act="scope-back"]').click();
    await expect(code.locator(".cm-qtitle")).toContainText("Unpushed");
  });

  test("the scope menu switches to All files, unchanged files included", async ({ page }) => {
    await mount(page);
    await openCodeMode(page);
    const code = page.locator(".code-mode");
    await code.locator(".cm-qtitle").click();
    await expect(code.locator(".cm-scope-menu .cm-mi")).toHaveCount(4);
    await code.locator('.cm-mi[data-scope="all"]').click();

    // No count beside "All files": a number nobody acts on.
    await expect(code.locator(".cm-qtitle .n")).toHaveCount(0);
    await expect(code.locator(".cm-dir[aria-expanded=true]")).toHaveCount(0);
    await expandAll(code);
    await expect(code.locator('[data-file="README.md"]')).toBeVisible();
    await expect(code.locator('[data-file="README.md"]')).not.toHaveClass(/chg/);
    await expect(code.locator('[data-file="src/shared/shortcuts.ts"]')).toHaveClass(/chg/);
  });

  test("typing while in Code mode never lands in the hidden message box", async ({ page }) => {
    await mount(page);
    const composer = page.locator("#session-pane .session-composer .composer-textarea");
    await composer.fill("MARKER");
    await openCodeMode(page);
    await page.locator(".code-mode").waitFor();
    await page.keyboard.press("2");
    await page.keyboard.press("Escape");
    await expect(composer).toHaveValue("MARKER");
  });

  test("Preview on a branch shows its tree read-only, badged, with a Check out button", async ({ page }) => {
    await mount(page);
    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");

    await page.evaluate(() => {
      const w = window as unknown as { __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } };
      const orig = w.__TAURI__.core.invoke;
      w.__TAURI__.core.invoke = (cmd, args) => {
        if (cmd === "get_recent_branches") {
          return Promise.resolve([
            { name: "master", current: true, short_sha: "8b3cb30", upstream: "origin/master" },
            { name: "feature/preview-me", current: false, short_sha: "def5678", upstream: null },
          ]);
        }
        if (cmd === "list_branch_files") {
          return Promise.resolve(["src/shared/shortcuts.ts", "src/shared/branch-only-file.ts"]);
        }
        if (cmd === "get_range_files" && args?.base === "HEAD" && args?.to === "feature/preview-me") {
          return Promise.resolve([{ path: "src/shared/shortcuts.ts", status: "M", added: 1, removed: 0, old_path: null }]);
        }
        return orig(cmd, args);
      };
    });

    await code.locator(".cm-branchbtn").click();
    await code.locator('.bs-preview[data-preview="feature/preview-me"]').click();

    await expect(code.locator(".cm-ctitle")).toContainText("feature/preview-me");
    await expandAll(code);
    await expect(code.locator('[data-file="src/shared/shortcuts.ts"] .pr-file-status')).toHaveText("M");
    await expect(code.locator('[data-file="src/shared/branch-only-file.ts"] .pr-file-status')).toHaveCount(0);
    await expect(code.locator('[data-act="checkout-branch"]')).toBeVisible();
    await shot(page, "code-mode-branch-preview");

    // Opening a file the diff never flagged still reads that branch's own
    // content (get_file_at_rev with rev=branch), not the working tree.
    await code.locator('[data-file="src/shared/branch-only-file.ts"]').click();
    await expect(code.locator(".cm-tab.on")).toContainText("branch-only-file.ts");

    // Check out reuses the branch switcher's own checkout flow, filtered to
    // exactly the previewed branch - not a second call path.
    await code.locator('[data-act="checkout-branch"]').click();
    await expect(code.locator('.sb-git-pop-row.pick[data-branch="feature/preview-me"]')).toBeVisible();
    await expect(code.locator(".sb-git-pop-row.pick")).toHaveCount(1);
  });

  test("the file view is single-spaced: one row per source line, no blank row between", async ({ page }) => {
    await mount(page);
    await page.evaluate(() => {
      const w = window as unknown as { __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } };
      const orig = w.__TAURI__.core.invoke;
      w.__TAURI__.core.invoke = (cmd, args) =>
        cmd === "get_file_at_rev"
          ? Promise.resolve({ content: "line one\nline two\nline three\n", truncated: false })
          : orig(cmd, args);
    });
    await openCodeMode(page);
    const code = page.locator(".code-mode");
    // Not README.md: markdown opens rendered, and this asserts source rows.
    await expandAll(code);
    await code.locator('[data-file="src/main.ts"]').click();
    const lines = code.locator(".fs-body .cm-line");
    await expect(lines.first()).toBeVisible();
    const a = (await lines.nth(0).boundingBox())!;
    const b = (await lines.nth(1).boundingBox())!;
    expect(b.y - a.y).toBeLessThanOrEqual(a.height + 1);
  });

  test("a narrow window gives the file the room, not a fixed-width explorer", async ({ page }) => {
    await mount(page);
    await page.setViewportSize({ width: 560, height: 860 });
    await page.locator("#session-pane .sb-commits-btn").click();
    const code = page.locator(".code-mode");
    await expandAll(code);
    await code.locator('[data-file="src/shared/shortcuts.ts"]').click();
    const explorer = (await code.locator(".cm-explorer").boundingBox())!;
    const editor = (await code.locator(".cm-editor-pane").boundingBox())!;
    expect(explorer.width).toBeLessThanOrEqual(201);
    expect(editor.width).toBeGreaterThanOrEqual(300);
  });

  test("a file chip in Claude's reply opens that file in Code mode at its line, not the editor", async ({ page }) => {
    await mount(page);
    await page.evaluate(async (cwd) => {
      const w = window as unknown as {
        __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
        __calls: string[];
      };
      // Five lines so the marked one is neither the first nor the last.
      const orig = w.__TAURI__.core.invoke;
      w.__calls = [];
      w.__TAURI__.core.invoke = (cmd, args) => {
        w.__calls.push(cmd);
        return cmd === "get_file_at_rev"
          ? Promise.resolve({ content: "a\nb\nconst main = 3;\nd\ne\n", truncated: false })
          : orig(cmd, args);
      };
      const { linkifyFilePaths } = await import("/shared/chat/file-refs.ts");
      const msg = document.createElement("div");
      msg.className = "msg assistant";
      msg.innerHTML = `<p>See <code>${cwd}/src/main.ts:3</code> now.</p>`;
      document.querySelector("#session-pane .session-messages")!.appendChild(msg);
      linkifyFilePaths(msg);
    }, SPAWN);
    await page.locator("#session-pane .file-ref", { hasText: "main.ts:3" }).click();

    const code = page.locator(".code-mode");
    await expect(code).toBeVisible();
    await expect(code.locator(".cm-tab.on")).toContainText("main.ts");
    // The editor's cursor sits on the chip's line, which it marks.
    const target = code.locator(".fs-body .cm-activeLine");
    await expect(target).toHaveCount(1);
    await expect(target).toHaveText("const main = 3;");
    expect(await page.evaluate(() => (window as unknown as { __calls: string[] }).__calls)).not.toContain("open_in_editor");
    await shot(page, "code-mode-file-chip-line");
  });

  test("a file chip outside the chat's repo opens the Files window, not VS Code", async ({ page }) => {
    await mount(page);
    await page.evaluate(async () => {
      const w = window as unknown as {
        __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
        __calls: { cmd: string; args?: Record<string, unknown> }[];
      };
      const orig = w.__TAURI__.core.invoke;
      w.__calls = [];
      w.__TAURI__.core.invoke = (cmd, args) => {
        w.__calls.push({ cmd, args });
        return cmd === "open_file_window" ? Promise.resolve(null) : orig(cmd, args);
      };
      const { linkifyFilePaths } = await import("/shared/chat/file-refs.ts");
      const msg = document.createElement("div");
      msg.className = "msg assistant";
      msg.innerHTML = `<p>See <code>C:/Elsewhere/notes/todo.md:4</code> now.</p>`;
      document.querySelector("#session-pane .session-messages")!.appendChild(msg);
      linkifyFilePaths(msg);
    });
    await page.locator("#session-pane .file-ref", { hasText: "todo.md:4" }).click();
    const calls = () => page.evaluate(() => (window as unknown as { __calls: { cmd: string; args?: Record<string, unknown> }[] }).__calls);
    await expect.poll(async () => (await calls()).map((c) => c.cmd)).toContain("open_file_window");
    const open = (await calls()).find((c) => c.cmd === "open_file_window")!;
    expect(open.args).toEqual({ path: "C:\\Elsewhere\\notes\\todo.md", line: 4 });
    expect((await calls()).map((c) => c.cmd)).not.toContain("open_in_editor");
    await expect(page.locator(".code-mode")).toHaveCount(0);
  });

  test("Ctrl+Shift+E enters and leaves", async ({ page }) => {
    await mount(page);
    await page.keyboard.press("Control+Shift+E");
    await expect(page.locator(".code-mode")).toBeVisible();
    await page.keyboard.press("Control+Shift+E");
    await expect(page.locator(".code-mode")).toHaveCount(0);
  });
});
