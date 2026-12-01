// Phone upload of one attachment in resumable chunks (daemon side:
// `src-tauri/src/daemon/attachment_upload.rs`). Each chunk is its own small
// request, so a dropped connection costs one chunk instead of the whole photo:
// the page always continues from the offset the PC reports, never from its own
// count, and a chunk the PC already holds is answered with where it stands, so
// sending one twice (a lost reply, the tunnel's replay) never duplicates bytes.
//
// Chunk size follows how long the last call took, because a relay link was
// measured at about 20 KB/s and one call has to finish well inside the tunnel's
// 30 s idle timeout.

import { LinkError } from "./http-transport";

export type ChunkReply =
  | { status: "partial" | "offset_mismatch"; offset: number }
  | { status: "complete"; path: string }
  /** The chat lives on a paired machine: the bytes must go through `paste_attachment`. */
  | { status: "mirrored" };

export interface ChunkRequest {
  uploadId: string;
  mime: string;
  size: number;
  offset: number;
  bytes: Uint8Array;
}

/** The PC (or the link) refused for good, or the link stayed down through every retry. */
export class UploadFailed extends Error {
  constructor(message: string, readonly linkDown: boolean) {
    super(message);
    this.name = "UploadFailed";
  }
}

/** The chat is mirrored from a paired machine; the caller uploads another way. */
export class UploadMirrored extends Error {
  constructor() {
    super("chat is on a paired machine");
    this.name = "UploadMirrored";
  }
}

/** The caller no longer wants the upload (its chip was removed). */
export class UploadCancelled extends Error {
  constructor() {
    super("upload cancelled");
    this.name = "UploadCancelled";
  }
}

export const MIN_CHUNK_BYTES = 16 * 1024;
export const START_CHUNK_BYTES = 32 * 1024;
/** Under the daemon's 192 KiB cap and the tunnel's 256 KB replay buffer. */
export const MAX_CHUNK_BYTES = 128 * 1024;
const FAST_CALL_MS = 1500;
const SLOW_CALL_MS = 8000;
/** Calls in a row that may fail on the link before the upload gives up and says so. */
export const MAX_LINK_RETRIES = 5;
/** Calls in a row that answered but moved the PC's offset nowhere new. */
const MAX_STALLED_REPLIES = 5;
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 4000;

export interface UploadOptions {
  uploadId: string;
  mime: string;
  bytes: Uint8Array;
  sendChunk: (req: ChunkRequest) => Promise<ChunkReply>;
  onProgress?: (sent: number, total: number) => void;
  isCancelled?: () => boolean;
  /** Test seams. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Resolves with the file's path on the PC once every byte is there. */
export async function uploadInChunks(opts: UploadOptions): Promise<string> {
  const total = opts.bytes.length;
  if (total === 0) throw new UploadFailed("the file is empty", false);
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  let offset = 0;
  let chunk = START_CHUNK_BYTES;
  let linkFailures = 0;
  let stalled = 0;
  opts.onProgress?.(0, total);
  for (;;) {
    if (opts.isCancelled?.()) throw new UploadCancelled();
    const end = Math.min(offset + chunk, total);
    const started = now();
    let reply: ChunkReply;
    try {
      reply = await opts.sendChunk({
        uploadId: opts.uploadId,
        mime: opts.mime,
        size: total,
        offset,
        bytes: opts.bytes.subarray(offset, end),
      });
    } catch (e) {
      if (!(e instanceof LinkError)) {
        throw new UploadFailed(e instanceof Error ? e.message : String(e), false);
      }
      linkFailures++;
      if (linkFailures > MAX_LINK_RETRIES) throw new UploadFailed(e.message, true);
      // A smaller chunk is likelier to get through a link that just dropped, and the
      // same chunk is sent again: if it did land, the PC answers where it stands.
      chunk = Math.max(MIN_CHUNK_BYTES, chunk >> 1);
      await sleep(Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (linkFailures - 1)));
      continue;
    }
    linkFailures = 0;
    if (reply.status === "complete") {
      opts.onProgress?.(total, total);
      return reply.path;
    }
    if (reply.status === "mirrored") throw new UploadMirrored();
    // Always the PC's number: it is the only one that knows what it holds.
    stalled = reply.offset > offset ? 0 : stalled + 1;
    if (stalled >= MAX_STALLED_REPLIES) throw new UploadFailed("the PC kept refusing the upload's position", false);
    offset = Math.min(reply.offset, total);
    opts.onProgress?.(offset, total);
    const took = now() - started;
    if (took < FAST_CALL_MS) chunk = Math.min(MAX_CHUNK_BYTES, chunk * 2);
    else if (took > SLOW_CALL_MS) chunk = Math.max(MIN_CHUNK_BYTES, chunk >> 1);
  }
}

/** A fresh id per picked file; the PC files the upload under it, so a retry of the
 *  same file reuses it and resumes. */
export function newUploadId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}
