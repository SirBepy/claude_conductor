// Reviewed 2026-12-08 (a group's chat head has no corner badge): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-07 (the phone's Hidden chats and New chat stand under the stack behind a divider, and the bottom bar is navigation): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-06 (a chat waiting to become a main chat reads as one at once): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (the phone's lone head in the header wears no ring at rest, and Back closes the chat's menu): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04: a card header's asker is now the chat name alone, with the chat card on hover (from-hover.ts); nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-04 (the phone latest-message card and its folded head stack, review fixes included): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (Turn into main chat): chat-menu-items.ts offers it where no main chat covers the project and keeps Use subchats only on a main chat; nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-01 (project groups: a group's main chat draws the stack face and badge in the heads rail and a combined git chip in the statusbar, group-main-chat-face.view.spec.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs): the battery-absence test now also asserts the replacement, the model word on a head's hover card.
// Reviewed 2026-11-24: heads lost their model battery (words on the hover card); the rank-battery test asserts the glyph is gone and the corner test keeps the badge alone.
// Reviewed 2026-11-22 (Turn into a project, pc-1806 step 8): chat-menu-items.ts gained one menu item, shown only for a No project chat; nothing this spec asserts changed, and it passes in the run of every spec that depends on that file.
// Reviewed 2026-11-21 (put away, pc-1806 step 5): a project's main chat that the daemon put away (hidden_at) joins the Hidden view with a Paused badge, opens read-only, and its Close reads Put away; nothing this spec asserts changed (its chats carry no hidden_at), and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-16 (chat heads, pc-1769): a row is a 44px head; the title lines and the notch are gone (hover card and aria-label carry the title), and the head menu has no Freeze item (freezing is invisible now).
// asserts: src/views/sessions/chat-heads.ts, src/views/sessions/chat-menu-items.ts, src/views/sessions/chat-heads.css, src/views/sessions/sidebar-hover-card.ts
// Reviewed 2026-11-09: the sidebar right-click menu is a flat Copy PID / Freeze / Hide / Close list (chat-menu.ts buildRowMenuBlock); the right-click test asserts it.
import { test, expect } from "@playwright/test";
import { SESSIONS_BASE_INVOKE, sessionInstance, mountView } from "./harness";

// Drives the REAL sidebar, not markup strings: a "square" portrait can be
// 46x59 while every screenshot still looks plausible, so the asserts below
// measure rendered boxes.
//
// Todo 604: Classic deleted, Portrait won. This spec now covers Portrait
// only - the old Classic-vs-Portrait comparison tests are gone.

function instance(over: Parameters<typeof sessionInstance>[0] = {}) {
  return sessionInstance({
    cwd: "C:/Projects/claude_usage_in_taskbar", name: "Session card round six chips", ...over,
  });
}

const SESSIONS = [
  instance(),
  instance({ session_id: "s2", cwd: "C:/Projects/zng-app", name: "TruStage flag scope", model: "claude-sonnet-5" }),
];

async function mountSessions(page: import("@playwright/test").Page): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: { ...SESSIONS_BASE_INVOKE, list_instances: SESSIONS, get_active_sessions: SESSIONS },
  });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
}

test.describe("view-harness / chat row style", () => {
  test("a head carries no title text, names itself for a screen reader, and has no 3-dot button", async ({ page }) => {
    await mountSessions(page);
    const row = page.locator("#sessions-list li[data-session-id]").first();

    await expect(row).toHaveClass(/chat-head/);
    // The title and project name are the hover card's and the aria-label's, never text on the head.
    await expect(row).not.toContainText("Session card round six chips");
    await expect(row).toHaveAttribute("aria-label", "Session card round six chips, claude_usage_in_taskbar");
    // The menu is right-click, so the button must be gone entirely.
    await expect(row.locator(".session-row-menu-btn")).toHaveCount(0);
  });

  test("a head draws no model battery: the model and effort are words on the hover card", async ({ page }) => {
    await mountSessions(page);
    const rows = page.locator("#sessions-list li[data-session-id]");
    expect(await rows.count()).toBeGreaterThan(1);
    await expect(page.locator("#sessions-list .chat-head-battery, #sessions-list .session-model-battery, #sessions-list [class*='ph-battery']")).toHaveCount(0);
    // The model is a word on the hover card (shared/model-name's label), off the dot badges so the card opens.
    const second = rows.nth(1);
    const box = (await second.boundingBox())!;
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await expect(page.locator(".cc-row-card")).toContainText("Sonnet");
  });

  test("the face is a circle with no ring over it, and the project badge sits in the bottom-left corner", async ({ page }) => {
    await mountSessions(page);
    const row = page.locator("#sessions-list li[data-session-id]").first();

    const box = await row.evaluate((li) => {
      const rect = (sel: string) => li.querySelector(sel)!.getBoundingClientRect();
      const mid = (sel: string) => {
        const r = rect(sel);
        return { x: Math.round((r.left + r.width / 2) * 100) / 100, y: Math.round((r.top + r.height / 2) * 100) / 100 };
      };
      const face = rect(".chat-head-face");
      const portrait = li.querySelector(".chat-head-portrait")!;
      return {
        w: Math.round(face.width), h: Math.round(face.height),
        portraitRadius: getComputedStyle(portrait).borderRadius,
        rings: li.querySelectorAll(".avatar-ring").length,
        faceMid: mid(".chat-head-face"), badge: mid(".chat-head-badge"),
      };
    });

    // Circle, not square-with-corners: the face is a bounding-box square and the picture resolves full-round.
    expect(box.w).toBe(box.h);
    expect(box.portraitRadius).toBe("50%");
    // A head draws no status ring over its face.
    expect(box.rings).toBe(0);
    // The badge sits on the bottom edge, left of the face's centre.
    expect(box.badge.y).toBeGreaterThan(box.faceMid.y);
    expect(box.badge.x).toBeLessThan(box.faceMid.x);
  });

  test("a head has no status dot and no left-edge stripe", async ({ page }) => {
    await mountSessions(page);
    const row = page.locator("#sessions-list li[data-session-id]").first();
    await row.evaluate((li) => li.classList.add("needs-attention", "is-rate-limited"));

    // No dot and no ring: the one number in the corner is the status signal.
    await expect(row.locator(".avatar-status-dot")).toHaveCount(0);

    // needs-attention/rate-limited no longer paint a left-edge box-shadow/::before
    // on portrait rows.
    const stripes = await row.evaluate((li) => {
      const s = getComputedStyle(li);
      const before = getComputedStyle(li, "::before");
      return { boxShadow: s.boxShadow, beforeContent: before.content };
    });
    // A head keeps its resting box-shadow layers (the open chat ring, all zero-width at rest);
    // what must not exist is a painted stripe, so every length in it is 0.
    expect([...stripes.boxShadow.matchAll(/-?\d+(?:\.\d+)?px/g)].every((m) => parseFloat(m[0]) === 0)).toBe(true);
    // No ::before is generated at all ("none" or "normal" depending on the engine).
    expect(["none", "normal"]).toContain(stripes.beforeContent);
  });

  test("right-click opens the flat three-item head menu, with no Freeze item", async ({ page }) => {
    await mountSessions(page);
    await page.locator("#sessions-list li[data-session-id]").first().click({ button: "right" });
    await expect(page.locator(".session-ctx-menu")).toBeVisible();
    await expect(page.locator(".session-ctx-menu .smore-item")).toHaveText(["Copy PID", "Hide chat", "Close session"]);
  });
});
