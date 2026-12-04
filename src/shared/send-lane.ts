// The order one chat's messages reach the PC in. Over a dropped phone link a
// request does not fail, it waits, and several waiting ones land in no fixed
// order: one send wins, the rest are refused as mid-turn, and a later message
// overtakes an earlier one.
//
// So on the phone one send per chat is unanswered at a time. A mid-turn refusal,
// or a link that never answered, refuses everything waiting behind it too,
// untried and in order: after the first each caller queues its message on the
// held list, after the second it offers a Retry. The held list's own writes are
// kept in order the same way, on every surface.

import { isLinkError } from "./link-error";
import { isSessionBusyError } from "./session-busy";

interface Waiting {
  start: () => void;
  refuse: (err: unknown) => void;
}

/** A chat has an entry while one of its sends is unanswered; the list holds the sends behind it. */
const lanes = new Map<string, Waiting[]>();

/** True while a message to this chat is unanswered: a newer one must go behind it
 *  through `inSendLane`, not straight onto the held list ahead of it. Always false
 *  on the desktop, whose sends do not come through here. */
export function hasSendInFlight(sessionId: string): boolean {
  return lanes.has(sessionId);
}

export function inSendLane<T>(sessionId: string, send: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = (): void => {
      send().then(
        (value) => {
          resolve(value);
          startNext(sessionId);
        },
        (err) => {
          // Rejected before the ones behind: their callers queue after this one's.
          reject(err);
          if (isSessionBusyError(err) || isLinkError(err)) refuseWaiting(sessionId, err);
          else startNext(sessionId);
        },
      );
    };
    const waiting = lanes.get(sessionId);
    if (waiting) {
      waiting.push({ start, refuse: reject });
    } else {
      lanes.set(sessionId, []);
      start();
    }
  });
}

/** The unfinished tail of each chat's held-list writes. */
const heldWrites = new Map<string, Promise<void>>();

/** Run `call` once this chat's earlier held-list adds and clears are done, at once
 *  when none are. Side by side the list comes out shuffled, or a clear overtakes
 *  the add it was meant to remove. */
export function inHeldOrder<T>(sessionId: string, call: () => Promise<T>): Promise<T> {
  const earlier = heldWrites.get(sessionId);
  const run = earlier ? earlier.then(call) : call();
  const done: Promise<void> = run.then(() => {}, () => {}).then(() => {
    if (heldWrites.get(sessionId) === done) heldWrites.delete(sessionId);
  });
  heldWrites.set(sessionId, done);
  return run;
}

/** Resolves once this chat's unfinished held-list writes are done; null when there are none. */
export function pendingHeldWrites(sessionId: string): Promise<void> | null {
  return heldWrites.get(sessionId) ?? null;
}

function startNext(sessionId: string): void {
  const next = lanes.get(sessionId)?.shift();
  if (next) next.start();
  else lanes.delete(sessionId);
}

function refuseWaiting(sessionId: string, err: unknown): void {
  const waiting = lanes.get(sessionId) ?? [];
  lanes.delete(sessionId);
  for (const w of waiting) w.refuse(err);
}
