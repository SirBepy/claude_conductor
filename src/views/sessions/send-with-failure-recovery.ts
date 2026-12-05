import { invoke } from "../../shared/ipc";
import { isSessionBusyError } from "../../shared/session-busy";
import { apiCreditBlockedReason, sendFailureText } from "../../shared/api-credit-blocked";
import { isLinkError } from "../../shared/link-error";
import { sessionEvents } from "../../shared/chat/event-store";
import { addFailedSend, movedToHeld, wasDelivered } from "../../shared/chat/failed-sends";
import { bundleHeld } from "../../shared/chat/held-messages";
import { showToast } from "../../shared/toast";
import type { ChatEvent, ContentBlock } from "../../types/ipc.generated";
import { state } from "./state";

/** Ids of messages waiting to be sent again as new calls, keyed by session and
 *  message: one the daemon refused as mid-turn and the held queue carries, or one
 *  the link swallowed whose caller got the text back. The next send of the same
 *  message takes the id back, so the second delivery is the same message to the
 *  PC (its dedupe keys on the id). In memory on purpose: a
 *  reload loses it and the message then goes out under a new id, which only
 *  costs the dedupe for a copy already in flight at that moment. */
const heldSendIds = new Map<string, { id: string; until: number }>();
const HELD_SEND_IDS_MAX = 100;
/** How long a send the link swallowed keeps its id for the returned text. The PC
 *  answers a repeat of a delivered id with success and sends nothing, so the same
 *  words sent much later have to go out as a new message. */
const LOST_ID_REUSE_MS = 10 * 60_000;

/** What a held flush sends for exactly one queued item (`bundleHeld` is what
 *  the flush runs); two items or a draft merged in change the text, so they
 *  are a different message and miss. */
function heldKey(sessionId: string, blocks: ContentBlock[]): string {
  return `${sessionId}\u0000${JSON.stringify(bundleHeld([blocks]))}`;
}

/** randomUUID exists only in a secure context; a phone page served over plain
 *  http on the LAN still needs an id. */
function newClientMsgId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function rememberHeldSendId(sessionId: string, blocks: ContentBlock[], id: string, forMs = Infinity): void {
  heldSendIds.set(heldKey(sessionId, blocks), { id, until: Date.now() + forMs });
  if (heldSendIds.size > HELD_SEND_IDS_MAX) {
    const oldest = heldSendIds.keys().next().value;
    if (oldest !== undefined) heldSendIds.delete(oldest);
  }
}

function takeHeldSendId(sessionId: string, blocks: ContentBlock[], callerKeepsText: boolean) {
  const key = heldKey(sessionId, blocks);
  const kept = heldSendIds.get(key);
  if (!kept) return undefined;
  const arrived = wasDelivered(kept.id);
  // A lost send's text waits in its own box: another sender of the same words
  // posts anew and leaves the id there. A held re-stage has no expiry.
  if (arrived && !callerKeepsText && kept.until !== Infinity) return undefined;
  heldSendIds.delete(key);
  return Date.now() <= kept.until ? { id: kept.id, arrived } : undefined;
}

/** Sends blocks no composer drew a bubble for, such as a backgrounded chat's
 *  held list, drawing one first. A failure keeps it, with Retry, only on a link
 *  error or with that chat on screen; otherwise it is rolled back and toasted. */
export function sendAsNewBubble(sessionId: string, cwd: string, blocks: ContentBlock[]): Promise<boolean> {
  const event = { type: "user_message", content: blocks, timestamp: BigInt(Date.now()) } as ChatEvent;
  sessionEvents.pushSynthetic(sessionId, event);
  return sendWithFailureRecovery(sessionId, cwd, blocks, event);
}

/** Shared "retryable send + catch + mark the bubble failed" path (ai_todo 800),
 * used by the established composer and both pending-pane send sites so the
 * failed-send policy lives in one place instead of drifting copies. Resolves
 * true when the message went out or was held for the chat's turn end, false
 * when it failed (kept for Retry in failed-sends.ts and toasted here). */
export async function sendWithFailureRecovery(
  sessionId: string,
  cwd: string,
  blocks: ContentBlock[],
  optimisticEvent: ChatEvent,
  /** A caller that puts the text back for itself when this fails: a bubble kept
   *  as well would be a second copy, and its Retry a second send. */
  { callerKeepsText = false }: { callerKeepsText?: boolean } = {},
): Promise<boolean> {
  // One id for this message across the transport's own retry, the Retry
  // button below and a held-queue re-stage. The desktop's Tauri command reads
  // only the keys it declares, so the extra key is ignored there.
  const kept = takeHeldSendId(sessionId, blocks, callerKeepsText);
  // Handed back or held to go again, but the PC turned out to have it: say so
  // rather than send a copy. The id is used up, so one more Send is a new message.
  if (kept?.arrived) {
    sessionEvents.removeSynthetic(sessionId, optimisticEvent);
    if (state.renderer?.currentSessionId() === sessionId) void state.renderer.loadFromStore(cwd);
    void sessionEvents.reconcileLatest(sessionId, cwd);
    showToast("Your PC already got that message");
    return true;
  }
  const clientMsgId = kept?.id ?? newClientMsgId();
  // In the send lane by the time it returns, so Retries keep the order they are
  // called in.
  const attempt = async (): Promise<void> => {
    try {
      await invoke<void>("send_message", { sessionId, cwd, blocks, clientMsgId });
    } catch (err) {
      // The PC's echo beat the answer that got lost: the message is there.
      if (wasDelivered(clientMsgId)) return;
      // Refused mid-turn: the same outcome as the composer's own busy
      // check, decided one race later. Queue the blocks and drop the optimistic
      // bubble the held chip now stands for - a failed-send bubble would be a lie.
      if (!isSessionBusyError(err) || !state.heldMessages?.stageFor(sessionId, blocks)) throw err;
      rememberHeldSendId(sessionId, blocks, clientMsgId);
      // First, or the repaint below would bring the bubble back.
      if (movedToHeld(sessionId, optimisticEvent)) state.heldMessages.keepFirst(sessionId);
      sessionEvents.removeSynthetic(sessionId, optimisticEvent);
      if (state.renderer?.currentSessionId() === sessionId) void state.renderer.loadFromStore(cwd);
    }
  };
  try {
    await attempt();
    return true;
  } catch (err) {
    // An API-credit refusal is an expected stop, not a fault: it is never
    // queued (nothing frees the credit by waiting for the turn to end), and it
    // reads as the bare reason instead of "Send failed: rpc error: ...".
    const blockedReason = apiCreditBlockedReason(err);
    if (blockedReason === null) console.error("[sessions] send_message failed", err);
    const linkDown = isLinkError(err);
    const onScreen = state.renderer?.currentSessionId() === sessionId;
    if (!callerKeepsText && (linkDown || onScreen)) {
      // Keep the optimistic bubble and mark it: after clearComposer() it is
      // the only surviving copy of what the user typed, and Retry re-sends
      // exactly these blocks. A toast alone loses the text on dismiss. A link
      // failure keeps it off screen too, so the chat's order can be retried.
      sessionEvents.restoreSynthetic(sessionId, optimisticEvent);
      addFailedSend(sessionId, {
        event: optimisticEvent,
        clientMsgId,
        detail: sendFailureText(err),
        linkDown,
        attempt: () => {
          sessionEvents.restoreSynthetic(sessionId, optimisticEvent);
          return attempt();
        },
      });
    } else {
      // Nothing to mark, so the bubble would just linger looking sent. Roll it
      // back; sent-outbox.ts still holds the text for Ctrl+Z.
      sessionEvents.removeSynthetic(sessionId, optimisticEvent);
      if (onScreen) void state.renderer?.loadFromStore(cwd);
      // The PC may have it: the text sent again must not arrive twice.
      if (linkDown && callerKeepsText) rememberHeldSendId(sessionId, blocks, clientMsgId, LOST_ID_REUSE_MS);
    }
    showToast(blockedReason ?? `Send failed: ${err}`);
    return false;
  }
}
