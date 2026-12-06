// Phone: the questions still open and their pictures, kept in the Cache API so they are
// there again after Android closed the app. Only what the prompt feed calls a question is
// ever written (never a secret or a permission request), all of a question goes when it
// dies, and the whole store goes with the pairing it was written under. Where the Cache
// API is absent (jsdom, a plain-http origin) every call does nothing.

import { remoteToken } from "../../../shared/http-transport";
import type { QuestionRequestedPayload } from "./types";

const CACHE_NAME = "open-questions-v1";
/** Synthetic same-origin keys; never fetched. */
const QUESTION_PREFIX = "/__open-question/";
const PICTURE_PREFIX = "/__open-question-picture/";

export interface KeptPicture { path: string; url: string }
export interface KeptQuestion { payload: QuestionRequestedPayload; pictures: KeptPicture[] }

/** Prompts that died while this page ran: a write queued for one is dropped. */
const dead = new Set<string>();
/** Restored from the store and not yet listed by the PC in this run. */
const unconfirmed = new Set<string>();
/** Ids the PC listed in this run, whether or not storage was read yet: a snapshot can
 *  land before the restore finishes, and then nothing is left to check. */
const listed = new Set<string>();
/** Reads and writes run one at a time, so a drop never races the write before it. */
let queue: Promise<unknown> = Promise.resolve();

function cacheStore(): CacheStorage | null {
  try {
    return typeof caches !== "undefined" ? caches : null;
  } catch {
    return null;
  }
}

function inOrder<T>(op: (cache: Cache) => Promise<T>, fallback: T): Promise<T> {
  const store = cacheStore();
  if (!store) return Promise.resolve(fallback);
  const next = queue
    .then(async () => op(await store.open(CACHE_NAME)))
    .catch((e) => {
      console.warn("[open-questions] storage failed:", e);
      return fallback;
    });
  queue = next;
  return next;
}

/** Which pairing wrote an entry, without keeping a second copy of the token (FNV-1a). */
function pairing(): string {
  let h = 0x811c9dc5;
  for (const c of remoteToken()) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return (h >>> 0).toString(16);
}

const questionKey = (id: string): string => `${QUESTION_PREFIX}${encodeURIComponent(id)}`;
const picturePrefix = (id: string): string => `${PICTURE_PREFIX}${encodeURIComponent(id)}/`;

export function keepQuestion(payload: QuestionRequestedPayload): Promise<void> {
  return inOrder(async (cache) => {
    // A broker card carries the line it will write into a credentials file.
    if (dead.has(payload.id) || payload.broker_card) return;
    await cache.put(questionKey(payload.id), new Response(JSON.stringify({ pairing: pairing(), payload })));
  }, undefined);
}

/** Only for a question already kept: a picture never outlives or precedes its question. */
export function keepPicture(promptId: string, path: string, url: string): Promise<void> {
  return inOrder(async (cache) => {
    if (dead.has(promptId) || !(await cache.match(questionKey(promptId)))) return;
    const key = `${picturePrefix(promptId)}${encodeURIComponent(path)}`;
    if (!(await cache.match(key))) await cache.put(key, new Response(url));
  }, undefined);
}

export function dropKeptQuestion(promptId: string): Promise<void> {
  dead.add(promptId);
  unconfirmed.delete(promptId);
  return inOrder(async (cache) => {
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      if (path === questionKey(promptId) || path.startsWith(picturePrefix(promptId))) await cache.delete(req);
    }
  }, undefined);
}

export function wipeKeptQuestions(): Promise<void> {
  unconfirmed.clear();
  return inOrder(async (cache) => {
    for (const req of await cache.keys()) await cache.delete(req);
  }, undefined);
}

interface StoredQuestion { pairing?: string; payload?: QuestionRequestedPayload }

async function readEntry(cache: Cache, req: Request): Promise<StoredQuestion | null> {
  try {
    const entry: unknown = await (await cache.match(req))!.json();
    return entry && typeof entry === "object" ? (entry as StoredQuestion) : null;
  } catch {
    return null;
  }
}

/** Everything kept under the current pairing, oldest question first. Anything written
 *  under another one empties the store, and a picture with no question is removed. */
export function loadKeptQuestions(): Promise<KeptQuestion[]> {
  return inOrder(async (cache) => {
    const kept = new Map<string, KeptQuestion>();
    const pictures: Array<{ id: string; path: string; req: Request }> = [];
    const keys = await cache.keys();
    for (const req of keys) {
      const path = new URL(req.url).pathname;
      if (path.startsWith(PICTURE_PREFIX)) {
        const [id, file] = path.slice(PICTURE_PREFIX.length).split("/");
        pictures.push({ id: decodeURIComponent(id!), path: decodeURIComponent(file ?? ""), req });
        continue;
      }
      if (!path.startsWith(QUESTION_PREFIX)) continue;
      // One unreadable entry is removed, never allowed to fail every launch after it.
      const entry = await readEntry(cache, req);
      if (!entry) {
        await cache.delete(req);
        continue;
      }
      if (entry.pairing !== pairing()) {
        for (const old of keys) await cache.delete(old);
        return [];
      }
      if (entry.payload?.id) kept.set(entry.payload.id, { payload: entry.payload, pictures: [] });
      else await cache.delete(req);
    }
    for (const p of pictures) {
      const owner = kept.get(p.id);
      let url: string | null = null;
      try {
        url = owner ? await (await cache.match(p.req))!.text() : null;
      } catch { /* removed below */ }
      if (owner && url !== null) owner.pictures.push({ path: p.path, url });
      else await cache.delete(p.req);
    }
    const out = [...kept.values()].sort((a, b) => (a.payload.seq ?? 0) - (b.payload.seq ?? 0));
    for (const q of out) if (!listed.has(q.payload.id)) unconfirmed.add(q.payload.id);
    return out;
  }, []);
}

/** A `list_pending_prompts` answer: what it lists is known open again. */
export function confirmKeptQuestions(prompts: unknown): void {
  if (!Array.isArray(prompts)) return;
  for (const p of prompts as Array<{ id?: unknown }>) {
    if (typeof p?.id !== "string") continue;
    listed.add(p.id);
    unconfirmed.delete(p.id);
  }
}

/** True for a restored question the PC has not listed yet: it may be long answered. */
export function isUnconfirmedRestore(promptId: string): boolean {
  return unconfirmed.has(promptId);
}
