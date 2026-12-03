// asserts: src/shared/chat/draft-paste.ts
// asserts: src/shared/chat/draft-markdown.ts
// asserts: src/views/sessions/drafts-editor.ts
// A rich paste through a real browser's editing engine: jsdom has no
// execCommand, so only this proves what insertHTML leaves in the draft.
import { test, expect } from "@playwright/test";
import { mountView } from "./harness";
import { shotDir } from "./shot-dir";

const SCREENSHOT_DIR = shotDir();

const INK = 'style="color: rgb(29, 28, 29); background-color: rgb(29, 28, 29); font-family: serif;"';
const BREAK = '<span data-stringify-type="paragraph-break"></span>';
const SLACK =
  `<div ${INK}><div><img src="https://emoji.invalid/p.gif" alt=":party_parrot:" ${INK}> The release is out!${BREAK}<b ${INK}>App</b></div>` +
  `<ul ${INK}><li ${INK}>Claim link signup</li><li ${INK}>Amplitude changes</li></ul>` +
  `<div ${INK}><b>Admin</b> <i>(most important)</i></div><ul><li>Attach billers</li></ul>` +
  `<div ${INK}>Updated Flutter<br><i>Keep them current.</i></div></div>`;

const EXPECTED = [
  ":party_parrot: The release is out!",
  "",
  "**App**",
  "",
  "- Claim link signup",
  "- Amplitude changes",
  "",
  "**Admin** _(most important)_",
  "",
  "- Attach billers",
  "",
  "Updated Flutter",
  "_Keep them current._",
].join("\n");

test("a Slack paste reads in the app's colours and survives save, reopen and Copy", async ({ page }) => {
  await mountView(page, { invoke: { list_slash_commands: [] } });
  const external: string[] = [];
  page.on("request", (r) => { if (r.url().includes("emoji.invalid")) external.push(r.url()); });

  await page.evaluate(async () => {
    const w = window as unknown as Record<string, any>;
    const now = new Date().toISOString();
    const store = {
      drafts: [{
        id: "aaaaaaaa-1111-4111-8111-111111111111", topic: "Release summary", brief: "", receipts: [],
        variants: [{ recipient: "Bruno", handle_n: 1, current: 1,
          versions: [{ n: 1, body: "Old text.", author: "ai", note: "first pass", created_at: now }] }],
        state: "needs-you", origin_session_id: "sess-A", origin_label: "release",
        created_at: now, updated_at: now, seen_by_origin: true,
      }],
    };
    w.__draftStore = store;
    w.__clipboard = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async (items: any[]) => {
          const out: Record<string, string> = {};
          for (const item of items) for (const type of item.types) out[type] = await (await item.getType(type)).text();
          w.__clipboard.push(out);
        },
      },
    });
    const tauri = w.__TAURI__;
    const passthrough = tauri.core.invoke;
    tauri.core.invoke = (cmd: string, args: any) => {
      const d = store.drafts[0]!;
      const v = d.variants[0]!;
      if (cmd === "list_message_drafts") return Promise.resolve({ drafts: JSON.parse(JSON.stringify(store.drafts)) });
      if (cmd === "set_draft_body") {
        // Mirrors the daemon: a repeated save lands on the user's own newest version.
        const last = v.versions[v.versions.length - 1]!;
        if (last.author === "user" && last.n === v.current) last.body = args.body;
        else {
          v.versions.push({ n: last.n + 1, body: args.body, author: "user", note: "your edit", created_at: now });
          v.current = last.n + 1;
        }
        w.__saves = [...(w.__saves ?? []), args.body];
        return Promise.resolve(null);
      }
      if (cmd === "set_draft_version") { v.current = args.n; return Promise.resolve(null); }
      if (cmd === "set_draft_state") { d.state = args.next; return Promise.resolve(null); }
      return passthrough(cmd, args);
    };
    const host = document.createElement("div");
    host.id = "drafts-spec-host";
    host.style.cssText = "position:fixed;top:40px;left:0;width:400px;height:520px;z-index:1;display:flex;background:var(--color-background)";
    document.body.appendChild(host);
    const mod = await import("/views/sessions/drafts-panel.ts");
    mod.mountDraftsPanel(host).setSessionScope("sess-A");
  });

  const panel = page.locator("#drafts-spec-host");
  await panel.locator(".dr-card").click();
  const body = panel.locator(".dr-body");

  await body.click();
  await page.keyboard.press("Control+A");
  await body.evaluate((el, html) => {
    const data = new DataTransfer();
    data.setData("text/html", html);
    data.setData("text/plain", "flat");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, SLACK);

  const sameInk = () => body.evaluate((root) => {
    const ink = getComputedStyle(root).color;
    return Array.from(root.querySelectorAll("*:not(a)")).every((el) => {
      const s = getComputedStyle(el);
      return s.color === ink && s.backgroundColor === "rgba(0, 0, 0, 0)";
    });
  });
  await expect(body.locator("li")).toHaveText(["Claim link signup", "Amplitude changes", "Attach billers"]);
  await expect(body.locator("img")).toHaveCount(0);
  await expect(body).not.toContainText("Old text.");
  expect(await sameInk()).toBe(true);
  expect(external).toEqual([]);
  await panel.screenshot({ path: `${SCREENSHOT_DIR}/drafts-paste.png` });

  // Save and reopen.
  await panel.locator("[data-back]").click();
  const stored = () => page.evaluate(() => (window as any).__draftStore.drafts[0].variants[0].versions.at(-1).body);
  await expect.poll(stored).toBe(EXPECTED);
  await panel.locator(".dr-card").click();
  await expect(body.locator("li")).toHaveCount(3);
  await expect(body.locator("strong")).toHaveText(["App", "Admin"]);

  // A version switch and back writes nothing.
  const saves = await page.evaluate(() => (window as any).__saves.length);
  await panel.locator("[data-versions]").click();
  await panel.locator('[data-version-n="1"]').click();
  await expect(body).toContainText("Old text.");
  await panel.locator("[data-versions]").click();
  await panel.locator('[data-version-n="2"]').click();
  await expect(body.locator("li")).toHaveCount(3);
  expect(await page.evaluate(() => (window as any).__saves.length)).toBe(saves);

  // The edited version offers both learn buttons, and on the narrowest card every control stays inside it.
  await expect(panel.locator("[data-learn-archive]")).toHaveText("Learn & archive");
  await page.evaluate(() => { document.getElementById("drafts-spec-host")!.style.width = "360px"; });
  const right = await panel.evaluate((host) => host.getBoundingClientRect().right);
  for (const control of await panel.locator(".dr-meta button").all()) {
    const box = (await control.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(right + 0.5);
  }
  // One row: Archive is not pushed under the learn buttons.
  const top = async (selector: string) => (await panel.locator(selector).boundingBox())!.y;
  expect(Math.abs((await top("[data-archive]")) - (await top("[data-learn-archive]")))).toBeLessThan(6);
  await panel.screenshot({ path: `${SCREENSHOT_DIR}/drafts-learn.png` });

  await panel.locator("[data-copy]").click();
  await expect.poll(() => page.evaluate(() => (window as any).__clipboard.length)).toBe(1);
  const copied = await page.evaluate(() => (window as any).__clipboard[0]);
  expect(copied["text/html"]).toContain("<li>Claim link signup</li>");
  expect(copied["text/html"]).toContain("<strong>App</strong>");
  expect(copied["text/html"]).toContain(":party_parrot:");
  expect(copied["text/plain"]).toBe(EXPECTED);
});
