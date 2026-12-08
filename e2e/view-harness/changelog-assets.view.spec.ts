// Reviewed 2026-12-08 (0.2.170 entry): its capture tests were added and run alone (-g 0.2.170).
// Reviewed 2026-12-08 (the Recap window is gone: its 0.2.169 capture test was removed, the released picture stays): not run, capture-only.
// Reviewed 2026-12-07 (toasts and the missed panel moved to the top right, each with a close x): nothing this spec asserts changed.
// Reviewed 2026-12-07 (0.2.169 entry): its capture tests were added and run alone (-g 0.2.169).
// Reviewed 2026-12-07 (a question card can carry the chat's reply as a first slide, and the Feed keeps it dismissed): what this spec asserts is unchanged, and it passes.
// Reviewed 2026-12-04 (0.2.168 entry gained the resolved-message card): its capture test was added and run alone.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-03 (shared message field: every box is one component, Send only sends, attachments sit inside the field): capture-only (CC_CHANGELOG_SHOTS) and not run, because it rewrites the pictures of past releases.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// A right-click on the enlarged picture opens the shared image menu (src/shared/image-menu).
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-12-01 (pc-1865: schedule items gain a main_chat kind and an on/off switch): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-01 (project groups, step 7: project settings rows gained from-group tags and a Broker services row): nothing this spec asserts changed, and it passes.
// asserts: src/changelog/entries.ts
// Rechecked with the project Browser setting (2026-12-08): this contract is unchanged.
import { test, expect, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { conductorHistory, conductorSnapshot } from "./project-dashboard-fixtures";
import { assistantMsg, fireEvent, installFeedMarks, mountView, mountViewPhone, openPaletteFor, paletteRow, SESSIONS_BASE_INVOKE, sessionInstance, userMsg } from "./harness";

// Regenerates the pictures the in-app "What's new" panel shows
// (src/changelog/img/<version>/). They are shots of the REAL UI mounted through
// the view harness, never mockups. Capture-only, gated like the other shot specs:
//   $env:CC_CHANGELOG_SHOTS=1; pnpm exec playwright test changelog-assets --workers=1
// then `git add src/changelog/img`. Each shot is cropped to 16:10, the ratio of
// `.wn-shot`, so the card shows all of it. docs/architecture/release-shape.md (What's new section).
const IMG = path.join(process.cwd(), "src", "changelog", "img");
const RATIO = 1.6;

/** Crops to a 16:10 window centred on `target`, padded, never past the page. */
async function shoot(page: Page, target: Locator, version: string, name: string, pad = 28): Promise<void> {
  const box = await target.boundingBox();
  if (!box) throw new Error(`no box for ${name}`);
  const vp = page.viewportSize()!;
  let w = box.width + pad * 2;
  let h = box.height + pad * 2;
  if (w / h < RATIO) w = h * RATIO; else h = w / RATIO;
  w = Math.min(w, vp.width);
  h = w / RATIO;
  const x = Math.max(0, Math.min(vp.width - w, box.x + box.width / 2 - w / 2));
  const y = Math.max(0, Math.min(vp.height - h, box.y + box.height / 2 - h / 2));
  await page.screenshot({ path: path.join(IMG, version, `${name}.png`), clip: { x, y, width: w, height: h } });
}

/** Like `shoot`, around several boxes at once (a surface and the menu it opened). */
async function shootUnion(page: Page, boxes: { x: number; y: number; width: number; height: number }[], version: string, name: string, pad: number): Promise<void> {
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  const vp = page.viewportSize()!;
  let w = right - left + pad * 2;
  let h = bottom - top + pad * 2;
  if (w / h < RATIO) w = h * RATIO; else h = w / RATIO;
  w = Math.min(w, vp.width);
  h = w / RATIO;
  const x = Math.max(0, Math.min(vp.width - w, (left + right) / 2 - w / 2));
  const y = Math.max(0, Math.min(vp.height - h, (top + bottom) / 2 - h / 2));
  await page.screenshot({ path: path.join(IMG, version, `${name}.png`), clip: { x, y, width: w, height: h } });
}

const acc = (id: string, label: string, colour: string, icon: string, kind: "subscription" | "api_credit") => ({
  id, label, colour, icon, config_dir: "", chrome_profile_dir: "",
  email: "joe@example.com", org_uuid: "org-1", subscription_tier: kind === "api_credit" ? "" : "claude_max",
  created_at: "2026-01-01T00:00:00Z", fleet_eligible: false, kind,
});
const hoursAhead = (h: number): string => new Date(Date.now() + h * 3_600_000).toISOString();
const usage = (id: string, session: number, weekly: number) => ({
  account_id: id, captured_at: new Date().toISOString(),
  five_hour: { utilization: session, resets_at: hoursAhead(0.9) },
  seven_day: { utilization: weekly, resets_at: hoursAhead(90) },
});

test.describe("@changelog-assets", () => {
  test.skip(!process.env.CC_CHANGELOG_SHOTS, "capture-only, run it with CC_CHANGELOG_SHOTS=1");

  test("0.2.157 lightbox gallery", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page);
    await page.evaluate(async () => {
      const lightbox = await import("/shared/chat/lightbox.ts");
      const model = await import("/shared/chat/lightbox-gallery-model.ts");
      // Pictures with some content in them, so the shot reads as photos and not flat colour.
      const palettes = [["#1e3a8a", "#38bdf8"], ["#7c2d12", "#fbbf24"], ["#14532d", "#86efac"], ["#581c87", "#f0abfc"]];
      const items = palettes.map(([a, b], i) => {
        const canvas = document.createElement("canvas");
        canvas.width = 960;
        canvas.height = 600;
        const ctx = canvas.getContext("2d")!;
        const sky = ctx.createLinearGradient(0, 0, 0, 600);
        sky.addColorStop(0, a!);
        sky.addColorStop(1, b!);
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, 960, 600);
        ctx.fillStyle = "rgba(0,0,0,0.35)";
        ctx.beginPath();
        ctx.moveTo(0, 600);
        ctx.lineTo(0, 430);
        ctx.lineTo(240, 300);
        ctx.lineTo(430, 400);
        ctx.lineTo(650, 250);
        ctx.lineTo(960, 420);
        ctx.lineTo(960, 600);
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.85)";
        ctx.beginPath();
        ctx.arc(700 - i * 90, 130, 46, 0, Math.PI * 2);
        ctx.fill();
        return { type: "image" as const, mime: "image/png", base64: canvas.toDataURL("image/png").split(",")[1]!, filename: `photo-${i + 1}.png` };
      });
      lightbox.openLightbox(items[1]!, null, model.galleryOfItems(items, 1));
    });
    await expect(page.locator(".lightbox-slide img")).toBeVisible();
    await expect(page.locator(".lightbox-counter")).toHaveText("2 / 4");
    await page.mouse.move(640, 400);
    await page.waitForTimeout(500);
    // The dev-only TEST BUILD strip would sit on top of the counter.
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    await page.screenshot({ path: path.join(IMG, "0.2.157", "lightbox-gallery.png") });
  });

  test("0.2.157 question card keeps its place", async ({ page }) => {
    const session = sessionInstance();
    await page.setViewportSize({ width: 1280, height: 640 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    await page.locator("#session-pane .session-composer").waitFor();
    const features = ["Dark theme", "Offline mode", "Share sheet", "Keyboard shortcuts", "Export to PDF", "Search history", "Saved filters", "Sync across devices", "Custom icons", "Usage report"];
    await page.evaluate(async (labels) => {
      const qm = await import("/views/sessions/permission-modal/index.ts");
      qm.handleQuestionRequested({
        id: "q-1", session_id: "s1",
        questions: [{
          question: "Which features should ship in this release?", header: "Features", multiSelect: true,
          options: labels.map((label, i) => ({ label, description: i % 2 ? "Small change, mostly copy and spacing." : "Needs the new store and a settings row." })),
        }] as never,
      });
    }, features);
    const card = page.locator(".prompt-card");
    await card.waitFor();
    await page.waitForTimeout(500);
    // Scroll the card body down, pick two options there: the card must stay where it is.
    await page.evaluate(() => { document.querySelector<HTMLElement>(".prompt-card__body")!.scrollTop = 140; });
    const opts = page.locator('.prompt-panel[data-panel="0"] .prompt-q__opts label');
    await opts.nth(5).click();
    await opts.nth(6).click();
    await page.waitForTimeout(500);
    expect(await page.locator(".prompt-card__body").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.addStyleTag({ content: "body { visibility: hidden !important; } .prompt-card, .prompt-card * { visibility: visible; }" });
    await shoot(page, card, "0.2.157", "question-keeps-place", 20);
  });

  test("0.2.157 chat head badge", async ({ page }) => {
    const CWD = "C:/Projects/cv-site";
    const chats = [
      sessionInstance({ session_id: "main", name: "CV redesign", pid: 101, cwd: CWD }),
      sessionInstance({ session_id: "sub-a", name: "Footer", pid: 102, cwd: CWD, subchat_of: "main", busy: true, awaiting: null }),
      sessionInstance({ session_id: "plain", name: "Plain chat", pid: 105, cwd: CWD, awaiting: null }),
      sessionInstance({ session_id: "calm", name: "Calm chat", pid: 106, cwd: CWD, awaiting: null }),
      sessionInstance({ session_id: "hid", name: "Hidden chat", pid: 107, cwd: CWD, awaiting: null }),
    ];
    const ask = (id: string, asker: string, display: string) => ({
      id, session_id: asker, display_session_id: display, seq: 1,
      questions: [{ question: `Which one for ${id}?`, header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }],
    });
    const pending = [ask("q-sub", "sub-a", "main"), ask("q-plain", "plain", "plain"), ask("q-hid", "hid", "hid")];
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => localStorage.setItem("cc_hidden_sessions", JSON.stringify(["hid"])));
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: chats, get_active_sessions: chats, list_subchats_on: ["main"],
        list_pending_prompts: pending.map((p) => ({ id: p.id, event: "question-requested", durable: true, payload: p })),
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        respond_question: true, confirm_question_rendered: null, list_auto_accept: [], set_auto_accept: null,
      },
    });
    await page.locator("#sessions-list li[data-session-id]").first().waitFor();
    await page.locator('#sessions-list li[data-session-id="calm"]').click();
    await page.locator("#session-pane .session-composer").waitFor();
    await fireEvent(page, "question-requested", pending);
    await page.waitForTimeout(800);
    await expect(page.locator('#sessions-list li[data-session-id="plain"] .ht-n.is-red')).toHaveText("1");
    // The heads are a thin column, so enlarge it and crop a 16:10 window around it.
    await page.addStyleTag({ content: "body { visibility: hidden !important; } #sessions-list, #sessions-list * { visibility: visible; } #sessions-list { zoom: 1.5; }" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(IMG, "0.2.157", "head-badge.png"), clip: { x: 0, y: 40, width: 560, height: 350 } });
  });

  test("0.2.157 secret request card", async ({ page }) => {
    const chats = [
      sessionInstance({ session_id: "main", name: "CV redesign", pid: 101 }),
      sessionInstance({ session_id: "sub-a", name: "Review session code", pid: 102, subchat_of: "main" }),
    ];
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: chats, get_active_sessions: chats, list_subchats_on: ["main"],
        list_pending_prompts: [],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        respond_question: false, respond_secret: true, confirm_question_rendered: null, list_auto_accept: [], set_auto_accept: null,
      },
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    await page.locator("#session-pane .session-composer").waitFor();
    await fireEvent(page, "secret-requested", [{ id: "sec-1", session_id: "main", label: "Stripe key", file: "C:\\repo\\.env", key: "API_KEY" }]);
    await fireEvent(page, "question-requested", [{
      id: "q-sub", session_id: "sub-a", display_session_id: "main", seq: 1, sub_name: "Review session code",
      questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "Yes" }, { label: "No" }] }],
    }]);
    await expect(page.locator(".prompt-askers .prompt-asker")).toHaveCount(2);
    await page.locator(".secret-card__input").fill("sk-live-51Hx9example");
    await page.waitForTimeout(600);
    const wrap = page.locator(".prompt-askers-wrap");
    const card = page.locator(".prompt-card");
    await page.addStyleTag({ content: "body { visibility: hidden !important; } .prompt-askers-wrap, .prompt-askers-wrap *, .prompt-card, .prompt-card * { visibility: visible; }" });
    const a = (await wrap.boundingBox())!;
    const b = (await card.boundingBox())!;
    const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
    const w0 = Math.max(a.x + a.width, b.x + b.width) - x0, h0 = Math.max(a.y + a.height, b.y + b.height) - y0;
    let w = w0 + 48, h = h0 + 48;
    if (w / h < RATIO) w = h * RATIO; else h = w / RATIO;
    const cx = Math.max(0, Math.min(1280 - w, x0 + w0 / 2 - w / 2));
    const cy = Math.max(0, Math.min(800 - h, y0 + h0 / 2 - h / 2));
    await page.screenshot({ path: path.join(IMG, "0.2.157", "secret-card.png"), clip: { x: cx, y: cy, width: w, height: h } });
  });

  // 0.2.157 drew the Images tab; 0.2.158 draws the Files tab (names only) of the same card, now Previews, Images, Files, Links.
  for (const [version, name, tab] of [["0.2.157", "attachments-tabs", "images"], ["0.2.158", "attachments-card", "files"]] as const) test(`${version} attachments card tabs`, async ({ page }) => {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf: Buffer): number => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type: string, data: Buffer): Buffer => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const out = Buffer.alloc(8 + data.length + 4);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(crc(body), 8 + data.length);
      return out;
    };
    const png = (w: number, h: number, [r, g, b]: [number, number, number]): string => {
      const raw = Buffer.alloc((w * 3 + 1) * h);
      for (let y = 0; y < h; y++) {
        const band = y > h * 0.35 && y < h * 0.6;
        for (let x = 0; x < w; x++) {
          const o = y * (w * 3 + 1) + 1 + x * 3;
          raw[o] = band ? Math.min(255, r + 70) : r;
          raw[o + 1] = band ? Math.min(255, g + 70) : g;
          raw[o + 2] = band ? Math.min(255, b + 70) : b;
        }
      }
      const head = Buffer.alloc(13);
      head.writeUInt32BE(w, 0);
      head.writeUInt32BE(h, 4);
      head[8] = 8;
      head[9] = 2;
      return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
    };
    const SEND = "mcp__cc_conductor__send_message";
    const session = sessionInstance();
    const history = [
      userMsg("the login screen as it is now", png(320, 200, [70, 92, 160])),
      { type: "tool_use", tool_name: SEND, input: { kind: "artifact", text: "PR is up: https://github.com/acme/app/pull/42\nCI: https://github.com/acme/app/actions/runs/9001\nSee C:\\proj\\docs\\notes.md and C:\\proj\\docs\\plan.md, C:\\proj\\src\\login\\form.ts, C:\\proj\\src\\login\\form.test.ts" }, id: "t1", timestamp: 0, parent_tool_use_id: null },
      { type: "tool_result", tool_use_id: "t1", output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
      userMsg("and the empty state", png(320, 200, [150, 80, 110])),
    ];
    const meta = (id: string) => ({
      id, slug: `slug-${id}`, title: `Mockup ${id}`, source: "chat", session_id: session.session_id, version: 1,
      created_at: "2026-11-10T10:00:00Z", published: null, versions: [], shared: false,
    });
    await page.setViewportSize({ width: 1280, height: version === "0.2.157" ? 860 : 1000 });
    await mountView(page, {
      view: "sessions",
      chatView: "dashboard",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
        answers_state: { read: {}, threads: {}, questions: [] }, ask_list_threads: [],
        list_previews: [meta("p2"), meta("p1")],
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    const card = page.locator("#session-pane .cdash .cdash-links");
    await expect(card.locator("[data-act='links-tab']")).toHaveCount(4);
    await card.locator(`[data-act='links-tab'][data-tab='${tab}']`).click();
    if (tab === "images") {
      const rows = card.locator(".cdash-irow");
      await expect(rows).toHaveCount(2);
      await expect.poll(() => rows.first().locator("img").evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    }
    await expect(card.locator(".cdash-llist.is-in")).toHaveCount(0);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
    await page.addStyleTag({ content: "body { visibility: hidden !important; } .cdash-links, .cdash-links * { visibility: visible; }" });
    if (version === "0.2.157") { await shoot(page, card, version, name, 36); return; }
    // The Result card's button beside it is not what the caption is about.
    await page.getByRole("button", { name: "Got it" }).evaluate((el) => { (el as HTMLElement).style.display = "none"; });
    await shoot(page, card, version, name, 24);
  });

  test("0.2.154 account picker", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [], get_active_sessions: [],
        list_project_groups: [{
          id: "proj1", path: "C:/repo", name: "repo", parent_segment: null, avatar: { kind: "none" },
          tokens_7d: 0, live: 0, any_automated: false, last_active_at: null, path_exists: true,
          worktrees: [], last_worktree_path: null, last_start_folder_rel: null,
        }],
        list_projects: [],
        list_accounts: [
          acc("acct-personal", "Personal", "#8b5cf6", "user", "subscription"),
          acc("acct-work", "Work", "#f5a623", "briefcase", "subscription"),
          acc("acct-credit", "API credit", "#10b981", "user", "api_credit"),
        ],
        resolve_project_account: null, project_last_activity_at: 0, count_ai_todos: 0,
        list_claude_md_scopes: [{ rel_path: "", label: "Repo root", nested: false }],
        get_settings: { theme: "void", default_account_id: "acct-personal" },
        get_history: [],
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        get_usage_map: { "acct-personal": usage("acct-personal", 20, 49), "acct-work": usage("acct-work", 100, 62) },
        get_api_credit_status: {
          "acct-credit": {
            account_id: "acct-credit", max_grant_remaining_cents: 17427, max_grant_total_cents: 20000,
            max_grant_expires_at: "2026-11-30T00:00:00Z", purchased_remaining_cents: 0, spend_cents: 2573,
            limit_cents: 20000, spend_resets_at: "2026-12-01T00:00:00Z", fetched_at: "2026-11-16T12:00:00Z",
            blocked: false, block_reason: null, error: null,
          },
        },
      },
    });
    await page.locator(".view-sessions .view-header").waitFor();
    await page.keyboard.press("Control+n");
    await page.locator(".project-picker-row").click();
    await page.locator("#session-pane .session-composer .composer-textarea").waitFor();
    await page.locator("#session-pane .sb-account-btn").click();
    const card = page.locator(".cam-modal-card");
    await expect(card.locator(".cam-limit")).toHaveCount(3);
    // Hover the first row so the figures show as inline text, as the release note says.
    await card.locator(".cam-row").first().hover();
    await page.waitForTimeout(400);
    await page.addStyleTag({ content: "body { visibility: hidden !important; } .cam-modal-card, .cam-modal-card * { visibility: visible; }" });
    await shoot(page, card, "0.2.154", "account-picker");
  });

  test("0.2.154 missed items panel", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await mountView(page);
    await page.evaluate(async () => {
      const mod = await import("/missed-panel.ts");
      mod.updateMissedPanel([
        { id: "m-1", name: "Reply to the release thread", time: "Nov 15, 08:00", kind: "message" },
        { id: "m-2", name: "New chat: alpha", time: "Nov 15, 09:15", kind: "new_chat" },
        { id: "m-3", name: "Rerun the flaky spec", time: "Nov 14, 17:00", kind: "message" },
      ], () => {});
    });
    await page.addStyleTag({ content: "body { visibility: hidden !important; } .missed-panel, .missed-panel * { visibility: visible; }" });
    const panel = page.locator(".missed-panel");
    await expect(panel.locator(".missed-row")).toHaveCount(3);
    await expect(panel.locator("[data-close]")).toBeVisible();
    await shoot(page, panel, "0.2.154", "missed-items", 40);
  });

  test("0.2.153 ordered question", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await mountView(page);
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/permission-modal/question-ui.ts");
      mod.renderQuestionUI({
        questions: [{
          question: "Which should Claude build first?",
          header: "Build order",
          domain: "arch",
          ordered: true,
          options: [
            { label: "Share sheet", description: "Needs the new store." },
            { label: "Offline mode" },
            { label: "Polish pass", description: "Copy and spacing only." },
            { label: "Docs" },
          ],
        }],
        submitLabel: "Submit", submitIcon: "ph-paper-plane-right", cancelLabel: "Skip", supportsExtras: true,
        onSubmit: () => {}, onCancel: () => {},
      });
    });
    // Only the card: the dashboard behind it would show through as noise.
    await page.addStyleTag({ content: "body { visibility: hidden !important; } .prompt-card, .prompt-card * { visibility: visible; }" });
    const card = page.locator(".prompt-card");
    const row = (label: string) => card.locator(".prompt-opt--ordered", { hasText: label });
    await row("Polish pass").click();
    await row("Share sheet").click();
    await row("Docs").click();
    await expect(row("Docs").locator(".prompt-opt__rank")).toHaveText("3");
    await shoot(page, card, "0.2.153", "ordered-question", 20);
  });

  // ---- 0.2.158 ---------------------------------------------------------------------------------
  const V158 = "0.2.158";
  const CV = "C:/Projects/cv-site";
  const tool158 = (name: string, input: Record<string, unknown>, id: string) => [
    { type: "tool_use", tool_name: name, input, id, timestamp: 0, parent_tool_use_id: null },
    { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
  ];
  const ctx158 = { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 };
  /** Shows only `selector`'s subtree, so the picture is the thing the caption is about. */
  const only = (page: Page, selector: string) =>
    page.addStyleTag({ content: `body { visibility: hidden !important; } ${selector}, ${selector} * { visibility: visible; } #test-build-banner { display: none !important; }` });

  test("0.2.158 continue the plan card", async ({ page }) => {
    const AWAY = "2026-11-21T10:00:00Z";
    const chat = (id: string, name: string, pid: number, over: Record<string, unknown> = {}) =>
      sessionInstance({ session_id: id, name, pid, cwd: CV, project_id: "p-cv", ...over } as never);
    const rows = [
      chat("main", "CV redesign", 101, { hidden_at: AWAY, frozen: true, busy: false, awaiting: "done" }),
      ...[["sub-api", "API"], ["sub-web", "Web"], ["sub-deploy", "Deploy"], ["sub-docs", "Docs"]].map(([id, name], i) =>
        chat(id!, name!, 102 + i, { subchat_of: "main", frozen: true, busy: false, awaiting: null })),
    ];
    const paused = [
      { sub_id: "sub-api", name: "API", prior: "working", needs_continue: true, machine_id: null, after: [] },
      { sub_id: "sub-web", name: "Web", prior: "held", needs_continue: false, machine_id: null, after: ["sub-api"] },
      { sub_id: "sub-deploy", name: "Deploy", prior: "held", needs_continue: false, machine_id: null, after: ["sub-web"] },
      { sub_id: "sub-docs", name: "Docs", prior: "idle", needs_continue: false, machine_id: null, after: [] },
    ];
    // A daemon that remembers: a reopen clears `hidden_at` on the main row (the same wrapper continue-plan.view.spec.ts installs).
    await page.addInitScript((s: { rows: Array<Record<string, unknown>>; paused: unknown[] }) => {
      let tauri: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } } | undefined;
      Object.defineProperty(window, "__TAURI__", {
        configurable: true,
        get: () => tauri,
        set: (v) => {
          const real = v.core.invoke;
          v.core.invoke = (cmd: string, args?: Record<string, unknown>) => {
            const answer = (value: unknown): Promise<unknown> => Promise.resolve(JSON.parse(JSON.stringify(value)));
            const main = s.rows.find((r) => r.session_id === "main");
            if (cmd === "list_instances" || cmd === "get_active_sessions") return answer(s.rows);
            if (cmd === "reopen_main_chat") {
              if (main) { main.hidden_at = null; main.frozen = false; }
              return answer({ ok: true, state: { hidden: false, paused: s.paused, unreadable: false } });
            }
            if (cmd === "put_away_paused") return answer({ hidden: !!main?.hidden_at, paused: s.paused, unreadable: false });
            return real(cmd, args);
          };
          tauri = v;
        },
      });
    }, { rows: rows as never, paused });
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: rows, get_active_sessions: rows, list_subchats_on: ["main"],
        list_projects: [{ id: "p-cv", path: CV, name: "cv-site", default_model: null, default_effort: null, main_chat_id: "main" }],
        start_session: "real-new", send_message: null, unfreeze_session: null, set_auto_accept: null,
        set_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" }, clear_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" },
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        context_status: null, list_slash_commands: [], list_auto_accept: [],
      },
    });
    await page.waitForFunction(() => typeof (window as unknown as { __launchDraftForTest?: unknown }).__launchDraftForTest === "function");
    await page.evaluate(() => {
      (window as unknown as { __launchDraftForTest: (p: { path: string; name: string }, c: Record<string, unknown>) => void })
        .__launchDraftForTest({ path: "C:/Projects/cv-site", name: "cv-site" }, { model: "sonnet", effort: "low", accountId: "acc1", subchatsOn: true });
    });
    const input = page.locator("#session-pane .session-composer .composer-textarea");
    await input.waitFor();
    await expect(page.locator(".dmr-line").filter({ hasText: "Reopens" }).first()).toBeVisible();
    await input.fill("add a contact form");
    await page.locator("#session-pane .session-composer .composer-send").click();
    const part = page.locator("#session-pane .continue-plan");
    await expect(part).toBeVisible();
    await page.waitForTimeout(600);
    await only(page, "#session-pane");
    await shoot(page, part, V158, "continue-plan", 90);
  });

  // 0.2.158's turn-into-project.png has no shot here: that dialog was replaced by "Turn into main
  // chat", so the shipped picture stays as it is.

  test("0.2.158 idle chats hide by themselves", async ({ page }) => {
    // A face-sized picture with some colour, so the head reads as an avatar and not a grey disc.
    const CHAR_URL = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f59e0b"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><rect width="96" height="96" fill="url(#g)"/><circle cx="34" cy="42" r="7" fill="#fff"/><circle cx="62" cy="42" r="7" fill="#fff"/><path d="M28 64 Q48 82 68 64" stroke="#fff" stroke-width="6" fill="none" stroke-linecap="round"/></svg>')}`;
    const chat = (id: string, name: string, pid: number, over: Record<string, unknown> = {}) =>
      sessionInstance({ session_id: id, name, pid, cwd: `C:/Projects/${name.toLowerCase()}`, awaiting: "done", ...over } as never);
    const rows = [chat("a", "Alpha", 101, { busy: true, awaiting: null }), chat("b", "Bravo", 102), chat("c", "Charlie", 103)];
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: rows, get_active_sessions: rows,
        list_session_characters: { a: "a", b: "b", c: "c" }, character_asset_url: CHAR_URL,
        get_project_icon: null, get_project_tech: null,
        get_hidden_chats: { sessions: [], projects: [] }, update_hidden_chats: { sessions: [], projects: [] },
      },
    });
    await page.locator('#sessions-list li[data-session-id="b"]').waitFor();
    await fireEvent(page, "hidden-chats-changed", [{ sessions: ["b", "c"], projects: [] }]);
    await expect(page.locator("#sessions-list li[data-heads-hidden] .chat-head-count")).toHaveText("2");
    await page.waitForTimeout(800);
    await only(page, "#sessions-list");
    await page.addStyleTag({ content: "#sessions-list { zoom: 2; }" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(IMG, V158, "idle-hidden.png"), clip: { x: 0, y: 140, width: 400, height: 250 } });
  });

  test("0.2.158 suggestion chips stay whole", async ({ page }) => {
    const session = sessionInstance();
    const SEND = "mcp__cc_conductor__send_message";
    const long = "A long paragraph so the message wraps over several lines and the transcript grows well past one screen. ".repeat(6);
    const history: unknown[] = [];
    for (let i = 0; i < 8; i++) history.push({ type: "user_message", content: [{ type: "text", text: `step ${i}` }], timestamp: 0 }, ...tool158(SEND, { kind: "report", verdict: `Step ${i} done`, text: long }, `c${i}`));
    history.push(
      ...tool158("mcp__cc_conductor__write_plan", { steps: [{ text: "Fix the board id", status: "done" }, { text: "Open the PR", status: "active" }, { text: "Release", status: "pending" }] }, "cp"),
      ...tool158(SEND, { kind: "artifact", text: "PR https://github.com/acme/app/pull/42 and CI https://github.com/acme/app/actions/runs/9001.", next_actions: ["Push main", "Refresh the draft now", "Talk regional plush and kid tests"] }, "ca"),
    );
    await page.setViewportSize({ width: 1280, height: 620 });
    await mountView(page, {
      view: "sessions",
      chatView: "dashboard",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        get_settings: { theme: "void", chatView: "dashboard" },
        list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
        answers_state: { read: {}, threads: {}, questions: [] }, ask_list_threads: [], list_previews: [],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    await expect(page.locator("#session-pane .next-chip")).toHaveCount(3);
    await page.evaluate(() => { const m = document.querySelector("#session-pane .cdash-body")!; m.scrollTop = m.scrollHeight; });
    await page.waitForTimeout(600);
    await only(page, "#session-pane");
    // The Feed above would be cut mid-text by the crop; the picture is about the chips and the message box.
    await page.locator("#session-pane .cdash-feed").evaluate((el) => { (el as HTMLElement).style.display = "none"; });
    // The chips and the message box under them, with the end of the dashboard fading into them.
    const sb = (await page.locator("#session-pane .next-chip-slot").boundingBox())!;
    const shell = (await page.locator("#session-pane .composer-shell").boundingBox())!;
    const cw = 560, ch = cw / RATIO;
    await page.screenshot({ path: path.join(IMG, V158, "chips-whole.png"), clip: { x: shell.x - 20, y: sb.y + 80 - ch, width: cw, height: ch } });
  });

  // ---- 0.2.159 ---------------------------------------------------------------------------------
  const V159 = "0.2.159";
  const MIN159 = 60_000;
  const NOW159 = Date.parse("2026-11-23T14:00:00");
  const ago159 = (ms: number): string => new Date(NOW159 - ms).toISOString();
  type Over159 = Parameters<typeof sessionInstance>[0];
  const chat159 = (id: string, name: string, pid: number, over: Over159 = {}) => sessionInstance({ session_id: id, name, pid, cwd: CV, ...over });
  const sub159 = (id: string, name: string, pid: number, over: Over159 = {}) =>
    chat159(id, name, pid, { subchat_of: "main", busy: false, awaiting: null, started_at: ago159(12 * MIN159), ...over });
  const PLAN159 = [
    { text: "Read the brief", status: "done" }, { text: "Write the card", status: "done" }, { text: "Render it", status: "active" }, { text: "Verify", status: "pending" },
  ];
  const dash159 = (extra: Record<string, unknown>) => ({
    ...SESSIONS_BASE_INVOKE,
    list_subchats_on: ["main"],
    load_history_page: { events: [userMsg("build the lanes")], oldest_seq: 0, newest_seq: 1, has_more: false },
    context_status: ctx158, list_session_images: { images: [] }, get_sub_brief: { brief: null }, list_previews: [],
    set_sub_pinned: null, freeze_session: null, unfreeze_session: null, cancel_turn: null, send_message: null, detach_window: null,
    ...extra,
  });
  const subscription159 = { id: "acct-sub", label: "Claude personal", colour: "#d97757", icon: "sparkle", config_dir: "", chrome_profile_dir: "", email: "joe@example.com", org_uuid: "org-1", subscription_tier: "claude_max", created_at: "2026-01-01T00:00:00Z", fleet_eligible: false, kind: "subscription" };
  const endpoint159 = (id: string, label: string, preset: string, base_url: string, models: string[]) => ({
    ...subscription159, id, label, colour: "#4ea1ff", icon: "key", email: "", org_uuid: "", subscription_tier: "", kind: "endpoint",
    endpoint: { preset, base_url, auth_style: "bearer", models },
  });

  test("0.2.159 plan card lists features with a trail of chat icons", async ({ page }) => {
    const rows = [
      chat159("main", "CV redesign", 101),
      sub159("sub-build", "pc-1804 build lanes", 102, { subchat_finished: true, awaiting: "done", started_at: ago159(50 * MIN159), progress: { plan: null, state_since: ago159(30 * MIN159) } }),
      sub159("sub-review", "pc-1804 review lanes", 103, { busy: true, started_at: ago159(20 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(2 * MIN159) } }),
      sub159("sub-ask", "pc-1804 fix lanes", 104, { awaiting: "question", started_at: ago159(5 * MIN159) }),
      sub159("sub-ticket", "sc-56709 invite modal", 105, { busy: true, started_at: ago159(8 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } }),
      sub159("sub-queued", "Contact form", 106, { started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Invite modal" } as never }),
    ];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({ list_instances: rows, get_active_sessions: rows, list_subchat_cards: [] }),
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash .cdash-plan");
    await expect(plan.locator(".pf-feat")).toHaveCount(3);
    await page.waitForTimeout(800);
    await only(page, ".cdash-plan");
    await shoot(page, plan, V159, "plan-features", 24);
  });

  test("0.2.159 no project chat is a main chat of its own", async ({ page }) => {
    const VAULT = "C:/Users/tecno/Documents/ObsidianVault";
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [], get_active_sessions: [], list_subchats_on: [],
        list_projects: [{ id: "p-vault", path: VAULT, name: "ObsidianVault", default_model: null, default_effort: null, main_chat_id: null }],
        dashboard_list_targets: [{ target: { kind: "group", id: "g-vault", name: "ObsidianVault", repos: [{ cwd: VAULT, name: "ObsidianVault", project_id: null }] }, last_active_ms: 0, live_count: 0, question_count: 0, working_count: 0 }],
        start_session: "real-new", send_message: null, set_auto_accept: null,
        set_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" }, clear_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" },
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        context_status: null, list_slash_commands: [], list_auto_accept: [],
      },
    });
    await page.waitForFunction(() => typeof (window as unknown as { __launchDraftForTest?: unknown }).__launchDraftForTest === "function");
    await page.evaluate((p) => {
      (window as unknown as { __launchDraftForTest: (p: { path: string; name: string }, c: Record<string, unknown>) => void })
        .__launchDraftForTest({ path: p, name: "ObsidianVault" }, { model: "sonnet", effort: "low", accountId: "acc1", subchatsOn: false, plainChat: true });
    }, VAULT);
    const route = page.locator("#session-pane .draft-main-route");
    await route.waitFor();
    await route.locator(".slider").click();
    await expect(route.locator(".dmr-line")).toHaveText("A main chat of its own");
    await page.locator("#session-pane .session-composer .composer-textarea").fill("sketch the shop site with me");
    await page.waitForTimeout(600);
    await only(page, "#session-pane");
    const shell = page.locator("#session-pane .composer-shell");
    const rb = (await route.boundingBox())!;
    const sb = (await shell.boundingBox())!;
    const w = sb.width + 40, h = w / RATIO;
    const cy = (rb.y + sb.y + sb.height) / 2 - 20;
    await page.screenshot({ path: path.join(IMG, V159, "no-project-main.png"), clip: { x: Math.max(0, sb.x - 20), y: Math.max(0, cy - h / 2), width: w, height: h } });
  });

  test("0.2.159 a put-away chat is closed everywhere", async ({ page }) => {
    const CHAR_URL = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs><rect width="96" height="96" fill="url(#g)"/><circle cx="34" cy="42" r="7" fill="#fff"/><circle cx="62" cy="42" r="7" fill="#fff"/><path d="M28 64 Q48 82 68 64" stroke="#fff" stroke-width="6" fill="none" stroke-linecap="round"/></svg>')}`;
    // The rows the daemon hands a client: the put-away main chat and its paused subs are left out of the list.
    const rows = [
      sessionInstance({ session_id: "plain", name: "Plain chat", pid: 110, cwd: "C:/Projects/other", project_id: "p2", awaiting: "done" } as never),
      sessionInstance({ session_id: "plain2", name: "Another chat", pid: 111, cwd: "C:/Projects/other", project_id: "p2", awaiting: "done" } as never),
    ];
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_projects: [{ id: "p1", path: CV, name: "cv-site", main_chat_id: "main" }],
        list_instances: rows, get_active_sessions: rows, list_subchats_on: ["main"],
        list_session_characters: { plain: "a", plain2: "b" }, character_asset_url: CHAR_URL, get_project_icon: null, get_project_tech: null,
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        context_status: null, list_slash_commands: [], list_auto_accept: [],
      },
    });
    await page.locator("#sessions-list li").first().waitFor();
    await page.waitForTimeout(800);
    await expect(page.locator('#sessions-list li[data-session-id="main"]')).toHaveCount(0);
    await expect(page.locator("#sessions-list li[data-heads-hidden]")).toHaveCount(0);
    await expect(page.locator("#sessions-list li[data-session-id]")).toHaveCount(2);
    await only(page, "#sessions-list");
    await page.addStyleTag({ content: "#sessions-list { zoom: 2; }" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(IMG, V159, "put-away-closed.png"), clip: { x: 0, y: 100, width: 400, height: 250 } });
  });

  test("0.2.159 dictation words stay while the rewrite lands", async ({ page }) => {
    const session = sessionInstance();
    await page.setViewportSize({ width: 820, height: 512 });
    const dictationHistory = [userMsg("what is left on the footer"), assistantMsg("The links and the legal line are done. The contact form is the last piece.")];
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [session], get_active_sessions: [session],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: dictationHistory, oldest_seq: 0, newest_seq: dictationHistory.length, has_more: false },
        context_status: ctx158, list_slash_commands: [], list_auto_accept: [],
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    const input = page.locator("#session-pane .session-composer .composer-textarea");
    await input.waitFor();
    await input.fill("add a contact form to the footer with name email and message fields and a send button");
    // The mic only shows while recording; the recording style is the one the real button wears.
    await page.locator("#session-pane .composer-mic").evaluate((el) => el.classList.add("recording"));
    await page.waitForTimeout(500);
    await page.addStyleTag({ content: "#test-build-banner, #session-pane .session-header, #sessions-list, .view-header { display: none !important; }" });
    await page.waitForTimeout(300);
    const cb = (await page.locator("#session-pane .composer-shell").boundingBox())!;
    const dw = cb.width + 48, dh = dw / RATIO;
    await page.screenshot({ path: path.join(IMG, V159, "dictation.png"), clip: { x: Math.max(0, cb.x - 24), y: Math.max(0, cb.y + cb.height + 24 - dh), width: dw, height: dh } });
  });

  test("0.2.159 models and providers page", async ({ page }) => {
    const credit = { ...subscription159, id: "acct-credit", label: "API credit", colour: "#10b981", icon: "key", org_uuid: "console-org", subscription_tier: "", kind: "api_credit" };
    const accounts = [subscription159, credit, endpoint159("acct-kimi", "Kimi Code", "kimi_code", "https://api.kimi.ai/coding/", ["k3.1-pro"]), endpoint159("acct-ds", "DeepSeek", "deepseek", "https://api.deepseek.com/anthropic", ["deepseek-v4-pro", "deepseek-flash"])];
    const routing = { groups: { personal: {
      build: { account_id: "acct-ds", model: "deepseek-v4-pro", effort: "high", fallback: { kind: "wait" } },
      plan: { account_id: "acct-sub", model: "opus", effort: "xhigh", range: { min_model: "sonnet", max_model: "opus" } },
    }, client: {} } };
    await page.setViewportSize({ width: 1100, height: 900 });
    await mountView(page, {
      view: "settings-accounts",
      invoke: {
        list_accounts: accounts,
        list_projects: [{ id: "p1", path: "C:/a", name: "cv-site", payment_group: "personal" }, { id: "p3", path: "C:/c", name: "shop-site", payment_group: "client" }],
        get_settings: { theme: "void", routing }, save_settings: null, add_endpoint_account: {}, remove_account: null,
        get_account_identity: { oauthAccount: null, tokenExpiresAt: null, refreshTokenExpiresAt: null, hasCookie: false, drift: false, driftMessage: null },
        get_auth_state_map: {}, get_terminal_identity: null, get_api_credit_status: {},
      },
    });
    // The merged Accounts & models page opens on Accounts; the role cards are on its Who does what tab.
    await page.locator("#acm-tab-who").click();
    await page.locator(".view-settings-models-providers .mp-card").first().waitFor();
    await page.waitForTimeout(900);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    // Scrolled a little so the first role cards of Who does what sit under the tabs.
    await page.locator(".mp-page .view-body").evaluate((el) => { el.scrollTop = 80; });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(IMG, V159, "models-providers.png"), clip: { x: 0, y: 0, width: 1100, height: 1100 / RATIO } });
  });

  test("0.2.159 project settings payment group", async ({ page }) => {
    const CWD = "C:/work/demo";
    await page.setViewportSize({ width: 700, height: 900 });
    await mountView(page, {
      view: "settings-appearance",
      invoke: {
        list_accounts: [subscription159, endpoint159("acct-ds", "DeepSeek", "deepseek", "https://api.deepseek.com/anthropic", ["deepseek-v4-pro", "deepseek-flash"])],
        resolve_project_account: null, get_ticket_tracker: null,
        list_projects: [{ id: "p1", path: CWD, name: "demo", payment_group: "client", routing_overrides: { build: { account_id: "acct-ds", model: "deepseek-flash" }, review: { account_id: "acct-sub", model: "opus", effort: "high" } } }],
        get_settings: { routing: { groups: { personal: { build: { account_id: "acct-sub", model: "opus", effort: "high" } }, client: { build: { account_id: "acct-sub", model: "sonnet" }, review: { account_id: "acct-sub", model: "sonnet" } } } } },
        update_project: null, ensure_project: { id: "p1", path: CWD },
      },
    });
    await page.locator(".kit-row").first().waitFor();
    await page.evaluate(async (cwd) => {
      await import("/views/sessions/project-dashboard/pd-cards.css");
      const { renderProjectSettings } = await import("/views/sessions/project-dashboard/project-config/project-settings.ts");
      const host = document.createElement("div");
      host.id = "rail";
      host.style.cssText = "width:300px;padding:16px;position:absolute;top:0;left:0;background:var(--color-background)";
      document.body.appendChild(host);
      await renderProjectSettings(host, cwd);
    }, CWD);
    await page.locator("#rail #paymentGroupSelect").waitFor();
    await expect(page.locator("#paymentGroupRows .mp-diff")).toHaveCount(2);
    await page.waitForTimeout(700);
    await page.evaluate(() => { for (const el of Array.from(document.body.children)) if (el.id !== "rail") (el as HTMLElement).style.display = "none"; });
    // The rail's Payment group block: the select, its override rows and the Change a role button.
    const sel = (await page.locator("#paymentGroupSelect").boundingBox())!;
    const add = (await page.locator("#paymentGroupAdd").boundingBox())!;
    const h = add.y + add.height - sel.y + 140, w = h * RATIO;
    await page.screenshot({ path: path.join(IMG, V159, "payment-group.png"), clip: { x: 0, y: Math.max(0, sel.y - 80), width: w, height: w / RATIO } });
  });

  test("0.2.159 usage shows the claude.ai percent only", async ({ page }) => {
    const future = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const snap = (five: number, seven: number) => ({ captured_at: new Date().toISOString(), five_hour: { utilization: five, resets_at: future(2) }, seven_day: { utilization: seven, resets_at: future(48) } });
    await page.setViewportSize({ width: 820, height: 700 });
    await mountView(page, {
      view: "dashboard",
      invoke: {
        get_accounts_setup_prompt_state: { shouldShow: false },
        list_accounts: [{ id: "acc-1", label: "Personal", icon: "user", colour: "#8b5cf6" }, { id: "acc-2", label: "Work", icon: "user", colour: "#f59e0b" }],
        get_usage_map: { "acc-1": snap(40, 20), "acc-2": snap(15, 60) }, get_auth_state_map: {},
        get_skill_usage_week: { entries: [], total_sessions: 0 }, list_instances: [], poll_now: null, schedule_list: [], schedule_list_external: [],
      },
    });
    await page.locator(".dash-acard .dash-ring").first().waitFor();
    await page.waitForTimeout(900);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    // Everything under the account cards is another widget: hide it so the picture holds only the usage rings.
    await page.locator(".dash-acard").first().evaluate((card) => {
      let node: HTMLElement | null = card.parentElement;
      while (node && node !== document.body) {
        let sib = node.nextElementSibling as HTMLElement | null;
        while (sib) { sib.style.display = "none"; sib = sib.nextElementSibling as HTMLElement | null; }
        node = node.parentElement;
      }
    });
    await page.waitForTimeout(200);
    const cardsBox = (await page.locator(".dash-acard").first().boundingBox())!;
    const cw2 = 800, ch2 = cw2 / RATIO;
    await page.screenshot({ path: path.join(IMG, V159, "usage-percent-only.png"), clip: { x: 10, y: Math.max(0, cardsBox.y + cardsBox.height / 2 - ch2 / 2), width: cw2, height: ch2 } });
  });

  // ---- 0.2.160 ---------------------------------------------------------------------------------
  const V160 = "0.2.160";

  test("0.2.160 a main chat always has its Plan card", async ({ page }) => {
    const rows = [chat159("main", "CV redesign", 101)];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({ list_instances: rows, get_active_sessions: rows, list_subchat_cards: [] }),
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash .cdash-plan");
    await expect(plan.locator(".cdash-pnone")).toHaveText("No chats in progress.");
    await page.waitForTimeout(800);
    await only(page, ".cdash-plan");
    await shoot(page, plan, V160, "plan-always", 24);
  });

  test("0.2.160 the phone opens a chat after an update with fewer bytes", async ({ page }) => {
    const session = sessionInstance({ session_id: "phone-chat", name: "CV redesign", pid: 101, cwd: CV });
    // Only the user message: the phone harness page draws no assistant reply from this mock, so the picture would otherwise differ from the mock.
    const hist = [userMsg("what is left on the footer")];
    await page.setViewportSize({ width: 640, height: 400 });
    await mountViewPhone(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE,
        list_instances: [session], get_active_sessions: [session],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: hist, oldest_seq: 0, newest_seq: hist.length, has_more: false },
        context_status: ctx158, list_slash_commands: [], list_auto_accept: [],
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    await expect(page.getByText("what is left on the footer")).toBeVisible();
    await page.waitForTimeout(800);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(IMG, V160, "phone-first-open.png") });
  });

  const V161 = "0.2.161";
  const sums161 = (input: number, output: number) => ({ input, output, cache_read: 0, cache_creation: 0, turns: 3 });
  const prov161 = (id: string, source: string, over: Record<string, unknown> = {}) => ({
    account_id: id, fetched_at: new Date().toISOString(), windows: [], balances: [], spend: null, available: null, error: null, source, ...over,
  });
  const tok161 = (id: string, week: number) => ({ account_id: id, five_hour: sums161(week / 4, week / 4), today: sums161(week / 4, week / 4), seven_day: sums161(week / 2, week / 2) });
  const credit161 = { ...subscription159, id: "acct-credit", label: "API credit", colour: "#10b981", icon: "sparkle", org_uuid: "console-org", subscription_tier: "", kind: "api_credit" };
  const accounts161 = [
    subscription159, credit161,
    endpoint159("acct-kimi", "Kimi Code", "kimi_code", "https://api.kimi.ai/coding/", ["k3.1-pro"]),
    endpoint159("acct-ds", "DeepSeek", "deepseek", "https://api.deepseek.com/anthropic", ["deepseek-v4-pro", "deepseek-flash"]),
  ];
  const routing161 = { groups: { personal: {
    build: { account_id: "acct-ds", model: "deepseek-v4-pro", effort: "high", fallback: { kind: "wait" } },
    plan: { account_id: "acct-sub", model: "opus", effort: "xhigh", range: { min_model: "sonnet", max_model: "opus" } },
  }, client: {} } };
  async function mountAccounts161(page: Page, providerUsage: unknown): Promise<void> {
    await page.setViewportSize({ width: 1100, height: 900 });
    await mountView(page, {
      view: "settings-accounts",
      invoke: {
        list_accounts: accounts161,
        list_projects: [{ id: "p1", path: "C:/a", name: "cv-site", payment_group: "personal" }],
        get_settings: { theme: "void", routing: routing161, default_account_id: "acct-sub" }, save_settings: null, add_endpoint_account: {}, remove_account: null,
        get_account_identity: { oauthAccount: null, tokenExpiresAt: null, refreshTokenExpiresAt: null, hasCookie: false, drift: false, driftMessage: null },
        get_auth_state_map: {}, get_terminal_identity: null, get_api_credit_status: {}, get_provider_usage: providerUsage,
      },
    });
    await page.locator(".view-settings-models-providers .acm-prov").first().waitFor();
    await page.waitForTimeout(900);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
  }

  test("0.2.161 one Accounts and models page", async ({ page }) => {
    await mountAccounts161(page, { usage: {}, tokens: {} });
    await page.screenshot({ path: path.join(IMG, V161, "accounts-models.png"), clip: { x: 0, y: 0, width: 1100, height: 1100 / RATIO } });
  });

  test("0.2.161 provider accounts show what is left", async ({ page }) => {
    const inHours = (h: number): string => new Date(Date.now() + h * 3_600_000).toISOString();
    await mountAccounts161(page, {
      usage: {
        "acct-ds": prov161("acct-ds", "deepseek", { balances: [{ currency: "USD", amount: 12.4 }], available: true }),
        "acct-kimi": prov161("acct-kimi", "kimi_code", { windows: [{ label: "5h", used_pct: 42, resets_at: inHours(2) }] }),
      },
      tokens: { "acct-ds": tok161("acct-ds", 1_800_000), "acct-kimi": tok161("acct-kimi", 600_000) },
      plan_usage: { "acct-kimi": true },
    });
    const first = (await page.locator(".view-settings-models-providers .acm-prov").nth(2).boundingBox())!;
    await page.locator(".mp-page .view-body").evaluate((el, top) => { el.scrollTop = top; }, Math.max(0, first.y - 140));
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(IMG, V161, "provider-usage.png"), clip: { x: 0, y: 0, width: 1100, height: 1100 / RATIO } });
  });

  test("0.2.161 Who does what shows the model ladder", async ({ page }) => {
    await mountAccounts161(page, { usage: {}, tokens: {} });
    await page.locator("#acm-tab-who").click();
    await page.locator(".view-settings-models-providers .mp-card").first().waitFor();
    await page.waitForTimeout(600);
    await page.locator(".mp-page .view-body").evaluate((el) => { el.scrollTop = 80; });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(IMG, V161, "who-does-what.png"), clip: { x: 0, y: 0, width: 1100, height: 1100 / RATIO } });
  });

  // ---- 0.2.162 ---------------------------------------------------------------------------------
  const V162 = "0.2.162";
  const ASK162 = "mcp__cc_conductor__ask_user_question";

  test("0.2.162 a missed question is a line of the Plan card", async ({ page }) => {
    const T0 =Math.floor(NOW159 / 1000) - 600;
    const rows = [
      chat159("main", "CV redesign", 101),
      sub159("sub-work", "Contact form", 102, { busy: true, started_at: ago159(10 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } }),
    ];
    const history = [
      { type: "user_message", content: [{ type: "text", text: "tidy the old demo folders" }], timestamp: T0 },
      { type: "tool_use", tool_name: ASK162, id: "toolu_missed", timestamp: T0 + 60, parent_tool_use_id: null, input: { questions: [{ question: "Delete the wedding_dj folder now?", options: [{ label: "Yes" }, { label: "No" }] }] } },
      { type: "tool_result", tool_use_id: "toolu_missed", output: { type: "text", text: "{\"acknowledged\":true,\"note\":\"The card is shown.\"}" }, is_error: false, timestamp: T0 + 60 },
    ];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({
        list_instances: rows, get_active_sessions: rows, list_subchat_cards: [], list_pending_prompts: [], get_skipped_question_marks: [], respond_question: false,
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
      }),
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash .cdash-plan");
    await expect(plan.locator(".pq-host .pf-row")).toHaveCount(1);
    await page.waitForTimeout(800);
    await only(page, ".cdash-plan");
    await shoot(page, plan, V162, "missed-question", 24);
  });

  test("0.2.162 the chats of one job are one Plan line", async ({ page }) => {
    const rows = [
      chat159("main", "CV redesign", 101),
      sub159("b1", "Bridge sub 1 reconnect", 102, { subchat_finished: true, awaiting: "done", started_at: ago159(50 * MIN159), progress: { plan: null, state_since: ago159(30 * MIN159) } }),
      sub159("b2", "Bridge sub 2 parking", 103, { busy: true, started_at: ago159(20 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(2 * MIN159) } }),
      sub159("b3", "Bridge sub 3 blocked detector", 104, { busy: true, started_at: ago159(12 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } }),
      sub159("b4", "Bridge sub 4 adopt tab", 105, { started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Bridge sub 3 blocked detector" } as never }),
      sub159("footer", "Footer links", 106, { busy: true, started_at: ago159(8 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } }),
    ];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({ list_instances: rows, get_active_sessions: rows, list_subchat_cards: [] }),
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash .cdash-plan");
    await expect(plan.locator(".pf-feat")).toHaveCount(2);
    await page.waitForTimeout(800);
    await only(page, ".cdash-plan");
    await shoot(page, plan, V162, "plan-one-line", 24);
  });

  test("0.2.162 a What's new card opens fullscreen", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await mountView(page, {
      view: "sessions",
      invoke: { ...SESSIONS_BASE_INVOKE, list_instances: [], get_active_sessions: [], is_daemon_connected: true, get_app_version: V162 },
    });
    await page.locator("#session-pane .wn-btn").click();
    await page.locator("#session-pane .wn-panel .wn-card").nth(2).locator(".wn-shot").click();
    await expect(page.locator(".lightbox-slide img")).toBeVisible();
    await expect(page.locator(".lightbox-counter")).toHaveText("3 / 5");
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    await page.waitForTimeout(700);
    await page.screenshot({ path: path.join(IMG, V162, "cards-fullscreen.png") });
  });

  // ---- 0.2.163 ---------------------------------------------------------------------------------
  const V163 = "0.2.163";
  const bridge163 = (n: number, pid: number, state: "done" | "busy" | "queued") => {
    const name = `Bridge sub ${n}`;
    if (state === "done") return sub159(`b${n}`, name, pid, { subchat_finished: true, awaiting: "done", started_at: ago159((60 - n) * MIN159), progress: { plan: null, state_since: ago159((40 - n * 3) * MIN159) } });
    if (state === "busy") return sub159(`b${n}`, name, pid, { busy: true, started_at: ago159(15 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } });
    return sub159(`b${n}`, name, pid, { started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Bridge sub 5" } as never });
  };

  test("0.2.163 a busy Plan line folds its chats into +N", async ({ page }) => {
    const states = ["done", "done", "done", "busy", "busy", "queued", "queued"] as const;
    const rows = [chat159("main", "CV redesign", 101), ...states.map((s, i) => bridge163(i + 1, 102 + i, s))];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({ list_instances: rows, get_active_sessions: rows, list_subchat_cards: [] }),
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash .cdash-plan");
    await expect(plan.locator(".pf-fold").first()).toBeVisible();
    await page.waitForTimeout(800);
    await only(page, ".cdash-plan");
    await shoot(page, plan, V163, "plan-fold", 24);
  });

  // ---- 0.2.165 ---------------------------------------------------------------------------------
  const V165 = "0.2.165";
  const SEND165 = "mcp__cc_conductor__send_message";
  let tool165 = 0;
  const send165 = (input: Record<string, unknown>) => {
    const id = `t${++tool165}`;
    return [
      { type: "tool_use", tool_name: SEND165, input, id, timestamp: 0, parent_tool_use_id: null },
      { type: "tool_result", tool_use_id: id, output: { type: "text", text: "{\"ok\":true}" }, is_error: false, timestamp: 0 },
    ];
  };
  const HISTORY165 = [
    userMsg("is the board id stored per project?"),
    ...send165({ kind: "answer", verdict: "Yes, per project", text: "Each project keeps its own board id.\n\n- Shortcut next to it\n- Trello in the same row" }),
    ...send165({ kind: "do_this", verdict: "Add the Trello key", text: "Paste the Trello API key in the key modal." }),
    ...send165({ kind: "report", verdict: "Trello is in", tone: "good", text: "Trello works next to Shortcut and Linear.", done: ["Board id per project"] }),
  ];
  const CONTEXT165 = {
    started_by: { role: "user", text: "is the board id stored per project?", at_ms: 0, brief: false },
    earlier: [{ role: "assistant", text: "Reading the tracker settings first.", at_ms: 0, brief: false }],
    has_more: false,
  };
  async function openFeed165(page: Page): Promise<Locator> {
    const session = sessionInstance();
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: HISTORY165, oldest_seq: 0, newest_seq: HISTORY165.length, has_more: false },
      },
    });
    await installFeedMarks(page, { context: CONTEXT165 });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    const feed = page.locator("#session-pane .cdash-left .cdash-feed");
    await expect(feed.locator(".fd-row")).toHaveCount(3);
    await page.waitForTimeout(800);
    return feed;
  }

  test("0.2.165 the Feed draws Claude's messages as coloured rows", async ({ page }) => {
    const feed = await openFeed165(page);
    await only(page, ".cdash-feed");
    await shoot(page, feed, V165, "feed-rows", 24);
  });

  test("0.2.165 a row opens into its context", async ({ page }) => {
    const feed = await openFeed165(page);
    const r = feed.locator(".fd-row", { has: page.locator(".fd-verdict", { hasText: "Yes, per project" }) });
    await r.click();
    await r.locator(".fd-ctx-t").click();
    await expect(r.locator(".fd-ctx")).toHaveClass(/is-open/);
    await page.waitForTimeout(500);
    await only(page, ".cdash-feed");
    await shoot(page, feed, V165, "feed-context", 24);
  });

  test("0.2.165 Reply quotes a row above the message box", async ({ page }) => {
    const feed = await openFeed165(page);
    const r = feed.locator(".fd-row", { has: page.locator(".fd-verdict", { hasText: "Add the Trello key" }) });
    await r.hover();
    await r.locator(".fd-reply").click();
    const strip = page.locator("#session-pane .composer-reply");
    await expect(strip).toBeVisible();
    await page.keyboard.type("Done, key added");
    await page.waitForTimeout(500);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    await page.setViewportSize({ width: 720, height: 450 });
    await page.waitForTimeout(500);
    await only(page, ".cdash-feed, .session-composer");
    await page.screenshot({ path: path.join(IMG, V165, "feed-reply.png") });
  });

  // ---- 0.2.166 ---------------------------------------------------------------------------------
  const V166 = "0.2.166";
  const D166 = { id: "d1", label: "The 6 endpoints it hits", body_md: "- `GET /1/members/me/boards`\n- `GET /1/boards/{id}/lists`\n- `GET /1/boards/{id}/cards`\n- `GET /1/cards/{id}/actions`\n- `GET /1/cards/{id}/checklists`\n- `GET /1/tokens/{token}`" };
  const HISTORY166 = [
    userMsg("is the Trello sync read only?"),
    ...send165({ kind: "answer", verdict: "Yes, the Trello token only needs read access", text: "Every call the sync makes is a GET. Checked [the 6 endpoints it hits](#d:d1).", details: [D166] }),
    ...send165({ kind: "report", verdict: "Fixed, tests pass", tone: "good", text: "The Feed keeps a sub's answer until Joe dismisses it.", done: ["Sub answers stay"] }),
  ];

  test("0.2.166 a Feed detail opens as a card beside its row", async ({ page }) => {
    const session = sessionInstance();
    await page.setViewportSize({ width: 1500, height: 780 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: HISTORY166, oldest_seq: 0, newest_seq: HISTORY166.length, has_more: false },
      },
    });
    await installFeedMarks(page, { context: { started_by: null, earlier: [], has_more: false } });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    const feed = page.locator("#session-pane .cdash-left .cdash-feed");
    await expect(feed.locator(".fd-row")).toHaveCount(2);
    await page.waitForTimeout(800);
    const answer = feed.locator(".fd-row", { has: page.locator(".fd-verdict", { hasText: "Yes, the Trello token" }) });
    await answer.click();
    await answer.locator('.fd-dlink[data-d="d1"]').click();
    const card = page.locator("#session-pane .fd-rail .fd-dcard:not(.is-leaving)");
    await expect(card).toHaveCount(1);
    await page.waitForTimeout(900);
    await only(page, "#session-pane .cdash-feed, #session-pane .fd-rail");
    // The picture is the card and the Feed together, so the crop is their union at the card ratio.
    const fb = (await feed.boundingBox())!;
    const cb = (await card.boundingBox())!;
    const left = Math.min(fb.x, cb.x) - 24;
    const right = Math.max(fb.x + fb.width, cb.x + cb.width) + 24;
    const top = Math.min(fb.y, cb.y) - 24;
    const bottom = Math.max(fb.y + fb.height, cb.y + cb.height) + 24;
    let w = right - left;
    let h = bottom - top;
    if (w / h < RATIO) w = h * RATIO; else h = w / RATIO;
    const x = Math.max(0, left + (right - left) / 2 - w / 2);
    const y = Math.max(0, top + (bottom - top) / 2 - h / 2);
    await page.screenshot({ path: path.join(IMG, V166, "feed-rail.png"), clip: { x, y, width: w, height: h } });
  });

  test("0.2.166 a repo group is one row in the new chat picker", async ({ page }) => {
    const proj = (id: string, name: string, p: string) => ({
      id, path: p, name, parent_segment: null, avatar: { kind: "none" }, tokens_7d: 0, live: 0,
      any_automated: false, last_active_at: null, path_exists: true, worktrees: [],
      last_worktree_path: null, last_start_folder_rel: null,
    });
    const projects = [
      proj("p-app", "zng-app", "C:/Projects/zirtue/zng-app"),
      proj("p-api", "zng-api", "C:/Projects/zirtue/zng-api"),
      proj("p-adm", "zng-admin", "C:/Projects/zirtue/zng-admin"),
      proj("p-cnt", "countoff", "C:/Projects/countoff"),
    ];
    const group = {
      id: "g-zirtue", name: "Zirtue", repos: ["p-app", "p-api", "p-adm"], home_repo_id: "p-app", created_at: "t",
      defaults: { preferred_account_id: null, tracker: null, mcp_servers: [], broker_services: null },
    };
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      invoke: {
        get_accounts_setup_prompt_state: { shouldShow: false }, list_project_groups: projects, list_repo_groups: [group],
        project_last_activity_at: 0, count_ai_todos: 0, list_claude_md_scopes: [{ rel_path: "", label: "Repo root", nested: false }],
        list_worktree_details: [], get_settings: {},
      },
    });
    await page.evaluate(() => { void (window as unknown as { __startNewSession: () => Promise<void> }).__startNewSession(); });
    await page.waitForSelector(".pp-group-row");
    await page.waitForTimeout(500);
    const modal = page.locator(".project-picker-modal");
    await only(page, ".project-picker-modal");
    await shoot(page, modal, V166, "project-group", 40);
  });

  test("0.2.166 a question card has an Open preview button", async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    // A page that cannot be found draws no tile, so the one it names has to exist.
    await mountView(page, {
      invoke: {
        list_previews: [{ id: "pv", slug: "header-variants", version: 1 }],
        get_preview: { html: "<h1>Header variants</h1>" },
        render_preview_doc: "about:blank",
      },
    });
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/permission-modal/question-ui.ts");
      mod.renderQuestionUI({
        questions: [{
          question: "I put the three header variants on one page.\n\nWhich one do you want?",
          header: "Header",
          domain: "ux",
          options: [
            { label: "A: compact", description: "One slim row", badges: ["recommended"] },
            { label: "B: tall", description: "Title above the tabs" },
          ],
        }],
        previewSlug: "header-variants",
        submitLabel: "Submit",
        submitIcon: "ph-paper-plane-right",
        cancelLabel: "Skip",
        onSubmit: () => {},
        onCancel: () => {},
      } as never);
    });
    const card = page.locator(".prompt-card");
    await card.waitFor();
    // The header button became the page tile at the top of the panel; the 0.2.166
    // picture is kept as shipped, so this shoots only when the assets are rebuilt.
    await expect(page.locator(".prompt-qpage")).toBeVisible();
    await page.waitForTimeout(600);
    await only(page, ".prompt-card");
    await shoot(page, card, V166, "question-preview", 24);
  });

  // ---- 0.2.167 ---------------------------------------------------------------------------------
  const V167 = "0.2.167";
  const CWD167 = "C:/Projects/bakery-site";
  const MIN167 = 60_000;
  const ago167 = (ms: number): string => new Date(Date.now() - ms).toISOString();
  const sub167 = (id: string, name: string, pid: number, over: Parameters<typeof sessionInstance>[0] = {}) => sessionInstance({
    session_id: id, name, pid, cwd: CWD167, subchat_of: "main", busy: false, awaiting: null, started_at: ago167(12 * MIN167), ...over,
  });
  const steps167 = (...rows: [string, string][]) => ({ plan: rows.map(([text, status]) => ({ text, status })) as never, state_since: ago167(2 * MIN167) });
  /** Made-up pictures with some content in them, as bare PNG base64. */
  const art167 = (page: Page, palettes: [string, string][], w: number, h: number): Promise<string[]> => page.evaluate(({ palettes, w, h }) => palettes.map(([sky, sun]) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = sun;
    ctx.beginPath();
    ctx.arc(w * 0.72, h * 0.3, h * 0.17, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#14142b";
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(0, h * 0.74);
    ctx.lineTo(w * 0.28, h * 0.46);
    ctx.lineTo(w * 0.47, h * 0.69);
    ctx.lineTo(w * 0.7, h * 0.49);
    ctx.lineTo(w, h * 0.82);
    ctx.lineTo(w, h);
    ctx.fill();
    return c.toDataURL("image/png").split(",")[1]!;
  }), { palettes, w, h });

  async function openPlan167(page: Page): Promise<Locator> {
    const sessions = [
      sessionInstance({ session_id: "main", name: "Bakery website", pid: 101, cwd: CWD167 }),
      sub167("s-build", "Order form part 1 build", 102, { subchat_finished: true, awaiting: "done", started_at: ago167(52 * MIN167), progress: { plan: null, state_since: ago167(30 * MIN167) } }),
      sub167("s-review", "Order form part 2 review", 103, { busy: true, started_at: ago167(21 * MIN167), progress: steps167(["Read the changes", "done"], ["Try the form on a phone", "done"], ["Check the totals", "active"], ["Write the verdict", "pending"]) }),
      sub167("s-menu", "Seasonal menu page", 104, { busy: true, started_at: ago167(8 * MIN167), progress: steps167(["Read", "done"], ["Draw", "active"]) }),
      sub167("s-photos", "Photo gallery", 105, { started_at: null as never, progress: { plan: null, state_since: null, waiting_for: "Seasonal menu page" } as never }),
    ];
    const preview = { id: "p1", slug: "order-form", title: "Order form", source: "chat", session_id: "s-review", version: 1, created_at: ago167(MIN167), published: null };
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: sessions, get_active_sessions: sessions, list_subchats_on: ["main"],
        load_history_page: { events: [userMsg("add an order form")], oldest_seq: 0, newest_seq: 1, has_more: false },
        load_dashboard_digest: { events: [] }, list_subchat_cards: [], list_session_images: { images: [] },
        list_chat_questions: { questions: [] }, list_done_history: { subs: [], total: 0 },
        get_sub_brief: { brief: { task: "Check the order form", goal: "Orders arrive", done_when: "Totals match", kind: null } },
        list_previews: [preview],
      },
    });
    await page.locator(`#sessions-list li[data-session-id="main"]`).click();
    const plan = page.locator("#session-pane .cdash-plan");
    await plan.locator(".pf-tabs").waitFor();
    await expect(plan.locator(".pf-feat")).toHaveCount(3);
    await page.waitForTimeout(800);
    return plan;
  }

  test("0.2.167 the Plan card has Doing and Done and a chat card under the lines", async ({ page }) => {
    const plan = await openPlan167(page);
    await plan.locator('.pf-ti[data-chat="s-review"]').click();
    await expect(plan.locator(".pf-card .pf-steps .cdash-step-l")).toHaveCount(4);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(900);
    await only(page, "#session-pane .cdash-plan");
    await shoot(page, plan, V167, "plan-card", 20);
  });

  test("0.2.167 a Plan line's menu has the latest preview and Pause", async ({ page }) => {
    const plan = await openPlan167(page);
    await plan.locator(".pf-feat .pf-title", { hasText: "Order form" }).click({ button: "right" });
    const menu = page.locator(".pf-line-menu");
    await expect(menu.getByRole("menuitem", { name: "Latest preview" })).toBeVisible();
    await menu.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)).then(() => {}));
    await page.waitForTimeout(400);
    await only(page, "#session-pane .cdash-plan, .pf-line-menu");
    const pb = (await plan.boundingBox())!;
    const mb = (await menu.boundingBox())!;
    await shootUnion(page, [pb, mb], V167, "plan-line-menu", 18);
  });

  test("0.2.167 one message box with attachments inside, a plus menu and Send", async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 700 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [], get_active_sessions: [],
        dashboard_list_targets: [], dashboard_snapshot: conductorSnapshot(), dashboard_history: conductorHistory(),
        paste_attachment: "C:/tmp/pasted.png",
      },
    });
    await page.waitForFunction(() => {
      document.querySelector(".view-sessions")?.setAttribute("data-mobile-pane", "chat");
      const pane = document.querySelector<HTMLElement>("#session-pane");
      return !!pane && pane.offsetParent !== null;
    });
    await page.evaluate(async () => {
      const url = "/views/sessions/pending-flow.ts";
      const flow = await import(/* @vite-ignore */ url);
      await flow.launchNewSession(
        document.querySelector<HTMLElement>("#session-pane")!,
        { path: "C:/Projects/bakery-site", name: "Bakery website" },
        { model: "claude-opus-5", effort: "high", accountId: null, characterId: null, autoAccept: true },
      );
    });
    const bar = "#session-pane .session-composer > .composer-row";
    await page.locator(`${bar} .composer-input-wrap`).waitFor();
    const pictures = await art167(page, [["#7c2d12", "#fbbf24"], ["#1e3a8a", "#38bdf8"]], 200, 200);
    await page.locator(`${bar} .composer-file-input`).setInputFiles([
      ...pictures.map((p, i) => ({ name: `shopfront-${i + 1}.png`, mimeType: "image/png", buffer: Buffer.from(p, "base64") })),
      { name: "opening-hours.txt", mimeType: "text/plain", buffer: Buffer.from("Mon to Sat, 7 to 15") },
    ]);
    await expect(page.locator(`${bar} .composer-input-wrap .attachment`)).toHaveCount(3);
    await expect(page.locator(`${bar} .attachment.uploading`)).toHaveCount(0);
    await page.locator(`${bar} .composer-textarea`).fill("Use these photos on the front page");
    await page.waitForTimeout(500);
    await page.locator(`${bar} .composer-plus-up`).click();
    await page.waitForTimeout(700);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    const row = (await page.locator(bar).boundingBox())!;
    const menu = page.locator(".composer-menu-popover");
    await expect(menu).toBeVisible();
    // Parts of the draft pane set their own visibility, so `only` alone would leave them in.
    await page.addStyleTag({ content: "body * { visibility: hidden !important; } .session-composer > .composer-row, .session-composer > .composer-row *:not([hidden]), .composer-menu-popover, .composer-menu-popover * { visibility: visible !important; } #test-build-banner { display: none !important; }" });
    await shootUnion(page, [row, (await menu.boundingBox())!], V167, "message-box", 16);
  });

  test("0.2.167 right-clicking a picture offers Copy image", async ({ page }) => {
    const session = sessionInstance({ name: "Bakery website", busy: false, awaiting: null });
    const [photo] = await art167(page, [["#7c2d12", "#fbbf24"]], 420, 240);
    const history = [userMsg("here is the new shopfront photo", photo)];
    await page.setViewportSize({ width: 1100, height: 700 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session], local_file_exists: true,
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
      },
    });
    await page.locator(`#sessions-list li[data-session-id="${session.session_id}"]`).click();
    const picture = page.locator('#session-pane img[src^="data:image/"]').first();
    await picture.waitFor();
    await page.waitForTimeout(800);
    const ib = (await picture.boundingBox())!;
    await picture.click({ button: "right", position: { x: ib.width * 0.6, y: ib.height * 0.45 } });
    const menu = page.locator(".image-ctx-menu");
    await expect(menu).toContainText("Copy image");
    await page.waitForTimeout(600);
    const mb = (await menu.boundingBox())!;
    // Keep only the picture's own bubble (the nearest painted ancestor) and the menu: the pane's chips would peek in.
    await picture.evaluate((img) => {
      let el: Element = img;
      while (el.parentElement && getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)") el = el.parentElement;
      el.classList.add("wn-keep");
    });
    await page.addStyleTag({ content: "body * { visibility: hidden !important; } .wn-keep, .wn-keep > *, .wn-keep img, .wn-keep p, .image-ctx-menu, .image-ctx-menu * { visibility: visible !important; } #test-build-banner { display: none !important; }" });
    await shootUnion(page, [(await page.locator(".wn-keep").boundingBox())!, mb], V167, "copy-image", 24);
  });

  // ---- 0.2.168 ---------------------------------------------------------------------------------
  const V168 = "0.2.168";
  const CWD168 = "C:/Projects/bakery-site";

  test("0.2.168 a chat can be turned into a main chat", async ({ page }) => {
    const session = sessionInstance({ session_id: "proj", name: "Order form", pid: 101, cwd: CWD168, project_id: "p1" } as never);
    const history = [userMsg("add an order form")];
    await page.setViewportSize({ width: 1280, height: 800 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session], list_subchats_on: [], list_pending_prompts: [],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
        context_status: ctx158, list_slash_commands: [], list_auto_accept: [], confirm_question_rendered: null,
        turn_main_preview: { project_name: "bakery-site", no_project: false, context_pct: 71, forks: true, moved: { subs: 0, remote_subs: 0, cards: 0 }, stays_behind: [], projects: [], projects_root: "C:/Projects" },
      },
    });
    await page.locator('#sessions-list li[data-session-id="proj"]').click();
    await page.locator(".session-composer .cc-typing-input").waitFor({ state: "attached" });
    await openPaletteFor(page, "Turn into main chat");
    await paletteRow(page, "Turn into main chat").click();
    const dialog = page.locator("[data-turn-into-main]");
    await expect(dialog.locator("[data-tim-handoff]")).toBeChecked();
    await page.waitForTimeout(700);
    const box = dialog.locator(".modal-card, [role='dialog']").first();
    const card = (await box.count()) ? box : dialog;
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    await shoot(page, card, V168, "turn-into-main", 28);
  });

  test("0.2.168 a card names the asking chat and hovering opens its chat card", async ({ page }) => {
    const sessions = [
      sessionInstance({ session_id: "main", name: "Bakery website", pid: 101, cwd: CWD168 }),
      sessionInstance({
        session_id: "sub-a", name: "Order form review", pid: 102, cwd: CWD168, subchat_of: "main", model: "claude-sonnet-4-5", effort: "high", busy: true,
        started_at: new Date(Date.now() - 372_000).toISOString(),
        progress: {
          plan: [{ text: "Read the changes", status: "done" }, { text: "Check the totals", status: "active" }, { text: "Write the verdict", status: "pending" }],
          state_since: new Date(Date.now() - 372_000).toISOString(), last_action: "Reading order-form.ts", last_action_at: new Date(Date.now() - 18_000).toISOString(),
        },
      }),
    ];
    await page.setViewportSize({ width: 1100, height: 760 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: sessions, get_active_sessions: sessions, list_subchats_on: ["main"],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        respond_question: false, confirm_question_rendered: null, list_auto_accept: [], set_auto_accept: null,
      },
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    await page.locator("#session-pane .session-composer").waitFor();
    await page.waitForTimeout(800);
    await fireEvent(page, "question-requested", [{
      id: "q-sub", session_id: "sub-a", display_session_id: "main", seq: 1, sub_name: "Order form review",
      questions: [{ question: "Should delivery cost show before checkout?", header: "Delivery", options: [{ label: "Yes, under the total", description: "People see the full price before they start." }, { label: "No, at checkout", description: "The order form stays shorter." }, { label: "Only for far addresses", description: "Free nearby, a price line for the rest." }] }],
    }]);
    const card = page.locator(".prompt-card");
    const chip = card.locator(".prompt-card__header .prompt-from--sub");
    await expect(chip).toHaveText("Order form review");
    await page.waitForTimeout(800);
    await chip.hover();
    const hover = page.locator(".sx-hover-card");
    await expect(hover).toBeVisible();
    await page.waitForTimeout(600);
    await only(page, ".prompt-card, .sx-hover-card");
    await shootUnion(page, [(await card.boundingBox())!, (await hover.boundingBox())!], V168, "chat-by-name", 20);
  });

  test("0.2.168 the Plan card opens on Done while nothing is running", async ({ page }) => {
    const finished = (id: string, name: string, pid: number, min: number) =>
      sub159(id, name, pid, { subchat_finished: true, awaiting: "done", started_at: ago159((min + 30) * MIN159), progress: { plan: null, state_since: ago159(min * MIN159) } });
    const fin = (subId: string, min: number, verdict: string) => ({
      id: `f-${subId}`, ts: NOW159 - min * MIN159, parent_id: "main", kind: "finish", sub_id: subId, sub_name: subId, round: 1, model: "sonnet", effort: "high",
      verdict, tone: "good", text: "Text.", points: [], done: [], not_done: [], waiting_on: [], your_move: [], facts: null, sum: null, set_key: null,
    });
    const rows = [chat159("main", "CV redesign", 101), finished("f1", "Header build", 111, 5), finished("f2", "Invite modal", 112, 20), finished("f3", "Footer links", 113, 45)];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({
        list_instances: rows, get_active_sessions: rows, list_done_history: { subs: [], total: 0 }, list_chat_questions: { questions: [] },
        list_subchat_cards: [fin("f1", 5, "Header built"), fin("f2", 20, "Modal done"), fin("f3", 45, "Links fixed")],
      }),
    });
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash .cdash-plan");
    await expect(plan.locator('.pf-tab[data-tab="done"]')).toHaveAttribute("aria-pressed", "true");
    await expect(plan.locator(".pf-dl .pf-feat")).toHaveCount(3);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(900);
    await only(page, "#session-pane .cdash-plan");
    await shoot(page, plan, V168, "plan-opens-done", 24);
  });

  test.describe("0.2.168 phone", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

    test("0.2.168 a main chat on the phone is three pages", async ({ page }) => {
      const chat = (id: string, name: string, pid: number, over: Record<string, unknown> = {}) =>
        sessionInstance({ session_id: id, name, pid, cwd: CWD168, project_id: "p-b", awaiting: "done", ...over } as never);
      const since = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();
      const sub = (id: string, name: string, pid: number, min: number, over: Record<string, unknown>) =>
        chat(id, name, pid, { subchat_of: "main", awaiting: null, started_at: since(min), progress: { plan: PLAN159, state_since: since(2) }, ...over });
      const rows = [
        chat("main", "Bakery website", 201), chat("b", "Menu page", 202),
        sub("s", "Order form build", 203, 12, { busy: true }), sub("t", "Photo gallery", 204, 7, { busy: true }), sub("u", "Opening hours", 205, 3, { awaiting: "question" }),
      ];
      const history = [
        userMsg("can customers order from the site?"),
        ...tool158("mcp__cc_conductor__send_message", { kind: "answer", verdict: "Not yet", tone: "good", text: "The order form is being built now." }, "a1"),
        userMsg("build it, and ask me about delivery"),
        ...tool158("mcp__cc_conductor__write_plan", { steps: [{ text: "Build the order form", status: "active" }, { text: "Try it on a phone", status: "pending" }] }, "a2"),
        ...tool158("mcp__cc_conductor__send_message", { kind: "blocker", verdict: "Needs the delivery price", tone: "bad", text: "Tell me what delivery costs." }, "a3"),
      ];
      await mountViewPhone(page, {
        view: "sessions",
        invoke: {
          ...SESSIONS_BASE_INVOKE, list_instances: rows, get_active_sessions: rows, list_subchats_on: ["main"],
          list_session_characters: {}, get_project_icon: null, get_project_tech: null,
          load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
        },
      });
      await page.locator('#sessions-list li[data-session-id="main"]').first().tap();
      const pane = page.locator("#session-pane");
      await pane.locator(".cdp-tabs").waitFor();
      await pane.locator('.cdp-col[data-page="1"] .cdash-strip-text').waitFor();
      await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
      const shots: string[] = [];
      for (const i of [0, 1, 2]) {
        await pane.locator(`.cdp-tab[data-page="${i}"]`).tap();
        await expect.poll(() => pane.locator(".cdp-scroller").evaluate((el) => Math.round((el.scrollLeft / el.clientWidth) * 100) / 100)).toBe(i);
        await page.waitForTimeout(900);
        shots.push((await page.screenshot()).toString("base64"));
      }
      // Three real screens side by side: one phone shot alone cannot show that there are three pages.
      await page.setViewportSize({ width: 1360, height: 850 });
      await page.setContent(`<meta name="viewport" content="width=1360"><body style="margin:0;height:850px;background:#05060a;display:flex;gap:40px;align-items:center;justify-content:center">${shots.map((s) => `<img src="data:image/png;base64,${s}" style="width:390px;height:800px;border-radius:18px;outline:1px solid #2a2d3a">`).join("")}</body>`);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(IMG, V168, "phone-pages.png"), clip: { x: 0, y: 0, width: 1360, height: 850 } });
    });

    test("0.2.168 messages that failed on the phone each keep a Retry", async ({ page }) => {
      const session = sessionInstance({ session_id: "phone-chat", name: "Menu page", pid: 101, cwd: CWD168, busy: false, awaiting: null } as never);
      const history = [userMsg("what is left on the menu page?")];
      await page.route("**/api/sessions/*/send", (route) => route.fulfill({ status: 500, json: { message: "daemon client not connected" } }));
      await mountViewPhone(page, {
        view: "sessions",
        invoke: {
          ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session],
          get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
          load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
          context_status: ctx158, list_slash_commands: [], list_auto_accept: [], set_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" }, clear_composer_draft: { updated_at: "2026-11-06T00:00:00.000Z" }, set_held_messages: { updated_at: "2026-11-06T00:00:00.000Z" },
        },
      });
      await page.locator('#sessions-list li[data-session-id="phone-chat"]').first().tap();
      const input = page.locator("#session-pane .session-composer textarea").first();
      await input.waitFor();
      for (const text of ["add the sourdough price", "then publish the page"]) {
        await input.fill(text);
        await page.locator("#session-pane .session-composer .composer-send").first().tap();
        await page.waitForTimeout(700);
      }
      await expect(page.locator("#session-pane .msg.user.send-failed")).toHaveCount(2);
      await page.waitForTimeout(700);
      await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
      // The token footers and the earlier message would be cut by the crop.
      await page.addStyleTag({ content: "body * { visibility: hidden !important; } .msg.user.send-failed, .msg.user.send-failed *:not([hidden]) { visibility: visible !important; }" });
      const bubbles = page.locator("#session-pane .msg.user.send-failed");
      const a = (await bubbles.first().boundingBox())!;
      const b = (await bubbles.last().boundingBox())!;
      const w = Math.min(390, (b.y + b.height - a.y + 32) * RATIO), h = w / RATIO;
      const x = Math.max(0, Math.min(390 - w, Math.max(a.x + a.width, b.x + b.width) + 16 - w));
      await page.screenshot({ path: path.join(IMG, V168, "phone-retry.png"), clip: { x, y: Math.max(0, (a.y + b.y + b.height) / 2 - h / 2), width: w, height: h } });
    });
  });

  test("0.2.168 a pasted draft reads well and offers Learn & archive", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await mountView(page, { invoke: { list_slash_commands: [] } });
    await page.evaluate(async () => {
      const w = window as unknown as Record<string, any>;
      const now = new Date().toISOString();
      const draft = {
        id: "aaaaaaaa-1111-4111-8111-111111111111", topic: "Opening week", brief: "", receipts: [],
        variants: [{ recipient: "Bruno", handle_n: 1, current: 1, versions: [{ n: 1, body: "Old text.", author: "ai", note: "first pass", created_at: now }] }],
        state: "needs-you", origin_session_id: "sess-A", origin_label: "bakery", created_at: now, updated_at: now, seen_by_origin: true,
      };
      const v = draft.variants[0]!;
      const tauri = w.__TAURI__;
      const passthrough = tauri.core.invoke;
      tauri.core.invoke = (cmd: string, args: any) => {
        if (cmd === "list_message_drafts") return Promise.resolve({ drafts: JSON.parse(JSON.stringify([draft])) });
        if (cmd === "set_draft_body") {
          if (v.versions.length < 2) v.versions.push({ n: 2, body: args.body, author: "user", note: "your edit", created_at: now });
          else v.versions[1]!.body = args.body;
          v.current = 2;
          return Promise.resolve(null);
        }
        if (cmd === "set_draft_version" || cmd === "set_draft_state") return Promise.resolve(null);
        return passthrough(cmd, args);
      };
      const host = document.createElement("div");
      host.id = "drafts-shot-host";
      host.style.cssText = "position:fixed;top:40px;left:40px;width:560px;height:350px;z-index:1;display:flex;background:var(--color-background)";
      document.body.appendChild(host);
      const mod = await import("/views/sessions/drafts-panel.ts");
      mod.mountDraftsPanel(host).setSessionScope("sess-A");
    });
    const panel = page.locator("#drafts-shot-host");
    await panel.locator(".dr-card").click();
    const body = panel.locator(".dr-body");
    await body.click();
    await page.keyboard.press("Control+A");
    await body.evaluate((el) => {
      const ink = 'style="color: rgb(29, 28, 29); background-color: rgb(255, 255, 255); font-family: serif;"';
      const html = `<div ${ink}><div>We open on Monday!<span data-stringify-type="paragraph-break"></span><b ${ink}>This week</b></div><ul ${ink}><li ${ink}>Free coffee with every loaf</li><li ${ink}>Orders from the website</li></ul><div ${ink}>Hours are on <a href="https://example.com/hours">our page</a>.</div></div>`;
      const data = new DataTransfer();
      data.setData("text/html", html);
      data.setData("text/plain", "flat");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(body.locator("li")).toHaveCount(2);
    await panel.locator("[data-back]").click();
    await panel.locator(".dr-card").click();
    await expect(panel.locator("[data-learn-archive]")).toHaveText("Learn & archive");
    await page.waitForTimeout(600);
    await only(page, "#drafts-shot-host");
    await shoot(page, panel, V168, "draft-learn", 16);
  });

  test("0.2.168 the offload switch covers research and test subs", async ({ page }) => {
    await page.setViewportSize({ width: 520, height: 900 });
    await mountView(page, { view: "settings-chat-defaults", invoke: { get_settings: { theme: "void" }, save_settings: null } });
    await page.locator(".view-settings-chat-defaults").waitFor();
    const row = page.locator(".kit-row", { has: page.locator("#chatDefaultsOffload") });
    await expect(row).toContainText("Offload research and test subs");
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(600);
    await page.addStyleTag({ content: "#test-build-banner { display: none !important; }" });
    await shoot(page, row, V168, "offload-switch", 8);
  });

  test("0.2.168 a resolved subchat message stays in the Feed", async ({ page }) => {
    const session = sessionInstance({ session_id: "main", name: "Bakery website", pid: 101, cwd: CWD168 });
    // Each of one sub's earlier blockers is resolved by its next one; only the newest stands.
    const blocker = (id: string, min: number, verdict: string, text: string) => ({
      id, ts: NOW159 - min * MIN159, parent_id: "main", kind: "blocker", sub_id: "sub-orders", sub_name: "Order form", round: null,
      verdict, tone: "neutral", text, points: [], done: [], not_done: [], waiting_on: [], your_move: [], facts: null, sum: null, set_key: null,
    });
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 860 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: [userMsg("get the order form working")], oldest_seq: 0, newest_seq: 1, has_more: false },
        list_subchat_cards: [
          blocker("a", 42, "The mail password is missing", "The form cannot send until the password is saved."),
          blocker("b", 23, "Which inbox gets the orders?", "The old site and the flyer name two different ones."),
          blocker("c", 4, "The test order never arrived", "It left the form, but the shop inbox stayed empty."),
        ],
        load_dashboard_digest: { events: [], continues_from: null },
      },
    });
    await installFeedMarks(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const feed = page.locator("#session-pane .cdash .cdash-feed");
    await expect(feed.locator(".fd-row")).toHaveCount(3);
    await expect(feed.locator(".fd-row.is-resolved")).toHaveCount(2);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(900);
    await only(page, "#session-pane .cdash-feed");
    await shoot(page, feed, V168, "feed-resolved", 24);
  });

  // ---- 0.2.169 ---------------------------------------------------------------------------------
  const V169 = "0.2.169";
  const NO_BANNER = "#test-build-banner { display: none !important; }";

  /** The harness skips boot's theme paint, so paint the default dark. */
  const dark = (page: Page) => page.evaluate(() => Object.assign(document.documentElement.dataset, { theme: "void", mode: "dark" }));

  /** Like `only`, for surfaces behind which something sets its own visibility. */
  const alone = (page: Page, selectors: string[]) =>
    page.addStyleTag({ content: `body * { visibility: hidden !important; } ${selectors.map((x) => `${x}, ${x} *:not([hidden])`).join(", ")} { visibility: visible !important; } ${NO_BANNER}` });

  /** Real phone screens side by side on a 16:10 sheet. */
  async function phones169(page: Page, shots: string[], name: string): Promise<void> {
    await page.setViewportSize({ width: 1360, height: 850 });
    await page.setContent(`<meta name="viewport" content="width=1360"><body style="margin:0;height:850px;background:#05060a;display:flex;gap:80px;align-items:center;justify-content:center">${shots.map((s) => `<img src="data:image/png;base64,${s}" style="width:390px;height:800px;border-radius:18px;outline:1px solid #2a2d3a">`).join("")}</body>`);
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(IMG, V169, `${name}.png`), clip: { x: 0, y: 0, width: 1360, height: 850 } });
  }

  test("0.2.169 the reply is the first slide of its question card", async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 640 });
    await mountView(page);
    await dark(page);
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/permission-modal/question-ui.ts");
      mod.renderQuestionUI({
        id: "p1",
        reply: { text: "## The order form is built\n\nIt works on the phone and sends to the shop inbox. One thing is left open: **delivery**.\n\n- Nearby addresses cost nothing today\n- Far ones have no price on the site yet\n- People first see the total at checkout\n\nNothing is published until you pick." },
        questions: [{ question: "Should delivery cost show before checkout?", options: [{ label: "Yes" }, { label: "No" }] }],
        submitLabel: "Submit", submitIcon: "ph-paper-plane-right", cancelLabel: "Skip", onSubmit: () => {}, onCancel: () => {},
      });
    });
    const card = page.locator(".prompt-card");
    await expect(page.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", "-1");
    await page.waitForTimeout(900);
    await alone(page, [".prompt-card"]);
    await shoot(page, card, V169, "reply-slide", 16);
  });

  test("0.2.169 model and effort are one row of buttons each", async ({ page }) => {
    const session = sessionInstance({ session_id: "main", name: "Bakery website", pid: 101, cwd: CWD168, model: "claude-opus-5-5", effort: "high", busy: false, awaiting: null, account_id: "acc-1" } as never);
    const history = [userMsg("what is left on the menu page?")];
    await page.setViewportSize({ width: 1000, height: 640 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session],
        get_settings: { theme: "void", statuslineRowsV2Applied: true },
        list_accounts: [acc("acc-1", "Personal", "#8b5cf6", "user", "subscription")],
        session_live_cwd: CWD168, get_git_info: { branch: "master", repo: "bakery-site", ahead: 2, behind: 0, sha: "abc1234", insertions: null, deletions: null },
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
        context_status: ctx158, list_slash_commands: [], list_auto_accept: [],
      },
    });
    await dark(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const chip = page.locator("#session-pane .sb-model-effort-btn");
    await chip.click();
    const popover = page.locator(".sb-model-effort-popover");
    await expect(popover.locator(".sb-me-seg").first()).toBeVisible();
    await page.mouse.move(2, 2);
    await page.waitForTimeout(700);
    await alone(page, [".sb-model-effort-popover", "#session-pane .sb-model-effort-btn", "#session-pane .sb-account-btn"]);
    await shootUnion(page, [(await popover.boundingBox())!, (await chip.boundingBox())!], V169, "model-effort", 18);
  });

  test("0.2.169 chats read as plain chats", async ({ page }) => {
    const session = sessionInstance({ session_id: "main", name: "Bakery website", pid: 101, cwd: CWD168, busy: false, awaiting: null } as never);
    const said = (text: string) => ({ type: "assistant_message", content: [{ type: "text", text }], streaming: false, timestamp: 0 });
    const history = [
      userMsg("where does the order button go?"),
      said("In the header, right of the opening hours. The menu there already links to the phone number, so **Order** can sit next to it."),
      userMsg("good, add it"),
      said("It is in, next to the phone number."),
      ...tool158("mcp__cc_conductor__send_message", { kind: "do_this", verdict: "Send one test order", text: "I cannot read the shop inbox, so check that it arrives." }, "s1"),
    ];
    await page.setViewportSize({ width: 820, height: 640 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: [session], get_active_sessions: [session],
        load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
      },
    });
    await dark(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const messages = page.locator("#session-pane .session-messages");
    await expect(messages.locator(".mc-root")).toBeVisible();
    await page.waitForTimeout(900);
    await only(page, "#session-pane .session-messages");
    const first = (await messages.locator(".msg.user").first().boundingBox())!;
    const last = (await messages.locator(".mc-root .mc-card").boundingBox())!;
    const pane = (await messages.boundingBox())!;
    await shootUnion(page, [{ x: pane.x, y: first.y, width: pane.width, height: last.y + last.height - first.y }], V169, "plain-chat", 12);
  });

  test("0.2.169 a main chat hands each job to a subchat", async ({ page }) => {
    const rows = [
      chat159("main", "Bakery website", 101),
      sub159("sub-form", "Order form", 102, { busy: true, progress: { plan: PLAN159 as never, state_since: ago159(2 * MIN159) } }),
      sub159("sub-photos", "Photo gallery", 103, { busy: true, started_at: ago159(7 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } }),
      sub159("sub-hours", "Opening hours", 104, { busy: true, started_at: ago159(3 * MIN159), progress: { plan: PLAN159 as never, state_since: ago159(MIN159) } }),
    ];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1040, height: 700 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({
        list_instances: rows, get_active_sessions: rows, list_subchat_cards: [], list_done_history: { subs: [], total: 0 }, list_chat_questions: { questions: [] },
        load_history_page: {
          events: [userMsg("add an order form, a photo gallery and the new opening hours"), ...tool158("mcp__cc_conductor__send_message", { kind: "answer", verdict: "Three subchats started", text: "One for each job. You can keep typing here." }, "s1")],
          oldest_seq: 0, newest_seq: 3, has_more: false,
        },
      }),
    });
    await dark(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    await expect(page.locator("#session-pane .cdash-plan .pf-feat")).toHaveCount(3);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(900);
    await only(page, "#session-pane");
    const dash = (await page.locator("#session-pane .cdash").boundingBox())!;
    await page.screenshot({ path: path.join(IMG, V169, "subs-by-themselves.png"), clip: { x: dash.x, y: dash.y, width: dash.width, height: dash.width / RATIO } });
  });

  test("0.2.169 the Plan card shows what waits on what", async ({ page }) => {
    const sub = (id: string, name: string, pid: number, minutes: number, over: Record<string, unknown>) =>
      sub159(id, name, pid, { started_at: ago159(minutes * MIN159), ...over } as Over159);
    const waits = (extra: Record<string, unknown>) => ({ plan: null, state_since: null, ...extra });
    const rows = [
      chat159("main", "Bakery website", 101),
      sub("sub-form", "Order form", 102, 14, { busy: true, progress: waits({}) }),
      sub("sub-photos", "Photo gallery", 103, 8, { busy: true, progress: waits({}) }),
      sub("sub-mail", "Order emails", 104, 12, { progress: waits({ declared_wait: "Order form", declared_wait_on: "sub-form" }) }),
      sub("sub-publish", "Publish the site", 105, 0, { started_at: null, progress: waits({ waiting_for: "waiting for Order emails", waits_on: ["sub-mail"] }) }),
    ];
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountView(page, {
      view: "sessions", chatView: "dashboard",
      invoke: dash159({ list_instances: rows, get_active_sessions: rows, list_subchat_cards: [], list_done_history: { subs: [], total: 0 }, list_chat_questions: { questions: [] }, load_dashboard_digest: { events: [] } }),
    });
    await dark(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    const plan = page.locator("#session-pane .cdash-plan");
    await plan.locator(".pf-qhd").click();
    await page.waitForTimeout(700);
    await plan.locator(".pf-feat .pf-title", { hasText: "Order emails" }).hover();
    await expect(plan.locator(".pf-feat.is-lit")).toHaveCount(1);
    await page.waitForTimeout(900);
    await only(page, "#session-pane .cdash-plan");
    await shoot(page, plan, V169, "plan-waits", 20);
  });

  test("0.2.169 putting a main chat away asks first", async ({ page }) => {
    const rows = [
      chat159("main", "Bakery website", 101, { cwd: CWD168 }),
      sub159("sub-form", "Order form", 102, { cwd: CWD168, busy: true }),
      sub159("sub-photos", "Photo gallery", 103, { cwd: CWD168, busy: true }),
    ];
    await page.setViewportSize({ width: 900, height: 600 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: rows, get_active_sessions: rows, list_subchats_on: ["main"],
        list_projects: [{ id: "p1", path: CWD168, name: "bakery-site", main_chat_id: "main" }],
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        list_slash_commands: [], list_auto_accept: [], confirm_question_rendered: null, clear_session: true, cancel_turn: null,
      },
    });
    await dark(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    await expect(page.locator("#session-pane .session-header .title")).toHaveText("bakery-site");
    await page.waitForTimeout(500);
    await page.locator("body").click({ position: { x: 2, y: 2 } });
    await page.keyboard.press("Control+w");
    const title = page.locator(".app-confirm-title");
    await expect(title).toHaveText("Put away bakery-site's main chat?");
    await page.waitForTimeout(700);
    await page.addStyleTag({ content: NO_BANNER });
    const card = title.locator("xpath=ancestor::*[parent::*[contains(@class,'app-confirm-overlay')]]");
    await shoot(page, card, V169, "put-away-asks", 28);
  });

  test.describe("0.2.169 phone", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

    test("0.2.169 the phone's chat sheet and bottom bar", async ({ page }) => {
      const chat = (id: string, name: string, pid: number) =>
        sessionInstance({ session_id: id, name, pid, model: "claude-opus-5-5", cwd: CWD168, project_id: "p-b", account_id: "acc-1", busy: false, awaiting: "done" } as never);
      const rows = [chat("a", "Order form", 101), chat("b", "Menu page", 102), chat("c", "Photo gallery", 103)];
      const history = [userMsg("what is left on the order form?"), assistantMsg("Only the delivery price. Everything else works on the phone.")];
      await mountViewPhone(page, {
        view: "sessions",
        invoke: {
          ...SESSIONS_BASE_INVOKE, list_instances: rows, get_active_sessions: rows,
          list_session_characters: {}, get_project_icon: null, get_project_tech: null,
          list_accounts: [{ id: "acc-1", label: "personal", icon: "user", colour: "#8b5cf6", kind: "subscription" }],
          get_git_info: { branch: "master", repo: "bakery-site", ahead: 3, behind: 0, sha: "abc1234", insertions: null, deletions: null },
          context_status: { pct_used: 34, occupancy: 68000, window: 200000, window_known: true },
          load_history_page: { events: history, oldest_seq: 0, newest_seq: history.length, has_more: false },
        },
      });
      await page.locator('#sessions-list li[data-session-id="a"]').first().tap();
      await page.locator("#session-pane .session-composer textarea").waitFor();
      await page.addStyleTag({ content: NO_BANNER });
      await page.locator("#viewMoreBtn").tap();
      await expect(page.locator('.msheet[data-state="open"]')).toBeVisible();
      await expect.poll(() => page.locator(".msheet").evaluate((el) => (el as HTMLElement).style.getPropertyValue("--msheet-at"))).toBe("1");
      await page.waitForTimeout(600);
      const sheet = (await page.screenshot()).toString("base64");
      // A fresh load: closing the sheet by hand is not what this picture is about.
      await page.reload();
      await page.locator('#sessions-list li[data-session-id="a"]').first().tap();
      await page.locator("#session-pane .session-composer textarea").waitFor();
      await page.addStyleTag({ content: NO_BANNER });
      await page.locator("#sessions-list li[data-heads-fan]").tap();
      await expect(page.locator(".heads-bar.is-open")).toBeVisible();
      await expect(page.locator("#sessions-list li.row-exiting, #sessions-list li.row-entering")).toHaveCount(0);
      await page.waitForTimeout(900);
      const bar = (await page.screenshot()).toString("base64");
      await phones169(page, [sheet, bar], "phone-sheet-bar");
    });

    test("0.2.169 a waiting question on the phone", async ({ page }) => {
      await mountView(page);
      await dark(page);
      await page.evaluate(async () => {
        const mod = await import("/views/sessions/permission-modal/question-ui.ts");
        const row = (label: string, price: string) => `<div style="display:flex;justify-content:space-between;gap:40px;min-width:200px;padding:5px 0"><span>${label}</span><b>${price}</b></div>`;
        mod.renderQuestionUI({
          id: "p1",
          questions: [{
            question: "Is this the order summary you want?", header: "Order", preview: `<div style="padding:14px 18px;background:var(--color-surface);color:var(--color-text);font-size:14px">${row("Sourdough", "4.50")}${row("Rye loaf", "3.80")}${row("Delivery", "2.00")}</div>`,
            options: [{ label: "Yes, keep it", description: "Publish it as shown." }, { label: "Change something", description: "Say what in the box." }],
          }],
          submitLabel: "Submit", submitIcon: "ph-paper-plane-right", cancelLabel: "Skip", onSubmit: () => {}, onCancel: () => {},
        });
      });
      const card = page.locator(".prompt-card");
      await expect(page.frameLocator(".prompt-panel.is-active .prompt-qpic__frame").getByText("Sourdough")).toBeVisible();
      await page.waitForTimeout(900);
      await alone(page, [".prompt-card"]);
      await expect(card).toBeInViewport();
      await phones169(page, [(await page.screenshot()).toString("base64")], "phone-question");
    });
  });

  // ---- 0.2.170 ---------------------------------------------------------------------------------
  const V170 = "0.2.170";
  const whenDone170 = (over: Record<string, unknown>) => ({
    action: "sleep", phase: "watching", countdown_remaining_secs: null, waiting_on: [], gave_up_reason: null, snoozed_until_unix_ms: null, ...over,
  });

  test("0.2.170 the sleep pill counts down and opens the postpone card", async ({ page }) => {
    await page.clock.setFixedTime(NOW159);
    await page.setViewportSize({ width: 900, height: 600 });
    await mountView(page, {
      view: "sessions",
      invoke: { ...SESSIONS_BASE_INVOKE, list_instances: [], get_active_sessions: [], get_when_done_state: whenDone170({ snoozed_until_unix_ms: NOW159 + 24 * MIN159 + 10_000 }) },
    });
    await dark(page);
    const chip = page.locator("#when-done-chip-host");
    await expect(chip).toContainText("24:10 until sleep");
    await chip.locator("[data-when-done-chip]").click();
    const pop = page.locator(".when-done-popover");
    await expect(pop.locator(".wd-card-btn:visible")).toHaveText(["+30 min", "Pick time", "Don't sleep"]);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(600);
    await alone(page, ["#when-done-chip-host", ".when-done-popover"]);
    await shootUnion(page, [(await chip.boundingBox())!, (await pop.boundingBox())!], V170, "sleep-countdown", 16);
  });

  test("0.2.170 the question card's top", async ({ page }) => {
    const jobs: Record<string, string> = { main: "Main chat", s1: "Order form", s2: "Photo gallery" };
    const ids = Object.keys(jobs);
    const sessions = ids.map((id, i) =>
      sessionInstance({ session_id: id, name: jobs[id]!, pid: 100 + i, cwd: CWD168, ...(id === "main" ? {} : { subchat_of: "main" }) }));
    const topics = [
      "Which pages go live first?", "Should prices show on the menu?", "Where does the order button go?", "Do you want a photo on the front page?",
      "Which opening hours are right?", "Should delivery cost show early?", "Which inbox gets the orders?", "Keep the old logo?",
      "Add a map to the contact page?", "Which language comes first?", "Show allergens on each item?", "Publish tonight?",
    ];
    const asks = ids.map((id, i) => ({
      id: `p-${id}`, session_id: id, seq: i + 1, ...(id === "main" ? {} : { display_session_id: "main", sub_name: jobs[id], sub_task: "A job" }),
      questions: (id === "main" ? topics : topics.slice(0, 1)).map((question) => ({
        question, domain: "ux", options: [{ label: "Yes", description: "Do it this way." }, { label: "No", description: "Leave it as it is." }],
      })),
    }));
    await page.setViewportSize({ width: 820, height: 700 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: sessions, get_active_sessions: sessions, list_subchats_on: ["main"],
        list_pending_prompts: asks.map((p) => ({ id: p.id, event: "question-requested", durable: true, payload: p })),
        get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
        load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
        confirm_question_rendered: null,
      },
    });
    await dark(page);
    await page.locator('#sessions-list li[data-session-id="main"]').click();
    await page.locator("#session-pane .session-composer").waitFor();
    await expect(page.locator(".prompt-asker")).toHaveCount(3);
    const card = page.locator(".prompt-card");
    // The main chat's tab holds the twelve questions.
    await page.locator(".prompt-asker", { hasText: "Main chat" }).click();
    await expect(card.locator(".prompt-num")).toBeVisible();
    for (const panel of [0, 1]) {
      await card.locator(`.prompt-panel[data-panel="${panel}"] .prompt-q__opts label`).first().click();
      await expect(card.locator(".prompt-panel.is-active")).toHaveAttribute("data-panel", String(panel + 1));
    }
    await expect(card.locator(".prompt-num")).toContainText("3");
    await page.waitForTimeout(500);
    await card.locator(".prompt-num").click();
    await expect(card.locator(".prompt-menu__row").first()).toBeVisible();
    await page.mouse.move(2, 2);
    await page.waitForTimeout(700);
    await alone(page, [".prompt-askers-wrap", ".prompt-card"]);
    await shootUnion(page, [(await page.locator(".prompt-askers-wrap").boundingBox())!, (await card.boundingBox())!], V170, "question-top", 12);
  });

  test("0.2.170 open chats by project", async ({ page }) => {
    const sub = (id: string, name: string, pid: number) => chat159("main", name, pid, { session_id: id, cwd: CWD168, subchat_of: "main", busy: true, awaiting: null });
    const rows = [
      chat159("main", "Planning", 101, { cwd: CWD168, busy: true, awaiting: null }),
      sub("a", "Order form", 102),
      sub("b", "Photo gallery", 103),
      sessionInstance({ session_id: "solo", name: "Fix the login test", pid: 104, project_id: "p2", cwd: "C:/Projects/cv-site", busy: true, awaiting: null }),
    ];
    await page.setViewportSize({ width: 900, height: 600 });
    await mountView(page, {
      view: "sessions",
      invoke: {
        ...SESSIONS_BASE_INVOKE, list_instances: rows, get_active_sessions: rows, list_subchats_on: ["main"],
        list_projects: [{ id: "p1", path: CWD168, name: "bakery-site", main_chat_id: "main" }],
        get_sub_brief: { brief: null },
        get_when_done_state: whenDone170({ action: "shutdown", waiting_on: ["main", "a", "b", "solo"] }),
      },
    });
    await dark(page);
    const count = page.locator("[data-when-done-count]");
    await expect(count).toHaveText("4 chats");
    await count.click();
    const list = page.locator(".cbp-popover");
    await expect(list.locator(".cbp-project .cbp-name")).toHaveText(["bakery-site", "cv-site"]);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(600);
    await alone(page, ["#when-done-chip-host", ".cbp-popover"]);
    await shootUnion(page, [(await page.locator("#when-done-chip-host").boundingBox())!, (await list.boundingBox())!], V170, "chats-by-project", 16);
  });

  test("0.2.170 answer while looking at a preview", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    await mountView(page);
    await dark(page);
    await page.evaluate(async () => {
      const mod = await import("/views/sessions/permission-modal/question-ui.ts");
      const header = (bg: string, align: string, button: string) =>
        `<div style="min-height:340px;display:flex;flex-direction:column;justify-content:center;align-items:${align};gap:16px;padding:40px;background:${bg};color:#fff;font-family:sans-serif"><div style="font-size:44px;font-weight:700">Corner Bakery</div><div style="font-size:20px;opacity:0.85">Fresh bread from 7 every morning</div><div style="padding:12px 28px;border-radius:999px;background:#fff;color:#1f2937;font-size:18px;font-weight:600">${button}</div></div>`;
      mod.renderQuestionUI({
        id: "p1",
        questions: [{
          question: "Which front page do you like?", header: "Front page", domain: "ux", multiSelect: true,
          options: [
            { label: "Warm", preview: header("#9a3412", "center", "Order now") },
            { label: "Calm", preview: header("#14532d", "flex-start", "See the menu") },
            { label: "Night", preview: header("#1e1b4b", "flex-end", "Order now") },
          ],
        }],
        supportsExtras: true, submitLabel: "Submit", submitIcon: "ph-paper-plane-right", cancelLabel: "Skip", onSubmit: () => {}, onCancel: () => {},
      });
    });
    await page.locator(".prompt-panel.is-active .prompt-opt__expand").first().click();
    const view = page.locator(".auq-fs");
    await expect(view).toBeVisible();
    await view.locator('[data-fs-tick="0"]').click();
    await expect(view.locator('[data-fs-tick="0"]')).toHaveAttribute("aria-pressed", "true");
    await view.locator(".composer-textarea").fill("This one, with the green from the second");
    await expect(page.frameLocator(".auq-fs .auq-fs__frame").getByText("Corner Bakery")).toBeVisible();
    await page.mouse.move(2, 2);
    await page.waitForTimeout(900);
    await page.addStyleTag({ content: NO_BANNER });
    await page.screenshot({ path: path.join(IMG, V170, "preview-answer.png") });
  });

  test("0.2.170 name your browser profiles", async ({ page }) => {
    await page.setViewportSize({ width: 520, height: 900 });
    await mountView(page, {
      view: "settings-browser",
      invoke: {
        get_settings: {
          theme: "void", claudeBrowserEnabled: true, claudeBrowserMode: "mine", claudeBrowserMineApp: "brave",
          claudeBrowserMineProfile: "Profile 1", claudeBrowserNames: { "brave/Profile 8": "Brave Work" },
        },
        browser_status: {
          running: false,
          extensionDir: "C:/app/browser-extension",
          browsers: [
            { id: "brave/Profile 1", app: "brave", name: "Brave Personal", browserName: "Brave Personal", connected: true },
            { id: "brave/Profile 8", app: "brave", name: "Brave Work", browserName: "Brave Work", connected: true },
          ],
        },
      },
    });
    await dark(page);
    await page.locator(".cd-browser").nth(1).waitFor();
    await page.waitForTimeout(600);
    await page.addStyleTag({ content: NO_BANNER });
    await shootUnion(page, [
      (await page.locator(".cd-browser").first().boundingBox())!,
      (await page.locator("#chatDefaultsBrowserDefault").boundingBox())!,
    ], V170, "browser-profiles", 16);
  });
});
