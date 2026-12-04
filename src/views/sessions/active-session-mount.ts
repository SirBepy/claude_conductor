// Mount helpers extracted from active-session.ts's `selectSession` (ai_todo 182):
// statusbar + renderer mounting. The composer half moved to
// active-session-composer.ts (ai_todo 485) once this file crossed the
// frontend view size budget.

import { invoke } from "../../shared/ipc";
import { createStallClock } from "../../shared/connection-state";
import { ChatRenderer } from "../../shared/chat/chat-renderer";
import { sessionEvents } from "../../shared/chat/event-store";
import { mountChatLoadingOverlay, type ChatLoadingOverlay } from "../../shared/chat/chat-loading";
import { setChatImageDataProvider } from "../../shared/chat/chat-renderer-bridge";
import type { Instance } from "../../types/ipc.generated";
import { state } from "./state";
import { isMirrored } from "./sessions-helpers";
import { SessionStatusbar, loadStatuslineRows, loadStatuslineHideZero } from "./session-statusbar";
import { profileDefaultRows, activeProfile } from "./session-statusbar-helpers";
import { resolveGroupGit } from "./group-git-resolve";
import { loadCachedStatusline, saveCachedStatusline } from "./statusline-cache";
import { isRemote } from "../../shared/transport";
import { holdPrefetch } from "../../shared/chat/history-prefetch";

/** First phone open with no stored layout: how long to wait on settings before drawing the default. */
const SETTINGS_WAIT_MS = 1200;
import { readLastChoice } from "../../shared/effort-presets";
import { renderSidebar } from "./sidebar";
import { setCodeModeChatProvider, enterCodeMode } from "./code-mode/entry";
import { closeCodeMode, currentCodeModeKey } from "./code-mode/code-mode";
import { sessionCodeModeChat } from "./code-mode/session-chat";
import type { SessionHeader } from "./session-header";
import { noteThinkingEvent, setThinkingActivity, setThinkingProgress, setThinkingTodoActivity, syncThinkingBar } from "./session-thinking-bar";
import { scrollToBottom } from "../../shared/chat/chat-dom-renderer";
import { flushRenderNow } from "../../shared/chat/flush-scheduler";
import { isRawViewEnabled } from "../../shared/chat/message-filter-pref";
import { perfPhase } from "../../shared/perf";
import { attachChatDashboard } from "./chat-dashboard/chat-dashboard";
import {
  takeRetainedChat,
  retainChat,
  isRetainedRenderer,
  type RetainedChat,
} from "./chat-pane-cache";

/** Mount the statusbar for the session pane. Returns null if the host slot
 * isn't in the DOM, or if a newer mount/selectSession superseded this one
 * mid-await (same bail-out shape as mountRenderer). Sets `state.statusbar`
 * itself so renderer wiring (which runs right after) can read it off state,
 * same as before extraction. */
export async function mountStatusbar(
  pane: HTMLElement,
  sess: Instance,
  onAccountClick: () => void,
  onConfig?: (model: string | null, effort: string, effortEditable: boolean) => void,
): Promise<SessionStatusbar | null> {
  const myMount = state.mountId;
  const sessionId = sess.session_id;
  const sbHost = pane.querySelector<HTMLElement>(".session-statusbar-host");
  if (!sbHost) return null;
  // Both read the same in-memory settings blob; awaiting them in series put two
  // avoidable IPC round-trips in front of every chat open.
  // Runs before mountRenderer arms the ring and the 8s banner, so a stall here
  // is a blank pane with no feedback - this line is the only trace of it.
  const doneSettings = perfPhase("chat-open statusbar-settings", () => `session=${sessionId}`);
  // finally, not a trailing call: a rejected read would otherwise leave the
  // phase open, and the longtask observer would keep naming it long after.
  let rows: Awaited<ReturnType<typeof loadStatuslineRows>>;
  let hideZero: Awaited<ReturnType<typeof loadStatuslineHideZero>>;
  try {
    const read = Promise.all([loadStatuslineRows(), loadStatuslineHideZero()]);
    if (isRemote()) {
      // The settings blob crosses the tunnel before the transcript request even
      // starts, so the phone draws the last-known layout (or the default after a
      // short wait on a first open) and refreshes the stored copy behind it.
      void read.then(([r, h]) => saveCachedStatusline({ rows: r, hideZero: h })).catch(() => {});
      const known = loadCachedStatusline();
      if (known) {
        rows = known.rows;
        hideZero = known.hideZero;
      } else {
        const fallback = new Promise<null>((res) => setTimeout(() => res(null), SETTINGS_WAIT_MS));
        const got = await Promise.race([read, fallback]);
        [rows, hideZero] = got ?? [profileDefaultRows(activeProfile()), true];
      }
    } else {
      [rows, hideZero] = await read;
    }
  } finally {
    doneSettings();
  }
  let effortDisplay = sess.effort ?? "";
  // Not on the phone: a second settings read for a label, in front of the transcript.
  if (!effortDisplay && sess.kind === "external" && sess.cwd && !isRemote()) {
    try {
      const settings = await invoke<Record<string, unknown>>("get_settings");
      const last = readLastChoice(settings, String(sess.cwd));
      effortDisplay = last?.effort ?? "high";
    } catch { /* leave blank */ }
  }
  // Bail if a newer mount or selectSession superseded us during the awaits:
  // assigning here would leave wireRenderer's `state.statusbar === sb` checks
  // pointing at an orphan and silently drop the visible session's updates.
  if (state.mountId !== myMount || state.selectedId !== sessionId) return null;
  const sb = new SessionStatusbar(sbHost, sess.started_at, rows, {
    cwd: sess.cwd ? String(sess.cwd) : null,
    effort: effortDisplay,
    sessionId: sess.session_id,
    readOnly: sess.kind === "external",
    sessionModel: sess.model || null,
    hideZero,
    accountId: sess.account_id ?? null,
    onAccountClick,
    onConfig,
    mirrored: isMirrored(sess),
    machineId: sess.machine?.id ?? null,
    layoutEditable: true,
  });
  state.statusbar = sb;
  // A group's main chat swaps its git chip for the group's combined one; read after the bar is up.
  void resolveGroupGit(sess, state.sessions).then((spec) => {
    if (spec && state.statusbar === sb) sb.setGroupGit(spec);
  });
  // Git info is owned by the statusbar itself: it resolves the session's live
  // cwd (which may follow the AI into a worktree) via `session_live_cwd`, then
  // fetches against that. Fetching here too would race and clobber it with the
  // spawn-cwd branch.
  return sb;
}

/** Point the visible chrome (statusbar, Code mode, thinking bar, CTAs) at
 *  `renderer`. Shared by the cold mount, the retained-pane remount and draft
 *  promotion. Retained renderers stay subscribed off-screen, so every shared-chrome
 *  callback checks it is still the visible one - else a background turn drives it. */
export function wireRenderer(
  pane: HTMLElement,
  sess: Instance,
  header: SessionHeader,
  renderer: ChatRenderer,
): void {
  state.renderer = renderer;
  const sb = state.statusbar;
  if (sb) {
    renderer.onMetaUpdate = (meta) => {
      if (state.statusbar === sb) sb.updateMeta(meta);
    };
    renderer.onToolTally = (t) => {
      if (state.statusbar === sb) sb.updateToolTally(t);
    };
    // Tool-chip popovers reuse the in-chat custom views (Read/File Changes/
    // Skills/Questions), built from this renderer's messages.
    sb.setToolViewProvider((tool) => renderer.customToolView(tool));
    // Reopened chat: surface its already-accrued meta + tool counts immediately.
    // Only push meta a renderer actually has - updateMeta writes through to
    // metaCache, so a fresh renderer's zeros would clobber the cached chips.
    sb.updateToolTally(renderer.toolTally);
    const known = renderer.getMeta();
    if (known.hasUsage || known.model) sb.updateMeta(known);
  }
  // Code mode reads this chat's edits, title and busy state through here;
  // one left open for another chat would show the wrong repo.
  const cwd = sess.cwd ? String(sess.cwd) : null;
  setCodeModeChatProvider(cwd
    ? () => sessionCodeModeChat({ pane, sessionId: renderer.sessionId ?? sess.session_id, cwd, headerEl: header.el, renderer })
    : null);
  const key = renderer.sessionId ?? sess.session_id;
  if (currentCodeModeKey() !== null && currentCodeModeKey() !== key) closeCodeMode();
  // Let a sent-attachment thumb's click listener (attachment-hydrator.ts,
  // no `this`-bound renderer access of its own) build a fresh gallery
  // collection from this session's messages.
  setChatImageDataProvider(() => ({
    messages: renderer.messages,
    messageEls: renderer.messageEls,
    sessionId: renderer.sessionId,
    cwd: renderer.paginator.cwdHint,
  }));
  renderer.onLiveEvent = () => {
    if (state.renderer === renderer) noteThinkingEvent();
  };
  renderer.onActivityUpdate = (activity, idle) => {
    if (state.renderer === renderer) setThinkingActivity(activity, idle);
  };
  renderer.onProgressUpdate = (n, m) => {
    if (state.renderer === renderer) setThinkingProgress(n, m);
  };
  renderer.onTodoActivityUpdate = (activeForm) => {
    if (state.renderer === renderer) setThinkingTodoActivity(activeForm);
  };
  renderer.onNextAiPromptDone = () => {
    if (state.renderer !== renderer) return;
    renderer.injectCta("pickup");
  };
  // NOTE: the sidebar/header question flag is NOT derived here anymore. The
  // renderer's marker detection only ever ran for the OPEN chat, so it went
  // stale the moment a session was backgrounded (a later turn's "done" never
  // cleared an old "question", and vice versa), and it fired on intermediate
  // markers mid-turn. The registry's `awaiting` (set by the daemon from the
  // result line, gen-guarded) is the single source of truth now - see
  // deriveQuestionSet in sessions-helpers.ts.
  // view-more-menu and sidebar-ctx-menu offer "View changes" for the active
  // session: Code mode on this chat's own edits.
  state.activeChatActions = { viewChanges: () => void enterCodeMode({ kind: "scope", scope: "chat" }) };
  // Resolved lazily through state.composer (not bound to a closure captured
  // here) so this is safe to wire before mountComposer has run for this
  // session - by the time a CTA is actually clicked, state.composer is current.
  renderer.onSendText = (text) => { void state.composer?.sendText(text); };
  // Repoint the pane-global thinking bar at THIS chat. Without it a switch
  // inherited the previous chat's progress/todo label, since those only ever
  // cleared on an activity-to-null push that a busy chat never sends.
  syncThinkingBar(renderer);
  // Dashboard view (Settings > Chat defaults): drawn beside the transcript,
  // which keeps rendering underneath. A no-op in Messages view; the phone draws
  // its pages on a main chat only.
  attachChatDashboard(pane, renderer, { sessionId: sess.session_id, transcriptOnly: sess.kind === "external" || sess.kind === "automated" });
}

/** Re-show a cached chat: swap the pane's empty `.session-messages` for the
 *  retained element, re-point the chrome at the surviving renderer, drain what
 *  streamed in while off-screen. No replay, re-highlight, or loading overlay. */
function remountRetained(
  pane: HTMLElement,
  sess: Instance,
  header: SessionHeader,
  sessionId: string,
  hit: RetainedChat,
  slot: HTMLElement,
): void {
  const renderer = hit.renderer;
  slot.replaceWith(hit.messagesEl);
  // Self-heal: a cache hit only proves the pane/DOM survived, not that the
  // store subscription did (e.g. a rekey that ran before this fix, or any
  // future path that severs it). No-op when already correctly subscribed.
  renderer.ensureSubscribed(sessionId);
  wireRenderer(pane, sess, header, renderer);
  renderer.resumeLiveRender();
  // Force any trailing coalesced flush from the drained events above so the
  // scroll below measures the FULL restored transcript, not a partial one
  // still waiting on scheduleFlush's 80ms window.
  flushRenderNow(renderer);
  syncThinkingBar(renderer);
  // Reselecting a chat always lands on the newest message, same as a cold
  // load - it doesn't restore wherever the user had scrolled to before
  // leaving (ai_todo scroll regression: clicking a chat used to always land
  // at the bottom before the retained-pane cache started preserving position).
  scrollToBottom(renderer);
  void sessionEvents.reconcileLatest(sessionId, sess.cwd ? String(sess.cwd) : undefined);
}

/** Attach the ChatRenderer, wire status/CTA callbacks,
 * load history, and reconcile against the live transcript. Owns the stall
 * guard (ai_todo 226: ring the loading overlay after 150ms, show a
 * "didn't respond" retry state after 8s if nothing settled - a wedged
 * backend used to leave the header floating over a blank pane forever with
 * no feedback). Returns `false` if a newer mount/selectSession superseded
 * this one mid-await (caller should stop and not proceed to mount the
 * composer), `true` otherwise. `onStalledRetry` is called if the user clicks
 * the stall banner's Retry button. */
export async function mountRenderer(
  pane: HTMLElement,
  sess: Instance,
  header: SessionHeader,
  sessionId: string,
  myMount: number,
  onStalledRetry: () => void,
): Promise<boolean> {
  // Never detach a renderer the pane cache still owns - it is the whole point
  // of the cache. Anything else (pending-pane renderer, evicted chat) is dead
  // the moment the pane's DOM is replaced.
  if (state.renderer && !isRetainedRenderer(state.renderer)) state.renderer.detach();
  const messagesEl = pane.querySelector<HTMLElement>(".session-messages");
  if (!messagesEl) return true;

  const hit = takeRetainedChat(sessionId);
  if (hit) {
    remountRetained(pane, sess, header, sessionId, hit, messagesEl);
    return true;
  }

  let loadSettled = false;
  // The whole cold open as the user waits on it; its sub-phases (history page,
  // skip marks, channel backlog, bulk-load) log their own lines.
  const doneOpen = perfPhase("chat-open total", () => `session=${sessionId}`);
  // The open gets the tunnel to itself: the phone's background page prefetch stops until it settles.
  holdPrefetch(true);
  // Held so teardown can stop the dial's paint loop, not just drop its DOM.
  let ringOverlay: ChatLoadingOverlay | null = null;
  const dropRing = (): void => {
    ringOverlay?.remove();
    ringOverlay = null;
  };
  const ringTimer = window.setTimeout(() => {
    if (!loadSettled) ringOverlay = mountChatLoadingOverlay(messagesEl);
  }, 150);
  let stallBanner: HTMLElement | null = null;
  let supersedeWatch: number | undefined;
  const showStallBanner = (): void => {
    if (loadSettled || state.mountId !== myMount || state.selectedId !== sessionId) return;
    // The chain this times includes the history read, two daemon-pipe calls
    // (skip marks, channel backlog) and the chunked bulk render, so a stall can
    // be any of them - the `[perf] chat-open ...` lines in the log name which.
    console.error(`[sessions] chat load stalled >8s, session=${sessionId}`);
    dropRing();
    messagesEl.querySelector(".chat-loading-overlay")?.remove();
    // A sibling, never written into messagesEl: the load is usually still
    // running, and the bulk render both holds messagesEl at opacity 0 (so a
    // banner inside it would never show) and keeps appending to it (so wiping
    // it left the banner stuck above the transcript once the load finished).
    stallBanner = document.createElement("div");
    stallBanner.className = "session-empty session-empty--stalled chat-load-stalled";
    stallBanner.innerHTML =
      `<i class="ph ph-warning"></i>` +
      `<div>This chat isn't loading - the backend didn't respond.</div>` +
      `<button type="button" class="chat-load-retry">Retry</button>`;
    stallBanner.querySelector<HTMLButtonElement>(".chat-load-retry")?.addEventListener("click", onStalledRetry);
    messagesEl.before(stallBanner);
    // A load that hangs forever never reaches settleLoad, and nothing else
    // announces that a newer selectSession took over, so watch for it here.
    supersedeWatch = window.setInterval(() => {
      if (state.mountId === myMount && state.selectedId === sessionId) return;
      window.clearInterval(supersedeWatch);
      supersedeWatch = undefined;
      stallBanner?.remove();
      stallBanner = null;
    }, 500);
  };
  // Counts only while the link is ok: on a down or slow link the strip is the
  // message, and one read legitimately takes up to 30s there.
  const stallDue = createStallClock();
  const stallTimer = window.setInterval(() => {
    if (!stallDue()) return;
    window.clearInterval(stallTimer);
    showStallBanner();
  }, 500);
  const settleLoad = () => {
    holdPrefetch(false);
    doneOpen();
    loadSettled = true;
    window.clearTimeout(ringTimer);
    window.clearInterval(stallTimer);
    window.clearInterval(supersedeWatch);
    supersedeWatch = undefined;
    dropRing();
    messagesEl.querySelector(".chat-loading-overlay")?.remove();
    stallBanner?.remove();
    stallBanner = null;
  };

  const renderer = new ChatRenderer(messagesEl);
  // Initial raw-activity view state (device-local pref, see message-filter-pref.ts).
  // Retained across pane-cache remounts since messagesEl itself is reused.
  messagesEl.classList.toggle("show-raw-chat", isRawViewEnabled(sessionId));
  // Activity feed routes to the thinking bar.
  wireRenderer(pane, sess, header, renderer);
  try {
    await renderer.attach(sessionId);
  } catch (err) {
    // Nothing later settles this load, so the stall timer and supersede watch
    // would otherwise outlive it.
    settleLoad();
    throw err;
  }
  // Bail if a newer mount or selectSession superseded us during await.
  if (state.mountId !== myMount || state.selectedId !== sessionId) {
    settleLoad();
    renderer.detach();
    return false;
  }
  // Pull from the shared event store. Cache hit = instant render with no
  // IPC. Cache miss triggers load_history_page under the hood (last 20
  // messages). Either way the store keeps the live `chat:<id>` listener
  // attached so events accrue even when this session isn't selected.
  // Drop the 150ms ring first if it is still up: mountChatLoadingOverlay only
  // removes the previous overlay's DOM node, so without this its paint loop
  // keeps running against a detached dial until the load settles on its own.
  dropRing();
  const overlay = sessionEvents.isLoaded(sessionId) ? null : mountChatLoadingOverlay(messagesEl);
  try {
    // Only resume ticking if a turn is genuinely in flight right now - an
    // idle/awaiting-reply session has no closing user_message either, but
    // it isn't "still working".
    await renderer.loadFromStore(sess.cwd ? String(sess.cwd) : undefined, { resumeLiveTicking: sess.busy });
    if (state.mountId !== myMount || state.selectedId !== sessionId) {
      settleLoad();
      renderer.detach();
      return false;
    }
    // Cold mount wires the bar before loadFromStore populates lastProgress/
    // lastTodoActivity, so a busy chat's replayed tail needs a second sync.
    syncThinkingBar(renderer);
  } catch {
    /* tolerate absence */
  } finally {
    // Also clears the stall watchdog + 150ms ring timer.
    settleLoad();
    overlay?.remove();
  }
  // Self-heal against the lossy daemon->app notifier: a turn that completed
  // while this session was backgrounded may be missing from the cache even
  // though the sidebar marked it "done". Re-read the transcript tail and paint
  // anything the live channel dropped. Fire-and-forget so reopen stays instant;
  // recovered events arrive via the live subscriber path.
  void sessionEvents.reconcileLatest(sessionId, sess.cwd ? String(sess.cwd) : undefined);
  // Built and painted: hand this transcript to the pane cache so the next
  // switch back is an element swap instead of another full rebuild.
  retainChat(sessionId, renderer, messagesEl);
  // Sync sidebar once after replay (no per-event re-renders fired during it).
  const rootEl = document.querySelector<HTMLElement>(".view-sessions");
  const listAfterLoad = rootEl?.querySelector<HTMLElement>("#sessions-list");
  if (listAfterLoad) renderSidebar(listAfterLoad);
  return true;
}
