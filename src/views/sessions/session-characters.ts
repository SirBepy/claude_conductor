/**
 * Per-SESSION character lookup for the sessions view. A chat's character is the
 * set of sounds it plays.
 *
 * The backend assigns every live session an `Avatar::Character(id)` via
 * `ensure_session_character`. This module caches a `session_id -> char_id` map
 * so callers resolve a session's character synchronously. The `char_id -> icon
 * URL` cache lives in the shared `character-icon` module.
 *
 * Populated on mount and refreshed on the `settings-changed` event (which fires
 * whenever a character is assigned or re-rolled).
 */

import { api } from "../../shared/api";
import { getCharacterIconUrl } from "../../shared/character-icon";
import type { Instance } from "../../types/ipc.generated";

/** session_id -> char_id */
let sessionCharMap = new Map<string, string>();

/** (Re)load the session -> character map and preload each character's icon data URL.
 * Safe to call repeatedly; the shared icon cache reuses already-fetched URLs. */
export async function loadSessionCharacters(): Promise<void> {
  try {
    const raw = await api.listSessionCharacters();
    const bySession = new Map<string, string>();
    for (const [sid, cid] of Object.entries(raw)) {
      if (cid) bySession.set(sid, cid);
    }
    sessionCharMap = bySession;

    // Preload icon data URLs into the shared cache, which de-dupes, so a refresh
    // only fetches genuinely-new characters.
    const ids = new Set<string>(bySession.values());
    await Promise.all([...ids].map((id) => getCharacterIconUrl(id)));
  } catch (e) {
    console.warn("[sessions] loadSessionCharacters failed", e);
  }
}

/** The assigned character id for a session, or null if not yet assigned
 * (or the map isn't loaded yet). */
export function characterForSession(s: Instance): string | null {
  return characterForSessionId(s.session_id);
}

/** Same lookup keyed directly by session id, for a caller that has no live
 * Instance in hand. */
export function characterForSessionId(sessionId: string): string | null {
  return sessionCharMap.get(sessionId) ?? null;
}

/** Sync write into the cache, ahead of the async `settings-changed`
 * round-trip, so a successor chat has its predecessor's character at once. */
export function setSessionCharacterLocal(sessionId: string, charId: string): void {
  sessionCharMap.set(sessionId, charId);
}
