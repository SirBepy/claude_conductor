// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a chat waiting to become a main chat reads as one at once): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone ⋮ opens a bottom sheet with no Subchats row and no Chat submenu): the sub opens through the in-place navigation, and the pin goes through the sheet's More page.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-05 (the Plan card's folded Queued section and a sub's declared wait): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the open header's type icon follows a rename, and Change character no longer redraws the chat list): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-01 (project groups, step 6: a group main chat's header gained an account chip, the Drafts list a repo chip): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-24: a chat open surfaces a parked question after the transcript mounts on the desktop and before it on the phone; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-20 (V2 priority badge): the head's ring and per-head count became one top-right badge by priority and the daemon keeps a viewed mark; nothing this spec asserts changed. It passes.
// Reviewed 2026-11-14 (pc-1740, the sidebar project filter rail and the phone Filter by project submenu are removed): nothing this spec asserts changed; run after the change and it passes.
// Reviewed 2026-11-13: sessions-wiring now wires the rate-limit banner to changeAccountForSession (setOnSwitchAccount) instead of setOnMoved; nothing this spec drives changed.
// Reviewed 2026-11-12 (project main chat): the sidebar lists one Main chats row per project; this spec's rows have no project pointer, so every mode-on chat lists as before, and it passes.
// Reviewed 2026-11-12: the /pickup button now starts its new chat only when the old one closed; nothing this spec asserts changed (not run here).
// Reviewed 2026-11-12 (the /close quick-reply chip and the close-failed state are removed from the sessions list, hover card and chat chrome): nothing this spec asserts changed. It passes.
// Reviewed 2026-11-10 (dash lane 3, code-check fixes): comment rewording, a transport case split and a deleted unused getter; nothing this spec asserts changed.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-11-05: quiet daemon cards (a checkup yields, no dot), the mode-set nudge, the draft header dressing, the statusbar model sync and the sub-aware /close chip touch permission-modal and the sessions chrome; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-05: subchat-view.ts exports backToMain for Ctrl+W (no behaviour change to the back arrow); this spec's back-arrow tests pass unchanged.
// Reviewed 2026-11-05: main-chat.ts's progress text says paused or rate limited for a frozen or rate-limited sub instead of working; this spec's subs are neither, so its contract holds and it passes.
// Reviewed 2026-11-05: sub-list.ts and main-chat.ts gained a "queued" kind (a sub held for the writer slot); this spec has no queued sub, so its rows are unchanged, and it passed after the change. The queued row is covered in subchat-writer-slot.view.spec.ts.
// Reviewed 2026-11-05: the in-place header and the list rows name the sub's tier ("Opus high": the harness default) and a mirrored chat has no Move buttons; the header texts below carry the tier, everything else holds and it passes.
// Reviewed 2026-11-08: the header three-dots button opens the command palette on desktop, so the Move to sidebar checks read the palette row instead of the Chat submenu; the actions they drive are the same.
// Reviewed 2026-11-10 (dash lane 3): Move to sidebar is gone from the chat menu; Pin to sidemenu replaced it. The tests that drove it now pin, and a pinned sub gets a sidebar row while it stays a sub (back arrow, list entry); the phone test still calls the daemon's move_sub_to_sidebar RPC directly.
// asserts: src/views/sessions/sub-list.ts, src/views/sessions/subchat-view.ts, src/views/sessions/active-session.ts, src/views/sessions/session-header.ts, src/views/sessions/state.ts, src/views/sessions/sessions-wiring.ts, src/views/sessions/chat-heads.ts, src/views/sessions/main-chat.ts
import { test, expect, type Page } from "@playwright/test";
import {
  assistantMsg, capture, fireEvent, invokeCalls, mountView, mountViewPhone, openPaletteFor, paletteRow, SESSIONS_BASE_INVOKE, sessionInstance, userMsg,
} from "./harness";

// Subchats step 7: a main chat's header counts its subs and lists them; a row
// opens the sub in place with a back arrow; Joe types to it, running or finished;
// "Move to sidebar" turns it into an ordinary chat. Drives the real sessions view
// at desktop and phone width, and the phone transport for the remote path.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 393, height: 852 };

const CWD = "C:/Projects/cv-site";
type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) =>
  sessionInstance({ session_id: id, name, pid, cwd: CWD, ...over });
const sub = (id: string, name: string, pid: number, over: Over = {}) =>
  chat(id, name, pid, { subchat_of: "main", busy: false, awaiting: null, ...over });

const PLAN = [
  { text: "Read", status: "done" }, { text: "Write", status: "done" }, { text: "Render", status: "active" },
  { text: "Verify", status: "pending" }, { text: "Polish", status: "pending" }, { text: "Ship", status: "pending" },
] as const;

const MAIN = chat("main", "CV redesign", 101);
// A sub reads as running only with a turn in flight (an idle unfinished one is "stopped").
const FOOTER = sub("sub-footer", "Footer", 102, { busy: true, progress: { plan: [...PLAN] as never, state_since: null } });
// state_since dates the finish, which keeps it inside the sub list's one-hour fold.
const HEADER = sub("sub-header", "Header", 103, { subchat_finished: true, awaiting: "done", progress: { plan: null, state_since: new Date().toISOString() } });
const PLAIN = chat("plain", "Plain chat", 110);

const q = (n: number) => ({ question: `Question ${n}?`, header: `Q${n}`, options: [{ label: "Yes" }, { label: "No" }] });
const askFrom = (subId: string, n: number) => ({
  id: `prompt-${subId}`, session_id: subId, display_session_id: "main", seq: 1,
  questions: Array.from({ length: n }, (_, i) => q(i + 1)),
});

/** A long transcript for the main chat (so it scrolls) and a short one per sub. */
function history(sessionId: string): unknown {
  const events: unknown[] = [];
  if (sessionId === "main") {
    for (let i = 0; i < 40; i++) {
      events.push(userMsg(`main ask ${i}`));
      events.push(assistantMsg(`main reply ${i}`));
    }
  } else {
    events.push(userMsg(`brief for ${sessionId}`));
    events.push(assistantMsg(`${sessionId} says hello`));
  }
  return { events, oldest_seq: 0, newest_seq: events.length, has_more: false };
}

function invokeFor(sessions: unknown[], on: string[] = ["main"], pending: unknown[] = []) {
  return {
    ...SESSIONS_BASE_INVOKE,
    list_instances: sessions,
    get_active_sessions: sessions,
    list_subchats_on: on,
    list_pending_prompts: pending.map((p) => ({ id: (p as { id: string }).id, event: "question-requested", durable: true, payload: p })),
    get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
    load_history_page: history("main"),
    context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
    list_slash_commands: [],
    send_message: null,
    move_sub_to_sidebar: null,
    set_sub_pinned: null,
    detach_window: null,
    open_file_window: null,
    list_auto_accept: [],
    confirm_question_rendered: null,
    respond_question: false,
  };
}

/** Per-session transcripts, and a stand-in daemon for "Pin to sidemenu": once the
 *  command is invoked, the listings report that row as pinned (it stays a sub). */
async function installBackend(page: Page): Promise<void> {
  await page.evaluate((hist) => {
    const tauri = (window as unknown as { __TAURI__: any }).__TAURI__;
    const orig = tauri.core.invoke;
    const pinned = new Set<string>();
    (window as unknown as { __pinned: Set<string> }).__pinned = pinned;
    tauri.core.invoke = (cmd: string, args: any) => {
      if (cmd === "load_history_page") return Promise.resolve((hist as Record<string, unknown>)[args?.sessionId] ?? (hist as Record<string, unknown>).other);
      if (cmd === "set_sub_pinned") { if (args.pinned) pinned.add(args.sessionId); else pinned.delete(args.sessionId); }
      if (cmd === "list_instances" || cmd === "get_active_sessions") {
        return orig(cmd, args).then((list: any[]) =>
          list.map((s) => (pinned.has(s.session_id) ? { ...s, pinned_to_sidebar: true } : s)));
      }
      return orig(cmd, args);
    };
  }, { main: history("main"), "sub-footer": history("sub-footer"), "sub-header": history("sub-header"), other: history("other") });
}

async function mount(
  page: Page,
  size: { width: number; height: number },
  sessions: unknown[],
  pending: unknown[] = [],
  extra: Record<string, unknown> = {},
): Promise<void> {
  await page.setViewportSize(size);
  await mountView(page, { view: "sessions", invoke: { ...invokeFor(sessions, ["main"], pending), ...extra } });
  await installBackend(page);
  await page.locator("#sessions-list li").first().waitFor();
  await page.waitForTimeout(250);
}

const row = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]`);
const title = (page: Page) => page.locator("#session-pane .session-header .title");
const countBtn = (page: Page) => page.locator("#session-pane .session-header .sub-count-btn");
const backBtn = (page: Page) => page.locator("#session-pane .session-header .sub-back-btn");
// "Pin to sidemenu" is a chat-menu item, not a header button (Joe moved a sub by accident).
const headerMoveBtn = (page: Page) => page.locator("#session-pane .session-header .sub-move-btn");
const moveItem = (page: Page) => paletteRow(page, "Pin to sidemenu");
async function openChatSubmenu(page: Page): Promise<void> {
  await openPaletteFor(page, "Pin to sidemenu");
}
const listRow = (page: Page, id: string) => page.locator(`.sub-list-popover .sub-row[data-sub-id="${id}"]`);

async function openChat(page: Page, id: string): Promise<void> {
  // The phone shows the list or the chat, never both: go back to the list first.
  await page.evaluate(() => document.querySelector(".view-sessions")?.setAttribute("data-mobile-pane", "list"));
  await row(page, id).click();
  await expect(title(page)).toHaveText(id === "main" ? "cv-site" : id === "plain" ? "Plain chat" : /./);
  // Attached, not visible: an open question card replaces the chat box.
  await page.locator(".session-composer > .composer-row .cc-typing-input").waitFor({ state: "attached" });
}

async function openList(page: Page): Promise<void> {
  await countBtn(page).click();
  await page.locator(".sub-list-popover").waitFor();
}

async function openSubFromList(page: Page, id: string): Promise<void> {
  await openList(page);
  await listRow(page, id).click();
  await expect(backBtn(page)).toBeVisible();
}

const sends = async (page: Page) => (await invokeCalls(page)).filter((c) => c.cmd === "send_message");

for (const [label, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test.describe(`view-harness / sub list (${label})`, () => {
    test("no count icon until the chat has a sub", async ({ page }) => {
      await mount(page, size, [MAIN, PLAIN]);
      await openChat(page, "main");
      await expect(countBtn(page)).toHaveCount(0);
      await openChat(page, "plain");
      await expect(countBtn(page)).toHaveCount(0);
    });

    test("the count appears with a sub and follows the number of subs", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER, PLAIN]);
      await openChat(page, "main");
      await expect(countBtn(page)).toHaveText("2");
      await capture(page.locator("#session-pane .session-header"), `sub-count-header-${label}`);
      // A chat that is not their parent shows nothing.
      await openChat(page, "plain");
      await expect(countBtn(page)).toHaveCount(0);
    });

    test("the list shows running and finished subs with their status and progress", async ({ page }) => {
      // The phone's question sheet covers the header that holds the count, so an asking sub
      // is checked on the desktop only; the sidebar spec covers asking subs at phone width.
      const asking = label === "desktop";
      await mount(
        page, size,
        [MAIN, FOOTER, HEADER, ...(asking ? [sub("sub-contact", "Contact", 104, { busy: true })] : [])],
        asking ? [askFrom("sub-contact", 2)] : [],
      );
      await openChat(page, "main");
      await openList(page);
      const heads = await page.locator(".sub-list-popover .sub-list-head").allTextContents();
      expect(heads).toEqual(["Running", "Finished"]);
      await expect(listRow(page, "sub-footer")).toHaveAttribute("data-kind", "working");
      await expect(listRow(page, "sub-footer").locator(".sub-status")).toHaveText("step 3 of 6");
      await expect(listRow(page, "sub-header")).toHaveAttribute("data-kind", "finished");
      await expect(listRow(page, "sub-header").locator(".sub-status")).toHaveText("finished");
      const order = await page.locator(".sub-list-popover .sub-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.subId));
      if (asking) {
        await expect(listRow(page, "sub-contact")).toHaveAttribute("data-kind", "asking");
        // Asking is not done, so it sits with the running ones, ahead of the working one.
        expect(order).toEqual(["sub-contact", "sub-footer", "sub-header"]);
      } else {
        expect(order).toEqual(["sub-footer", "sub-header"]);
      }
      await capture(page, `sub-list-open-${label}`);
    });

    test("a sub held behind another is listed as waiting, with no way to move it before it has started", async ({ page }) => {
      const queued = sub("sub-queued", "Footer links", 106, {
        progress: { plan: null, state_since: null, waiting_for: "waiting for Header" },
      });
      await mount(page, size, [MAIN, FOOTER, HEADER, queued]);
      await openChat(page, "main");
      await expect(countBtn(page)).toHaveText("3");
      await openList(page);
      const heads = await page.locator(".sub-list-popover .sub-list-head").allTextContents();
      expect(heads, "queued has its own group between Running and Finished").toEqual(["Running", "Queued", "Finished"]);
      await expect(listRow(page, "sub-queued")).toHaveAttribute("data-kind", "queued");
      await expect(listRow(page, "sub-queued").locator(".sub-status")).toHaveText("waiting for Header");
      await expect(listRow(page, "sub-queued").locator("[data-popout]")).toHaveCount(0);
      await expect(listRow(page, "sub-footer").locator("[data-popout]")).toHaveCount(1);
      const order = await page.locator(".sub-list-popover .sub-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.subId));
      expect(order).toEqual(["sub-footer", "sub-queued", "sub-header"]);
      // A queued sub is not progressing: a dim ring with a clock, never the working yellow, glow or arc.
      const dot = listRow(page, "sub-queued").locator(".sub-dot .avatar-ring circle");
      await expect(dot.first()).toHaveAttribute("data-tone", "dim");
      await expect(dot.first()).not.toHaveClass(/is-glow/);
      await expect(listRow(page, "sub-queued").locator(".sub-glyph i.ph-clock")).toBeVisible();
      await capture(page, `sub-list-queued-${label}`);
      // Reading it in place says it is waiting.
      await listRow(page, "sub-queued").click();
      await expect(backBtn(page)).toBeVisible();
      await expect(page.locator("#session-pane .session-header .meta-proj")).toHaveText("Subchat of cv-site, Opus high, waiting for Header");
    });

    test("a row opens the sub in place with a back arrow, and the sidebar keeps the main chat selected", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER, PLAIN]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await expect(title(page)).toHaveText("Footer");
      await expect(page.locator("#session-pane .session-header .meta-proj")).toHaveText("Subchat of cv-site, Opus high");
      await expect(headerMoveBtn(page)).toHaveCount(0);
      await openChatSubmenu(page);
      await expect(moveItem(page)).toBeVisible();
      await page.keyboard.press("Escape");
      // The pane is the sub's own chat view: its transcript, its composer.
      await expect(page.locator("#session-pane .session-messages")).toContainText("sub-footer says hello");
      await expect(page.locator(".session-composer > .composer-row .cc-typing-input")).toBeVisible();
      // "Everything stays in the main chat": the main row is the selected one, and the sub has none.
      await expect(page.locator("#sessions-list li.active")).toHaveCount(1);
      await expect(row(page, "main")).toHaveClass(/active/);
      await expect(row(page, "sub-footer")).toHaveCount(0);
      await capture(page, `sub-open-in-place-${label}`);
    });

    test("a finished sub says so in its header", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-header");
      await expect(page.locator("#session-pane .session-header .meta-proj")).toHaveText("Subchat of cv-site, Opus high, finished, can continue");
    });

    test("each list row names the sub's tier quietly beside its status", async ({ page }) => {
      const sonnet = sub("sub-footer", "Footer", 102, { busy: true, model: "claude-sonnet-4-5", effort: "medium" });
      await mount(page, size, [MAIN, sonnet, HEADER]);
      await openChat(page, "main");
      await openList(page);
      await expect(listRow(page, "sub-footer").locator(".sub-tier")).toHaveText("Sonnet medium");
      await expect(listRow(page, "sub-header").locator(".sub-tier")).toHaveText("Opus high");
      await capture(page, `sub-list-tier-${label}`);
    });

    test("a sub of a chat mirrored from a paired machine offers no Pin to sidemenu, in the list or in its header", async ({ page }) => {
      const peer = { id: "m2", label: "Studio PC", online: true } as never;
      await mount(page, size, [{ ...MAIN, machine: peer }, { ...FOOTER, machine: peer }]);
      await openChat(page, "main");
      await openList(page);
      await expect(listRow(page, "sub-footer")).toHaveCount(1);
      await listRow(page, "sub-footer").click();
      await expect(backBtn(page)).toBeVisible();
      await openChatSubmenu(page);
      await expect(moveItem(page)).toHaveClass(/disabled/);
    });

    test("the model picker on a sub read in place changes that sub, for its next message", async ({ page }) => {
      const row_ = ["model", "effort", "duration"];
      await mount(page, size, [MAIN, FOOTER], [], {
        set_session_model: null,
        get_settings: { theme: "void", statuslineRows: [row_], statuslineRowsMobile: [row_] },
      });
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await page.locator("#session-pane .sb-model-btn").first().click();
      const pop = page.locator(".sb-popover").first();
      await pop.waitFor();
      await expect(pop).toContainText("Applies to your next message");
      await pop.locator(".sb-model-slider").evaluate((el) => {
        const slider = el as HTMLInputElement;
        slider.value = slider.value === "0" ? "1" : "0";
        slider.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "set_session_model").length).toBe(1);
      const picks = (await invokeCalls(page)).filter((c) => c.cmd === "set_session_model");
      expect(picks[0]!.args).toMatchObject({ sessionId: "sub-footer" });
      expect(picks.some((c) => (c.args as { sessionId?: string }).sessionId === "main")).toBe(false);
    });

    test("typing to a running sub sends to that sub, not the main chat", async ({ page }) => {
      // Between turns: a send to a sub with a turn in flight is queued behind it, not sent, and that is not what this asserts.
      await mount(page, size, [MAIN, { ...FOOTER, busy: false }, HEADER]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await page.locator(".session-composer > .composer-row .cc-typing-input").fill("make it smaller");
      await page.locator(".session-composer > .composer-row .composer-send").click();
      await expect.poll(async () => (await sends(page)).length).toBe(1);
      expect((await sends(page))[0]!.args).toMatchObject({ sessionId: "sub-footer" });
      // Its reply bubble lands in the sub's own transcript.
      await expect(page.locator("#session-pane .session-messages")).toContainText("make it smaller");
    });

    test("typing to a finished sub sends to that sub and never unfreezes or starts a chat of its own", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-header");
      await page.locator(".session-composer > .composer-row .cc-typing-input").fill("one more tweak");
      await page.locator(".session-composer > .composer-row .composer-send").click();
      await expect.poll(async () => (await sends(page)).length).toBe(1);
      expect((await sends(page))[0]!.args).toMatchObject({ sessionId: "sub-header" });
      // The daemon wakes it through continue_sub; the client must not do its own resume.
      const cmds = (await invokeCalls(page)).map((c) => c.cmd);
      expect(cmds).not.toContain("unfreeze_session");
      expect(cmds).not.toContain("start_session");
    });

    test("back restores the main chat with the same transcript node and the scroll kept", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await page.locator("#session-pane .session-messages .msg").first().waitFor();
      await page.waitForTimeout(600);
      const parked = await page.locator("#session-pane .session-messages").evaluate((el) => {
        (el as HTMLElement).dataset.brand = "main-transcript";
        el.scrollTop = 120;
        return el.scrollTop;
      });
      expect(parked).toBeGreaterThan(0);
      await page.waitForTimeout(150);

      await openSubFromList(page, "sub-footer");
      await expect(page.locator("#session-pane .session-messages")).not.toHaveAttribute("data-brand", "main-transcript");
      await backBtn(page).click();
      await expect(title(page)).toHaveText("cv-site");
      await expect(backBtn(page)).toHaveCount(0);
      // The retained pane, not a rebuild: the branded node is back, painted, and unscrolled-to-bottom.
      const messages = page.locator("#session-pane .session-messages");
      await expect(messages).toHaveAttribute("data-brand", "main-transcript");
      expect(Number(await messages.evaluate((el) => getComputedStyle(el).opacity))).toBe(1);
      await expect.poll(async () => messages.evaluate((el) => el.scrollTop)).toBeCloseTo(parked, -1);
    });

    test("going back from a sub leaves the main chat pinned to the bottom when it was", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER]);
      await openChat(page, "main");
      await page.locator("#session-pane .session-messages .msg").first().waitFor();
      await page.waitForTimeout(600);
      await openSubFromList(page, "sub-footer");
      await backBtn(page).click();
      await expect(title(page)).toHaveText("cv-site");
      await expect.poll(async () => page.locator("#session-pane .session-messages").evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
        .toBeLessThanOrEqual(64);
    });

    test("Ctrl+1 from a sub lands on the main chat, not a stranded sub", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, PLAIN]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await page.locator("body").click({ position: { x: 2, y: 2 } });
      await page.keyboard.press("Control+2");
      await expect(title(page)).toHaveText("Plain chat");
      await expect(backBtn(page)).toHaveCount(0);
      await expect(countBtn(page)).toHaveCount(0);
      await page.keyboard.press("Control+1");
      await expect(title(page)).toHaveText("cv-site");
      await expect(countBtn(page)).toHaveText("1");
    });

    test("Pin to sidemenu gives the sub a sidebar row and leaves it a sub of its main chat", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-header");
      await openChatSubmenu(page);
      await moveItem(page).click();
      await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "set_sub_pinned").length).toBe(1);
      expect((await invokeCalls(page)).find((c) => c.cmd === "set_sub_pinned")!.args).toMatchObject({ sessionId: "sub-header", pinned: true });
      expect((await invokeCalls(page)).filter((c) => c.cmd === "move_sub_to_sidebar")).toHaveLength(0);
      // A shortcut row appeared; the pane is still the sub's, with its back arrow.
      await expect(row(page, "sub-header")).toHaveCount(1);
      await expect(backBtn(page)).toBeVisible();
      await expect(title(page)).toHaveText("Header");
      // And it is still on the main chat's list: both subs remain.
      await openChat(page, "main");
      await expect(countBtn(page)).toHaveText("2");
      await openList(page);
      await expect(listRow(page, "sub-header")).toHaveCount(1);
      await expect(listRow(page, "sub-footer")).toHaveCount(1);
    });

    test("a list row's button opens that sub in a new window and moves nothing", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await openList(page);
      await listRow(page, "sub-footer").locator("[data-popout]").click();
      await expect.poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "detach_window").length).toBe(1);
      expect((await invokeCalls(page)).find((c) => c.cmd === "detach_window")!.args).toMatchObject({ sessionId: "sub-footer" });
      expect((await invokeCalls(page)).filter((c) => c.cmd === "move_sub_to_sidebar")).toHaveLength(0);
      await expect(row(page, "sub-footer")).toHaveCount(0);
      await expect(title(page)).toHaveText("cv-site");
      await expect(countBtn(page)).toHaveText("2");
    });

    test("a pinned sub offers Unpin, and unpinning takes its sidebar row away again", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await openChatSubmenu(page);
      await moveItem(page).click();
      await expect(row(page, "sub-footer")).toHaveCount(1);
      await openPaletteFor(page, "Unpin from sidemenu");
      await paletteRow(page, "Unpin from sidemenu").click();
      await expect(row(page, "sub-footer")).toHaveCount(0);
      expect((await invokeCalls(page)).filter((c) => c.cmd === "set_sub_pinned").map((c) => (c.args as { pinned: boolean }).pinned)).toEqual([true, false]);
    });

    test("a question the sub raises shows as a normal card while it is read in place", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await fireEvent(page, "question-requested", [askFrom("sub-footer", 2)]);
      await expect(page.locator("#prompt-card-host .prompt-card")).toBeVisible();
      await expect(page.locator("#prompt-card-host .prompt-card")).toContainText("Question 1?");
    });

    test("a card parked for the main chat's window comes up when a sub is opened", async ({ page }) => {
      test.skip(label === "phone", "the phone's question sheet covers the header that holds the list");
      await mount(page, size, [MAIN, FOOTER], [askFrom("sub-footer", 2)]);
      await openChat(page, "main");
      await openSubFromList(page, "sub-footer");
      await expect(page.locator("#prompt-card-host .prompt-card")).toBeVisible();
      await expect(page.locator("#prompt-card-host .prompt-card")).toContainText("Question 1?");
    });

    test("a daemon card's Open it opens that sub in the main chat's window", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await fireEvent(page, "subchat-open-requested", [{ display_session_id: "main", sub_id: "sub-header" }]);
      await expect(title(page)).toHaveText("Header");
      await expect(backBtn(page)).toBeVisible();
    });

    test("a second click on the count while the list is still loading closes it instead of opening twice", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      // The cards the list waits for arrive late, so both clicks land before it opens.
      await page.evaluate(() => {
        const tauri = (window as unknown as { __TAURI__: any }).__TAURI__;
        const orig = tauri.core.invoke;
        tauri.core.invoke = (cmd: string, args: any) =>
          cmd === "list_subchat_cards" ? new Promise((done) => setTimeout(() => done(orig(cmd, args)), 400)) : orig(cmd, args);
      });
      const cardReads = async () => (await invokeCalls(page)).filter((c) => c.cmd === "list_subchat_cards").length;
      const before = await cardReads();
      await countBtn(page).click();
      await countBtn(page).click();
      await page.waitForTimeout(900);
      await expect(page.locator(".sub-list-popover")).toHaveCount(0);
      expect((await cardReads()) - before, "the second click starts no second read").toBe(1);
      // One click still opens it, once.
      await countBtn(page).click();
      await page.locator(".sub-list-popover").waitFor();
      await expect(page.locator(".sub-list-popover")).toHaveCount(1);
      expect((await cardReads()) - before).toBe(2);
    });

    test("a sessions update while the list is still loading keeps the count button on", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, HEADER]);
      await openChat(page, "main");
      await page.evaluate(() => {
        const tauri = (window as unknown as { __TAURI__: any }).__TAURI__;
        const orig = tauri.core.invoke;
        tauri.core.invoke = (cmd: string, args: any) =>
          cmd === "list_subchat_cards" ? new Promise((done) => setTimeout(() => done(orig(cmd, args)), 1500)) : orig(cmd, args);
      });
      await countBtn(page).click();
      await expect(countBtn(page)).toHaveClass(/\bon\b/);
      await fireEvent(page, "instances-changed", [null]);
      await page.waitForTimeout(300);
      await expect(countBtn(page), "the button still reads as opening").toHaveClass(/\bon\b/);
      await page.locator(".sub-list-popover").waitFor({ timeout: 4000 });
    });

    test("an Open it for another chat's window is left alone", async ({ page }) => {
      await mount(page, size, [MAIN, FOOTER, PLAIN]);
      await openChat(page, "plain");
      await fireEvent(page, "subchat-open-requested", [{ display_session_id: "main", sub_id: "sub-footer" }]);
      await page.waitForTimeout(200);
      await expect(title(page)).toHaveText("Plain chat");
    });
  });
}

test.describe("view-harness / sub list (phone transport)", () => {
  test("the phone reads a sub in place, replies to it over REST, and pins it over the RPC", async ({ page }) => {
    await page.setViewportSize(PHONE);
    const sent: string[] = [];
    await page.route("**/api/sessions/*/send", async (route) => {
      sent.push(decodeURIComponent(new URL(route.request().url()).pathname.split("/")[3]!));
      await route.fulfill({ status: 200, body: "" });
    });
    const rpcMethods: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/api/rpc")) rpcMethods.push((r.postDataJSON() as { method: string }).method);
    });
    await mountViewPhone(page, { view: "sessions", invoke: invokeFor([MAIN, FOOTER, HEADER]) });
    await page.locator("#sessions-list li[data-session-id='main']").click();
    await expect(title(page)).toHaveText("cv-site");
    await expect(countBtn(page)).toHaveText("2");
    // A main chat's phone header is only the name and the menu; its subs are the Progress tab's cards,
    // which open one through the same in-place navigation the list row used.
    await expect(countBtn(page)).toBeHidden();
    await page.evaluate(async () => {
      const { subchatNavFor } = await import("/views/sessions/active-session.ts");
      await subchatNavFor(document.querySelector("#session-pane") as HTMLElement).open("sub-header");
    });
    await expect(backBtn(page)).toBeVisible();
    await expect(title(page)).toHaveText("Header");
    // The sub's own arrow leads the header on the phone.
    await expect(page.locator(".session-header .sub-back-btn")).toBeVisible();

    await page.locator(".session-composer > .composer-row .cc-typing-input").fill("hello sub");
    await page.locator(".session-composer > .composer-row .composer-send").click();
    await expect.poll(() => sent).toEqual(["sub-header"]);

    await capture(page, "sub-open-in-place-phone-transport");
    // The phone's ⋮ sheet carries the pin on its More page (no keyboard for the palette).
    await page.locator("#viewMoreBtn").click();
    await page.locator('.msheet [data-row="more"]').click();
    await page.locator('.msheet [data-rows="more"] .msheet-row', { hasText: "Pin to sidemenu" }).click();
    await expect.poll(() => rpcMethods).toContain("set_sub_pinned");
  });
});
