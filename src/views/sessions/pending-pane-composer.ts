// The draft pane's Composer, its send/schedule/held-message routing, and the
// held-messages controller attach (renderPendingPane's composer step, same
// split as active-session-composer.ts).

import { invoke } from "../../shared/ipc";
import type { ChatEvent, ContentBlock, ScheduledItem, ScheduledKind } from "../../types/ipc.generated";
import { blocksToText } from "../../shared/chat/content-blocks";
import { formatFireAt } from "../../shared/chat/schedule-picker";
import { state, setActiveSession } from "./state";
import { isCurrentSessionBusy, updateThinkingBar } from "./session-thinking-bar";
import type { SessionConfig } from "../../shared/effort-presets";
import { accountPickNeeded, noAccountsRegistered, persistNewChatChoice } from "./new-chat-config";
import { showView } from "../../shared/navigation";
import { setAutoAccept, adoptSubchatsOn } from "./permission-modal";
import { savePendingSession, clearPendingSession } from "./pending-draft-storage";
import { showToast } from "../../shared/toast";
import { sendWithFailureRecovery } from "./send-with-failure-recovery";
import { hasSendInFlight } from "../../shared/send-lane";
import { Composer } from "../../shared/chat/composer";
import { HeldMessages } from "../../shared/chat/held-messages";
import { sessionEvents } from "../../shared/chat/event-store";
import { refreshSessions } from "./sidebar";
import { rebuildSidebar } from "./pending-pane-mount";
import { beginDraftSpawn, endDraftSpawn, moveSpawnedChat } from "./pending-pane-spawn";
import { leaveDraftDashboard } from "./project-dashboard/draft-dashboard";
import { draftReopenTarget, draftRouteTarget, lockDraftSubchats } from "./draft-subchats";
import { reopenMainChat } from "./reopen-main";
import { syncSuggestionRows } from "./composer-typing";

/** With no account registered there is nothing to pick, so the picker would
 *  open empty; point at Settings instead. The toast itself is the link. */
function noAccountsGuidance(): void {
  showToast("Add an account in Settings first", { onClick: () => showView("settings") });
}

/** Sends a draft's first message to the project's main chat, opens that chat, and
 *  drops the draft. Throws when the send failed, which hands the text back to the
 *  composer; the failed bubble was already rolled back by the send. */
async function sendToMainChat(
  pane: HTMLElement,
  placeholderId: string,
  mainId: string,
  cwd: string,
  blocks: ContentBlock[],
  reopen = false,
): Promise<void> {
  // A put-away main chat is reopened first (its gate opens and the main chat wakes; its subs stay
  // paused), then the message goes in: the user's message is delivered before the "Continue the
  // plan?" part (mounted by the chat's own pane) asks about what is paused.
  if (reopen) {
    if (!(await reopenMainChat(mainId))) throw new Error("the main chat could not be reopened");
    await refreshSessions();
  }
  // A frozen chat has no child and the daemon refuses to resume it, so a send to it
  // wakes it first, as the chat's own composer does (active-session-composer.ts).
  if (!reopen && state.sessions.find((s) => s.session_id === mainId)?.frozen) {
    try {
      await invoke<void>("unfreeze_session", { sessionId: mainId, skipContinue: true });
    } catch (err) {
      console.error("[sessions] unfreeze_session failed", err);
      showToast(`Failed to unfreeze: ${err}`);
      throw err;
    }
  }
  const event = { type: "user_message", content: blocks, timestamp: BigInt(Date.now()) } as ChatEvent;
  sessionEvents.pushSynthetic(mainId, event);
  if (!(await sendWithFailureRecovery(mainId, cwd, blocks, event, { callerKeepsText: true }))) {
    throw new Error("the main chat did not take the message");
  }
  // Same lazy imports as pending-pane-spawn: both modules import this file's neighbours.
  const [{ selectSession }, { discardDraft }] = await Promise.all([import("./active-session"), import("./pending-flow")]);
  await selectSession(mainId, pane);
  // After the switch, so the draft is no longer the open pane and `discardDraft` leaves it alone.
  if (state.pendingNewSession?.placeholderId === placeholderId) discardDraft(pane);
}

export interface PendingComposerDeps {
  /** Promote the pane's chrome from draft to real-session once start_session
   *  resolves. Passed in (rather than imported) so this module doesn't need
   *  to import back into pending-pane.ts, which owns `_pendingHeader`. */
  rebindPaneHeader: (pane: HTMLElement, sessionId: string) => void;
  /** Open the draft's account picker (the statusbar chip's own action). */
  pickAccount: () => void;
}

/** Mount the composer, wire send/schedule/held-message routing, and attach
 *  the held-messages controller. `myMount` is the mount generation captured
 *  by the caller at the top of renderPendingPane. */
export function wirePendingComposer(
  pane: HTMLElement,
  placeholderId: string,
  project: { path: string; name: string },
  config: SessionConfig,
  myMount: number,
  deps: PendingComposerDeps,
): void {
  const composerEl = pane.querySelector<HTMLElement>(".session-composer");
  if (!composerEl) return;

  state.composer?.destroy();
  let started = false;

  // Flush a held bundle to the (by-now-started) session. Resolves the real id
  // dynamically: a flush only happens after the first message started the
  // turn, so the placeholder has already been upgraded to a real session id.
  const heldSend = async (blocks: ContentBlock[]): Promise<void> => {
    const target = state.pendingNewSession?.realId ?? state.selectedId;
    // The stated assumption (a flush only happens once the placeholder has
    // upgraded to a real id) can be wrong; fail loudly instead of resolving
    // as though the bundle was delivered, so HeldMessages.flush()'s catch
    // restages it rather than losing it silently.
    if (!target || target === placeholderId) {
      throw new Error("heldSend: no real session id yet, cannot deliver held bundle");
    }
    const optimisticEvent = {
      type: "user_message",
      content: blocks,
      timestamp: BigInt(Date.now()),
    } as ChatEvent;
    sessionEvents.pushSynthetic(target, optimisticEvent);
    await sendWithFailureRecovery(target, project.path, blocks, optimisticEvent);
  };
  const heldInterrupt = (opts?: { onlyIfStalled: boolean }): Promise<boolean> => {
    const target = state.pendingNewSession?.realId ?? state.selectedId ?? placeholderId;
    return invoke<boolean>("cancel_turn", { sessionId: target, ...opts });
  };

  const composer = new Composer(composerEl, {
    projectDir: project.path,
    getRenderer: () => state.renderer,
    // The placeholder id names no host, so without this an attached image is
    // saved on THIS machine and the peer's `claude` is handed a path that
    // does not exist on its disk.
    getMachineId: () => config.machineId ?? null,
    // Staging routing (same as the established pane): while busy, Enter holds
    // the message; not-busy-with-held bundles it. The FIRST message never
    // stages (isBusy is false until firstMessageSent), so it still starts the
    // session via onSend below.
    isBusy: () => isCurrentSessionBusy(),
    isSendPending: () => hasSendInFlight(state.pendingNewSession?.realId ?? state.selectedId ?? placeholderId),
    onStage: (blocks) => state.heldMessages?.stage(blocks) ?? false,
    hasHeld: () => !!state.heldMessages?.hasItemsForActive(),
    popLastHeld: () => state.heldMessages?.popLastForActive() ?? null,
    flushHeldWithDraft: (draftBlocks) => state.heldMessages?.flushHeldWithDraft(draftBlocks) ?? false,
    sendQueuedNow: () => { void state.heldMessages?.sendNow(); },
    onDraftActivity: () => {
      state.heldMessages?.notifyDraftActivity();
      syncSuggestionRows(pane);
    },
    // A pasted image or file hides the dashboard's chip row the way typed text does.
    onAttachmentsChange: () => syncSuggestionRows(pane),
    // Phase 3: schedule a follow-up. The KIND is decided at scheduling time,
    // not pane-mount time: once this draft's first message has started a real
    // session, a scheduled message must target THAT session
    // (Message{session_id}) - otherwise it silently spawns a disconnected new
    // chat the user (staring at this conversation) never sees (ai_todo 322
    // item 5). A still-unstarted draft schedules a NewChat, tagged with this
    // pane's placeholderId so the sidebar can hide the draft row until it
    // fires (item 6).
    onSchedule: async (blocks: ContentBlock[], fireAtUtcIso: string, recurrence) => {
      const prompt = blocksToText(blocks);
      if (!prompt.trim()) return;
      // A draft in a project with a main chat schedules a message to that chat, the
      // same place its first message would go, not a new chat of its own.
      const realId =
        (state.pendingNewSession?.placeholderId === placeholderId
          ? state.pendingNewSession.realId
          : null) ?? draftRouteTarget(config)?.chat.session_id ?? null;
      // Same gate as the first send: a new chat with no account would only
      // fail at fire time, with nobody watching. Throwing (not returning)
      // because the composer clears the draft before calling this and only
      // puts it back on a throw; it also keeps the blocked-by-limit path from
      // announcing "Scheduled for ..." for a schedule that never happened.
      // ScheduledKind::NewChat carries no machine id, so a scheduled machine
      // draft would spawn here with the peer's working directory.
      if (!realId && config.machineId) {
        showToast("Scheduling a new chat on another machine is not supported yet. Send it now, or switch the draft to this machine.");
        throw new Error("machine draft cannot be scheduled");
      }
      if (!realId && (await noAccountsRegistered(config))) {
        noAccountsGuidance();
        throw new Error("no account registered");
      }
      if (!realId && (await accountPickNeeded(config, project.path))) {
        showToast("Pick an account for this chat first");
        deps.pickAccount();
        throw new Error("no account picked");
      }
      const kind: ScheduledKind = realId
        ? { type: "message", session_id: realId, cwd: project.path }
        : {
            type: "new_chat",
            cwd: project.path,
            model: config.model,
            effort: config.effort,
            account_id: config.accountId ?? null,
            placeholder_id: placeholderId,
            character_id: config.characterId ?? null,
            auto_accept: config.autoAccept !== false,
            subchats_on: config.subchatsOn === true,
          };
      // Awaited and rethrown: the composer already cleared the draft and only
      // a rejection from here puts the text back (and keeps it from announcing
      // a schedule that never happened).
      try {
        const item = await invoke<ScheduledItem>("schedule_create", { kind, prompt, fireAt: fireAtUtcIso, recurrence });
        showToast(
          realId
            ? `Scheduled message for ${formatFireAt(item.fire_at)}`
            : `Scheduled new chat for ${formatFireAt(item.fire_at)}`,
        );
      } catch (err) {
        console.error("[sessions] schedule_create failed", err);
        showToast(`Failed to schedule: ${err}`);
        throw err;
      }
    },
    onSend: async (blocks: ContentBlock[]) => {
      // This composer belongs to a Sessions mount that has been replaced.
      // Throwing (not returning) hands the text back to the composer,
      // which stores it as this draft's text; a quiet return would drop the
      // first message of the chat.
      if (state.mountId !== myMount) throw new Error("sessions view remounted before the first message went out");
      const promptText = blocksToText(blocks);
      if (!promptText.trim()) return;

      // Synthetic push: claude -p never echoes the prompt on stdout, so
      // without this the user wouldn't see their typed text in the chat.
      const targetSid = state.renderer?.currentSessionId() ?? placeholderId;
      const optimisticEvent = {
        type: "user_message",
        content: blocks,
        timestamp: BigInt(Date.now()),
      } as ChatEvent;

      // The project has a main chat and this draft is not a plain chat: the message
      // goes there, and the draft is done. Nothing is spawned, so none of the account
      // checks below apply.
      const route = !started ? draftRouteTarget(config) : null;
      if (route) {
        await sendToMainChat(pane, placeholderId, route.chat.session_id, project.path, blocks);
        return;
      }
      // No live main chat but a put-away one: the send reopens it (the draft line says so).
      const reopen = !started ? draftReopenTarget(config) : null;
      if (reopen) {
        await sendToMainChat(pane, placeholderId, reopen.chat.session_id, project.path, blocks, true);
        return;
      }
      sessionEvents.pushSynthetic(targetSid, optimisticEvent);

      if (!started) {
        started = true;
        // No account resolved (none bound or default): the first send is the
        // point that needs one, so ask here instead of spawning on a guess.
        // Throwing puts the text back in the composer. `started` is already
        // true across these awaits so a second Enter cannot start a second
        // session while the account check is in flight.
        if (await noAccountsRegistered(config)) {
          started = false;
          sessionEvents.removeSynthetic(targetSid, optimisticEvent);
          noAccountsGuidance();
          throw new Error("no account registered");
        }
        if (await accountPickNeeded(config, project.path)) {
          started = false;
          sessionEvents.removeSynthetic(targetSid, optimisticEvent);
          showToast("Pick an account for this chat first");
          deps.pickAccount();
          throw new Error("no account picked");
        }
        void persistNewChatChoice(project.path, config);
        if (state.pendingNewSession) {
          state.pendingNewSession.firstMessageSent = true;
          state.pendingNewSession.firstMessageSentAt = Date.now();
          savePendingSession(state.pendingNewSession);
        }
        leaveDraftDashboard(pane);
        lockDraftSubchats(pane, config, true);
        rebuildSidebar();
        beginDraftSpawn(placeholderId, config.accountId ?? null);
        try {
          const sessionId = await invoke<string>("start_session", {
            cwd: project.path,
            prompt: promptText,
            model: config.model,
            effort: config.effort,
            placeholderId,
            accountId: config.accountId ?? null,
            // Machine federation (H4): spawns on a peer instead of this
            // machine when the new-chat picker's machine chip picked one.
            machineId: config.machineId ?? null,
            // Persisted server-side in the SAME registration call the daemon
            // makes before this RPC returns (not just the setAutoAccept
            // follow-up below), so a remote/phone caller's first-turn tool
            // call can't race ahead of it under real network latency.
            autoAccept: config.autoAccept !== false,
            // Same reason: the daemon persists it before the first child launches, so
            // that child already carries the main-chat prompt (a flip after the spawn
            // would only reach the next respawn).
            subchatsOn: config.subchatsOn === true,
          });
          const heldPick = endDraftSpawn(placeholderId);
          if (state.mountId !== myMount) {
            // The pane is gone but the chat spawned: the pick still belongs to it.
            if (heldPick && sessionId) await moveSpawnedChat(sessionId, heldPick.id, heldPick.label, !!config.machineId);
            return;
          }
          if (sessionId) {
            if (config.autoAccept !== false) setAutoAccept(sessionId, true);
            if (config.subchatsOn === true) adoptSubchatsOn(sessionId);
            const isStillActive = state.selectedId === placeholderId || state.selectedId === sessionId;
            if (isStillActive && state.renderer && state.renderer.currentSessionId() !== sessionId) {
              await state.renderer.swapSubscription(sessionId);
            }
            if (isStillActive && state.composer) state.composer.setSessionId(sessionId, { readOnly: false });
            if (isStillActive) setActiveSession(sessionId);
            // Held set was keyed by the placeholder id; migrate it to the real
            // session id so the chip + completion auto-flush match.
            state.heldMessages?.renameSession(placeholderId, sessionId);
            // Guard: don't clobber a newer pending if the user started another chat.
            if (state.pendingNewSession?.placeholderId === placeholderId) {
              state.pendingNewSession = null;
              clearPendingSession();
            }
            await refreshSessions();
            if (state.mountId !== myMount) {
              // Same as the check above: the pane unmounted mid-refresh, but the spawned chat still owns the pick.
              if (heldPick) await moveSpawnedChat(sessionId, heldPick.id, heldPick.label, !!config.machineId);
              return;
            }
            rebuildSidebar();
            if (isStillActive) deps.rebindPaneHeader(pane, sessionId);
            // An account picked while the spawn was pending: the chat started
            // on the old one, so the pick is a move, after the rebind that
            // would otherwise repaint the chip back to the spawned account.
            if (heldPick) await moveSpawnedChat(sessionId, heldPick.id, heldPick.label, !!config.machineId);
          } else {
            // A resolve with no id runs none of the branch above and never
            // reaches the catch, so nothing clears the pending row and it
            // holds "starting..." indefinitely. Throwing routes it through
            // the same rollback a rejected spawn already gets.
            throw new Error("start_session resolved without a session id");
          }
        } catch (err) {
          console.error("[sessions] start_session failed", err);
          // Nothing spawned, so a pick held during it is dropped; the chip
          // keeps the account the retry will use.
          endDraftSpawn(placeholderId);
          started = false;
          lockDraftSubchats(pane, config, false);
          // Roll the pending row back to a draft so it doesn't hang on
          // "starting…" forever; the user can retry from the same composer
          // or discard it. (Native alert() routes through the dialog plugin,
          // which is blocked by the ACL here, so use the in-app toast.)
          if (state.pendingNewSession?.placeholderId === placeholderId) {
            state.pendingNewSession.firstMessageSent = false;
            state.pendingNewSession.firstMessageSentAt = null;
            savePendingSession(state.pendingNewSession);
          }
          rebuildSidebar();
          showToast(`Failed to start session: ${err}`);
          // The row is back to a draft, so put the text back in the composer
          // to match: rethrowing is what triggers its restoreDraft.
          sessionEvents.removeSynthetic(targetSid, optimisticEvent);
          throw err;
        }
        return;
      }

      const realId = state.pendingNewSession?.realId ?? state.selectedId;
      if (!realId || realId === placeholderId) {
        showToast("Session is still starting; please wait for the first response.");
        // Throw, don't return: the composer restores the draft only on a
        // rejection. Drop the bubble too, or the restore reads as a dupe.
        sessionEvents.removeSynthetic(targetSid, optimisticEvent);
        throw new Error("session not started yet");
      }
      await sendWithFailureRecovery(realId, project.path, blocks, optimisticEvent);
    },
  });
  state.composer = composer;
  composer.setSessionId(placeholderId, { readOnly: false });

  // Attach the held-messages controller to the pending pane, keyed by the
  // placeholder id until start_session upgrades it (renameSession above). The
  // first message never stages (isBusy false until firstMessageSent), so it
  // still starts the session normally.
  if (!state.heldMessages) state.heldMessages = new HeldMessages();
  const thinkingBar = pane.querySelector<HTMLElement>(".session-thinking");
  const chipSlot = pane.querySelector<HTMLElement>(".composer-send-wrap .held-chip-slot");
  if (thinkingBar && chipSlot) {
    state.heldMessages.attach({
      sessionId: placeholderId,
      chipSlot,
      anchor: thinkingBar,
      send: heldSend,
      interrupt: heldInterrupt,
      getDraftBlocks: () => composer.getDraftBlocks(),
      isDraftEmpty: () => composer.isDraftEmpty(),
      isComposing: () => composer.isComposing(),
      clearComposer: (refreshStrip) => composer.clearComposer(refreshStrip),
      focusComposer: () => composer.focus(),
      getIsBusy: () => isCurrentSessionBusy(),
      onChange: () => updateThinkingBar(),
    });
  }
  updateThinkingBar();
}
