// Reviewed 2026-12-08 (chats by project: the shutdown pill splits into two buttons, the phone header gains a list button, the sidebar announces each render): nothing this spec asserts changed, run after it and passing.
// Reviewed 2026-12-08 (one account tag on a group main chat, no GROUP word pill): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-08 (a repo group's face is its home repo's icon, the stack icon without one): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (a switch to main chat that waits for the chat's work to end, and the open header following it in place): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-06 (the phone ⋮ opens a bottom sheet and stands in an open chat only, so the list header keeps it hidden): the re-home test asserts it attached, the rest is unchanged.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the phone draws a main chat as three swipe pages under a name-and-menu header): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-01 (project groups, step 6: a group main chat's header gained an account chip, the Drafts list a repo chip): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-25 (model and effort are words, not battery glyphs; the desktop chat header is one line with one text chip): nothing this spec asserts changed, and it passes in the full view-suite run.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu and the effort battery colours change nothing this spec asserts; its failing test also fails on HEAD without these changes.
// Reviewed 2026-11-05: a main chat waiting for its subs to close stays in Main chats with an hourglass, the sub list orders Finished by finish time, a sub header wears its list initials and the all-finished card names unmerged subs; this spec asserts none of those and it passes.
// Reviewed 2026-10-25 (project dashboard moved into new-chat drafts and a page opened from the chat header's project name; the Projects tab, Projects page and project page are gone): this spec drives none of those surfaces and passed after the change, so its contract is unaffected.
// Reviewed 2026-10-29: session-header.ts gained playTextSwap() (a draft's title crossfade on its first send); this spec never calls it, so its contract is unaffected.
// Reviewed 2026-10-22: session-header.ts lost its `.code-mode-btn` (Code mode moved to the FAB menu) and its model/effort became icons; this spec asserts only the lead/trail slots, avatar, title and `.meta-proj`, so its contract is unaffected.
// Reviewed 2026-10-08: session-header.ts gained setMirrored() (hides the `</>` Code mode button for a mirrored chat); never called by this spec, so its existing header behavior is unchanged.
// Reviewed 2026-10-23: session-header.ts's model/effort markup changed again (words on desktop, rank battery + short effort on the phone); this spec asserts only the lead/trail slots, avatar, title and `.meta-proj`, so its contract is unaffected.
// Reviewed 2026-10-13 (G10 follow-up, docs/multi-machine.md): setMirrored() was removed again - Code mode's reads now proxy to a mirrored chat's owning peer instead of being hidden, so the `</>` button is never hidden. Never called by this spec either way. Re-ran this spec file directly (`npx playwright test e2e/view-harness/mobile-preview.view.spec.ts`): 16/16 pass.
// Reviewed 2026-10-18: session-header.ts's setRemote() (the "Started from phone" badge) was removed outright - this spec never asserted that badge, so its contract is unaffected.
// Reviewed 2026-10-20 (Mac-mirrored project icon fix): session-header.ts's SessionHeaderBindOpts/setAvatar gained an optional `machineId` so the project-face badge can ask a peer's filesystem instead of this one's; never set by this spec's fixtures, so output is unchanged.
import { test, expect, type Page } from "@playwright/test";
import { mountSessionsLayout, mountView } from "./harness";

// Joe, 2026-09-04: preview on a phone is a full-screen cover, opened from the
// chat pane's FAB dial and closed by its window's X. It replaced a
// scroll-snap pager whose bottom tab bar existed only to be a swipe surface
// the preview iframe could not swallow.

const PHONE = { width: 390, height: 780 };

async function mountPhone(page: Page, opts: { fab?: boolean } = {}): Promise<void> {
  await mountView(page, { invoke: { list_previews: [] } });
  // Joe's own list is switched off for now; the shared-window test below opens it.
  await page.evaluate(async () => { (await import("/shared/user-todos-switch.ts")).userTodosSwitch.shown = true; });
  await mountSessionsLayout(page, { header: true, fab: opts.fab });
}

const PREVIEW = '.pw-window[data-active="preview"]';
const railBox = (page: Page) => page.locator(PREVIEW).boundingBox();

test("the rail stays closed until something opens it", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);

  await expect(page.locator(PREVIEW)).toBeHidden();
  await expect(page.locator(".session-pane")).toBeVisible();
  // The bar and its snap pages are gone, not merely hidden.
  await expect(page.locator(".mobile-tabbar")).toHaveCount(0);
  const overflowX = await page.evaluate(
    () => getComputedStyle(document.querySelector(".sessions-layout")!).overflowX,
  );
  expect(overflowX).not.toBe("auto");
});

test("an open rail covers the whole phone screen", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });

  await page.locator(".fab-dial-fab").click();
  await page.locator('[data-dial="preview"]').click();

  const box = (await railBox(page))!;
  expect(Math.round(box.width)).toBe(PHONE.width);
  expect(Math.round(box.x)).toBe(0);

  // Hit-testing, not visibility: the FAB is still laid out under the cover, so
  // only elementFromPoint proves the rail's z-index actually cleared
  // .fab-dial-host's 30 in the shared stacking context.
  const coversFab = await page.evaluate(() => {
    const fab = document.querySelector<HTMLElement>(".fab-dial-fab")!.getBoundingClientRect();
    const hit = document.elementFromPoint(fab.x + fab.width / 2, fab.y + fab.height / 2);
    return !!hit?.closest('.pw-window[data-active="preview"]');
  });
  expect(coversFab).toBe(true);
});

test("the FAB dial opens preview and its window's X is the way back", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });

  await page.locator(".fab-dial-fab").click();
  await page.locator('[data-dial="preview"]').click();
  await expect(page.locator('[data-tab-body="preview"]')).toBeVisible();

  // Without the bar the cover would be a dead end.
  await expect(page.locator(`${PREVIEW} .pw-bar`)).toBeVisible();
  // Pop-out would open an OS window on the machine the phone is driving.
  await expect(page.locator(`${PREVIEW} [data-pw-act="popout"]`)).toBeHidden();
  await page.locator(`${PREVIEW} [data-pw-act="close"]`).click();

  await expect(page.locator(PREVIEW)).toBeHidden();
  await expect(page.locator(".fab-dial-fab")).toBeVisible();
});

async function openPreview(page: Page): Promise<void> {
  await page.locator(".fab-dial-fab").click();
  await page.locator('[data-dial="preview"]').click();
  await expect(page.locator('[data-tab-body="preview"]')).toBeVisible();
}

// Joe, 2026-10-05: the bar moves to the bottom, in thumb reach, and a
// sideways swipe on it goes back to the chat.
test("the preview cover's bar sits at the bottom of the screen", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });
  await openPreview(page);

  const bar = (await page.locator(`${PREVIEW} .pw-bar`).boundingBox())!;
  const body = (await page.locator(`${PREVIEW} .pw-body`).boundingBox())!;
  expect(bar.y).toBeGreaterThanOrEqual(body.y + body.height - 1);
  expect(Math.round(bar.y + bar.height)).toBe(PHONE.height);
});

test("a sideways swipe on the bar closes preview back to the chat", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });
  await openPreview(page);

  const bar = (await page.locator(`${PREVIEW} .pw-bar`).boundingBox())!;
  const y = bar.y + bar.height / 2;
  await page.mouse.move(60, y);
  await page.mouse.down();
  await page.mouse.move(260, y, { steps: 8 });
  await page.mouse.up();

  await expect(page.locator(PREVIEW)).toBeHidden();
  await expect(page.locator(".fab-dial-fab")).toBeVisible();
});

test("a short swipe on the bar snaps back and leaves preview open", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });
  await openPreview(page);

  const bar = (await page.locator(`${PREVIEW} .pw-bar`).boundingBox())!;
  const y = bar.y + bar.height / 2;
  await page.mouse.move(60, y);
  await page.mouse.down();
  await page.mouse.move(100, y, { steps: 4 });
  await page.mouse.up();

  await expect(page.locator(PREVIEW)).toBeVisible();
  const box = (await railBox(page))!;
  expect(Math.round(box.x)).toBe(0);
});

// Joe, 2026-10-05: no floating sheet or split on a phone - every panel gets
// the same full-screen cover as Preview.
test("a non-preview panel also opens as a full cover with its bar at the bottom", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });
  await page.locator(".fab-dial-fab").click();
  await page.locator('[data-dial="todos"]').click();

  const win = page.locator('.pw-window[data-active="todos"]');
  await expect(win).toBeVisible();
  const box = (await win.boundingBox())!;
  const pane = (await page.locator(".session-pane").boundingBox())!;
  expect(Math.round(box.x)).toBe(0);
  expect(Math.round(box.width)).toBe(PHONE.width);
  expect(Math.round(box.y)).toBe(Math.round(pane.y));
  expect(Math.round(box.height)).toBe(Math.round(pane.height));
  const bar = (await win.locator(".pw-bar").boundingBox())!;
  expect(Math.round(bar.y + bar.height)).toBe(Math.round(box.y + box.height));
});

test("hardware back closes the preview cover", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });
  await openPreview(page);

  await page.evaluate(async () => {
    const back = await import("/shared/back-button.ts");
    back.handleBack();
  });
  await expect(page.locator(PREVIEW)).toBeHidden();
});

test("the transcript keeps its scroll position across a trip to preview", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page, { fab: true });

  // Covering rather than swapping is the whole reason for position:absolute -
  // a display:none pane would come back scrolled to the top.
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#session-pane")!;
    const list = document.createElement("div");
    list.id = "spec-scroller";
    list.style.cssText = "flex:1;overflow-y:auto";
    list.innerHTML = "<div style='height:3000px'></div>";
    pane.appendChild(list);
    list.scrollTop = 900;
  });

  await page.locator(".fab-dial-fab").click();
  await page.locator('[data-dial="preview"]').click();
  await expect(page.locator('[data-tab-body="preview"]')).toBeVisible();
  await page.locator(`${PREVIEW} [data-pw-act="close"]`).click();

  const top = await page.evaluate(() => document.querySelector("#spec-scroller")!.scrollTop);
  expect(top).toBe(900);
});

test("the phone header drops the static Chats title and the quota dials", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);

  await expect(page.locator(".view-sessions .view-header h2")).toBeHidden();
  await expect(page.locator("#usage-dial-host")).toBeHidden();
});

// ── Header merge (todo 702) ───────────────────────────────────────────────

/** Adds the pane header the merge relocates into, then runs the merge. */
async function withPaneHeader(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { SessionHeader } = await import("/views/sessions/session-header.ts");
    const merge = await import("/views/sessions/mobile-header-merge.ts");
    const header = new SessionHeader({ title: "204 tiles swept", meta: "zng-app" });
    document.querySelector("#session-pane")!.prepend(header.el);
    merge.applyHeaderMerge();
  });
}

test("the phone collapses to ONE header band, with the kebab in it", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);
  await withPaneHeader(page);

  await expect(page.locator(".session-header-trail > #viewMoreBtn")).toBeAttached();
  // The band it came from is now redundant, so it goes.
  await expect(page.locator(".view-sessions .view-header")).toBeHidden();
});

test("the character art and project name survive the merge", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);
  await withPaneHeader(page);

  // Joe was explicit that these had to stay.
  await expect(page.locator(".session-header .session-header-avatar-wrap")).toBeVisible();
  // `.meta` also wraps the model/effort block (6fc6edd4), whose hidden `·`
  // separator still lands in textContent. The project name is `.meta-proj`.
  await expect(page.locator(".session-header .meta-proj")).toHaveText("zng-app");
  await expect(page.locator(".session-header .title")).toContainText("204 tiles swept");
});

test("the buttons go home when the viewport grows back to desktop", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);
  await withPaneHeader(page);

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.evaluate(async () => {
    const merge = await import("/views/sessions/mobile-header-merge.ts");
    merge.applyHeaderMerge();
  });

  await expect(page.locator(".view-header > #viewMoreBtn")).toBeAttached();
  await expect(page.locator(".session-header-trail > #viewMoreBtn")).toHaveCount(0);
  await expect(page.locator(".view-sessions .view-header")).toBeVisible();
});

test("going back to the list puts the kebab back in the list's own header", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);
  await page.evaluate(async () => {
    const merge = await import("/views/sessions/mobile-header-merge.ts");
    merge.initHeaderMerge(document.querySelector(".view-sessions")!);
  });
  await withPaneHeader(page);
  await expect(page.locator(".session-header-trail > #viewMoreBtn")).toBeAttached();

  // The pane header is only hidden in list mode, so without the re-home the
  // kebab stayed parked in it and the list header had no menu.
  await page.evaluate(() => document.querySelector(".view-sessions")!.setAttribute("data-mobile-pane", "list"));

  // Home again, though the list shows no ⋮ of its own: the button opens an open chat's sheet.
  await expect(page.locator(".view-header > #viewMoreBtn")).toBeAttached();
  await expect(page.locator(".session-header-trail > #viewMoreBtn")).toHaveCount(0);
});

test("a failed merge degrades to the old layout rather than losing the kebab", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mountPhone(page);
  // No pane header mounted, so the merge has nowhere to relocate into. The
  // :has() gate must therefore leave .view-header on screen.
  await page.evaluate(async () => {
    const merge = await import("/views/sessions/mobile-header-merge.ts");
    merge.applyHeaderMerge();
  });

  await expect(page.locator(".view-sessions .view-header")).toBeVisible();
  await expect(page.locator("#viewMoreBtn")).toBeAttached();
});

test("desktop keeps the side-by-side split: Preview shrinks the chat instead of covering it", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await mountPhone(page, { fab: true });

  const SPLIT = '.sp-panel[data-active="preview"]';
  await expect(page.locator(SPLIT)).toBeHidden();
  await expect(page.locator(".view-sessions .view-header h2")).toBeVisible();

  // Desktop has no FAB: the split's icon strip carries every dial entry.
  await expect(page.locator(".fab-dial-fab")).toHaveCount(0);
  await page.locator('.sp-tab[data-sp-k="preview"]').click();
  // Desktop's split (split-panels/), not the phone's cover.
  await expect(page.locator(SPLIT)).toBeVisible();
  await expect(page.locator(PREVIEW)).toHaveCount(0);

  const rail = (await page.locator(SPLIT).boundingBox())!;
  // The chat column is the pane's content box; the split is its padding.
  const chatRight = await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>(".session-pane")!;
    return pane.getBoundingClientRect().right - parseFloat(getComputedStyle(pane).paddingRight);
  });
  expect(chatRight).toBeLessThanOrEqual(rail.x + 1);
});
