// Reply box docked at the preview panel's bottom, split out of preview-panel.ts
// with the same deps-object pattern as preview-panel-history.ts.
// The shared message box (composer-field.ts), one per chat whose page has been in view: a draft,
// its files and a send still in flight stay with the chat they were written for.

import { invoke } from "../../shared/ipc";
import { isSessionBusyError } from "../../shared/session-busy";
import { apiCreditBlockedReason } from "../../shared/api-credit-blocked";
import type { ChatEvent, ContentBlock, PreviewSnapshot } from "../../types/ipc.generated";
import { wireComposerField, type ComposerFieldWiring } from "../../shared/chat/composer-field";
import { sessionEvents } from "../../shared/chat/event-store";
import { showToast } from "../../shared/toast";
import { pvComposerHtml } from "./preview-panel-header";
import { sendOrStage } from "./send-or-stage";
import { state } from "./state";

export interface PvComposerDeps {
  getSelected: () => PreviewSnapshot | null;
  /** The chat the panel is showing, which owns the box while no page is in view. */
  getScope: () => string | null;
}

export interface PvComposerHandle {
  /** Brings up the box of the chat now in view. */
  follow(): void;
  destroy(): void;
}

interface Box {
  row: HTMLElement;
  field: ComposerFieldWiring | null;
  /** The last page of this chat's that was in view: what a send replies to. */
  snap: PreviewSnapshot | null;
}

/** Wires the panel's `.pv-composer` row. The handle's `destroy` must be called
 *  from the panel's own `destroy()` - dropping it leaks a live box per mount. */
export function mountPvComposer(root: HTMLElement, deps: PvComposerDeps): PvComposerHandle {
  const first = root.querySelector<HTMLElement>(".pv-composer");
  if (!first) return { follow: () => {}, destroy: () => {} };

  const wire = (row: HTMLElement, chat: string): Box => {
    const box: Box = { row, field: null, snap: null };
    box.field = wireComposerField(row, {
      attachments: { getSessionId: () => chat || null },
      onSend: (_message, blocks) => sendPvReply(box.snap, blocks),
    });
    // No chat open: nothing put in here could be filed or sent.
    if (!chat) box.field?.setDisabled(true);
    return box;
  };

  const newRow = (): HTMLElement => {
    const t = document.createElement("template");
    t.innerHTML = pvComposerHtml().trim();
    return t.content.firstElementChild as HTMLElement;
  };

  // Keyed by the owning chat; "" is the box shown while no chat is open.
  const boxes = new Map<string, Box>();
  let owner = "";
  let shown = wire(first, owner);
  boxes.set(owner, shown);

  return {
    follow() {
      const snap = deps.getSelected();
      const next = snap?.session_id || deps.getScope() || "";
      if (next !== owner) {
        owner = next;
        shown.field?.finishDictation();
        let box = boxes.get(next);
        const row = box?.row ?? newRow();
        shown.row.replaceWith(row);
        // A new box is wired once it is on screen, so it can measure itself.
        box ??= wire(row, next);
        box.field?.core.autoResize();
        boxes.set(next, box);
        shown = box;
      }
      if (snap) shown.snap = snap;
    },
    destroy() {
      boxes.forEach((b) => b.field?.destroy());
      boxes.clear();
    },
  };
}

/** Sends the draft to whichever session pushed `snap`, tagged
 *  with a reference to it. Busy/held semantics reuse the SAME
 *  state.heldMessages controller the main composer uses - not reimplemented
 *  here. False puts the draft back in the box. */
async function sendPvReply(snap: PreviewSnapshot | null, draft: ContentBlock[]): Promise<boolean> {
  if (!snap) {
    showToast("This chat has no preview to reply to.");
    return false;
  }
  const sessionId = snap.session_id;
  if (!sessionId) {
    showToast("This preview has no owning session to reply to.");
    return false;
  }
  const inst = state.sessions.find((s) => s.session_id === sessionId);
  if (!inst) {
    showToast("Session no longer available.");
    return false;
  }
  const label = snap.title || snap.slug;
  const tag = `[re: preview v${snap.version}${label ? ` - ${label}` : ""}]`;
  const blocks: ContentBlock[] = draft.map((b, i) =>
    i === 0 && b.type === "text" ? { type: "text", text: `${tag}\n${b.text}` } : b);

  let sent = true;
  // The busy and held checks answer for the chat on screen, which this one may not be.
  const onScreen = state.renderer?.currentSessionId() === sessionId;
  await sendOrStage(blocks, async () => {
    const optimisticEvent = {
      type: "user_message",
      content: blocks,
      timestamp: BigInt(Date.now()),
    } as ChatEvent;
    sessionEvents.pushSynthetic(sessionId, optimisticEvent);
    try {
      await invoke<string>("send_message", { sessionId, cwd: String(inst.cwd ?? "."), blocks });
    } catch (err) {
      // Refused mid-turn (todo 873): queue it like the busy branch above would
      // have, instead of pushing the text back into the box.
      if (isSessionBusyError(err) && state.heldMessages?.stageFor(sessionId, blocks)) {
        sessionEvents.removeSynthetic(sessionId, optimisticEvent);
        return;
      }
      const blockedReason = apiCreditBlockedReason(err);
      if (blockedReason === null) console.error("[preview-panel] send_message failed", err);
      sessionEvents.removeSynthetic(sessionId, optimisticEvent);
      sent = false;
      showToast(blockedReason ?? `Send failed: ${err}`);
    }
  }, { checkActive: onScreen });
  return sent;
}
