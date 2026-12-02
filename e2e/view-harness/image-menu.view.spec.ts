// asserts: src/shared/image-menu/image-menu.ts
import { test, expect } from "@playwright/test";
import { mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";
import { FRAME_MENU_SCRIPT } from "../../src/shared/image-menu/frame-script";

// Right-clicking a picture in the real app page draws our menu, on screen and above the
// lightbox, and ordinary content gets no webview menu.

const SHOTS = ".for_bepy/screenshots/_specs";
const PICTURE = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="240"><rect width="420" height="240" rx="14" fill="#3b3b63"/><circle cx="130" cy="120" r="62" fill="#a78bfa"/><rect x="220" y="82" width="150" height="76" rx="10" fill="#7aa2ff"/></svg>',
).toString("base64")}`;

test("the picture menu opens at the pointer, inside the window, and Escape closes it", async ({ page }) => {
  const list = [sessionInstance({ busy: false, awaiting: null })];
  await mountView(page, {
    view: "sessions",
    invoke: { ...SESSIONS_BASE_INVOKE, list_instances: list, get_active_sessions: list, local_file_exists: true },
  });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
  await page.evaluate(async (src) => {
    const url = "/shared/image-menu/image-paths.ts";
    const paths = await import(/* @vite-ignore */ url);
    paths.rememberImagePath(src.slice(src.indexOf(",") + 1), "C:\\shots\\a.png");
    const img = document.createElement("img");
    img.id = "probe";
    img.src = src;
    img.style.cssText = "position:fixed;right:12px;bottom:12px;width:420px;z-index:20";
    document.body.appendChild(img);
  }, PICTURE);

  await page.locator("#probe").click({ button: "right", position: { x: 405, y: 225 } });
  const menu = page.locator(".image-ctx-menu");
  await expect(menu.locator(".smore-item")).toHaveText(["Copy image", "Open image", "Show in File Explorer", "Copy path"]);
  await expect(menu).not.toHaveClass(/is-opening/);
  const box = (await menu.boundingBox())!;
  const size = page.viewportSize()!;
  expect(box.x + box.width).toBeLessThanOrEqual(size.width);
  expect(box.y + box.height).toBeLessThanOrEqual(size.height);
  await page.screenshot({ path: `${SHOTS}/image-menu.png` });

  await menu.getByText("Open image").click();
  const enlarged = page.locator(".lightbox-overlay img");
  await enlarged.click({ button: "right" });
  // The enlarged copy keeps its file, so only "Open image" drops out.
  await expect(menu.locator(".smore-item")).toHaveText(["Copy image", "Show in File Explorer", "Copy path"]);
  await expect(menu).not.toHaveClass(/is-opening/);
  await page.screenshot({ path: `${SHOTS}/image-menu-lightbox.png` });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(enlarged).toBeVisible();
});

test("a picture inside a sandboxed preview page opens the menu, which Escape and a click in the page close", async ({ page }) => {
  const list = [sessionInstance({ busy: false, awaiting: null })];
  await mountView(page, { view: "sessions", invoke: { ...SESSIONS_BASE_INVOKE, list_instances: list, get_active_sessions: list } });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
  const html = `<body style="margin:0;height:300px"><img src="${PICTURE}" width="200">${FRAME_MENU_SCRIPT}</body>`;
  await page.evaluate((doc) => {
    const f = document.createElement("iframe");
    f.id = "probe-frame";
    f.setAttribute("sandbox", "allow-scripts");
    f.src = `data:text/html;base64,${btoa(doc)}`;
    f.style.cssText = "position:fixed;left:300px;top:100px;width:420px;height:300px;z-index:20;background:#15151e";
    document.body.appendChild(f);
  }, html);
  const picture = page.frameLocator("#probe-frame").locator("img");
  const menu = page.locator(".image-ctx-menu");

  await picture.click({ button: "right" });
  await expect(menu.locator(".smore-item")).toHaveText(["Copy image", "Open image"]);
  await expect(menu).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await picture.click({ button: "right", position: { x: 10, y: 10 } });
  await expect(menu).toBeFocused();
  await page.mouse.click(310, 380);
  await expect(menu).toHaveCount(0);
});

test("a right-click on ordinary content is swallowed, on the message box it is not", async ({ page }) => {
  const list = [sessionInstance({ busy: false, awaiting: null })];
  await mountView(page, { view: "sessions", invoke: { ...SESSIONS_BASE_INVOKE, list_instances: list, get_active_sessions: list } });
  await page.locator("#sessions-list li[data-session-id]").first().waitFor();
  const prevented = await page.evaluate(() => {
    const fire = (el: Element) => {
      const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    return { body: fire(document.body), field: fire(field) };
  });
  expect(prevented).toEqual({ body: true, field: false });
});
