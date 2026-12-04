import { nothing, render } from "lit-html";
import { template, detachedTemplate } from "./template";
import { invoke } from "../../shared/ipc";
import type { PreviewMeta } from "../../types/ipc.generated";
import { PREVIEW_OPEN_EVENT } from "../../shared/chat/chat-preview-card";
import { DRAFT_OPEN_EVENT } from "../../shared/chat/chat-draft-card";
import { isTodoRefClick } from "../../shared/chat/chat-click-handlers";
import { inCardTranscript } from "./chat-dashboard/chat-card-transcript";
import { BACKLOG_OPEN_EVENT } from "./backlog-panel/backlog-open-event";
import { handleTodoRefClick } from "./backlog-panel/todo-ref-click";
import "../../shared/chat/chat.css";
import "./sessions.css";
import "./session-header.css";
import "./when-done-chip.css";
import "./sessions-mobile.css";
import "./session-list.css";
import "./session-row-portrait.css";
import "./sidebar-ring.css";
import "./chat-heads.css";
import "./sidebar-hover-card.css";
import "./rate-limit-banner.css";
import "./session-ctx-menu.css";
import "./session-avatar.css";
import "./session-statusbar.css";
import "./session-statusbar-images.css";
import "./overflow-panel.css";
import "./project-picker.css";
import "./worktree-picker.css";
import "./preview-panel.css";
import { startNewSession, startNewSessionWithFavorite, loadAndRestorePendingSession, loadAndRestoreParkedDrafts } from "./pending-flow";
import { selectSession, updateHeaderAvatarStatus } from "./active-session";
import { refreshFrozenLimitStrip } from "./active-session-account";
import { state, resetState } from "./state";
import { initThinkingBar, updateThinkingBar } from "./session-thinking-bar";
import { sessionSubtitle } from "./sessions-helpers";
import { typeSwap } from "../../shared/title-typewriter";
import { refreshSessions, closeCtxMenu } from "./sidebar";
import { loadProjectMainChats } from "./project-main-chats";
import { isBlocked } from "../../shared/chat/rate-limit-banner";
import { getTransport } from "../../shared/transport";
import { closeViewMoreMenu } from "./view-more-menu";
import { initMobileKeyboard } from "../../shared/mobile-keyboard";
import { initMobileHeaderSwipe } from "./mobile-header-swipe";
import { getSelectedSessionId } from "./permission-modal";
import { reopenAnsweredPrompt } from "./permission-modal/resurface";
import { reopenQuestionCard } from "./question-reopen";
import { showToast } from "../../shared/toast";
import {
  setPaneRef,
  consumePendingOpenPicker,
  consumePendingFavoriteSlot,
} from "./session-controls";
import {
  wireRateLimitBanner,
  wireDaemonStatusListeners,
  wireInstancesChangedListener,
  wireChatRecoveryHeartbeat,
  reconcileEndedSessions,
} from "./sessions-wiring";
import {
  wirePreviewPanel,
  wireOverflowMenu,
  wireKeyboardShortcuts,
  wireStaticListeners,
  wireDocumentListeners,
} from "./sessions-dom-wiring";
import { armSetupStallTimer, disarmSetupStallTimer, initialLoadAndRestore } from "./sessions-initial-load";
import { setInstancesPollTimer, setChatHeartbeatDispose, teardownState } from "./sessions-teardown";
import { leaveDashboardPage } from "./project-dashboard/dashboard-page";
import { startChromeWatchdog } from "./chrome-watchdog";
export {
  queueHistoryResume,
  queueSessionSelect,
  queueNewChat,
  openProjectDashboard,
  openFocusedChatDashboard,
  triggerNewSessionGlobal,
  triggerNewSessionFavoriteGlobal,
  selectSessionByIndex,
  closeFocusedChat,
} from "./session-controls";

/** Session ids for which we have already called ensureSessionCharacter this
 * runtime. Prevents redundant IPC chatter on every instances-changed event.
 * Cleared on unmount so a fresh mount re-ensures any sessions that appeared
 * while the view was hidden. */
const _ensuredSessionIds = new Set<string>();

// The wire* listener-setup functions live in sessions-wiring.ts, the
// cold-start sequence (setup indicator, stall timer, initial fetch, restore)
// lives in sessions-initial-load.ts, and the shared teardown between this
// view's two entry points lives in sessions-teardown.ts (one job per file);
// renderSessionsView below is the ordered composition of those plus whatever
// genuinely can't be pulled out (the two listener locals below and the final
// teardown closure, which reach into this mount's own DOM references).

export async function renderSessionsView(root: HTMLElement): Promise<() => void> {
  // Reset state on each mount; bump mountId so any pending async work from
  // a prior mount sees a stale id and bails.
  const myMount = resetState();
  _ensuredSessionIds.clear();
  loadAndRestorePendingSession();
  loadAndRestoreParkedDrafts();

  // Chats can be mounted while it is already the open view (a notification, the rail, the back
  // stack). lit would then keep the same nodes and this mount's listeners would pile onto the
  // last mount's (the wire* functions bind to #sessions-list, the pane and the view without
  // removing anything from them), so two click handlers flip the chats stack twice per tap and
  // it never changes. Clearing first gives every mount fresh nodes; both renders run in one
  // task, so nothing paints in between.
  render(nothing, root);
  render(template(), root);

  const view = root.querySelector<HTMLElement>(".view-sessions");
  const listEl = root.querySelector<HTMLElement>("#sessions-list");
  const pane = root.querySelector<HTMLElement>("#session-pane");
  const newBtn = root.querySelector<HTMLButtonElement>("#newSessionBtn");

  if (!view || !listEl || !pane) {
    console.error("[sessions] view template missing expected nodes");
    return () => { /* no-op */ };
  }

  setPaneRef(pane);
  let previewController = wirePreviewPanel(root, pane);
  initThinkingBar(pane);
  const teardownMobileKeyboard = initMobileKeyboard(view);
  const teardownHeaderSwipe = initMobileHeaderSwipe(view, pane);

  // Click a question card in the transcript to reopen it. A still-pending one
  // (gated on `.tool-qa-a--pending`) puts the real, answerable card back up;
  // an already-resolved one pops a read-only replay instead (todo 755) - the
  // question and whichever answer was given, dismissable, no submit control.
  pane.addEventListener("click", (e) => {
    // A todo id in the question text opens its todo, not the card.
    if (isTodoRefClick(e)) return;
    // The Plan card's Chat view draws another chat's rows and answers its own cards.
    if (inCardTranscript(e.target)) return;
    const card = (e.target as HTMLElement).closest<HTMLElement>(".msg.question-card");
    if (!card) return;
    const sid = getSelectedSessionId();
    if (!sid) return;
    if (card.querySelector(".tool-qa-a--pending")) {
      void reopenQuestionCard(sid, card.dataset.questionId);
      return;
    }
    if (!reopenAnsweredPrompt(card.dataset.questionId)) {
      showToast("This question can no longer be reopened.");
    }
  });

  // ⤢ on a show_preview card: resolve its slug to the daemon's snapshot id and
  // hand it to the rail. Announced on `window` by the card's click handler so
  // shared/chat never has to reach into this view.
  const onPreviewOpen = (e: Event): void => {
    const slug = (e as CustomEvent<{ slug?: string }>).detail?.slug ?? "";
    // An open nobody clicked for (a question card's opt-in auto-open): the keyboard
    // stays where it was, so Joe keeps typing the answer.
    const background = (e as CustomEvent<{ background?: boolean }>).detail?.background === true;
    const typingIn = background ? document.activeElement : null;
    // A background open belongs to the chat that asked: when another chat is in view its
    // panel is not the card's, so nothing opens and the event stays unanswered (the
    // card's claim is kept for when that chat is shown and the card renders again).
    const cardChat = (e as CustomEvent<{ chatId?: string }>).detail?.chatId;
    if (background && cardChat && cardChat !== getSelectedSessionId()) return;
    // Tells a cancelable sender (the auto-open) that a view heard it, so it only
    // spends its once-per-card claim when this view was mounted to open the page.
    e.preventDefault();
    void (async () => {
      let id: string | undefined;
      try {
        // Scoped to the chat in view so a mirrored chat's card resolves against
        // its host's store (the local one holds none of its previews).
        const newest = (list: PreviewMeta[]): string | undefined =>
          // Newest match wins: a same-slug re-push replaces in place, but a
          // stale entry can still be listed while the fresh one is written.
          (Array.isArray(list) ? list : []).filter((m) => m.slug === slug).pop()?.id;
        const sid = getSelectedSessionId();
        id = newest(await invoke<PreviewMeta[]>("list_previews", { sessionId: sid }));
        // A card shown in a pane that is not the selected chat resolves
        // against this machine's whole store instead. A background open never
        // does: it would put another chat's page in this chat's panel, and a
        // click is the way to ask for that.
        if (!id && sid && !background) id = newest(await invoke<PreviewMeta[]>("list_previews"));
      } catch (err) {
        console.error("[sessions] could not resolve preview slug", err);
      }
      // A background open that found no page leaves the panel as it was; raising an
      // empty one would be a surprise nobody asked for.
      if (background && !id) return;
      previewController?.open(id);
      if (typingIn instanceof HTMLElement && typingIn.isConnected && document.activeElement !== typingIn) {
        typingIn.focus({ preventScroll: true });
      }
    })();
  };
  window.addEventListener(PREVIEW_OPEN_EVENT, onPreviewOpen);

  // ⤴ on an inline draft card: hand the id to the FAB's Drafts panel, which
  // owns editing. Announced on `window` for the same reason the preview card
  // does it - shared/chat must not import this view.
  const onDraftOpen = (e: Event): void => {
    const id = (e as CustomEvent<{ id?: string }>).detail?.id ?? "";
    if (id) state.fabDial?.openDraft(id);
  };
  window.addEventListener(DRAFT_OPEN_EVENT, onDraftOpen);

  // The phone's todos chip in the statusbar: it opens the Backlog panel through
  // the pane windows rather than a popover of filenames.
  const onBacklogOpen = (): void => state.fabDial?.openPanel("backlog");
  window.addEventListener(BACKLOG_OPEN_EVENT, onBacklogOpen);
  // A todo id in any chat text; one listener rather than one per renderer.
  document.addEventListener("click", handleTodoRefClick);

  const teardownUsageDials = wireRateLimitBanner(root, listEl, myMount);

  if (consumePendingOpenPicker()) {
    void startNewSession(pane);
  }
  const pendingFavoriteSlot = consumePendingFavoriteSlot();
  if (pendingFavoriteSlot !== null) {
    void startNewSessionWithFavorite(pane, pendingFavoriteSlot);
  }

  const teardownOverflowMenu = await wireOverflowMenu(root, previewController);
  const teardownKeyboardShortcuts = wireKeyboardShortcuts(listEl);
  // Wired before initialLoadAndRestore paints the rows. The listener
  // registrations after it are several IPC round trips, and a row painted
  // before its click handler silently drops a click on a slow boot (todo 926).
  wireStaticListeners(pane, listEl, newBtn);

  await initialLoadAndRestore(pane, listEl, myMount);

  // Subscribe to live registry updates
  const ev = window.__TAURI__?.event;
  const teardownDaemonStatusListeners = await wireDaemonStatusListeners(
    ev, listEl, pane, myMount, armSetupStallTimer, disarmSetupStallTimer,
  );
  setInstancesPollTimer(await wireInstancesChangedListener(ev, listEl, pane, myMount, _ensuredSessionIds));
  setChatHeartbeatDispose(wireChatRecoveryHeartbeat(myMount));

  let unlistenDragEnter: (() => void) | null = null;
  let unlistenDragLeave: (() => void) | null = null;
  let unlistenFileDrop: (() => void) | null = null;
  void (async () => {
    if (!ev?.listen) return;
    [unlistenDragEnter, unlistenDragLeave, unlistenFileDrop] = await Promise.all([
      ev.listen("tauri://drag-enter", () => { view.classList.add("drag-over"); }),
      ev.listen("tauri://drag-leave", () => { view.classList.remove("drag-over"); }),
      ev.listen<{ paths: string[] }>("tauri://drag-drop", (e) => {
        view.classList.remove("drag-over");
        if (!state.composer || !e.payload.paths.length) return;
        void (async (composer, paths) => {
          for (const path of paths) await composer.attachFromPath(path);
        })(state.composer, e.payload.paths);
      }),
    ]);
  })();

  const teardownDocumentListeners = wireDocumentListeners(pane, listEl, myMount);
  const teardownChromeWatchdog = startChromeWatchdog(view, pane);

  return () => {
    teardownChromeWatchdog();
    leaveDashboardPage(false);
    teardownDocumentListeners();
    if (unlistenDragEnter) { try { unlistenDragEnter(); } catch { /* ignore */ } unlistenDragEnter = null; }
    if (unlistenDragLeave) { try { unlistenDragLeave(); } catch { /* ignore */ } unlistenDragLeave = null; }
    if (unlistenFileDrop) { try { unlistenFileDrop(); } catch { /* ignore */ } unlistenFileDrop = null; }
    view.classList.remove("drag-over");
    teardownKeyboardShortcuts();
    closeCtxMenu();
    closeViewMoreMenu();
    teardownOverflowMenu();
    teardownDaemonStatusListeners();
    teardownMobileKeyboard();
    teardownHeaderSwipe();
    window.removeEventListener(PREVIEW_OPEN_EVENT, onPreviewOpen);
    window.removeEventListener(DRAFT_OPEN_EVENT, onDraftOpen);
    window.removeEventListener(BACKLOG_OPEN_EVENT, onBacklogOpen);
    document.removeEventListener("click", handleTodoRefClick);
    previewController?.destroy();
    previewController = null;
    state.previewController = null;
    disarmSetupStallTimer();
    teardownUsageDials?.();
    teardownState();
  };
}

/**
 * Detached-window entry point. Renders ONLY the chat pane for `sessionId`
 * (no sidebar, no header). Called from main.ts when the URL hash starts
 * with `#detached?session=...`. Reuses the same selectSession internals
 * for renderer + composer wiring.
 *
 * Returns a teardown closure that detaches the renderer.
 */
export async function renderDetachedSession(
  root: HTMLElement,
  sessionId: string,
): Promise<() => void> {
  const myMount = resetState();

  // Solo chat layout: just the .session-pane, no sidebar, no header burger.
  render(detachedTemplate(sessionId), root);

  const pane = root.querySelector<HTMLElement>("#session-pane");
  if (!pane) {
    console.error("[sessions] detached template missing #session-pane");
    return () => { /* no-op */ };
  }
  // Main window's `renderSessionsView` does this too (see below) - without it
  // `updateThinkingBar()` no-ops forever (its `_pane` stays null), so the
  // pause button/held-messages "Send Now" bar never appears in this window
  // (Jarvis's only in-app surface - see jarvis-kebab-menu.ts's header note).
  initThinkingBar(pane);

  // We need state.sessions populated so selectSession can find the entry, and
  // this window's own read of the main-chat pointers so the header can name one.
  await Promise.all([refreshSessions(), loadProjectMainChats()]);
  if (state.mountId !== myMount) return () => { /* superseded */ };

  // Subscribe to instances-changed so the meta line refreshes if the
  // registry kind/busy/pid changes (e.g. takeover). Routed through the
  // transport seam so this also runs on the remote (phone) client.
  state.unlistenInstances = await getTransport().listen("instances-changed", async () => {
    if (state.mountId !== myMount) return;
    // Same ended/vanished diff as the main sessions view's handler (see
    // reconcileEndedSessions) - this detached window has its own event-store
    // singleton (separate webview), so it must reclaim its own cache entry
    // independently.
    const previousIds = new Set(state.sessions.map((s) => s.session_id));
    const refreshed = await refreshSessions();
    if (state.mountId !== myMount) return;
    reconcileEndedSessions(previousIds, refreshed);
    // Live-update the pane header title when the session name resolves, and
    // recolour the header avatar's status ring.
    if (state.selectedId) {
      const sess = state.sessions.find((s) => s.session_id === state.selectedId);
      if (sess) {
        const titleEl = pane.querySelector<HTMLElement>(".session-header .title");
        if (titleEl) typeSwap(titleEl, sessionSubtitle(sess));
        updateHeaderAvatarStatus(pane, sess);
        pane.classList.toggle("is-rate-limited", isBlocked(sess));
        refreshFrozenLimitStrip(pane, sess.session_id, selectSession);
        state.composer?.refreshBlockedState();
      }
    }
    // Same busy-flag refresh the main window's instances-changed handler does
    // (sessions-wiring.ts) - without it, the pause button/Send-Now chip never
    // reacts once Jarvis starts or stops a turn after this initial mount.
    updateThinkingBar();
  });

  await selectSession(sessionId, pane);
  setChatHeartbeatDispose(wireChatRecoveryHeartbeat(myMount));

  return teardownState;
}
