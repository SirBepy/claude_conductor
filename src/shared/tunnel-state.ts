/**
 * Asks the Android shell's tunnel whether any path to the PC works right now and
 * how its session stands, so the strip says "Reconnecting" only while the link
 * is really away. The tunnel answers on
 * its journal port (the page's own port + 1, `forward.rs::serve_journal`) from
 * counters, without dialing, so the question is cheap and works exactly when the
 * PC is unreachable. Outside the shell there is no tunnel and nothing to ask.
 */

import { type TunnelState } from "./connection-state";
import { tunnelJournalUrl } from "./link-journal";
import { isAndroidShell } from "./mobile/android-shell";

const STATE_FETCH_TIMEOUT_MS = 1_500;

const millis = (value: unknown): number => (typeof value === "number" && value >= 0 ? value : 0);

/** The tunnel's state, or null when it cannot be read: not the shell, an older
 *  shell with no such path (it answers the journal, which fails the shape check),
 *  or a refused or slow port. Null never reads as "down". */
export async function readTunnelState(): Promise<TunnelState | null> {
  if (!isAndroidShell()) return null;
  const base = tunnelJournalUrl();
  if (!base) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), STATE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}__tunnel/state`, { cache: "no-store", signal: abort.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { v?: unknown; up?: unknown; down_ms?: unknown; session?: unknown; detached_ms?: unknown };
    if (body?.v !== 1 || typeof body.up !== "boolean") return null;
    const state: TunnelState = { up: body.up, downMs: millis(body.down_ms) };
    const session = body.session;
    if (session === "attached" || session === "detached" || session === "none") {
      state.session = session;
      state.detachedMs = millis(body.detached_ms);
    }
    return state;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
