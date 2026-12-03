// Which pictures a right-click (or a long-press) landed on. Every `<img>` counts unless it is
// part of the app's own dressing (avatars, project icons) or belongs to a chat, whose own menu
// wins. A question card's preview frames take no pointer events, so a click on one lands on its
// wrapper and the pictures are read out of the frame's document.

import { imagePathFor } from "./image-paths";
import { CHAT_MENU_ATTR } from "../chat/chat-menu-target";

export interface ImageRef {
  src: string;
  /** The file the picture came from, when known. Not checked for existence here. */
  path: string | null;
  name?: string;
}

const NOT_A_PICTURE = [
  ".char-avatar", ".cc-char-icon", ".cc-modal-pick-icon", ".wle-char-icon", ".proj-face img",
  "[data-no-image-menu]", "#sessions-list li img",
].join(", ");

/** A chat's own mark keeps the chat menu over the pictures inside it. A Feed row is marked as
 *  its writer's chat but holds a message's pictures, which stay pictures. */
function belongsToChat(img: Element): boolean {
  const mark = img.closest(`[${CHAT_MENU_ATTR}]`);
  return !!mark && !mark.matches(".fd-row");
}

const FRAME_HOSTS = ".prompt-qpic, .prompt-opt__pic, .prompt-stage__view, .prompt-stage__thumb, .auq-fs__thumb, .auq-fs__canvas";

export function imageRef(img: HTMLImageElement): ImageRef | null {
  const src = img.currentSrc || img.getAttribute("src") || "";
  if (!src) return null;
  // Only the app's own record names a file, never the markup: several of these pictures come
  // out of AI-written pages.
  return { src, path: imagePathFor(src), name: img.alt || undefined };
}

/** A real picture drawn inside a preview frame: never the "Picture unavailable" tile (an
 *  unencoded svg) nor a web URL the app cannot read. */
const framePicture = (img: Element): boolean => /^data:image\/[\w.+-]+;base64,/i.test(img.getAttribute("src") ?? "");

function frameImages(frame: HTMLIFrameElement, x: number, y: number): ImageRef[] {
  // The fullscreen frame is readable, so the picture under the pointer can be picked out.
  const live = frame.contentDocument;
  if (live?.elementFromPoint) {
    const rect = frame.getBoundingClientRect();
    const scale = rect.width / frame.offsetWidth || 1;
    const hit = live.elementFromPoint((x - rect.left) / scale, (y - rect.top) / scale);
    if (hit?.tagName === "IMG" && framePicture(hit)) return [imageRef(hit as HTMLImageElement)!];
  }
  const doc = new DOMParser().parseFromString(frame.getAttribute("srcdoc") ?? "", "text/html");
  return Array.from(doc.querySelectorAll("img")).filter(framePicture).map((img) => imageRef(img)!);
}

export function imagesAt(target: EventTarget | null, x: number, y: number): ImageRef[] {
  if (!(target instanceof Element)) return [];
  if (target instanceof HTMLImageElement) {
    if (target.matches(NOT_A_PICTURE) || belongsToChat(target)) return [];
    const ref = imageRef(target);
    return ref ? [ref] : [];
  }
  const frame = target.closest(FRAME_HOSTS)?.querySelector("iframe");
  return frame ? frameImages(frame, x, y) : [];
}
