/**
 * Prompt-resurfacing: replaying/re-parking a permission or question prompt
 * for a session that just came into (or dropped out of) focus, or had
 * auto-accept toggled on. Split out of index.ts (ai_todo 517) - pure move,
 * no behavior change.
 */

import { cardReplyOf } from "../../../shared/chat/question-texts";
import { getTransport, isRemote } from "../../../shared/transport";
import { findPendingPromptsDisplayedOn, findPendingPromptsForSession } from "./remote-prompt-poll";
import { hasSubPromptsIn, nextParkedAskerFor } from "./askers";
import { extractQuestions } from "./question-ui";
import { fetchFreshestAuqDraft } from "./auq-draft-sync";
import {
  allowPermission,
  autoAllowIfRemembered,
  needsHumanApproval,
  isAutoAccept,
  isForSelectedSession,
  isQuietPrompt,
  markLatestQuestion,
  markQuestionSuperseded,
  parkedAskersFor,
  storePendingPrompt,
  takePendingPrompt,
  peekPendingPrompt,
  selectionGuard,
} from "./gating";
import { expandActiveCard, getActiveCardId, hasAnyCardUp } from "./question-state";
import { dropIfAlreadyAnswered } from "./answered-gate";
import type { PendingPrompt } from "./gating";
import { state } from "../state";
import type { Question, QuestionRequestedPayload } from "./types";
import { showPermissionCard, showQuestionReplay } from "./permission-card";
import { showSecretCard } from "./secret-card";
import { findQuestionIndexById } from "../../../shared/chat/chat-question-card";
import { cardQuestionTexts, isDaemonPromptId, questionTextsOf, sameQuestions } from "../../../shared/chat/question-texts";
import { handlePromptResolved, rerenderSidebar, dismissQuestionCard, queueSecretRequest, queueSiblingQuestion, secretCardHooks, takeQueuedSiblingQuestionById } from "./index";
import { showQuestionCard } from "./question-submit";

/**
 * Drain a parked permission prompt for a session that just had auto-accept
 * toggled ON: allow it immediately and clear the sidebar attention dot. A
 * parked question (never auto-answered) is left in place. No-op if nothing is
 * parked. Called from the auto-accept toggle so flipping it on retroactively
 * clears an already-waiting prompt instead of leaving the dot until switch-back.
 */
export function autoAcceptParked(sessionId: string): void {
  const pending = takePendingPrompt(sessionId);
  if (!pending) return;
  if (
    pending.kind === "permission"
    && extractQuestions(pending.payload.input) === null
    && !needsHumanApproval(pending.payload)
  ) {
    allowPermission(pending.payload, "flush respond_permission");
    rerenderSidebar();
    return;
  }
  // Can't auto-answer (question / AskUserQuestion-shaped, or a secret - only
  // Joe can supply that value): leave it parked.
  storePendingPrompt(sessionId, pending);
}

/**
 * Replay a parked permission/question prompt for a session the user just
 * selected. Mirrors the arrival path (auto-accept, remembered-rule auto-allow,
 * then the card) so a switch-back surfaces exactly what would have shown had
 * the chat been focused when the tool fired. False if nothing is parked, so the
 * caller can fall back to {@link rehydratePendingPrompts}.
 *
 * Called from selectSession AFTER the pane is mounted so the card anchors over
 * the right composer.
 */
export function replayPendingPrompt(displayId: string): boolean {
  // `displayId` is the chat now on screen. A hidden sub's card parks under the
  // sub's own id but shows in its main chat's window, so the slot to surface is
  // picked across every asker displayed here (the first by the picker's order).
  const askerId = nextParkedAskerFor(displayId);
  const pending = askerId ? takePendingPrompt(askerId) : null;
  if (!askerId || !pending) return false;
  rerenderSidebar(); // clear the attention marker now that we're surfacing it
  // A parked question is a memory of what the daemon once held: it may have
  // been answered or expired since, so it is only shown if the daemon agrees.
  if (pending.kind !== "question") surfacePending(pending);
  else if (isRemote()) void showThenCheckParkedQuestion(displayId, askerId, pending);
  else void surfaceParkedQuestion(displayId, askerId, pending);
  return true;
}

/** Bring up the window's next waiting card once nothing is on screen: after Joe
 *  answers or skips one of several askers' cards, the next slides in instead of
 *  leaving him an empty composer and a sidebar marker. Acts only when a hidden sub
 *  has something parked in this window, so a chat's own lone parked prompt keeps
 *  waiting for a switch-back exactly as it always did. */
export function surfaceNextForDisplay(displayId: string): void {
  if (!isForSelectedSession(displayId) || hasAnyCardUp() || !hasSubPromptsIn(displayId)) return;
  replayPendingPrompt(displayId);
}

/** Show a parked question only if the daemon still lists it. A fetch that
 *  fails keeps today's behaviour (show it): an unreachable daemon is not
 *  evidence the question went away. When the daemon dropped it, look for
 *  whatever IS pending for the chat instead. */
async function surfaceParkedQuestion(
  displayId: string,
  askerId: string,
  pending: Extract<PendingPrompt, { kind: "question" }>,
): Promise<void> {
  const stillSelected = selectionGuard();
  const recs = await fetchPendingPromptsForSession(askerId);
  if (!stillSelected()) {
    // Switched away mid-fetch: keep the park for the next switch-back.
    if (!peekPendingPrompt(askerId)) storePendingPrompt(askerId, pending);
    rerenderSidebar();
    return;
  }
  if (recs && !recs.some((r) => r.id === pending.payload.id)) {
    await showNextAfterDead(displayId);
    return;
  }
  surfacePending(pending);
}

/** The phone's order is the reverse of the above: the card goes up first, since a
 *  round trip on its link is what Joe would be waiting on, and is taken down if the
 *  daemon turns out to have dropped it. An answer given in between is refused by the
 *  daemon's `open: false` and never sent on (question-submit.ts). */
async function showThenCheckParkedQuestion(
  displayId: string,
  askerId: string,
  pending: Extract<PendingPrompt, { kind: "question" }>,
): Promise<void> {
  const stillSelected = selectionGuard();
  surfacePending(pending);
  const recs = await fetchPendingPromptsForSession(askerId);
  if (!recs || recs.some((r) => r.id === pending.payload.id)) return;
  handlePromptResolved(pending.payload.id, true);
  if (stillSelected() && !hasAnyCardUp()) await showNextAfterDead(displayId);
}

/** Another asker still parked in this window is the next card. Rehydrating
 *  would bail on it (a parked asker may hold a live draft, so it never
 *  re-parks over one), leaving the window with nothing until Joe re-selects
 *  the chat. Replaying picks it, and checks it against the daemon the same way. */
async function showNextAfterDead(displayId: string): Promise<void> {
  if (replayPendingPrompt(displayId)) return;
  await rehydrateAndReplay(displayId);
}

/** Shared tail of replay/reopen: render the parked prompt's card, applying the
 *  arrival path's auto-accept / remembered-rule shortcuts. Also what the asker
 *  picker calls to bring a held-back permission up. */
export function surfaceParkedPrompt(pending: PendingPrompt, reopened = false): void {
  surfacePending(pending, reopened);
}

function surfacePending(pending: PendingPrompt, reopened = false): void {
  if (pending.kind === "question") {
    void showQuestionCard(pending.payload, pending.draft, { reopened });
    return;
  }
  // Never auto-answerable (only Joe can supply the value) - no auto-accept /
  // remembered-rule shortcut applies, unlike the permission branch below.
  if (pending.kind === "secret") {
    showSecretCard(pending.payload, secretCardHooks);
    return;
  }
  const payload = pending.payload;
  if (
    payload.session_id
    && isAutoAccept(payload.session_id)
    && extractQuestions(payload.input) === null
    && !needsHumanApproval(payload)
  ) {
    allowPermission(payload, "replay respond_permission");
    return;
  }
  const stillSelected = selectionGuard();
  void (async () => {
    if (await autoAllowIfRemembered(payload)) return;
    // Switched chats during the rule check: put the park back for switch-back
    // instead of mounting this card over the chat now on screen.
    if (!stillSelected() && payload.session_id) {
      storePendingPrompt(payload.session_id, pending);
      rerenderSidebar();
      return;
    }
    showPermissionCard(payload, pending.draft);
  })();
}

/** One `list_pending_prompts` round trip, shared by the two selectors below. */
async function fetchPendingPromptsForSession(sessionId: string): Promise<ReturnType<typeof findPendingPromptsForSession> | null> {
  let prompts: unknown;
  try {
    prompts = await getTransport().call("list_pending_prompts");
  } catch (e) {
    console.warn("[perm-gate] list_pending_prompts fetch failed:", e);
    return null;
  }
  return findPendingPromptsForSession(prompts, sessionId);
}

/** `rehydratePendingPrompts`' park logic, given an already-fetched list. */
async function applyRehydration(
  sessionId: string,
  recs: ReturnType<typeof findPendingPromptsForSession> | null,
): Promise<boolean> {
  if (!recs) return false;
  recs = recs.filter((r) => r.kind !== "question" || !dropIfAlreadyAnswered(sessionId, r.id));
  // A quiet card (the restart-lost stall card) goes last whatever its age, so it never takes
  // the slot, and the card on screen first, from a real ask.
  recs = [...recs.filter((r) => !isQuietPrompt(r)), ...recs.filter((r) => isQuietPrompt(r))];
  // One park per session, so take the longest-waiting (state/prompts.rs
  // sorts by seq, oldest first) - but queue any still-open siblings instead
  // of silently dropping them (todo 897: they'd otherwise keep the daemon's
  // `awaiting` set with no local pointer left to reach them).
  const [rec, ...siblings] = recs;
  if (!rec) return false;
  for (const sib of siblings) {
    if (sib.kind === "question") queueSiblingQuestion(sessionId, sib.payload);
    else if (sib.kind === "secret") queueSecretRequest(sessionId, sib.payload);
    // A `kind: "permission"` sibling past `rec` is dropped here on purpose,
    // not fixed (todo 975, checked 2026-09-26): the sibling QUEUE (index.ts's
    // `_queuedSiblingQuestions`) and its promotion (`_queuedSiblingQuestions.promote` ->
    // `handleQuestionRequested`) are both question-shaped only - there is no
    // permission-sibling queue to push this into, and building one is a
    // cross-file change outside this fix's scope. Confirmed NOT provably
    // unreachable: `src-tauri/src/daemon/state/prompts.rs`'s `pending_prompts`
    // is a plain id-keyed map with no single-permission-per-session guard,
    // and `permission.rs`'s own test `permission_prompts_are_not_sibling_questions`
    // documents that a permission prompt is tracked with zero mutual-exclusion
    // against another one for the same session - unlike questions, which get
    // explicit sibling tracking via `awaiting`/`session_has_pending_question`.
    // Still logged instead of silently vanishing, so a live hit surfaces in
    // the console this time rather than looking like the daemon just forgot.
    else console.warn("[perm-gate] a second live permission prompt for this session was dropped on rehydrate (todo 975, no permission-sibling queue exists yet)", { sessionId, id: sib.payload.id });
  }
  if (rec.kind === "secret") {
    storePendingPrompt(sessionId, { kind: "secret", payload: rec.payload });
    rerenderSidebar();
    return true;
  }
  if (rec.kind !== "question") {
    storePendingPrompt(sessionId, { kind: "permission", payload: rec.payload });
    rerenderSidebar();
    return true;
  }
  // This window may never have seen the live event (fresh reload) - seed the
  // stale-question tracker from the daemon's own record too.
  markLatestQuestion(sessionId, rec.payload.id, rec.payload.seq);
  // No in-memory snapshot survives a reload - attach whichever of the
  // daemon/localStorage copies is newer, same reconciliation showQuestionCard
  // itself falls back to, so a re-parked card doesn't open blank. Not on the
  // phone: showQuestionCard reads them itself without holding the card back.
  const draft = isRemote() ? null : await fetchFreshestAuqDraft(sessionId, rec.payload.id);
  storePendingPrompt(sessionId, { kind: "question", payload: rec.payload, draft: draft ?? undefined });
  rerenderSidebar();
  return true;
}

/** Ask the DAEMON what it is still waiting on for `sessionId` and re-park it.
 *  The push path sends each id once, so a park lost with its webview is never
 *  re-sent - pull instead. No-op if already parked (may hold a live draft). */
export async function rehydratePendingPrompts(displayId: string): Promise<boolean> {
  if (!displayId || parkedAskersFor(displayId).length) return false;
  let prompts: unknown;
  try {
    prompts = await getTransport().call("list_pending_prompts");
  } catch (e) {
    console.warn("[perm-gate] list_pending_prompts fetch failed:", e);
    return false;
  }
  // A card surfaced (live event) while the fetch was in flight: its snapshot is
  // older than that slot, so parking from it would overwrite or duplicate it.
  if (parkedAskersFor(displayId).length) return false;
  // Everything shown in this window, each asker re-parked under its own id so
  // its slot, sibling queue and answer target stay per asker.
  const byAsker = new Map<string, ReturnType<typeof findPendingPromptsForSession>>();
  for (const rec of findPendingPromptsDisplayedOn(prompts, displayId)) {
    const askerId = rec.payload.session_id ?? displayId;
    byAsker.set(askerId, [...(byAsker.get(askerId) ?? []), rec]);
  }
  let parked = false;
  for (const [askerId, recs] of byAsker) {
    if (await applyRehydration(askerId, recs)) parked = true;
  }
  return parked;
}

/** Rehydrate from the daemon, then replay - but only if the user is still on
 *  `sessionId` once the fetch lands. Opening another chat mid-fetch leaves the
 *  prompt parked (sidebar dot) instead of replaying it over the new chat. */
export async function rehydrateAndReplay(displayId: string): Promise<void> {
  const stillSelected = selectionGuard();
  if (await rehydratePendingPrompts(displayId) && stillSelected()) replayPendingPrompt(displayId);
}

/** The clicked transcript card is loaded and the daemon's prompt is not this
 *  card under another id (its own tool_use id names another card, or an older
 *  prompt's random id asks other questions): showing it would let a Skip or an
 *  answer settle a question Joe never clicked, and leave the clicked one open.
 *  False when the card is not loaded (nothing to compare) or the ids match. */
function asksSomethingElse(cardId: string | undefined, prompt: QuestionRequestedPayload): boolean {
  if (!cardId || cardId === prompt.id) return false;
  const messages = state.renderer?.messages ?? [];
  const card = messages[findQuestionIndexById(messages, cardId, true)];
  if (!card) return false;
  if (!isDaemonPromptId(prompt.id)) return true;
  const asked = cardQuestionTexts(card);
  return asked.length > 0 && !sameQuestions(asked, questionTextsOf(prompt.questions));
}

/** Rebuild an answerable payload from the transcript alone. The daemon's prompt
 *  store is memory-only, but the tool_use `input` is in history and a
 *  fire-and-forget answer travels as an ordinary message, not the dead oneshot.
 *  Null if the card isn't loaded or carries no questions. */
function rebuildQuestionFromTranscript(sessionId: string, cardId: string): QuestionRequestedPayload | null {
  const msg = state.renderer?.getOpenQuestion(cardId);
  const raw = (msg?.input as { questions?: unknown } | undefined)?.questions;
  const questions = (Array.isArray(raw) ? raw : [raw]).filter(
    (q): q is Question => !!q && typeof (q as Question).question === "string",
  );
  if (!questions.length) return null;
  return { id: cardId, questions, session_id: sessionId, from_transcript: true, reply: cardReplyOf(msg?.input) ?? undefined };
}

/** `newestOpenQuestion`'s pick logic, given an already-fetched list. */
function pickNewestOpenQuestion(
  recs: ReturnType<typeof findPendingPromptsForSession> | null,
  sessionId: string,
): QuestionRequestedPayload | null {
  if (!recs) return null;
  const questions = recs
    .filter((r) => r.kind === "question" && !dropIfAlreadyAnswered(sessionId, r.id))
    .map((r) => r.payload as QuestionRequestedPayload);
  if (!questions.length) return null;
  return questions.reduce((a, b) => ((b.seq ?? -1) >= (a.seq ?? -1) ? b : a));
}

/** The session's newest still-open question in the DAEMON's store, or null.
 *  By `seq`: the snapshot's own order is only incidentally chronological. */
export async function newestOpenQuestion(sessionId: string): Promise<QuestionRequestedPayload | null> {
  const recs = await fetchPendingPromptsForSession(sessionId);
  return pickNewestOpenQuestion(recs, sessionId);
}

/** Put the real card back up for a transcript card the user clicked: local
 *  park, then the daemon's store, then the transcript. A park for a card other
 *  than `cardId` is left untouched for its own click. */
export async function reopenPendingPrompt(sessionId: string, cardId?: string): Promise<boolean> {
  if (!sessionId) return false;
  const stillSelected = selectionGuard();
  const wanted = (p: PendingPrompt): boolean => !cardId || p.payload.id === cardId;
  let pending = takePendingPrompt(sessionId);
  if (pending && !wanted(pending)) {
    storePendingPrompt(sessionId, pending);
    pending = null;
  }
  // One fetch shared by both selectors below (todo 849), guarded the same way
  // rehydratePendingPrompts guards its own fetch.
  let recs: ReturnType<typeof findPendingPromptsForSession> | null = null;
  if (!pending) {
    if (!peekPendingPrompt(sessionId)) {
      recs = await fetchPendingPromptsForSession(sessionId);
      await applyRehydration(sessionId, recs);
    }
    const rehydrated = takePendingPrompt(sessionId);
    if (rehydrated && !wanted(rehydrated)) storePendingPrompt(sessionId, rehydrated);
    else pending = rehydrated;
  }
  // A sibling queued behind the session's current slot (todo 897) is a real,
  // still-open prompt, not a ghost - check it before the "newest wins, mark
  // the rest superseded" fallback below, or clicking an older sibling's own
  // card would wrongly settle it as superseded.
  if (!pending && cardId) {
    const queued = takeQueuedSiblingQuestionById(sessionId, cardId);
    if (queued) {
      markLatestQuestion(sessionId, queued.id, queued.seq);
      const draft = await fetchFreshestAuqDraft(sessionId, queued.id);
      pending = { kind: "question", payload: queued, draft: draft ?? undefined };
    }
  }
  // `cardId` is Claude's tool_use_id and can never equal the daemon's prompt
  // uuid, so an MCP card always reached the rebuild below and settled a
  // request_id the daemon never held, stranding the real prompt (todo 833).
  // Newest open question wins instead - resolvePendingQuestionCard's own rule.
  if (!pending) {
    const newest = recs ? pickNewestOpenQuestion(recs, sessionId) : await newestOpenQuestion(sessionId);
    if (newest && !asksSomethingElse(cardId, newest)) {
      markLatestQuestion(sessionId, newest.id, newest.seq);
      // `cardId` was requested but isn't the daemon's real current prompt -
      // an explicit ghost, not merely "a newer one exists" (todo 860).
      if (cardId && cardId !== newest.id) markQuestionSuperseded(sessionId, cardId);
      const draft = await fetchFreshestAuqDraft(sessionId, newest.id);
      pending = { kind: "question", payload: newest, draft: draft ?? undefined };
    }
  }
  // Memory-only prompt store: after a daemon restart the transcript is all there is.
  if (!pending && cardId) {
    const payload = rebuildQuestionFromTranscript(sessionId, cardId);
    if (payload) pending = { kind: "question", payload };
  }
  if (!pending) return false;
  // The lookups above await the daemon; if the user switched chats meanwhile,
  // re-park instead of dismissing and replacing the new chat's own card.
  if (!stillSelected()) {
    const slot = peekPendingPrompt(sessionId);
    if (!slot) storePendingPrompt(sessionId, pending);
    else if (pending.kind === "question" && slot.payload.id !== pending.payload.id) queueSiblingQuestion(sessionId, pending.payload);
    // Same limit as applyRehydration's: no permission/secret sibling queue exists.
    else if (slot.payload.id !== pending.payload.id) console.warn("[perm-gate] a re-parked prompt was dropped behind an occupied slot after a mid-reopen chat switch", { sessionId, id: pending.payload.id });
    rerenderSidebar();
    return true;
  }
  // Whatever still occupies the session's slot at this point belongs to a
  // DIFFERENT question than `pending` (a match would have been taken - and
  // left empty - by one of the branches above): queue it instead of letting
  // showQuestionCard's own storePendingPrompt silently overwrite its only
  // remaining pointer (todo 897).
  const displaced = peekPendingPrompt(sessionId);
  if (displaced && displaced.kind === "secret" && displaced.payload.id !== pending.payload.id) {
    // The key request keeps its place in the line (its chip, its turn) instead of
    // being overwritten by the question taking the slot; the daemon still holds it.
    takePendingPrompt(sessionId);
    queueSecretRequest(sessionId, displaced.payload);
  } else if (displaced && displaced.kind === "question" && displaced.payload.id !== pending.payload.id) {
    takePendingPrompt(sessionId);
    // An already-answered slot (todo 971's `answered` flag, set synchronously
    // at onSubmit/onCancel before the daemon's `prompt-resolved` poll clears
    // it) must not be requeued as if still open - `queueSiblingQuestion` only
    // takes a bare payload, so re-queuing it here would drop the flag on the
    // way in, and a later promotion (index.ts's `_queuedSiblingQuestions.promote`) would
    // re-render it as a fresh, unanswered card (todo 975). Nothing left to
    // track: the answer already went out via respond_question.
    if (!displaced.answered) queueSiblingQuestion(sessionId, displaced.payload);
  }
  // `pending` resolved to the exact prompt already live on screen (the usual
  // case for an MCP-tool_use_id click: `cardId` never equals the daemon's own
  // prompt uuid, so it always falls through to "newest open question" above,
  // which IS this card when only one question is open) - dismissing and
  // remounting it would just flicker it shut then open again for nothing.
  if (pending.kind === "question" && getActiveCardId() === pending.payload.id) {
    storePendingPrompt(sessionId, pending);
    // Same card, but the click is a request to see it: bring it back from its
    // collapsed bar. Leaving the DOM node alone keeps the no-flicker guarantee.
    expandActiveCard({ id: pending.payload.id });
    return true;
  }
  // Only safe to drop what's on screen now we hold a replacement.
  dismissQuestionCard();
  rerenderSidebar();
  surfacePending(pending, true);
  return true;
}

/** Reopen an ANSWERED (or skipped/timed-out) transcript question card as a
 *  read-only replay (todo 755) - a resolved prompt has left every
 *  pending-prompt store, so the loaded transcript is the only source left.
 *  False if the card isn't loaded, so the caller can toast instead. */
export function reopenAnsweredPrompt(cardId?: string): boolean {
  if (!cardId) return false;
  const messages = state.renderer?.messages ?? [];
  const i = findQuestionIndexById(messages, cardId);
  if (i === -1) return false;
  showQuestionReplay(messages[i]!);
  return true;
}
