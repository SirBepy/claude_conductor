// Held-message half of cross-surface draft sync: the daemon round trips
// (add/update/remove/clear) plus the local-id -> server-id swap that keeps
// the chip responsive while offline. held-messages.ts owns the local
// Map<sessionId, HeldItem[]> and its persistence; this only talks to the daemon.

import type { ContentBlock } from "../../types/ipc.generated";
import { debounce, type Debounced } from "../debounce";
import { inHeldOrder, pendingHeldWrites } from "../send-lane";
import {
  addHeldMessage, updateHeldMessage, removeHeldMessage, clearHeldMessages, getSessionDrafts,
} from "./session-draft-sync";
import { isPendingSessionId } from "./pending-session-id";

const EDIT_PUSH_DEBOUNCE_MS = 500;

export class HeldDraftSync {
  // Per-item debounced `update_held_message` push, keyed by the item's
  // CURRENT id (local until add_held_message resolves, then server-assigned).
  private editPushDebounced = new Map<number, Debounced<[sessionId: string, id: number, blocks: ContentBlock[]]>>();
  // Tracks an in-flight add_held_message round trip so a remove that races it
  // chains onto the resolved server id instead of racing to delete an id the
  // daemon has never heard of (would silently orphan the item server-side).
  private pendingServerIds = new Map<number, Promise<number | null>>();

  // `unsynced` marks an item whose add_held_message failed: the daemon never saw
  // it, so an absence from clear_held_messages' removed_ids says nothing about it.
  // Marked on the item, not by its id: a re-pushed item still carries an old
  // server id, which the daemon (numbering each session's items from 1) can hand
  // to a later item. Saved with the item, or a reload would read it as sent.
  constructor(private persist: () => void) {}

  isPending(id: number): boolean {
    return this.pendingServerIds.has(id);
  }

  /** True when this item's add never reached the daemon (so it cannot have been
   *  injected mid-turn by the daemon's own copy of the list). */
  isUnsynced(item: { unsynced?: boolean }): boolean {
    return item.unsynced === true;
  }

  /** Marks items a claim took off the daemon, so its later snapshots cannot drop them. */
  keepLocal(items: { unsynced?: boolean }[]): void {
    for (const item of items) item.unsynced = true;
    this.persist();
  }

  /** Resolves once every in-flight add_held_message has finished, so a snapshot
   *  requested afterwards already includes those items. */
  async addsSettled(): Promise<void> {
    await Promise.all([...this.pendingServerIds.values()]);
  }

  /** Fetch the daemon's held-items snapshot and hand it to `onResolved`, which
   *  fires from the SAME `.then` as the fetch - no extra hop, so this can't
   *  reorder against stage()'s pendingServerIds swap. Caller reads its own
   *  live item map (not a snapshot passed in here) for the merge. */
  reconcile(sessionId: string, onResolved: (serverItems: { id: number; blocks: ContentBlock[] }[]) => void): Promise<void> {
    if (isPendingSessionId(sessionId)) return Promise.resolve();
    // After this chat's own writes, or a clear still waiting its turn would hand back items already sent.
    const earlier = pendingHeldWrites(sessionId);
    const drafts = earlier ? earlier.then(() => getSessionDrafts(sessionId, true)) : getSessionDrafts(sessionId, true);
    return drafts.then(
      (drafts) => {
        onResolved(drafts.held.map((h) => ({ id: h.id, blocks: h.blocks })));
      },
      (e) => {
        console.warn("[held] reconcile (get_session_drafts) failed:", e);
      },
    );
  }

  /** Push a newly staged item; `onResolved` fires ONLY on success so a failed
   *  add leaves the local id in place as the permanent fallback. */
  add(sessionId: string, item: { id: number; blocks: ContentBlock[]; unsynced?: boolean }, onResolved: (serverId: number) => void): void {
    const localId = item.id;
    // A retry (repushHeld) starts from a clean slate; only a fresh failure re-marks it.
    delete item.unsynced;
    const pending: Promise<number | null> = inHeldOrder(sessionId, () => addHeldMessage(sessionId, item.blocks))
      .then((res) => {
        onResolved(res.id);
        return res.id;
      })
      .catch((e) => {
        console.warn("[held] add_held_message failed (offline?):", e);
        this.keepLocal([item]);
        return null;
      })
      .finally(() => this.pendingServerIds.delete(localId));
    this.pendingServerIds.set(localId, pending);
  }

  /** Drop a staged item. If the add for this id is still in flight, chain
   *  onto its resolved server id instead of racing to delete an id the
   *  daemon never assigned. */
  remove(sessionId: string, id: number): void {
    this.editPushDebounced.get(id)?.cancel();
    this.editPushDebounced.delete(id);
    const doRemove = (serverId: number): void => {
      void removeHeldMessage(sessionId, serverId).catch((e) => console.warn("[held] remove_held_message failed:", e));
    };
    const pending = this.pendingServerIds.get(id);
    if (pending) void pending.then((serverId) => doRemove(serverId ?? id));
    else doRemove(id);
  }

  /** Debounced live-edit push. */
  edit(sessionId: string, id: number, blocks: ContentBlock[]): void {
    this.getEditPush(id)(sessionId, id, blocks);
  }

  flushEdit(id: number): void {
    this.editPushDebounced.get(id)?.flush();
  }

  flushAllEdits(): void {
    for (const d of this.editPushDebounced.values()) d.flush();
  }

  /** Take the daemon's whole held list for `sessionId` in one step and report
   *  which ids it removed (`removed`) and which the mid-turn inject hook had
   *  already handed to Claude (`injected`). Both remove under the same lock, so
   *  an id lands in exactly one of them. An id in neither was never held by
   *  this daemon (it restarted and lost its in-memory list). `injected` is null
   *  from a daemon that only reports `removed_ids`. Awaits every in-flight add
   *  first, so local ids have been swapped for the server ids both lists speak
   *  in. Null when the call fails or `removed_ids` is missing (outcome unknown). */
  async claimAll(sessionId: string): Promise<{ removed: number[]; injected: number[] | null } | null> {
    await this.addsSettled();
    try {
      const res = await inHeldOrder(sessionId, () => clearHeldMessages(sessionId));
      if (!Array.isArray(res?.removed_ids)) return null;
      return { removed: res.removed_ids, injected: Array.isArray(res.injected_ids) ? res.injected_ids : null };
    } catch (e) {
      console.warn("[held] clear_held_messages (claim) failed:", e);
      return null;
    }
  }

  /** Fire-and-forget: the caller already cleared local state. */
  clear(sessionId: string): void {
    void inHeldOrder(sessionId, () => clearHeldMessages(sessionId)).catch((e) => console.warn("[held] clear_held_messages failed:", e));
  }

  private getEditPush(id: number): Debounced<[sessionId: string, id: number, blocks: ContentBlock[]]> {
    let d = this.editPushDebounced.get(id);
    if (!d) {
      d = debounce((sessionId, itemId, blocks) => {
        void updateHeldMessage(sessionId, itemId, blocks).catch((e) => console.warn("[held] update_held_message failed:", e));
      }, EDIT_PUSH_DEBOUNCE_MS);
      this.editPushDebounced.set(id, d);
    }
    return d;
  }
}
