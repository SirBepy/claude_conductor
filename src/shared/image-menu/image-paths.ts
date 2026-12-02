// Which file on disk a picture on screen came from, for the image menu's "Show in File Explorer"
// and "Copy path". Keyed by the picture's own bytes, so a thumbnail, the gallery and a dashboard
// card that show the same attachment all find it without each carrying a path attribute.

const paths = new Map<string, string>();
const KEPT = 500;

const HASHED_WHOLE = 256 * 1024;

/** A short key, so the map never holds a multi-megabyte string alive. Small pictures are hashed
 *  whole: two SVGs of one length can differ in a single character. Large ones are judged by
 *  slices, since this runs on every redraw; the middle one matters because every PNG ends in the
 *  same IEND bytes. */
function keyOf(base64: string): string {
  if (base64.length <= HASHED_WHOLE) {
    let h = 0x811c9dc5;
    for (let i = 0; i < base64.length; i++) h = Math.imul(h ^ base64.charCodeAt(i), 0x01000193);
    return `${base64.length}:${h >>> 0}`;
  }
  const mid = base64.length >> 1;
  return `${base64.length}:${base64.slice(mid, mid + 48)}:${base64.slice(-48)}`;
}

export function rememberImagePath(base64: string, path: string): void {
  if (!base64 || !path) return;
  const key = keyOf(base64);
  paths.delete(key);
  paths.set(key, path);
  if (paths.size > KEPT) paths.delete(paths.keys().next().value as string);
}

export function imagePathFor(src: string): string | null {
  const comma = src.indexOf(",");
  if (!src.startsWith("data:") || comma < 0) return null;
  return paths.get(keyOf(src.slice(comma + 1))) ?? null;
}
