// Puts a picture's real bitmap on the clipboard, as PNG: the one format Paint, Slack and the
// composer all paste. The desktop goes through Rust (`copy_image_to_clipboard`), the phone page
// through the browser's own clipboard.

import { invoke } from "../ipc";
import { isRemote } from "../transport";

const PNG_PREFIX = "data:image/png;base64,";

/** Any other format (jpeg, gif, webp, bmp, svg) or URL is redrawn through a canvas. */
export async function toPngBase64(src: string): Promise<string> {
  if (src.startsWith(PNG_PREFIX)) return src.slice(PNG_PREFIX.length);
  const img = new Image();
  // A served URL on another origin would taint the canvas without this.
  if (/^https?:/i.test(src)) img.crossOrigin = "anonymous";
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("the image could not be read"));
    img.src = src;
  });
  const canvas = document.createElement("canvas");
  // An svg with no size of its own reports 0.
  canvas.width = img.naturalWidth || 300;
  canvas.height = img.naturalHeight || 150;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas to draw the image on");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL("image/png");
  if (!url.startsWith(PNG_PREFIX)) throw new Error("the image could not be converted");
  return url.slice(PNG_PREFIX.length);
}

function pngBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

export async function copyImage(src: string): Promise<void> {
  if (!isRemote()) {
    await invoke<void>("copy_image_to_clipboard", { base64: await toPngBase64(src) });
    return;
  }
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
    throw new Error("this browser cannot copy images");
  }
  // The promise goes inside the item: WebKit drops the tap's permission if the write waits first.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": toPngBase64(src).then(pngBlob) })]);
}
