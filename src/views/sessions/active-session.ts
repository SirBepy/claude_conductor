import { escapeHtml } from "../../shared/escape-html";
import { invoke } from "../../shared/ipc";
import { sessionEvents } from "../../shared/chat/event-store";
import type { Instance } from "../../types/ipc.generated";
import { isIdleFrozen } from "./chat-heads-model";
import { state, setActiveSession, windowIdOf } from "./state";
import { getSettings } from "../../shared/state";
import {
  projectName,
  sessionSubtitle,
  loadUnreadSet,
  saveUnreadSet,
  paneEmptyStateHtml,
  statusDotClass,
  deriveQuestionSet,
  isMirrored,
} from "./sessions-helpers";
import { renderSidebar } from "./sidebar";
import { characterForSession } from "./session-characters";
import { hydrateCharacterAvatars, hydrateProjectTechIcons } from "../../shared/projects";
import { api } from "../../shared/api";
import { changeAccountForSession, refreshFrozenLimitStrip } from "./active-session-account";
import { isAutoAccept, replayPendingPrompt, rehydrateAndReplay, pendingPromptSessionIds, dismissQuestionCard } from "./permission-modal";
import { snapshotActiveCardDraftIn } from "./permission-modal/question-state";
import { savePendingPromptDraft } from "./permission-modal/gating";
import { expandActiveCard, hasActiveCardForSession } from "./permission-modal/question-state";
import { SessionHeader, projectDashboardOpener } from "./session-header";
import { paintKindGlyph } from "./chat-kind-glyph";
import { decorateSubchatHeader, type SubchatNav } from "./subchat-view";
import { closeCodeMode } from "./code-mode/code-mode";
import { setCodeModeChatProvider } from "./code-mode/entry";
import { applyHeaderMerge } from "./mobile-header-merge";
import { setThinkingActivity, thinkingBarHtml, wireThinkingBar } from "./session-thinking-bar";
import { isBlocked } from "../../shared/chat/rate-limit-banner";
import { resolveNewChatConfig } from "./new-chat-config";
import { closeChat } from "./close-chat";
import { inPutAwayFamily, putAwayLine, putAwayMainOf } from "./put-away";
import { syncContinuePlan } from "./continue-plan";
import { openMainChat } from "./reopen-main";
import { registerCta } from "../../shared/chat/cta-registry";
import { mountStatusbar, mountRenderer } from "./active-session-mount";
import { detachChatDashboard } from "./chat-dashboard/chat-dashboard";
import { mountComposer } from "./active-session-composer";
import { handleTakeoverClick } from "./active-session-takeover";
import { isRemote } from "../../shared/transport";
import { openJarvisKebabMenu } from "./jarvis-kebab-menu";
import {
  backgroundRetainedChat,
  dropRetainedChat,
  isRetainedRenderer,
} from "./chat-pane-cache";

const HEADER_STATUS_CLASSES = [
  "st-working", "st-question", "st-done", "st-your-turn", "st-external", "st-attention", "st-rate-limited",
];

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

/** True when a read-only session's banner offers "Take Over". Takeover kills
 *  the session's pid in THIS machine's own registry, so a mirrored row (whose
 *  pid belongs to the other machine) must never offer it: at best it errors,
 *  at worst it kills an unrelated local process sharing that pid number. */
export function offersTakeover(sess: Instance, remote: boolean): boolean {
  return !isMirrored(sess) && !remote;
}

/** Status class (st-working / st-question / …) for an open session, using the
 * same classifier the sidebar rows use so the header avatar's border colour
 * matches the sidebar strip. Exported for the live recolour on the
 * instances-changed event. */
export function headerStatusClass(sess: Instance): string {
  const unread = loadUnreadSet();
  // A prompt shown for the currently-viewed chat is parked so it survives a
  // switch-away, but its card is already on screen - don't also alarm its own
  // row. Backgrounded chats with parked prompts still badge.
  const attention = pendingPromptSessionIds();
  if (state.selectedId) attention.delete(state.selectedId);
  // Registry-backed only (see deriveQuestionSet): the same single source the
  // sidebar rows read, so header ring and row can never disagree.
  const question = deriveQuestionSet(state.sessions);
  // Mirrors chat-heads.ts's merge: a permission-shaped prompt has no
  // `awaiting==="question"` fallback, so the open chat's own header ring must
  // still see it as "needs input" once `attention` excludes it above.
  for (const id of pendingPromptSessionIds()) question.add(id);
  const rateLimited = new Set(state.sessions.filter(isBlocked).map((s) => s.session_id));
  return statusDotClass(sess, unread, attention, question, rateLimited);
}

/** Swap the header avatar's status ring class and type icon without re-rendering the
 * whole header. Called from instances-changed so both stay in sync with the sidebar. */
export function updateHeaderAvatarStatus(pane: HTMLElement, sess: Instance): void {
  const heroEl = pane.querySelector<HTMLElement>(".session-header-avatar");
  if (!heroEl) return;
  const glyph = heroEl.querySelector(".chat-kind-glyph");
  if (glyph) paintKindGlyph(glyph, sess.session_id, sessionSubtitle(sess), !!sess.subchat_of);
  const st = headerStatusClass(sess);
  if (heroEl.classList.contains(st)) return;
  heroEl.classList.remove(...HEADER_STATUS_CLASSES);
  heroEl.classList.add(st);
}

let _watchedId: string | null = null;

export function unwatchCurrentExternalSession(): void {
  if (_watchedId) {
    void invoke<void>("unwatch_session_transcript", { sessionId: _watchedId }).catch(() => {});
    sessionEvents.stopWatchListener(_watchedId);
    _watchedId = null;
  }
}

export function dismountActivePane(opts?: { rerenderSidebar?: boolean }): void {
  state.statusbar?.destroy();
  state.statusbar = null;
  if (state.selectedId) backgroundRetainedChat(state.selectedId);
  if (state.renderer && !isRetainedRenderer(state.renderer)) state.renderer.detach();
  state.renderer = null;
  state.composer?.destroy();
  state.composer = null;
  state.scheduledChip?.destroy();
  state.scheduledChip = null;
  state.activeChatActions = null;
  closeCodeMode();
  setCodeModeChatProvider(null);
  setThinkingActivity(null);
  detachChatDashboard();
  setActiveSession(null);
  const pane = document.querySelector<HTMLElement>(".session-pane #session-pane")
    ?? document.querySelector<HTMLElement>("#session-pane");
  if (pane) pane.innerHTML = paneEmptyStateHtml(state.daemonConnected, state.daemonSetupStalled);
  if (opts?.rerenderSidebar !== false) {
    const root = document.querySelector<HTMLElement>(".view-sessions");
    if (root) {
      const listEl = root.querySelector<HTMLElement>("#sessions-list");
      if (listEl) renderSidebar(listEl);
    }
  }
}

registerCta("pickup", {
  label: "Close & start new chat with /pickup",
  icon: "hand-fist",
  handler: async () => {
    const sess = state.sessions.find(s => s.session_id === state.selectedId);
    if (!sess) return;
    const project = { path: String(sess.cwd ?? ""), name: projectName(sess) };
    const config = await resolveNewChatConfig(project.path);
    // A declined prompt, a held close or a failed close leaves the old chat open;
    // starting the new one then would run the same work twice.
    if (!(await closeChat(sess.session_id))) return;
    state.launchNewChatCallback?.(project, { ...config, initialMessage: "/pickup" });
  },
});

/** How the sub list and a sub's back arrow open a chat in `pane`. Shared with the
 *  draft pane, whose header is promoted in place when its first message starts the
 *  chat (pending-pane.ts), so a started draft gets the same sub count and the same
 *  navigation a chat opened from the sidebar has. */
export function subchatNavFor(pane: HTMLElement): SubchatNav {
  return {
    open: (id) => selectSession(id, pane),
    reopen: async (id) => {
      setActiveSession(null);
      await selectSession(id, pane);
    },
  };
}

export async function selectSession(sessionId: string, pane: HTMLElement): Promise<void> {
  // Opening a chat the daemon froze for sitting idle wakes it, silently: the freeze is not
  // something Joe ever sees, so the open must undo it without a card or a toast.
  const opened = state.sessions.find((s) => s.session_id === sessionId);
  // Never for a put-away chat: it opens to read, and the daemon refuses its wake anyway.
  if (opened && isIdleFrozen(opened) && !inPutAwayFamily(opened, state.sessions)) {
    void invoke<void>("unfreeze_session", { sessionId })
      .catch((err) => console.error("[sessions] waking an idle-frozen chat failed", err));
  }
  // Mobile single-pane: opening a chat reveals the chat pane (CSS only acts on
  // this attribute inside the ≤768px media query, so desktop is unaffected).
  // Set before the same-session early return so re-tapping the open chat from
  // the list overlay still switches away from the list.
  document.querySelector(".view-sessions")?.setAttribute("data-mobile-pane", "chat");
  if (state.selectedId === sessionId) {
    // Re-opening the chat already on screen (the phone's list-to-chat tap, a
    // sidebar click): nothing remounts, so a question card left collapsed by an
    // earlier minimize or back press has to be brought back here, and a prompt
    // the window never surfaced is looked up the same way a fresh open does.
    const windowId = windowIdOf(sessionId) ?? sessionId;
    if (hasActiveCardForSession(windowId)) expandActiveCard({ sessionId: windowId });
    else if (!replayPendingPrompt(windowId)) void rehydrateAndReplay(windowId);
    return;
  }
  // Snapshot any in-progress AUQ answer before the pane is replaced, so it
  // survives the session switch even if another session also gets an AUQ.
  if (state.selectedId) {
    // The card in this chat's window may be a hidden sub's: its draft belongs
    // to the sub's own parked slot, not the main chat's.
    const snap = snapshotActiveCardDraftIn(windowIdOf(state.selectedId) ?? state.selectedId);
    if (snap) savePendingPromptDraft(snap.askerId, snap.draft);
    // Scroll position must be read BEFORE the pane's DOM is replaced below - a
    // detached transcript reports scrollTop 0.
    backgroundRetainedChat(state.selectedId);
  }
  // Tear down before innerHTML replacement below: otherwise the registry
  // entry, its keydown listener, and ResizeObserver dangle past their DOM.
  // Display-only teardown - doesn't fire onSubmit/onCancel.
  dismissQuestionCard();
  // Unwatch any previously watched session if we're switching to a different one.
  if (_watchedId && _watchedId !== sessionId) {
    void invoke<void>("unwatch_session_transcript", { sessionId: _watchedId }).catch(() => {});
    sessionEvents.stopWatchListener(_watchedId);
    _watchedId = null;
  }
  const myMount = state.mountId;
  setActiveSession(sessionId);

  // Mark session as read
  const unread = loadUnreadSet();
  if (unread.has(sessionId)) {
    unread.delete(sessionId);
    saveUnreadSet(unread);
  }

  // Move the sidebar highlight now: the statusbar and transcript loads below
  // can take seconds on a cold chat, and until they finish the list would
  // keep marking the previous chat as the open one.
  const sidebarRoot = document.querySelector<HTMLElement>(".view-sessions");
  const sidebarList = sidebarRoot?.querySelector<HTMLElement>("#sessions-list");
  if (sidebarList) renderSidebar(sidebarList);

  // Clean up prior statusbar timer before wiping the pane.
  if (state.statusbar) {
    state.statusbar.destroy();
    state.statusbar = null;
  }

  const sess = state.sessions.find((s) => s.session_id === sessionId);
  if (!sess) {
    pane.innerHTML = `<div class="session-empty">Session ${escapeHtml(sessionId)} not found</div>`;
    return;
  }
  // A put-away chat (and its subs) opens to read, never to wake: the daemon refuses every send to it
  // (`PUT_AWAY:`), and a composer that offered one would only fail. Same read-only pane as an external chat.
  const putAwayMain = putAwayMainOf(sess, state.sessions);
  const putAway = putAwayMain !== null;
  const readOnly = sess.kind === "external" || sess.kind === "automated" || putAway;
  pane.classList.toggle("is-rate-limited", isBlocked(sess));
  const headerCharId = characterForSession(sess);
  const headerStatus = headerStatusClass(sess);

  // Opt-in cue (Settings > Sound, default off): play the character's "select"
  // sound when a session row is clicked. Per-slot toggle + mute enforced in Rust.
  // A sub has no sounds of its own, so opening one is silent.
  if (headerCharId && !sess.subchat_of && getSettings().selectOnSessionClick === true) {
    void api.playCharacterSlot(headerCharId, "select").catch(() => { /* best-effort */ });
  }

  const header = new SessionHeader({ title: sessionSubtitle(sess), meta: projectName(sess) });
  // syncSubchatChrome compares it, so a chat put away or reopened under the pane builds the pane again.
  header.el.dataset.putAway = putAway ? "1" : "";
  header.onProjectClick = projectDashboardOpener(sess);
  header.bindSession({
    sessionId: sess.session_id,
    readOnly,
    status: headerStatus,
    cwd: sess.cwd ? String(sess.cwd) : null,
    machineId: sess.machine?.id ?? null,
    autoAcceptOn: !readOnly && isAutoAccept(sess.session_id),
  });
  // Jarvis has no in-app view (it only lives at #detached?session=<id>), so
  // its window's pane header is the only place a menu can go. Gated on both
  // "this IS a detached window" and "this session IS jarvis" so a regular
  // popped-out session window never grows the button.
  if (document.body.classList.contains("detached-mode") && sess.jarvis) {
    header.addKebabButton((btn) => openJarvisKebabMenu(btn, sess.session_id));
  }

  pane.innerHTML = [
    `<div class="session-statusbar-host"></div>`,
    putAway && putAwayMain
      ? `<div class="readonly-banner put-away-banner" role="status"><i class="ph-fill ph-pause-circle"></i> <span class="readonly-banner-text"><strong>${escapeHtml(sess.subchat_of ? "Paused with its main chat" : putAwayLine(putAwayMain, state.sessions))}.</strong> Read-only: nothing runs until it is reopened.</span>${isRemote() ? "" : `<button type="button" class="reopen-btn">${sess.subchat_of ? "Reopen main chat" : "Reopen"}</button>`}</div>`
      : readOnly ? `<div class="readonly-banner"><i class="ph ph-eye"></i> <span class="readonly-banner-text">Read-only session</span><button type="button" class="refresh-btn" title="Reload messages"><i class="ph ph-arrows-clockwise"></i></button>${offersTakeover(sess, isRemote()) ? `<button type="button" class="takeover-btn">Take Over</button>` : ""}</div>` : "",
    `<div class="session-messages"></div>`,
    `<div class="frozen-limit-slot"></div>`,
    `<div class="continue-plan-slot"></div>`,
    `<div class="scheduled-chip-slot"></div>`,
    `<div class="next-chip-slot"></div>`,
    `<div class="composer-shell">`,
    thinkingBarHtml(),
    `  <div class="session-composer"></div>`,
    `</div>`,
  ].join("");
  // The banner's way back: reopens the family's main chat (the pane rebuilds from the reopened row).
  pane.querySelector<HTMLButtonElement>(".put-away-banner .reopen-btn")?.addEventListener("click", (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    void openMainChat(putAwayMain!.session_id, pane).finally(() => { btn.disabled = false; });
  });
  // A sub read in place gets its back arrow ("Pin to sidemenu" is in the chat menu,
  // chat-menu-items.ts); a chat with subs gets their count. Before the header is in the pane, so the phone's
  // header merge below sees the finished slots.
  decorateSubchatHeader(header, sess, subchatNavFor(pane));
  pane.insertBefore(header.el, pane.firstChild);
  // This header is rebuilt per session, so the phone's relocated back / ⋮ have
  // to be re-homed into the fresh one (todo 702).
  applyHeaderMerge();
  // The wipe above ran after setSessionScope, so the FAB host is detached.
  state.fabDial?.reattach();

  wireThinkingBar(pane, () => {
    void invoke<void>("cancel_turn", { sessionId: sess.session_id }).catch(err => console.error("[sessions] cancel_turn failed", err));
  });

  if (headerCharId) void hydrateCharacterAvatars(pane);
  void hydrateProjectTechIcons(pane);

  // Attach composer + held-messages controller first: it needs only `sess`,
  // already in hand, not the statusbar/transcript loads below - mounting it
  // here instead of after them is what keeps the input from sitting collapsed
  // and empty while a chat switch's IPC round-trips are still in flight.
  mountComposer(pane, sess, sessionId, readOnly);
  refreshFrozenLimitStrip(pane, sessionId, selectSession);
  // A reopened main chat asks what to do with the subs its put-away paused (no-op for any other chat).
  void syncContinuePlan(pane, sess, () => state.mountId === myMount && state.selectedId === sessionId);

  // If this chat parked a permission/question prompt while it was in the
  // background, surface it once the composer anchor is mounted. A sub's pane is
  // its main chat's window, so it is the main chat's cards (the sub's own among
  // them) that belong on screen. The "already answered?" gate reads the loaded
  // transcript, so the desktop surfaces the card after the transcript mounts;
  // the phone does not wait for it, because its transcript load is the slow
  // part and the card is the thing Joe came to answer.
  const windowId = windowIdOf(sessionId) ?? sessionId;
  const surfacePendingPrompt = (): void => {
    if (replayPendingPrompt(windowId)) return;
    // Nothing parked locally. The park does NOT survive a window rebuild (each
    // window is its own module realm) and the daemon push fires each id once,
    // so ask the daemon directly before concluding there's nothing to show -
    // otherwise the card is gone for good while the turn still waits on it.
    void rehydrateAndReplay(windowId);
  };
  if (isRemote()) surfacePendingPrompt();

  // Mount statusbar.
  const statusbar = await mountStatusbar(
    pane,
    sess,
    () => { void changeAccountForSession(sess.session_id, selectSession); },
    (model, effort, effortEditable) => header.setConfig(model, effort, effortEditable),
  );
  // The settings read above is the first slow await of a chat open. Clicking
  // another chat during it leaves `pane` owned by that chat, and mountRenderer
  // has no guard before its own first await, so carrying on would detach the
  // new chat's renderer or swap this chat's retained transcript (open question
  // card included) into the new chat's pane.
  if (state.mountId !== myMount || state.selectedId !== sessionId) return;
  // The header prints model/effort, so its text is also where they get changed;
  // the statusbar still owns the popovers and the set_session_* commit path.
  header.onConfigClick = (which, anchor) => {
    if (which === "model") statusbar?.toggleModelPopover(anchor);
    else statusbar?.toggleEffortPopover(anchor);
  };

  // Attach renderer + changes panel; bail out if a newer mount/selectSession
  // superseded us mid-await (same bail-out the inline code used to do).
  const rendererMounted = await mountRenderer(pane, sess, header, sessionId, myMount, () => {
    setActiveSession(null);
    void selectSession(sessionId, pane);
  });
  if (!rendererMounted) return;

  // Start real-time file watcher for all sessions. External sessions get new
  // messages this way; Interactive sessions also need it so that turns
  // continued in a terminal appear in the UI. Watcher emits chat-watch:<id>
  // events; the store's ensureWatchListener deduplicates against runner events.
  _watchedId = sessionId;
  if (needsRelayAttach(sess, isRemote())) {
    // Mirrored chat, desktop: there is no local JSONL file to tail (G6,
    // docs/multi-machine.md) - ask the daemon to attach its relay to the
    // peer-hosted session instead, so chat:<id> events start flowing. The
    // phone already reaches a mirrored session's live stream a different
    // way (its own WS attach), so this branch never applies there.
    void invoke<void>("ensure_session_attached", { sessionId })
      .catch((err) => console.warn("[sessions] ensure_session_attached failed:", err));
  } else {
    void invoke<void>("watch_session_transcript", { sessionId, cwd: sess.cwd ?? null })
      .then(() => sessionEvents.ensureWatchListener(sessionId))
      .catch((err) => console.warn("[sessions] watch_session_transcript failed:", err));
  }

  if (readOnly) {
    pane.querySelector<HTMLButtonElement>(".refresh-btn")?.addEventListener("click", async () => {
      sessionEvents.bust(sessionId);
      // Busting the events alone would still re-show the retained transcript.
      dropRetainedChat(sessionId);
      // Clear selectedId so selectSession doesn't bail on the equality check.
      setActiveSession(null);
      await selectSession(sessionId, pane);
    });
    const takeoverBtn = pane.querySelector<HTMLButtonElement>(".takeover-btn");
    takeoverBtn?.addEventListener("click", () => {
      void handleTakeoverClick(pane, sess, takeoverBtn, {
        getWatchedId: () => _watchedId,
        setWatchedId: (id) => { _watchedId = id; },
        updateHeaderAvatarStatus,
      });
    });
  }

  // Re-render sidebar to mark active row.
  const root = document.querySelector<HTMLElement>(".view-sessions");
  if (root) {
    const listEl = root.querySelector<HTMLElement>("#sessions-list");
    if (listEl) renderSidebar(listEl);
  }

  if (!isRemote()) surfacePendingPrompt();
}
