// A shown chat's live feed beyond its own runner: the tail of its JSONL transcript, or for a paired
// machine's chat the daemon's relay. The tail is keyed by session id alone, and both the pane and the
// Plan card's Chat view can be on one chat, so it stops only when the last of them lets go.

import { invoke } from "../../shared/ipc";
import { sessionEvents } from "../../shared/chat/event-store";
import { isRemote } from "../../shared/transport";
import type { Instance } from "../../types/ipc.generated";
import { isMirrored } from "./sessions-helpers";

/** The pane's name among a chat's holders. */
export const PANE_OWNER = "pane";

const holders = new Map<string, Set<unknown>>();

/** True when opening this chat should ask the daemon's relay to attach to a
 *  peer-hosted session (`ensure_session_attached`) instead of tailing a local
 *  JSONL file (`watch_session_transcript`) - a mirrored chat has no such file
 *  on THIS machine's disk (G6, docs/multi-machine.md). `remote` is the
 *  caller's own `isRemote()` read: the phone already reaches a mirrored
 *  session's live stream a different way (its own WS attach), so this is
 *  desktop-only. Exported (pure, no IPC) for a cheap unit test of the branch. */
export function needsRelayAttach(sess: Instance, remote: boolean): boolean {
  return isMirrored(sess) && !remote;
}

/** Starts `sess`'s feed for `owner`. Asking again restarts it, which is harmless. */
export function holdTranscript(owner: unknown, sess: Instance): void {
  const sessionId = sess.session_id;
  const held = holders.get(sessionId) ?? new Set<unknown>();
  holders.set(sessionId, held.add(owner));
  if (needsRelayAttach(sess, isRemote())) {
    // Mirrored chat, desktop: there is no local JSONL file to tail (G6,
    // docs/multi-machine.md) - ask the daemon to attach its relay to the
    // peer-hosted session instead, so chat:<id> events start flowing. The
    // phone already reaches a mirrored session's live stream a different
    // way (its own WS attach), so this branch never applies there.
    void invoke<void>("ensure_session_attached", { sessionId })
      .catch((err) => console.warn("[sessions] ensure_session_attached failed:", err));
    return;
  }
  void invoke<void>("watch_session_transcript", { sessionId, cwd: sess.cwd ?? null })
    // Everyone may have let go while the watcher was starting.
    .then(() => (holders.has(sessionId) ? sessionEvents.ensureWatchListener(sessionId) : undefined))
    .catch((err) => console.warn("[sessions] watch_session_transcript failed:", err));
}

export function releaseTranscript(owner: unknown, sessionId: string): void {
  const held = holders.get(sessionId);
  if (!held?.delete(owner) || held.size > 0) return;
  holders.delete(sessionId);
  void invoke<void>("unwatch_session_transcript", { sessionId }).catch(() => {});
  sessionEvents.stopWatchListener(sessionId);
}
