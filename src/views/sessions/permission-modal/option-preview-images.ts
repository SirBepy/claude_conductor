// Local images in a question's or an option's `preview` HTML. The preview frame is a sandboxed
// srcdoc under a CSP of `img-src 'self' data: blob:`, so a file: <img> renders
// broken. Each one is read through `read_image_file` (the same command the
// status bar uses for agent-surfaced paths) and swapped for a data: URL.
//
// `read_attachment`, which chat attachments use, is confined to the
// chat-attachments dir and so can never read a file Claude just made elsewhere.
// The question's session id rides along: for a chat hosted on a paired machine
// the file is on THAT machine's disk, so the read is routed to it (and the host
// only serves raster images under its project folders, see
// registry/image_read.rs). It also keys the cache, since the same path names
// different files on different machines.
//
// The cache is per prompt too: a later question naming the same path reads it
// again (Claude often re-shoots a screenshot under one name), and everything a
// prompt loaded goes when the prompt dies (`dropPromptImages`).
//
// A read that fails (a path outside every project folder, which the host
// refuses for a phone, or a file that is not there) swaps the src for a small
// "Picture unavailable" tile, so the card never shows a broken-image icon.
//
// Raster types only: svg is excluded because it can carry script and external
// references, and anything but an image extension is never read at all, so a
// preview cannot be used to pull an arbitrary local file into the frame.

import { invoke } from "../../../shared/ipc";
import { isLinkError } from "../../../shared/link-error";
import { isRasterImageName } from "../../../shared/chat/tool-meta";
import { rememberImagePath } from "../../../shared/image-menu/image-paths";

const IMG_SRC = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])(.*?)\2/gi;
const WIN_PATH = /^[A-Za-z]:[\\/]/;

/** "link-lost" is a background read the link dropped, which says nothing about the picture;
 *  "dropped" is a read whose prompt died (or whose cache was cleared) while it ran. */
type ReadResult = "landed" | "link-lost" | "dropped";

// Resolved data: URL per (prompt, session, source path); null = read in flight. A failed read is
// dropped again, so a later mount naming the same path (often a file Claude was
// still writing the first time) tries once more.
const cache = new Map<string, string | null>();
// Keys whose last read failed. Kept apart from `cache` so a retry (which sets
// the cache slot to null again) keeps showing the tile instead of flashing back
// to the broken src until it settles.
const failed = new Set<string>();
// The read behind each null cache entry, shared so a second card naming the
// same path awaits it instead of seeing "already handled" and never refreshing.
const inflight = new Map<string, Promise<ReadResult>>();

function cacheKey(path: string, sessionId?: string, promptId?: string): string {
  return `${promptId ?? ""}|${sessionId ?? ""}|${path}`;
}

const UNAVAILABLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="100%" height="100%" fill="#888" fill-opacity=".14"/><text x="50%" y="50%" fill="#888" font-family="sans-serif" font-size="14" text-anchor="middle" dominant-baseline="middle">Picture unavailable</text></svg>`;
// encodeURIComponent leaves ' bare, which would end a single-quoted src.
const UNAVAILABLE_SRC = `data:image/svg+xml,${encodeURIComponent(UNAVAILABLE_SVG).replace(/'/g, "%27")}`;

export function clearLocalImageCache(): void {
  cache.clear();
  failed.clear();
  inflight.clear();
}

/** The data: URL read for this picture, if it has landed. */
export function loadedLocalImage(path: string, sessionId: string | undefined, promptId: string): string | undefined {
  return cache.get(cacheKey(path, sessionId, promptId)) ?? undefined;
}

/** Puts back a picture kept from an earlier run of the app, so no read is needed. */
export function seedLocalImage(path: string, sessionId: string | undefined, promptId: string, url: string): void {
  const key = cacheKey(path, sessionId, promptId);
  if (cache.get(key)) return;
  cache.set(key, url);
  rememberImagePath(url.slice(url.indexOf(",") + 1), path);
}

/** Forgets every picture read for a prompt, and orphans its reads still in flight. */
export function dropPromptImages(promptId: string): void {
  if (!promptId) return;
  const prefix = `${promptId}|`;
  for (const store of [cache, failed, inflight]) {
    for (const key of [...store.keys()]) if (key.startsWith(prefix)) store.delete(key);
  }
}

/** The filesystem path a src points at, or null when it is not a local image. */
function localImagePath(src: string): string | null {
  let path: string;
  if (/^file:\/\//i.test(src)) {
    const rest = src.replace(/^file:\/\/\/?/i, "").replace(/[?#].*$/, "");
    try { path = decodeURIComponent(rest); } catch { return null; }
    if (!WIN_PATH.test(path)) path = `/${path}`;
  } else if (WIN_PATH.test(src)) {
    path = src;
  } else {
    return null;
  }
  return isRasterImageName(path) ? path : null;
}

/** Every local picture `fragments` name, each once. */
export function localImagePaths(fragments: string[]): string[] {
  const out = new Set<string>();
  for (const fragment of fragments) {
    for (const m of fragment.matchAll(IMG_SRC)) {
      const p = localImagePath(m[3]!);
      if (p) out.add(p);
    }
  }
  return [...out];
}

/** Sync swap of every already-loaded local image, and of every one whose read
 *  failed for the "Picture unavailable" tile; the fragment is returned
 *  untouched (same string) when there is nothing to swap. */
export function inlineLocalImages(fragment: string, sessionId?: string, promptId?: string): string {
  return fragment.replace(IMG_SRC, (whole, pre: string, q: string, src: string) => {
    const p = localImagePath(src);
    if (!p) return whole;
    const key = cacheKey(p, sessionId, promptId);
    const data = cache.get(key);
    if (data) return `${pre}${q}${data}${q}`;
    return failed.has(key) ? `${pre}${q}${UNAVAILABLE_SRC}${q}` : whole;
  });
}

/** Loads every uncached local image in `fragments`. Resolves true when at least
 *  one image landed (or failed, which paints the unavailable tile) that this
 *  caller's frames do not show yet, so it knows to re-point them. A path another caller is already reading is awaited too:
 *  every caller refreshes its own frames, not only the one that started the read. */
export async function prefetchLocalImages(fragments: string[], sessionId?: string, promptId?: string): Promise<boolean> {
  const pending: Promise<boolean>[] = [];
  for (const p of localImagePaths(fragments)) {
    const key = cacheKey(p, sessionId, promptId);
    if (inflight.has(key) || !cache.has(key)) pending.push(readForCard(p, key, sessionId));
  }
  if (!pending.length) return false;
  return (await Promise.all(pending)).some(Boolean);
}

async function readForCard(p: string, key: string, sessionId?: string): Promise<boolean> {
  const first = await (inflight.get(key) ?? startRead(p, key, sessionId));
  if (first !== "link-lost") return first === "landed";
  // The card joined a background read that the link dropped: it asks itself.
  if (cache.get(key)) return true;
  return (await (inflight.get(key) ?? startRead(p, key, sessionId))) === "landed";
}

/** Reads one picture ahead of its card, flagged `background` so a slow link keeps the
 *  "Waiting for your PC" strip quiet. False when the link dropped the read, so the
 *  caller asks again later. */
export async function preloadLocalImage(path: string, sessionId: string | undefined, promptId: string): Promise<boolean> {
  const key = cacheKey(path, sessionId, promptId);
  if (cache.get(key)) return true;
  return (await (inflight.get(key) ?? startRead(path, key, sessionId, true))) !== "link-lost";
}

function startRead(p: string, key: string, sessionId?: string, background = false): Promise<ReadResult> {
  cache.set(key, null);
  // `read` is set before any check below runs: `invoke` is async, so nothing past it is
  // reached in the same tick.
  let read: Promise<ReadResult> | undefined = undefined;
  const run = async (): Promise<ReadResult> => {
    const owned = (): boolean => inflight.get(key) === read;
    const fail = (): ReadResult => {
      cache.delete(key);
      failed.add(key);
      return "landed";
    };
    try {
      type Picture = { mime: string; base64: string };
      const args = { path: p, sessionId };
      const data = await (background
        ? invoke<Picture>("read_image_file", args, { background: true })
        : invoke<Picture>("read_image_file", args));
      if (!owned()) return "dropped";
      if (!data?.mime?.startsWith("image/") || data.mime.includes("svg")) return fail();
      cache.set(key, `data:${data.mime};base64,${data.base64}`);
      rememberImagePath(data.base64, p);
      failed.delete(key);
      return "landed";
    } catch (e) {
      if (!owned()) return "dropped";
      if (!(background && isLinkError(e))) return fail();
      cache.delete(key);
      return "link-lost";
    } finally {
      if (owned()) inflight.delete(key);
    }
  };
  const started = run();
  read = started;
  inflight.set(key, started);
  return started;
}
