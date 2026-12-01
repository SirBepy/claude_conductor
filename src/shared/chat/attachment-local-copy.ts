// The bytes of images this window just uploaded, kept by their daemon path so
// the sent message can draw its thumbnail without reading them back. On the
// phone a read_attachment of a photo you picked a minute ago is a second
// multi-MB transfer over the link (4.9 MB measured, 2026-12-01).
//
// Memory only, newest last: the copy is wanted for the one render right after
// Send, so a page reload simply falls back to the daemon's file. Bounded so a
// long session of photos cannot grow the page.

export interface LocalAttachmentCopy {
  mime: string;
  base64: string;
}

const MAX_ENTRIES = 8;
/** Base64 characters, roughly the bytes held. */
const MAX_CHARS = 24 * 1024 * 1024;

const copies = new Map<string, LocalAttachmentCopy>();
let totalChars = 0;

export function rememberAttachmentCopy(path: string, mime: string, base64: string): void {
  if (!path || !base64 || !mime.startsWith("image/")) return;
  forgetAttachmentCopy(path);
  copies.set(path, { mime, base64 });
  totalChars += base64.length;
  for (const [oldest, entry] of copies) {
    if (copies.size <= MAX_ENTRIES && totalChars <= MAX_CHARS) break;
    if (oldest === path) break;
    copies.delete(oldest);
    totalChars -= entry.base64.length;
  }
}

/** The bytes uploaded under `path` by this window, or null. */
export function localAttachmentCopy(path: string): LocalAttachmentCopy | null {
  return copies.get(path) ?? null;
}

function forgetAttachmentCopy(path: string): void {
  const had = copies.get(path);
  if (!had) return;
  copies.delete(path);
  totalChars -= had.base64.length;
}

/** Test-only. */
export function resetAttachmentCopiesForTests(): void {
  copies.clear();
  totalChars = 0;
}
