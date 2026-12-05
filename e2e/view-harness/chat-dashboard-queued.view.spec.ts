// Reviewed 2026-12-05 (pc-1929, plain-chat look and the Detailed / Normal view): run in the full view-harness after the change and passes.
// Reviewed 2026-12-05 (one Plan and Done line per named feature, features-model.ts): this spec names no feature, so nothing it asserts changed, and it passes.
// Reviewed 2026-12-05 (the old Done card, its sub avatars, the Plan card's sub-count foot and their test switch were deleted): nothing this spec asserts changed, run after it and passing.
// asserts: src/views/sessions/chat-dashboard/features-card.ts, src/views/sessions/chat-dashboard/features-waits.ts, src/views/sessions/chat-dashboard/features-html.ts, src/views/sessions/chat-dashboard/features-card.css, src/shared/chat/dashboard/features-model.ts, src/views/sessions/main-chat.ts, src/views/sessions/chat-dashboard/subs-source.ts
import { test, expect, type Page } from "@playwright/test";
import { capture, mountView, SESSIONS_BASE_INVOKE, sessionInstance, userMsg } from "./harness";

// The Plan card's Queued section: the lines that wait, folded under the running ones, and who waits
// for whom shown by pointing at a line.

const CWD = "C:/Projects/cv-site";
const MIN = 60_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) => sessionInstance({ session_id: id, name, pid, cwd: CWD, ...over });
const sub = (id: string, name: string, pid: number, minutes: number, over: Over = {}) =>
  chat(id, name, pid, { subchat_of: "main", busy: false, awaiting: null, started_at: ago(minutes * MIN), ...over });
const progress = (extra: Record<string, unknown>) => ({ plan: null, state_since: null, ...extra }) as never;

const MAIN = chat("main", "Conductor", 101);
const LOST = sub("sub-lost", "Sub message lost", 102, 1, { busy: true, progress: progress({}) });
const HEADER = sub("sub-header", "Header rename", 103, 25, { frozen: true, progress: progress({}) });
const GATE = sub("sub-gate", "Release gate dec4", 104, 30, { progress: progress({ declared_wait: "Sub message lost", declared_wait_on: "sub-lost" }) });
const PHONE = sub("sub-phone", "Phone pages polish", 105, 0, { started_at: null as never, progress: progress({ waiting_for: "waiting for Release gate dec4", waits_on: ["sub-gate"] }) });
const MAC = sub("sub-mac", "Mac build check", 106, 12, { local_task_running: true, progress: progress({ declared_wait: "the CI run on master" }) });
const SESSIONS = [MAIN, LOST, HEADER, GATE, PHONE, MAC];

async function openMain(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mountView(page, {
    view: "sessions", chatView: "dashboard",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: SESSIONS, get_active_sessions: SESSIONS, list_subchats_on: ["main"],
      load_history_page: { events: [userMsg("ship it")], oldest_seq: 0, newest_seq: 1, has_more: false },
      load_dashboard_digest: { events: [] }, list_subchat_cards: [], list_done_history: { subs: [], total: 0 },
      get_sub_brief: { brief: { task: "t", goal: "g", done_when: "d" } }, list_previews: [],
    },
  });
  await page.locator(`#sessions-list li[data-session-id="main"]`).click();
  await page.locator("#session-pane .cdash-plan .pf-qhd").waitFor();
}

const plan = (page: Page) => page.locator("#session-pane .cdash-plan");
const line = (page: Page, name: string) => plan(page).locator(".pf-feat").filter({ has: page.locator(".pf-title", { hasText: name }) });
const settled = (page: Page) => expect.poll(() => plan(page).evaluate((e) => e.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length)).toBe(0);
const background = (page: Page, name: string) => line(page, name).locator(".pf-row").evaluate((e) => getComputedStyle(e).backgroundColor);

test.describe("chat dashboard / the Plan card's Queued section", () => {
  test("folded under the running lines, and a click unfolds it with motion", async ({ page }) => {
    await openMain(page);
    await expect(plan(page).locator(".pf-list > .pf-feat .pf-title")).toHaveText(["Header rename", "Sub message lost"]);
    await expect(plan(page).locator(".pf-qhd")).toHaveText("Queued3");
    await expect(line(page, "Release gate dec4")).toBeHidden();
    await settled(page);
    await capture(plan(page), "queued-folded");
    const height = () => plan(page).locator(".pf-qwrap").evaluate((e) => e.getBoundingClientRect().height);
    expect(await height()).toBe(0);
    // The height travels: a frame between the click and the end is part way.
    const midway = await plan(page).evaluate(async (e) => {
      e.querySelector<HTMLElement>(".pf-qhd")!.click();
      const wrap = e.querySelector<HTMLElement>(".pf-qwrap")!;
      const run = wrap.getAnimations().find((a) => (a as CSSTransition).transitionProperty === "grid-template-rows")!;
      run.pause();
      run.currentTime = Number(run.effect!.getTiming().duration) / 3;
      const h = wrap.getBoundingClientRect().height;
      run.play();
      return h;
    });
    await settled(page);
    const full = await height();
    expect(midway).toBeGreaterThan(0);
    expect(midway).toBeLessThan(full);
    await expect(plan(page).locator(".pf-queue .pf-title")).toHaveText(["Release gate dec4", "Mac build check", "Phone pages polish"]);
    await expect(plan(page).locator(".pf-queue .pf-when")).toHaveCount(0);
  });

  test("reduced motion fades the section in instead of sliding it", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openMain(page);
    const moving = await plan(page).evaluate((e) => {
      e.querySelector<HTMLElement>(".pf-qhd")!.click();
      const wrap = e.querySelector<HTMLElement>(".pf-qwrap")!;
      return { properties: wrap.getAnimations().map((a) => (a as CSSTransition).transitionProperty), height: wrap.getBoundingClientRect().height };
    });
    expect(moving.properties).toContain("opacity");
    // Full height at once: nothing travels.
    await settled(page);
    expect(moving.height).toBe(await plan(page).locator(".pf-qwrap").evaluate((e) => e.getBoundingClientRect().height));
  });

  test("pointing at a waiting line lights what it waits for, with an amber tint and no edge or fading", async ({ page }) => {
    await openMain(page);
    await plan(page).locator(".pf-qhd").click();
    await settled(page);
    const rest = await background(page, "Sub message lost");
    await line(page, "Release gate dec4").locator(".pf-title").hover();
    await expect(line(page, "Sub message lost")).toHaveClass(/is-lit/);
    await expect(plan(page).locator(".pf-feat.is-lit")).toHaveCount(1);
    await expect.poll(() => background(page, "Sub message lost")).not.toBe(rest);
    await settled(page);
    const lit = line(page, "Sub message lost").locator(".pf-row");
    await expect(lit).toHaveCSS("box-shadow", "none");
    await expect(lit).toHaveCSS("border-left-width", "0px");
    await expect(line(page, "Header rename")).toHaveCSS("opacity", "1");
    await capture(plan(page), "queued-hover-waiting");
  });

  test("pointing at a running line shows who is queued up after it, on the folded row too", async ({ page }) => {
    await openMain(page);
    await line(page, "Sub message lost").locator(".pf-title").hover();
    await expect(plan(page).locator(".pf-qhd")).toHaveClass(/is-lit/);
    await expect(plan(page).locator(".pf-qnext")).toHaveText("Next: Release gate dec4");
    await settled(page);
    await capture(plan(page), "queued-hover-folded");
    await plan(page).locator(".pf-qhd").click();
    await settled(page);
    await line(page, "Sub message lost").locator(".pf-title").hover();
    await expect(line(page, "Release gate dec4")).toHaveClass(/is-lit/);
    await expect(plan(page).locator(".pf-qhd")).not.toHaveClass(/is-lit/);
    await settled(page);
    await capture(plan(page), "queued-hover-running");
  });

  test("a wait outside the app is named in a tip, and an opened waiting chat says it", async ({ page }) => {
    await openMain(page);
    await plan(page).locator(".pf-qhd").click();
    await settled(page);
    await line(page, "Mac build check").locator(".pf-title").hover();
    const tip = plan(page).locator(".pf-wtip");
    await expect(tip).toHaveText("Waits for the CI run on master");
    await settled(page);
    // Inside the card, above its line.
    const [t, p, r] = [(await tip.boundingBox())!, (await plan(page).boundingBox())!, (await line(page, "Mac build check").boundingBox())!];
    expect(t.x).toBeGreaterThanOrEqual(p.x);
    expect(t.x + t.width).toBeLessThanOrEqual(p.x + p.width);
    expect(t.y).toBeLessThan(r.y);
    await capture(plan(page), "queued-tip");
    // The chat's own hover card says the wait there, so the tip steps aside.
    await line(page, "Mac build check").locator(".pf-ti").hover();
    await expect(page.locator(".sx-hover-card")).toContainText("Waits for the CI run on master");
    await expect(tip).toHaveCount(0);
    await line(page, "Mac build check").locator(".pf-title").hover();
    await expect(tip).toHaveCount(1);
    await line(page, "Release gate dec4").locator(".pf-title").click();
    await expect(tip).toHaveCount(0);
    // A chat with no steps opens on Chat; its Steps view says what it waits for.
    await expect(plan(page).locator(".pf-card .pf-dd-view")).toHaveText("Chat");
    await plan(page).locator(".pf-card .pf-dd-view").click();
    await page.locator(".pf-pop .pf-pop-n", { hasText: "Steps" }).click();
    await expect(plan(page).locator(".pf-card .pf-in")).toContainText("Waits for Sub message lost");
  });
});
