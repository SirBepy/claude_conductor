// The one right-click menu for pictures, on every surface. A surface needs no wiring: one
// capture listener on `window` claims any picture before the surface's own handler (a card's
// "Shown badly", a Feed row's menu) can take the click. See image-targets.ts for what counts.

import "./image-menu.css";
import { invoke } from "../ipc";
import { isRemote } from "../transport";
import { showToast } from "../toast";
import { winPath } from "../path-utils";
import { openLightbox, LIGHTBOX_OVERLAY_CLASS } from "../chat/lightbox";
import { createMoreMenu } from "../../views/sessions/more-menu-base";
import { pointAt } from "../point-anchor";
import { copyImage, toPngBase64 } from "./image-copy";
import { imagePathFor } from "./image-paths";
import { imagesAt, type ImageRef } from "./image-targets";
import { FRAME_MENU_MESSAGE } from "./frame-script";
import { installNativeMenuBlock } from "./native-menu";

interface MenuState {
  images: ImageRef[];
  /** Already enlarged, so "Open image" would do nothing. */
  enlarged: boolean;
}

function fail(what: string, err: unknown): void {
  console.error(`[image-menu] ${what} failed`, err);
  showToast(`Could not ${what}: ${err instanceof Error ? err.message : err}`);
}

async function copy(ref: ImageRef): Promise<void> {
  try {
    await copyImage(ref.src);
    showToast("Image copied");
  } catch (err) {
    fail("copy the image", err);
  }
}

async function enlarge(ref: ImageRef): Promise<void> {
  try {
    const m = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(ref.src);
    const [mime, base64] = m ? [m[1]!, m[2]!] : ["image/png", await toPngBase64(ref.src)];
    // No caption box: a right-click can come from a card whose draft is not the chat's.
    openLightbox({ type: "image", mime, base64, filename: ref.name, sourcePath: ref.path ?? undefined }, null);
  } catch (err) {
    fail("open the image", err);
  }
}

function revealLabel(): string {
  return /mac/i.test(navigator.platform) ? "Reveal in Finder" : "Show in File Explorer";
}

const menu = createMoreMenu<[MenuState]>({
  className: "session-more-menu image-ctx-menu",
  position: { align: "left" },
  build(el, close, state) {
    el.setAttribute("role", "menu");
    const add = (icon: string, label: string, run: () => void): void => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "smore-item";
      b.setAttribute("role", "menuitem");
      b.innerHTML = `<i class="ph ${icon}"></i>`;
      const text = document.createElement("span");
      text.textContent = label;
      b.append(text);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        close();
        run();
      });
      el.appendChild(b);
    };
    const many = state.images.length > 1;
    // A preview holding several pictures cannot say which one was meant, so each is listed.
    state.images.forEach((ref, i) => add("ph-copy", many ? `Copy image ${i + 1}` : "Copy image", () => void copy(ref)));
    if (!state.enlarged) {
      state.images.forEach((ref, i) => add("ph-arrows-out", many ? `Open image ${i + 1}` : "Open image", () => void enlarge(ref)));
    }
    const path = many ? null : state.images[0]!.path;
    if (!path) return;
    add("ph-folder-open", revealLabel(), () => {
      void invoke<void>("reveal_file_in_explorer", { path: winPath(path) }).catch((err) => fail("show the file", err));
    });
    add("ph-file-text", "Copy path", () => {
      void navigator.clipboard.writeText(winPath(path)).then(() => showToast("Path copied"), (err) => fail("copy the path", err));
    });
  },
  beforeClose(el) {
    window.removeEventListener("blur", closeImageMenu);
    // The real node goes at once; a copy fades out in its place.
    const ghost = el.cloneNode(true) as HTMLElement;
    ghost.className = "image-ctx-ghost";
    ghost.setAttribute("aria-hidden", "true");
    ghost.removeAttribute("role");
    ghost.inert = true;
    document.body.appendChild(ghost);
    requestAnimationFrame(() => ghost.classList.add("is-leaving"));
    setTimeout(() => ghost.remove(), 200);
  },
});

// Counts opens and closes, so a menu still waiting on the file check never appears late.
let wanted = 0;

export function closeImageMenu(): void {
  wanted++;
  menu.close();
}

// Capture and stop: Escape on the menu must not also close the lightbox or card under it.
function onEscape(e: KeyboardEvent): void {
  if (e.key !== "Escape" || !menu.element()) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  closeImageMenu();
}

/** Only a file that is really on this PC gets the file items: a mirrored chat's path names a
 *  file on the other machine, and the phone has no file manager. */
async function withLocalPath(ref: ImageRef): Promise<ImageRef> {
  if (!ref.path || isRemote()) return { ...ref, path: null };
  const there = await invoke<boolean>("local_file_exists", { path: winPath(ref.path) }).catch(() => false);
  return there ? ref : { ...ref, path: null };
}

export async function openImageMenu(images: ImageRef[], x: number, y: number, enlarged: boolean): Promise<void> {
  const seq = ++wanted;
  const checked = await Promise.all(images.map(withLocalPath));
  if (seq !== wanted) return;
  menu.open(pointAt(x, y), { images: checked, enlarged });
  const el = menu.element();
  el?.classList.add("is-opening");
  el?.addEventListener("animationend", () => el.classList.remove("is-opening"), { once: true });
  window.addEventListener("blur", closeImageMenu);
}

/** A touch long-press on a picture inside a message card or Feed row stays that surface's:
 *  it is the only way to reach its own menu ("Shown badly", the row's actions) there. */
function belongsToTouchMenu(t: Element, e: MouseEvent): boolean {
  const touch = isRemote() || (e as PointerEvent).pointerType === "touch";
  return touch && !!t.closest(".mc-root[data-msg-id], .fd-row");
}

export function onImageContextMenu(e: MouseEvent): void {
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest(".image-ctx-menu")) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  const images = t && belongsToTouchMenu(t, e) ? [] : imagesAt(t, e.clientX, e.clientY);
  if (!images.length) {
    // A right-click anywhere else dismisses an open picture menu, as a native one would.
    closeImageMenu();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  void openImageMenu(images, e.clientX, e.clientY, !!t!.closest(`.${LIGHTBOX_OVERLAY_CLASS}`));
}

/** The message FRAME_MENU_SCRIPT posts from a pushed page. The page is untrusted and can post
 *  at any time: only a data: picture is accepted, only from the frame holding the focus (the
 *  right-click put it there), only at a point inside it, and nothing it says names a file. */
export function onFrameMessage(e: MessageEvent): void {
  const msg = e.data as { type?: unknown; src?: unknown; x?: unknown; y?: unknown } | null;
  if (msg?.type !== FRAME_MENU_MESSAGE || typeof msg.src !== "string" || !/^data:image\//i.test(msg.src)) return;
  const frame = Array.from(document.querySelectorAll("iframe")).find((f) => f.contentWindow === e.source);
  if (!frame || document.activeElement !== frame) return;
  const rect = frame.getBoundingClientRect();
  // A device-width preview is drawn scaled down.
  const scale = frame.offsetWidth ? rect.width / frame.offsetWidth : 1;
  const x = (Number(msg.x) || 0) * scale;
  const y = (Number(msg.y) || 0) * scale;
  if (x < 0 || y < 0 || x > rect.width || y > rect.height) return;
  void openImageMenu([{ src: msg.src, path: imagePathFor(msg.src) }], rect.left + x, rect.top + y, false).then(() => {
    // Focus comes back from the frame, so Escape reaches the app and the next click inside
    // the page blurs the window, which closes the menu.
    const el = menu.element();
    if (!el) return;
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
  });
}

export function installImageMenu(): void {
  // Registered once at boot, ahead of any dialog's own capture listener, so Escape on the menu
  // never also closes the preview under it.
  window.addEventListener("keydown", onEscape, true);
  window.addEventListener("contextmenu", onImageContextMenu, true);
  window.addEventListener("message", onFrameMessage);
  installNativeMenuBlock();
}
