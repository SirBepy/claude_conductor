// The chat dashboard's data model (docs/chat-dashboard-design.md). Pure: it
// reads the rows the ChatRenderer already derived from the chat's events
// (send_message cards, question cards, report_turn_status calls, Joe's own
// messages) plus every write_plan call of the chat, and says what each zone shows.
// Nothing here touches the DOM, so the transcript renderer never learns the
// dashboard exists and every rule below is testable on plain arrays.
//
// Adding a card: add its derive function and one entry to ZONES below, then
// its renderer in src/views/sessions/chat-dashboard/dashboard-zones.ts (the
// view's registry is typed against ZoneId, so a zone with no renderer fails
// typecheck). A derive returns null when the zone has nothing to show, and the
// view then draws nothing for it.

import type { RenderedMessage } from "../chat-classifiers";
import { bodyOf, headlineOf, type MessageKind } from "../chat-message-kinds";
import { isOwnMessage, isReport, messageKindOf, stepFinished, TURN_STATUS_TOOL, type DashboardPlan, type PlanStep } from "./plan-record";
import { AUQ_SKIPPED_TEXT, extractAuqAnswerText, stripAuqAnswerBlock, stripAuqExtraBlock } from "../chat-event-to-message";
import type { PreviewMeta } from "../../../types/ipc.generated";
import { buildAnswerItems, isLivePending, plainUserText, toMs, type AnswerItem, type AnswerSide } from "./answers-model";
import { buildFeed, type FeedCandidate, type FeedMarks, type FeedState, type FeedWriter } from "./feed-model";
import { buildSubsState, type SubCardItem, type SubsState } from "./subs-model";
import { buildDoneFeatures, buildFeatures, type FeatureRow, type FeatureSource, type FeaturesState } from "./features-model";
import type { ChatKind } from "../chat-kinds";
import { derivePicks, type PicksSide, type PicksState } from "./picks-model";
import { deriveTestProgress, type TestProgressSide, type TestProgressState } from "./test-progress-model";
import { deriveRun, type RunSide, type RunState } from "./run-model";
import { changedFiles, extractFiles, extractLinks, type ChangedFile, type FileItem, type LinkItem } from "./links-model";
import { buildDraftsState, type DraftStoreSide, type DraftsState } from "./drafts-model";
import { cardQuestionTexts, findOpenCardForPrompt } from "../question-texts";
import { SUBCARD_TOOL, subCardRow, type SubCardEntry } from "../subchat-cards";
import { isGoodNews } from "./blocker-notice";

export { TURN_STATUS_TOOL } from "./plan-record";

export {
  isOwnMessage, isReport, messageKindOf, recordPlan, stepFinished, turnCounts, TURN_ACTIONS_MAX,
  type DashboardPlan, type PlanStep, type PlanStepStatus, type TurnAction,
} from "./plan-record";

export interface DashboardInput {
  messages: readonly RenderedMessage[];
  /** Every plan of the chat, oldest first. */
  plans: readonly DashboardPlan[];
  /** A turn is running (the status line's own busy state): the Plan card's empty state then
   *  says no plan yet instead of nothing planned. */
  busy?: boolean;
  /** What the daemon remembers for the Answers card, once loaded. */
  answers?: AnswerSide;
  /** The choices Claude made on an unattended run, once read (picks-card.ts). */
  picks?: PicksSide;
  /** What running tests reported to the daemon, as the Test progress card last heard (test-progress-card.ts). */
  testProgress?: TestProgressSide;
  /** The run plan the daemon holds for this chat, once read (run-card.ts, drawn inside the Plan card). */
  run?: RunSide;
  /** This chat's subs, read from the instance list (subs-source.ts); absent
   *  while that list does not hold this chat yet. */
  subs?: SubCardItem[];
  /** Clock for the Subchats card's one-hour fold; tests pass their own. */
  now?: number;
  /** The family's previews (list_previews scoped to the main chat: it and its
   *  subs), newest first, once loaded. The Previews tab splits them by
   *  `session_id` against `sessionId`. */
  previews?: readonly PreviewMeta[];
  /** Every image of the chat as the Messages gallery lists them (attachment-images.ts),
   *  once the renderer has rows. The Images tab of the Attachments card draws these. */
  images?: readonly DashImage[];
  /** The chat this dashboard belongs to (a sub's own id when read in place). */
  sessionId?: string | null;
  /** The drafts store, once read (drafts-model.ts). */
  draftStore?: DraftStoreSide;
  /** Joe's per-section overrides (Settings > Chat defaults), by zone id. */
  sections?: Readonly<Record<string, boolean>>;
  /** The question card open by the message box for this chat, if any: the Plan card's
   *  question lines leave it out, so a question shows only where it is answered. */
  openCard?: OpenCardRef | null;
  /** Waiting items Joe removed by hand, by waitingKey (waiting-dismissed.ts). */
  dismissed?: ReadonlySet<string>;
  /** What Joe dismissed or restored in the Feed, daemon-side per chat (feed-card.ts). */
  feed?: FeedMarks;
  /** Every sub card of this main chat the renderer fetched (ChatRenderer.subCardPool),
   *  including ones older than the loaded transcript pages: the dashboard hides the
   *  transcript, so its older pages never load and their cards would never show. */
  subCards?: readonly SubCardEntry[];
  /** This chat is a project's main chat (the Subchats mode is on, or it still has subs): its Plan card lists
   *  the subs as features (features-model.ts), so the Subchats card is not drawn, and the
   *  Attachments card follows MAIN_CHAT_ATTACHMENTS. A sub's own dashboard leaves this off. */
  mainChat?: boolean;
  /** The kind the daemon stored on each sub's brief, by sub id, once read (`get_sub_brief`); a sub
   *  not listed is drawn as the kind its name suggests. */
  subKinds?: ReadonlyMap<string, ChatKind>;
  /** The feature the main chat named on each sub's brief, by sub id, once read (`get_sub_brief`); the
   *  Plan card draws every sub with the same one as one line. */
  subFeatures?: ReadonlyMap<string, string>;
  /** This chat is a project's main chat, whether or not a sub is still going: its Done card draws the
   *  finished features as lines of the Plan card's own row (done-lines-card.ts) instead of the task list. */
  doneLines?: boolean;
}

/** Whether a main chat draws the Attachments card. Off since 2026-11-23 (Joe): the merged Plan card
 *  carries each feature's latest preview or image, and each sub keeps its own Attachments card. The
 *  card's quick-view buttons (Bigger plan, Decided, Project memory) leave the main chat with it. */
export const MAIN_CHAT_ATTACHMENTS = false;

/** The prompt id and question strings of the answer card on screen. */
export interface OpenCardRef {
  id: string;
  questions: readonly string[];
}

/** Zones Joe can switch off or on in Settings. The value is the default when he
 *  has not chosen: Changes is off for him ("i know i wont be caring about
 *  them", 2026-11-10), the others are on. Any other zone always draws. */
export const SECTION_DEFAULTS: Readonly<Record<string, boolean>> = { links: true, preview: true, images: true, drafts: true, picks: true, tests: true, changes: false };

export function sectionOn(sections: Readonly<Record<string, boolean>> | undefined, id: string): boolean {
  return sections?.[id] ?? SECTION_DEFAULTS[id] ?? true;
}

/** Context every derive gets, computed once per derive pass. */
export interface DeriveCtx {
  input: DashboardInput;
  /** Index of Joe's latest own message, -1 when he has sent none. */
  lastJoe: number;
}

// ---- Row classifiers (the own-message ones live in plan-record.ts) ----------

/** Something Joe typed himself: not a peer's relayed message, and not only the
 *  machine-written answer to a question card. */
export function isJoeMessage(m: RenderedMessage): boolean {
  if (m.kind !== "user" || m.authorSessionId) return false;
  const rest = stripAuqExtraBlock(stripAuqAnswerBlock(m.content ?? []));
  return rest.some((b) => b.type === "image" || (b.type === "text" && b.text.trim() !== ""));
}

/** An ask_user_question card still waiting for Joe. */
export function isOpenQuestion(m: RenderedMessage): boolean {
  return m.kind === "question" && m.text === undefined && !m.failed;
}

/** The status a report_turn_status row set; a refused one set none. */
function turnStatusOf(m: RenderedMessage): string | null {
  if (m.kind !== "tool_use" || m.tool !== TURN_STATUS_TOOL || m.failed) return null;
  const s = (m.input as { status?: unknown } | null)?.status;
  return typeof s === "string" ? s : null;
}

function lastIndexWhere(msgs: readonly RenderedMessage[], pred: (m: RenderedMessage, i: number) => boolean, from = msgs.length - 1): number {
  for (let i = from; i >= 0; i--) if (pred(msgs[i]!, i)) return i;
  return -1;
}

// ---- Joe's message strip -------------------------------------------------------

export interface StripState {
  /** Joe's own messages, oldest first. */
  messages: RenderedMessage[];
}

export function deriveStrip(input: DashboardInput): StripState | null {
  const messages = input.messages.filter(isJoeMessage);
  return messages.length > 0 ? { messages } : null;
}

// ---- Zones -----------------------------------------------------------------------

export interface AnswersState {
  /** Every answer to one of Joe's questions, oldest first (answers-model.ts). */
  items: AnswerItem[];
}

/** Only replies to Joe's questions count (answers-model.ts isAnswerRow): a
 *  request's plan or report never lands here. The card itself
 *  (chat-dashboard/answers-card.ts) decides which one shows. It draws even with
 *  no answer yet, so + (new question) is there from the start: Answers and Plan
 *  are always on the dashboard (Joe, 2026-11-10). */
export function deriveAnswers({ input }: DeriveCtx): AnswersState {
  return { items: buildAnswerItems([...poolAnswerRows(input), ...input.messages], input.answers, input.subs, input.now) };
}

/** A sub's answer to Joe's question that no loaded row holds: the dashboard hides
 *  the transcript, so its older pages never load and the card lives only in the
 *  renderer's pool. Such a card is older than every loaded row, so it goes first. */
function poolAnswerRows(input: DashboardInput): RenderedMessage[] {
  const pool = input.subCards;
  if (!pool?.length) return [];
  const rowIds = new Set(input.messages.flatMap((m) => (m.kind === "message" && m.subCard ? [m.subCard.id] : [])));
  return pool
    .filter((e) => (e.kind === "answer" || e.kind === "rating" || (e.kind === "finish" && !!e.question?.trim())) && !e.retracted && !rowIds.has(e.id))
    .sort((a, b) => a.ts - b.ts)
    .flatMap((e) => poolRow(e) ?? []);
}

/** A question card never draws here: it is the floating card by the message box, and one Joe missed
 *  is a line of the Plan card (`PlanState.questions`). */
export type WaitingItem =
  | { type: "blocker"; message: RenderedMessage }
  | { type: "do_this"; message: RenderedMessage };

export interface WaitingState {
  items: WaitingItem[];
  /** Any blocker: the zone draws red instead of amber. */
  blocked: boolean;
}

/** A blocker that waits on something other than Joe, with what it waits on. */
export interface ElsewhereItem {
  message: RenderedMessage;
  /** The names to print, from structured data only (see blockerTargets). */
  waitingOn: string[];
}

export interface ElsewhereState {
  items: ElsewhereItem[];
  /** "Waiting on Gate 2", every distinct target of the items joined. */
  label: string;
}

/** What a blocker waits on when that is not Joe, or [] when it waits on him
 *  (the default: an unmarked blocker is for him to read). Only structured data
 *  counts, never the prose: a send_message blocker's `waiting_on` rows, a sub's
 *  blocker card `waiting_on` rows, or a sub that is queued behind something (its
 *  row's `waiting_for`, which the Subchats card prints as its progress). */
function blockerTargets(m: RenderedMessage, subs: readonly SubCardItem[] | undefined): string[] {
  const rows = m.subCard ? m.subCard.waiting_on : m.card?.waitingOn;
  if (rows?.length) return [...rows];
  const queued = m.subCard?.sub_id ? subs?.find((s) => s.id === m.subCard!.sub_id && s.kind === "queued") : undefined;
  // The daemon words a queued sub's wait as "waiting for <sub>" or "waiting for the writer
  // before it"; the label already says "Waiting on", so keep only what it waits on.
  const what = queued?.progress.trim().replace(/^waiting (?:for|on) /i, "");
  return what ? [what] : [];
}


/** The own message kinds that state where the chat stands now, so a blocker
 *  sent before one of them is history: the chat got past it or gave up on it
 *  (Joe, 2026-11-13, three stale blockers of one iOS build chat: "i hate how
 *  easy it is for outdated info to just stick"). A relayed message from another
 *  chat or a question card's answer is not Joe writing, so without this a chat
 *  driven that way kept every blocker. A newer blocker supersedes too, but only
 *  one that waits on the same thing (sameWait). */
const SUPERSEDES_BLOCKER: ReadonlySet<MessageKind | "legacy"> = new Set(["report", "answer", "plan"]);

/** Two blockers wait on the same thing: both on Joe, or on the same targets. A
 *  blocker on Joe and one on a gate can both stand at once. */
function sameWait(a: readonly string[], b: readonly string[]): boolean {
  return [...a].sort().join("\n") === [...b].sort().join("\n");
}

/** The key Joe's removal of a Waiting item is stored under, null when the row
 *  has no stable id (it cannot be removed then, only superseded). */
export function waitingKey(m: RenderedMessage): string | null {
  return m.id ?? m.subCard?.id ?? null;
}

/** Row index of the latest answer Joe gave to a question card (-1 when none). The answer is
 *  machine-written, so `isJoeMessage` skips it, yet it is Joe replying to the chat: whatever
 *  the chat said before it (a blocker, a to-do) was seen and acted on. The renderer folds an
 *  answer into its card and moves the card to the end (resolvePendingQuestionCard), so an
 *  answered card is the usual row; an answer that matched no card stays a user row. A
 *  dismissed card is not an answer, and a relayed message from another chat is not Joe. */
function lastJoeAnswer(msgs: readonly RenderedMessage[]): number {
  return lastIndexWhere(msgs, (m) =>
    (m.kind === "question" && m.text !== undefined && m.text !== AUQ_SKIPPED_TEXT && !m.failed)
    || (m.kind === "user" && !m.authorSessionId && extractAuqAnswerText(m.content ?? []) !== null));
}

/** The latest row at which Joe spoke to this chat, by typing or by answering a card: what
 *  Waiting on you measures "until Joe writes again" from. */
function lastJoeTouch(msgs: readonly RenderedMessage[], lastJoe: number): number {
  return Math.max(lastJoe, lastJoeAnswer(msgs));
}

/** An own blocker at `i` still stands: Joe has not written or answered a card since, the
 *  chat has sent no newer report, answer or plan, no newer blocker waiting on the same
 *  thing and no write_plan call in a later turn (it went on working, so the block is behind
 *  it), and Joe has not removed it. */
function ownBlockerLive(input: DashboardInput, i: number, lastJoe: number): boolean {
  const msgs = input.messages;
  if (i <= lastJoe || isDismissed(input, msgs[i]!)) return false;
  // `lastAt` is the row count at a plan's latest write_plan call. A call after this row only
  // shows the chat went on once a turn ended in between (a status call after the blocker and
  // before the plan call): the same turn's own plan bookkeeping, like marking the step blocked,
  // leaves the blocker standing.
  const endedAt = msgs.findIndex((m, j) => j > i && turnStatusOf(m) !== null);
  if (endedAt > i && input.plans.some((p) => p.lastAt > endedAt)) return false;
  let waits: string[] | null = null;
  for (let j = i + 1; j < msgs.length; j++) {
    const n = msgs[j]!;
    if (!isOwnMessage(n)) continue;
    const k = messageKindOf(n);
    if (SUPERSEDES_BLOCKER.has(k)) return false;
    if (k === "blocker") {
      waits ??= blockerTargets(msgs[i]!, input.subs);
      if (sameWait(waits, blockerTargets(n, input.subs))) return false;
    }
  }
  return true;
}

/** A tool call this long after a blocker card means the sub went on working after it. The
 *  margin keeps the sub's own wrap-up calls of the turn that sent the card (the status call,
 *  a commit) from reading as progress, and covers clock skew with a sub on another machine. */
const SUB_MOVED_ON_MS = 120_000;

/** The sub is past the problem its blocker card named, by its own row in the sub list: it
 *  finished after the card, or ran a tool call well after it (a plan step advancing is a tool
 *  call, so that counts too). A sub the list does not hold says nothing: the list may not have
 *  loaded, or the sub may run on another machine. */
function subMovedOn(input: DashboardInput, card: SubCardEntry): boolean {
  const item = card.sub_id ? input.subs?.find((s) => s.id === card.sub_id) : undefined;
  if (!item) return false;
  // An undated finish says nothing: its date loads after the list, so reading it as "later" would flash a standing blocker away.
  if (item.kind === "finished") return item.finishedAt !== null && item.finishedAt >= card.ts;
  const at = item.hover?.action?.at;
  return at !== undefined && at > card.ts + SUB_MOVED_ON_MS;
}

/** A sub's blocker card still stands: that sub sent no later card, is not shown finished or
 *  working past it (subMovedOn), and Joe has not removed it. */
function subBlockerLive(input: DashboardInput, i: number): boolean {
  const msgs = input.messages;
  const m = msgs[i]!;
  if (m.kind !== "message" || m.subCard?.kind !== "blocker" || m.failed || m.retracted || isGoodNews(m.subCard)) return false;
  if (subMovedOn(input, m.subCard)) return false;
  const sub = m.subCard.sub_id;
  // A sub's own answer or rating does not unblock it: only a finish or a newer blocker speaks for its state.
  // A later card the daemon retracted speaks for nothing, so it does not hide the blocker before it.
  return !(sub && msgs.some((n, j) => j > i && n.subCard?.sub_id === sub && !n.retracted && n.subCard.kind !== "answer" && n.subCard.kind !== "rating")) && !isDismissed(input, m);
}

function isDismissed(input: DashboardInput, m: RenderedMessage): boolean {
  const key = waitingKey(m);
  return !!key && !!input.dismissed?.has(key);
}

/** A do_this sent while a question card (older than it) is still open adds a
 *  second entry for one decision: the card is the one signal (Joe, 2026-11-15).
 *  A do_this sent BEFORE the card was opened stands. */
function pointsAtOpenCard(msgs: readonly RenderedMessage[], i: number): boolean {
  return msgs.some((q, j) => j < i && isOpenQuestion(q));
}

/** Blockers first (tinted red), then what only Joe can do. A blocker counts until
 *  Joe writes again, the chat states something newer (ownBlockerLive), or Joe
 *  removes it; a do_this until Joe writes again or removes it. A sub's blocker
 *  counts until that sub sends a later card. Question cards are not here (Joe,
 *  2026-11-26): they are the floating card, and a missed one is a Plan card line. */
export function deriveWaiting({ input, lastJoe: typed }: DeriveCtx): WaitingState | null {
  const msgs = input.messages;
  const lastJoe = lastJoeTouch(msgs, typed);
  const blockers: WaitingItem[] = [];
  const doThis: WaitingItem[] = [];
  msgs.forEach((m, i) => {
    if (isOwnMessage(m)) {
      const k = messageKindOf(m);
      if (k === "blocker") {
        if (ownBlockerLive(input, i, lastJoe) && blockerTargets(m, input.subs).length === 0) blockers.push({ type: "blocker", message: m });
      } else if (k === "do_this" && i > typed && !isDismissed(input, m) && !pointsAtOpenCard(msgs, i)) doThis.push({ type: "do_this", message: m });
    } else if (m.subCard?.kind === "blocker") {
      if (subBlockerLive(input, i) && blockerTargets(m, input.subs).length === 0) blockers.push({ type: "blocker", message: m });
    }
  });
  const items = [...blockers, ...doThis];
  return items.length > 0 ? { items, blocked: blockers.length > 0 } : null;
}

/** Blockers that wait on something other than Joe, drawn apart from Waiting on
 *  you under a label naming the target (Joe, 2026-11-11: "Waiting on you??? i
 *  dont think it is waiting on me... it would be handy to know what its
 *  waiting on"). The same lifecycle as the blockers above (ownBlockerLive,
 *  subBlockerLive), removal included. */
export function deriveWaitingElsewhere({ input, lastJoe: typed }: DeriveCtx): ElsewhereState | null {
  const msgs = input.messages;
  const lastJoe = lastJoeTouch(msgs, typed);
  const items: ElsewhereItem[] = [];
  msgs.forEach((m, i) => {
    const live = isOwnMessage(m)
      ? messageKindOf(m) === "blocker" && ownBlockerLive(input, i, lastJoe)
      : subBlockerLive(input, i);
    if (!live) return;
    const waitingOn = blockerTargets(m, input.subs);
    if (waitingOn.length > 0) items.push({ message: m, waitingOn });
  });
  if (items.length === 0) return null;
  const names = [...new Set(items.flatMap((it) => it.waitingOn))];
  return { items, label: `Waiting on ${names.join(", ")}` };
}

/** One job of the chat as the Plan card draws it: a plan with the messages
 *  around it, or a report that came with no plan. */
export interface PlanJob {
  /** Stable while the job lives: the Plan card keys its open step and its
   *  picked earlier plan on it. */
  key: string;
  plan: DashboardPlan | null;
  steps: PlanStep[];
  /** The latest `plan`-kind message of this job: its text leads the card. */
  lead: RenderedMessage | null;
  /** The job's report, once the turn that sent it closed. */
  result: RenderedMessage | null;
  /** One line naming the job in the earlier-plans list. */
  title: string;
  /** When it started (ms), null when nothing says. */
  startedAt: number | null;
  /** The job has ended (a closed report, or a `done` turn status after its
   *  plan's latest call): a step still pending or active was left open, not
   *  running, and the card draws it so (Opus and Sonnet both leave a third of
   *  finished plans open, daemon/plan_close.rs). */
  ended: boolean;
}

/** What the card's foot says while no turn runs. */
export type IdleStatus =
  | { kind: "wait"; since: number | null }
  | { kind: "idle"; since: number | null };

export interface PlanState {
  /** empty: no job yet. current: the job in hand, running or just ended. last:
   *  Joe wrote after it ended and no new plan came, so it stays, dimmed, as the
   *  last job until one does (Joe, 2026-11-10: the plan never vanishes). */
  mode: "empty" | "current" | "last";
  job: PlanJob | null;
  /** Jobs before `job`, oldest first. */
  earlier: PlanJob[];
  status: IdleStatus;
  /** The shown job's steps, finished count, lead and report (empty when none). */
  steps: PlanStep[];
  done: number;
  lead: RenderedMessage | null;
  result: RenderedMessage | null;
  /** The Result Joe dismissed with Got it, as a summary row on the card. */
  resultSummary: ResultSummary | null;
  /** The plan the chat holds with `run_plan` (lanes that start by themselves, the steps after
   *  them), drawn as a section under the card's own plan; null while the chat has none. It
   *  raises nothing (no Waiting-on-you item). */
  run: RunState | null;
  /** A main chat's subs as one line per feature (features-model.ts); null on any other chat. With no
   *  sub that still needs following it holds no rows. A main chat's Plan card draws only these lines
   *  (plus a run section); its own plan is derived but not drawn. */
  features: FeaturesState | null;
  /** The question cards of this chat still waiting for an answer that are not the one open by the
   *  message box (a missed one), oldest first: a line each on the Plan card. A card nothing can
   *  answer any more (question-liveness.ts) reads as skipped before this derive, so it is not here. */
  questions: PlanQuestion[];
}

/** One missed question as a Plan card line. */
export interface PlanQuestion {
  /** The question card's id: what a click reopens. */
  id: string;
  /** The first question's text, with how many more the card asks. */
  title: string;
  /** When it was asked (ms), null when the row has no stamp. */
  at: number | null;
}

/** The open question cards that are not on screen as the floating card, oldest first. */
export function derivePlanQuestions(input: DashboardInput): PlanQuestion[] {
  const msgs = input.messages;
  // The one transcript card the answer popover stands for: by id, else (a prompt from before the
  // ids matched) the newest open card asking the same.
  const onScreen = input.openCard ? findOpenCardForPrompt(msgs, input.openCard.id, input.openCard.questions) : -1;
  const out: PlanQuestion[] = [];
  msgs.forEach((m, i) => {
    // A card with no id cannot be reopened, so a line for it would be a dead button.
    if (!m.id || !isOpenQuestion(m) || i === onScreen) return;
    const texts = cardQuestionTexts(m);
    const first = (texts[0] ?? "").replace(/\s+/g, " ").trim() || "A question";
    out.push({ id: m.id, title: texts.length > 1 ? `${first} (+${texts.length - 1} more)` : first, at: rowMs(m) || null });
  });
  return out;
}

/** A row's time in ms (history rows carry seconds; `toMs` reads both). */
export function rowMs(m: RenderedMessage): number {
  return toMs(m.ts);
}

/** A report counts once the turn that sent it closed. A chat that never calls
 *  report_turn_status (an old or external one) has no closing signal, so its
 *  report counts at once. */
function reportClosed(msgs: readonly RenderedMessage[], r: number): boolean {
  if (!msgs.some((m) => turnStatusOf(m) !== null)) return true;
  for (let i = r + 1; i < msgs.length; i++) {
    const s = turnStatusOf(msgs[i]!);
    if (s !== null && s !== "working") return true;
  }
  return false;
}

const TITLE_MAX = 90;

function jobTitle(lead: RenderedMessage | null, joe: RenderedMessage | null, steps: readonly PlanStep[]): string {
  const raw = lead?.text ? headlineOf(lead.text) : joe ? plainUserText(joe) : steps[0]?.label ?? "";
  const t = raw.replace(/[*_`#>]/g, "").trim();
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/** The job a plan stands for, and the row its rows stop at. They run from the
 *  plan's first call up to the Joe message that started the next plan (the next
 *  job's own plan message comes after it), and never past the first Joe message
 *  after the job's own report: a later report answers a follow-up, not this job.
 *  Its lead is a plan message after the Joe message that started it (later Joe
 *  messages answered its questions). */
function jobFor(msgs: readonly RenderedMessage[], plan: DashboardPlan, next: DashboardPlan | undefined): { job: PlanJob; end: number } {
  const at = Math.min(plan.at, msgs.length);
  let stop = msgs.length;
  if (next) {
    stop = Math.min(next.at, msgs.length);
    const nextAsk = lastIndexWhere(msgs, isJoeMessage, stop - 1);
    if (nextAsk >= at) stop = nextAsk;
  }
  const first = msgs.findIndex((m, i) => i >= at && i < stop && isReport(m) && reportClosed(msgs, i));
  if (first >= 0) {
    const after = msgs.findIndex((m, i) => i > first && i < stop && isJoeMessage(m));
    if (after >= 0) stop = after;
  }
  const joeAt = lastIndexWhere(msgs, isJoeMessage, at - 1);
  const leadAt = lastIndexWhere(msgs, (m, i) => i > joeAt && isOwnMessage(m) && messageKindOf(m) === "plan", stop - 1);
  const r = lastIndexWhere(msgs, (m, i) => i >= at && isReport(m), stop - 1);
  const lead = leadAt >= 0 ? msgs[leadAt]! : null;
  const result = r >= 0 && reportClosed(msgs, r) ? msgs[r]! : null;
  // A done counts once its result has landed: until then the daemon may still refuse it (open plan steps).
  const doneAfter = msgs.some((m, i) => i >= plan.lastAt && i < stop && turnStatusOf(m) === "done"
    && msgs.some((res, j) => j > i && res.kind === "tool_result" && res.tool_use_id === m.id));
  return { end: stop, job: {
    key: `p${plan.id}`,
    plan,
    steps: plan.steps,
    lead,
    result,
    title: jobTitle(lead, joeAt >= 0 ? msgs[joeAt]! : null, plan.steps),
    startedAt: plan.startedAt,
    ended: !!result || doneAfter,
  } };
}

/** A job with no write_plan, among the rows from `from` on: a report, or a
 *  plan message that came with no write_plan. A chat with no plan yet, or a
 *  follow-up after the last plan's job ended, is one. */
function planlessJob(msgs: readonly RenderedMessage[], lastJoe: number, from = 0): PlanJob | null {
  const r = lastIndexWhere(msgs, (m, i) => i >= from && isReport(m));
  const result = r >= 0 && reportClosed(msgs, r) ? msgs[r]! : null;
  const leadAt = lastIndexWhere(msgs, (m, i) => i >= from && i > lastJoe && isOwnMessage(m) && messageKindOf(m) === "plan");
  const lead = leadAt >= 0 ? msgs[leadAt]! : null;
  if (!result && !lead) return null;
  const anchor = result ?? lead!;
  const joeAt = lastIndexWhere(msgs, isJoeMessage, msgs.indexOf(anchor) - 1);
  const startedAt = joeAt >= 0 ? rowMs(msgs[joeAt]!) || null : null;
  return { key: `r${anchor.id ?? msgs.indexOf(anchor)}`, plan: null, steps: [], lead, result, title: jobTitle(lead, joeAt >= 0 ? msgs[joeAt]! : null, []), startedAt, ended: !!result };
}

/** Waiting on Joe while a question card is open, otherwise idle since the
 *  chat's latest row. The view knows a live turn's end better than a row's
 *  stamp (live rows can carry none), so it may move `since` later. */
function idleStatus(msgs: readonly RenderedMessage[], plans: readonly DashboardPlan[]): IdleStatus {
  const q = lastIndexWhere(msgs, isOpenQuestion);
  if (q >= 0) return { kind: "wait", since: rowMs(msgs[q]!) || null };
  let since = 0;
  for (const m of msgs) since = Math.max(since, rowMs(m));
  // write_plan draws no row, so a step ticked after the last row counts too.
  for (const s of plans.at(-1)?.steps ?? []) since = Math.max(since, s.doneAt ?? 0, s.startedAt ?? 0);
  return { kind: "idle", since: since || null };
}

/** The Plan card is always drawn (docs/chat-dashboard-design.md "Plan card
 *  across a chat's life"). The latest job stays on it until a new plan
 *  replaces it; every job before that is one step back in its history. */
export function derivePlan({ input, lastJoe }: DeriveCtx): PlanState {
  const msgs = input.messages;
  const plans = input.plans;
  const built = plans.map((p, i) => jobFor(msgs, p, plans[i + 1]));
  const jobs = built.map((b) => b.job);
  // The last plan's job stops where a follow-up began; a report or plan message
  // after that is a planless job of its own, and the plan steps one back.
  const tailFrom = built.at(-1)?.end ?? 0;
  const tail = tailFrom < msgs.length ? planlessJob(msgs, lastJoe, tailFrom) : null;
  const job = tail ?? jobs.at(-1) ?? null;
  const earlier = tail ? jobs : jobs.slice(0, -1);
  let mode: PlanState["mode"] = "empty";
  if (job) {
    const resultAt = job.result ? msgs.indexOf(job.result) : -1;
    const allDone = job.steps.length > 0 && job.steps.every(stepFinished);
    // Ended and Joe has written since: a report before his message, or (no
    // report) every step finished before he wrote.
    const movedOn = resultAt >= 0 ? lastJoe > resultAt : allDone && !!job.plan && lastJoe > job.plan.lastAt;
    mode = movedOn ? "last" : "current";
  }
  const steps = job?.steps ?? [];
  return {
    mode,
    job,
    earlier,
    status: idleStatus(msgs, plans),
    steps,
    done: steps.filter(stepFinished).length,
    lead: job?.lead ?? null,
    result: job?.result ?? null,
    resultSummary: dismissedResult(input),
    run: deriveRun(input.run),
    // A main chat's card is the merged one even with no chat in progress: an empty list, not the old layout.
    features: input.mainChat ? deriveFeatures(input) ?? { rows: [] } : null,
    questions: derivePlanQuestions(input),
  };
}

/** The main chat's subs as the sources of feature rows, and how a ticket id finds its address. */
function featureSources(input: DashboardInput): { sources: FeatureSource[]; ticketUrl: (t: { id: string; tracker: string }) => string | null } {
  const cards = latestFinishCards(input);
  const links = extractLinks(input.messages).filter((l) => l.kind === "ticket" && l.url);
  // The chat's own links name a ticket by its address: `/story/56709` is `sc-56709`, `/issue/ENG-9` is `ENG-9`.
  const ticketUrl = (t: { id: string; tracker: string }): string | null => {
    const key = t.id.toLowerCase();
    const num = key.replace(/^sc-/, "");
    return links.find((l) => (t.tracker === "shortcut" ? l.url!.includes(`/story/${num}`) : l.url!.toLowerCase().includes(`/${key}`)))?.url ?? null;
  };
  const sources = (input.subs ?? []).map((item): FeatureSource => {
    const verdict = cards.get(item.id)?.subCard?.verdict ?? null;
    return { item, todoId: todoIdOf(item.name, verdict), title: taskTitle(item.name) || taskTitle(verdict ?? ""), storedKind: input.subKinds?.get(item.id) ?? null, storedFeature: input.subFeatures?.get(item.id) ?? null, verdict };
  });
  return { sources, ticketUrl };
}

/** The main chat's subs grouped by todo, ticket or task name, with the kinds the daemon stored. */
export function deriveFeatures(input: DashboardInput): FeaturesState | null {
  if ((input.subs ?? []).length === 0) return null;
  const { sources, ticketUrl } = featureSources(input);
  return buildFeatures(sources, ticketUrl);
}

export interface CardListState {
  cards: RenderedMessage[];
}

// subCardRow builds a fresh row per call; cardHtml caches its HTML per row object.
const poolRows = new WeakMap<SubCardEntry, RenderedMessage>();
function poolRow(e: SubCardEntry): RenderedMessage | null {
  let row = poolRows.get(e);
  if (!row) {
    const built = subCardRow({ tool_name: SUBCARD_TOOL, input: e });
    if (!built) return null;
    row = built;
    poolRows.set(e, row);
  }
  return row;
}

/** The own message kinds Result can show. Answers and ratings have the Answers card,
 *  blockers and do_this have Waiting on you, a plan leads the Plan card and an ack
 *  draws nothing, so each of those is already where Joe looks. Every other kind
 *  (and a legacy message) would otherwise reach him only through the small Notes
 *  card, and a chat that ended its turn on a call or a discovery left him no update
 *  at all (Joe, 2026-11-14: "sometimes you wanna tell me smth but you dont have the
 *  right spot to say it... so i just dont get a msg"). */
const RESULT_KINDS: ReadonlySet<MessageKind | "legacy"> = new Set(["report", "call", "discovery", "handoff", "correction", "artifact", "legacy"]);

/** Row index of the chat's latest closed message of a Result kind, -1 when none. A
 *  message counts once the turn that sent it closed, so a note sent mid-turn
 *  never replaces the last result while the work is still going (reportClosed). */
function resultIndex(msgs: readonly RenderedMessage[]): number {
  return lastIndexWhere(msgs, (m, i) => isOwnMessage(m) && RESULT_KINDS.has(messageKindOf(m)) && reportClosed(msgs, i));
}

export interface ResultState {
  message: RenderedMessage;
  /** Joe wrote after it: the next result has not come yet, so it draws dimmed. */
  stale: boolean;
  /** What Got it removes it by (waitingKey); null for a row with no stable id, which has no button. */
  key: string | null;
}

/** Result: what the chat last said when it went idle, apart from the Plan card's
 *  steps (Joe, 2026-11-14: "i want the result to be independant from the steps").
 *  It sits on the left, under Answers, so what matters is seen first. It stays
 *  until a newer one replaces it, dimmed once Joe has written since, and goes once
 *  Joe says Got it: the Plan card then keeps a summary row of it
 *  (ResultSummary). A dismissed result is not replaced by an older one. */
export function deriveResult({ input, lastJoe }: DeriveCtx): ResultState | null {
  const at = resultIndex(input.messages);
  if (at < 0) return null;
  const message = input.messages[at]!;
  if (isDismissed(input, message)) return null;
  return { message, stale: lastJoe > at, key: waitingKey(message) };
}

/** The two lines the Plan card's summary row prints for a dismissed result. */
export function resultLines(m: RenderedMessage): { title: string; subtitle: string } {
  const plain = (s: string): string => s.replace(/[*_`#>]/g, "").trim();
  const text = m.text ?? "";
  // A kind with a verdict prints it large and the text's first line under it; one without
  // (handoff, artifact) leads with the text itself.
  if (m.card?.verdict) return { title: plain(m.card.verdict), subtitle: plain(headlineOf(text)) };
  return { title: plain(headlineOf(text)), subtitle: plain(headlineOf(bodyOf(text))) };
}

/** A dismissed result, kept as a line on the Plan card with a button that opens it there. */
export interface ResultSummary {
  message: RenderedMessage;
  key: string;
  title: string;
  subtitle: string;
}

function dismissedResult(input: DashboardInput): ResultSummary | null {
  const at = resultIndex(input.messages);
  if (at < 0) return null;
  const message = input.messages[at]!;
  const key = waitingKey(message);
  if (!key || !isDismissed(input, message)) return null;
  return { message, key, ...resultLines(message) };
}

/** One finished sub inside a Done task. */
export interface FinishedItem {
  sub: SubCardItem;
  /** The sub's latest finish card: its verdict is the sub row's line and the card
   *  itself is what a click opens. Null while no card of that sub is known. */
  report: RenderedMessage | null;
}

/** One task in the Done card: every finished sub that worked on the same todo (or,
 *  with no todo id, the same task name). Joe sees the task, not how many chats it took. */
export interface DoneTask {
  /** `todo:<id>` or `task:<name>`: stable across redraws, and what a click names. */
  key: string;
  /** The todo id (`pc-0031`) the subs share, or null for a task with none. */
  todoId: string | null;
  /** The task in a glance: the todo's slug or the first sub's name, readable, id left out. */
  title: string;
  /** Its subs, newest finish first. */
  subs: FinishedItem[];
  /** When the task was done: its latest sub's finish, or null when nothing dates it. */
  doneAt: number | null;
  /** Every sub of the task is already closing (nothing left to dismiss). */
  closing: boolean;
}

export interface DoneState {
  /** Newest done first; a task with no known finish time last. */
  tasks: DoneTask[];
  /** A main chat's finished features, newest first, as the Plan card's own rows; null on any other
   *  chat, which keeps the task list above. */
  lines: FeatureRow[] | null;
  /** Finished subs across all tasks (a Clear all closes these). */
  subCount: number;
}

/** How long ago a Done row finished, in the card's own words: "just now", "20 min ago",
 *  "1 hr ago", "3 d ago", "1 mo ago". Whole units, rounded down, so a label changes only when
 *  a unit completes (the card's minute tick patches the text in place). A time in the future
 *  (clock skew between the daemon and the app) reads as "just now". */
export function agoLabel(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return "just now";
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hr ago`;
  const d = Math.floor(hr / 24);
  if (d < 30) return `${d} d ago`;
  return `${Math.floor(d / 30)} mo ago`;
}

/** The latest finish card of each sub, from the loaded rows and the renderer's
 *  pool (a card older than the loaded pages lives only there). A row the
 *  transcript dropped stays dropped. */
function latestFinishCards(input: DashboardInput): Map<string, RenderedMessage> {
  const best = new Map<string, { ts: number; row: RenderedMessage }>();
  const keep = (sub: string | null | undefined, ts: number, row: RenderedMessage | null): void => {
    if (!sub || !row || (best.get(sub)?.ts ?? -1) >= ts) return;
    best.set(sub, { ts, row });
  };
  const rowIds = new Set<string>();
  for (const m of input.messages) {
    if (m.kind !== "message" || !m.subCard) continue;
    rowIds.add(m.subCard.id);
    if (m.failed || m.retracted || m.subCard.kind !== "finish") continue;
    keep(m.subCard.sub_id, m.subCard.ts, m);
  }
  for (const e of input.subCards ?? []) {
    if (e.kind !== "finish" || rowIds.has(e.id)) continue;
    keep(e.sub_id, e.ts, poolRow(e));
  }
  return new Map([...best].map(([sub, b]) => [sub, b.row]));
}

/** A todo id as the todo system writes it (`pc-0031`, `mac2-0007`), found inside a
 *  name or a verdict. Not part of a longer word; 4 or more digits keep `utf-8` and `gpt-4` out. */
// The label is a device kind plus an optional number (ai-todos-format.md: `pc`, `mac`, `pc2`).
// Any other word before four digits (`port-3000`, `iso-8601`, `audit-2026-11-16`) is a name, so
// no lookahead is needed to keep a short suffix (`pc-0031-2`) from hiding the id.
const TODO_ID_IN = /(?<![A-Za-z0-9])((?:pc|mac|linux)[0-9]*-[0-9]{4,})(?![0-9A-Za-z])/i;

/** The todo a sub worked on: the id its name carries, else the one its latest
 *  finish verdict leads with. Nothing else is read: a report text mentions other
 *  todos in passing, and a wrong group hides a task. */
export function todoIdOf(name: string, verdict: string | null | undefined): string | null {
  const hit = TODO_ID_IN.exec(name) ?? TODO_ID_IN.exec((verdict ?? "").slice(0, 40));
  return hit ? hit[1]!.toLowerCase() : null;
}

/** A sub name as a title: its todo id and the separators around it dropped, dashes
 *  and underscores read as spaces, first letter up. "" when nothing else is left. */
export function taskTitle(name: string): string {
  const plain = name.replace(TODO_ID_IN, " ").replace(/[-_]+/g, " ").replace(/^[\s:.,]+|[\s:.,]+$/g, "").replace(/\s+/g, " ");
  return plain ? plain[0]!.toUpperCase() + plain.slice(1) : "";
}

/** Finished subs grouped into tasks, kept until Joe dismisses them or the daemon
 *  closes them (a close takes the instance row off the list, so the task drops).
 *  There is no fold by age here: a done task is what Joe has not looked at yet. */
export function deriveDone({ input }: DeriveCtx): DoneState | null {
  const done = (input.subs ?? []).filter((s) => s.kind === "finished");
  if (done.length === 0) return null;
  const cards = latestFinishCards(input);
  const groups = new Map<string, { todoId: string | null; subs: FinishedItem[] }>();
  for (const sub of done) {
    const report = cards.get(sub.id) ?? null;
    const todoId = todoIdOf(sub.name, report?.subCard?.verdict);
    const named = taskTitle(sub.name).toLowerCase();
    // An unnamed chat shows as "New chat": that is no task name, so each stands alone.
    const key = todoId ? `todo:${todoId}` : named && named !== "new chat" ? `task:${named}` : `chat:${sub.id}`;
    const g = groups.get(key) ?? { todoId, subs: [] };
    g.subs.push({ sub, report });
    groups.set(key, g);
  }
  const byNewest = (a: FinishedItem, b: FinishedItem): number => (b.sub.finishedAt ?? 0) - (a.sub.finishedAt ?? 0);
  const tasks = [...groups].map(([key, g]): DoneTask => {
    const subs = g.subs.sort(byNewest);
    // The first sub to start names the task: a later review or fix sub is the same job.
    const first = [...subs].sort((a, b) => Date.parse(a.sub.startedAt ?? "") - Date.parse(b.sub.startedAt ?? "") || 0)[0]!;
    const title = taskTitle(first.sub.name) || taskTitle(first.report?.subCard?.verdict ?? "") || g.todoId || first.sub.name;
    return { key, todoId: g.todoId, title, subs, doneAt: subs[0]!.sub.finishedAt, closing: subs.every((i) => i.sub.closing) };
  }).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
  const feature = input.doneLines ? featureSources(input) : null;
  const lines = feature ? buildDoneFeatures(feature.sources, feature.ticketUrl) : null;
  // A finished chat beside a working one of the same job stays on that job's Plan line: nothing is Done yet.
  if (lines && lines.length === 0) return null;
  return { tasks, subCount: done.length, lines };
}

/** The Subchats card (subs-model.ts has the rules): this chat's unfinished subs as avatars,
 *  from the instance list the view passes in, never from the transcript. An
 *  asking sub's missed question is a line of the Plan card (`derivePlanQuestions`). */
export function deriveSubchats({ input }: DeriveCtx): SubsState | null {
  // A main chat's subs are lines of its Plan card (deriveFeatures), not avatars here.
  if (input.mainChat) return null;
  // A finished sub sits in the Done card (deriveDone), not here.
  return buildSubsState((input.subs ?? []).filter((s) => s.kind !== "finished"), input.now ?? Date.now());
}

const NOTE_KINDS: ReadonlySet<MessageKind | "legacy"> = new Set(["call", "correction", "legacy"]);

/** Calls and corrections of the current job: Joe may still want to overrule
 *  one. Discoveries and handoffs stay in the transcript only (Joe, 2026-11-21:
 *  next to the answer and result they are noise). A legacy message (sent before kinds existed) could be anything, so
 *  it is a note rather than an answer. */
export function deriveNotes({ input, lastJoe }: DeriveCtx): CardListState | null {
  // The message Result shows is not a note as well.
  const shown = resultIndex(input.messages);
  const cards = input.messages.filter((m, i) => i > lastJoe && i !== shown && isOwnMessage(m) && NOTE_KINDS.has(messageKindOf(m))).reverse();
  return cards.length > 0 ? { cards } : null;
}

/** The tabs of the Attachments card, in the order they are drawn. */
export const ATTACH_TABS = ["previews", "images", "files", "links"] as const;
export type AttachTab = (typeof ATTACH_TABS)[number];

/** A tab id read off the DOM, or null for anything else. */
export function attachTabOf(id: string | undefined): AttachTab | null {
  return ATTACH_TABS.find((t) => t === id) ?? null;
}

/** One image of the chat for the Images tab. No bytes: the gallery collection
 *  (chat-image-gallery-data.ts) owns them and the view points each thumbnail at
 *  them after the draw, so the card's HTML stays small and its change check cheap. */
export interface DashImage {
  /** Index in the gallery collection, the number the gallery opens at. */
  index: number;
  title: string;
  /** Who it came from, "You attached" or "Main agent". */
  label: string;
  /** Changes when the bytes behind `index` change, so a swapped image redraws. */
  size: number;
}

export interface LinksState {
  links: LinkItem[];
  files: FileItem[];
  /** The chat's previews; null when it and its family made none or the Previews tab is off. */
  previews: PreviewWindowState | null;
  /** Newest first. */
  images: DashImage[];
  /** The tabs Joe has not switched off in Settings; Links and Files always draw. */
  tabs: AttachTab[];
}

/** Attachments (the Links and files card): what the chat produced (a ticket, a
 *  PR, a CI run, sources), the files it touched or showed, its previews and its
 *  images, as four tabs of one card. Links and files come from its own rows
 *  (links-model.ts), previews from the list_previews feed, images from the
 *  Messages gallery's own collection. It also hosts the three quick-view
 *  buttons, so it draws when it has anything, and also once the chat has a
 *  plan, which is a job rather than a one-question chat: those buttons are then
 *  worth having even before the first link. A quick one-question chat still
 *  collapses. */
export function deriveLinks(ctx: DeriveCtx): LinksState | null {
  const { input } = ctx;
  if (!sectionOn(input.sections, "links")) return null;
  if (input.mainChat && !MAIN_CHAT_ATTACHMENTS) return null;
  const links = extractLinks(input.messages);
  const files = extractFiles(input.messages);
  const off: Record<AttachTab, boolean> = { previews: !sectionOn(input.sections, "preview"), images: !sectionOn(input.sections, "images"), files: false, links: false };
  const tabs = ATTACH_TABS.filter((t) => !off[t]);
  const previews = derivePreviewWindow(ctx);
  const images = tabs.includes("images") ? [...(input.images ?? [])].reverse() : [];
  if (links.length === 0 && files.length === 0 && !previews && images.length === 0 && input.plans.length === 0) return null;
  return { links, files, previews, images, tabs };
}

/** The previews one other chat of the family pushed, newest first. */
export interface PreviewGroup {
  owner: string;
  items: PreviewMeta[];
}

export interface PreviewWindowState {
  /** Every preview this chat pushed itself, newest first: the first is the big
   *  tile, the rest the strip under it. */
  own: PreviewMeta[];
  /** The rest of the family's previews, one group per chat, the group with the
   *  newest preview first. Behind a fold: they are not this chat's. */
  others: PreviewGroup[];
  /** How many previews `others` holds. */
  otherCount: number;
}

/** The Previews tab: the previews this chat pushed (never another
 *  chat's: Joe 2026-11-11, "maybe that chat didnt even have a preview"), plus
 *  a fold naming how many the rest of the family made. A preview's owner is
 *  whoever pushed its live version, so a slug another chat re-pushed moves to
 *  that chat. A comparison table is a preview like any other, so it lands here
 *  too instead of in a card of its own. */
export function derivePreviewWindow({ input }: DeriveCtx): PreviewWindowState | null {
  if (!sectionOn(input.sections, "preview")) return null;
  const sid = input.sessionId;
  if (!sid) return null;
  const own: PreviewMeta[] = [];
  const groups = new Map<string, PreviewMeta[]>();
  for (const m of input.previews ?? []) {
    if (!m.session_id) continue;
    if (m.session_id === sid) own.push(m);
    else {
      const g = groups.get(m.session_id);
      if (g) g.push(m);
      else groups.set(m.session_id, [m]);
    }
  }
  // The list is newest first, so Map insertion order is already newest group first.
  const others = [...groups].map(([owner, items]) => ({ owner, items }));
  const otherCount = others.reduce((n, g) => n + g.items.length, 0);
  if (own.length === 0 && otherCount === 0) return null;
  return { own, others, otherCount };
}

/** Drafts: messages Claude wrote for Joe to send somewhere else (write_draft),
 *  one card per draft, newest open, copied ones folded (drafts-model.ts). On
 *  the left, since a draft is his to send, and it stays until he copies it,
 *  unlike Waiting on you, which clears when he writes again (2026-11-11). */
export function deriveDrafts({ input }: DeriveCtx): DraftsState | null {
  if (!sectionOn(input.sections, "drafts")) return null;
  // The live subs, then every sub the card log names (a closed one still has drafts).
  const names = new Map<string, string>();
  for (const c of input.subCards ?? []) if (c.sub_id && c.sub_name) names.set(c.sub_id, c.sub_name);
  for (const s of input.subs ?? []) if (s.name) names.set(s.id, s.name);
  return buildDraftsState(input.messages, input.draftStore, names);
}

/** Autopilot picks: the choices Claude made by itself on an unattended run, for
 *  Joe to agree with or overrule. On the left, since each one is his to settle.
 *  Draws nothing until a chat recorded a pick, so an attended chat gains no card. */
export function derivePicksZone({ input }: DeriveCtx): PicksState | null {
  return derivePicks(input.picks, sectionOn(input.sections, "picks"));
}

/** Test progress: the counts of a test run the chat started through scripts/test-progress.mjs,
 *  live while it runs and as it ended. Right column under Plan. Draws nothing until a run
 *  reported, and raises nothing (no Waiting-on-you item) even when a test failed. */
export function deriveTests({ input }: DeriveCtx): TestProgressState | null {
  return deriveTestProgress(input.testProgress, sectionOn(input.sections, "tests"), input.now ?? Date.now());
}

export interface ChangesState {
  files: ChangedFile[];
}

/** Changes: files the chat edited since Joe last wrote. Off unless Joe turns it on. */
export function deriveChanges({ input, lastJoe }: DeriveCtx): ChangesState | null {
  if (!sectionOn(input.sections, "changes")) return null;
  const files = changedFiles(input.messages, lastJoe + 1);
  return files.length > 0 ? { files } : null;
}

/** The own kinds that become a report-style Feed row once their turn closed. */
const FEED_REPORT_KINDS: ReadonlySet<MessageKind | "legacy"> = new Set(["report", "call", "discovery", "handoff", "correction", "artifact", "legacy"]);

/** The page an artifact message wants Joe to see (send_message's `preview` slug), if it names one. */
export function previewSlugOf(m: RenderedMessage): string | null {
  const slug = (m.card as { preview?: unknown } | undefined)?.preview;
  return typeof slug === "string" && slug.trim() !== "" ? slug.trim() : null;
}

/** The turn each row belongs to: the row of the first turn-closing status call at or after it, or
 *  "open" for a turn still running. Sends of one turn fold into one Feed row. */
function turnKeys(msgs: readonly RenderedMessage[]): string[] {
  const keys: string[] = new Array(msgs.length);
  let next = "open";
  for (let i = msgs.length - 1; i >= 0; i--) {
    const s = turnStatusOf(msgs[i]!);
    if (s !== null && s !== "working") next = `t${i}`;
    keys[i] = next;
  }
  return keys;
}

/** The Feed: what Claude said to Joe as colour-edged rows, one per turn, replacing the Answers,
 *  Waiting, Result, Waiting-elsewhere, Notes and Drafts cards. Which kind makes which row and when
 *  it clears by itself is docs/chat-dashboard-feed-spec.md sections 2 and 3; Joe's dismissals
 *  (`input.feed`) sit on top. The liveness rules are the ones the old cards used, judged without
 *  Joe's removals so a dismissed row is still known and can be brought back with the eye. */
export function deriveFeed(ctx: DeriveCtx): FeedState | null {
  const { input, lastJoe: typed } = ctx;
  const msgs = input.messages;
  const touch = lastJoeTouch(msgs, typed);
  const judged: DashboardInput = { ...input, dismissed: undefined };
  const own: FeedWriter = { id: input.sessionId ?? null, name: "this chat", own: true };
  const turns = turnKeys(msgs);
  const rowAt = new Map<RenderedMessage, number>();
  msgs.forEach((m, i) => rowAt.set(m, i));
  const cands: FeedCandidate[] = [];
  const base = (m: RenderedMessage, i: number, key: string) => ({
    key, at: rowMs(m), order: i, turn: turns[i] ?? null, writer: own, live: false, contextKey: m.id ?? null,
  });

  for (const item of deriveAnswers(ctx).items) {
    if (item.asked) continue;
    const i = rowAt.get(item.message) ?? -1;
    const pending = isLivePending(item);
    cands.push({
      key: item.key, kind: "answer", tone: "primary", verdict: item.verdict, text: item.text, at: item.at, order: i,
      turn: i >= 0 ? turns[i]! : null,
      writer: item.author ? { id: item.author.subId, name: item.author.name, own: false } : own,
      live: pending, cleared: item.seenAt > 0 ? "Read" : null,
      // A sub's answer is a message of the sub's chat: this chat's transcript has no such key to read earlier from.
      contextKey: item.author || item.key.startsWith("handoff:") || item.key.startsWith("ask:") ? null : item.key,
    });
  }

  // A report-style row stands until Joe writes after it or a newer one lands.
  let newestReport = -1;
  msgs.forEach((m, i) => {
    if (isOwnMessage(m) && FEED_REPORT_KINDS.has(messageKindOf(m)) && reportClosed(msgs, i)) newestReport = i;
  });
  let newestPreview = -1;
  msgs.forEach((m, i) => { if (isOwnMessage(m) && messageKindOf(m) === "artifact" && previewSlugOf(m)) newestPreview = i; });

  msgs.forEach((m, i) => {
    const key = waitingKey(m);
    if (!key) return;
    if (isOwnMessage(m)) {
      const k = messageKindOf(m);
      const verdict = m.card?.verdict ?? "";
      const text = m.text ?? "";
      if (k === "blocker") {
        const elsewhere = blockerTargets(m, input.subs).length > 0;
        cands.push({ ...base(m, i, key), kind: "blocker", tone: elsewhere ? "border" : "danger", verdict, text, cleared: ownBlockerLive(judged, i, touch) ? null : "Resolved" });
      } else if (k === "do_this") {
        if (i > typed && pointsAtOpenCard(msgs, i)) return;
        cands.push({ ...base(m, i, key), kind: "do_this", tone: "warning", verdict, text, cleared: i > typed ? null : "You replied" });
      } else if (k === "artifact" && previewSlugOf(m)) {
        cands.push({ ...base(m, i, key), kind: "preview", tone: "primary", verdict, text, previewSlug: previewSlugOf(m)!, cleared: i < newestPreview ? "Replaced" : null });
      } else if (FEED_REPORT_KINDS.has(k) && reportClosed(msgs, i)) {
        const cleared = i < touch ? "You replied" : i < newestReport ? "Replaced" : null;
        cands.push({ ...base(m, i, key), kind: k === "report" ? "report" : "other", tone: k === "report" ? "success" : "border", verdict, text, cleared });
      }
    } else if (m.subCard?.kind === "blocker" && m.kind === "message" && !m.failed && !m.retracted && !isGoodNews(m.subCard)) {
      const elsewhere = blockerTargets(m, input.subs).length > 0;
      cands.push({
        ...base(m, i, key), kind: "blocker", tone: elsewhere ? "border" : "danger", verdict: m.subCard.verdict, text: m.subCard.text,
        writer: { id: m.subCard.sub_id ?? null, name: m.subCard.sub_name ?? "a subchat", own: false },
        // The card is a row of this chat's transcript, not a message in the sub's: nothing to read earlier from.
        contextKey: null,
        cleared: subBlockerLive(judged, i) ? null : "Resolved",
      });
    }
  });

  const drafts = deriveDrafts(ctx);
  if (drafts) {
    const at = (id: string | null): { at: number; order: number } => {
      const i = id ? lastIndexWhere(msgs, (m) => m.kind === "draft" && m.draftId === id) : -1;
      return { at: i >= 0 ? rowMs(msgs[i]!) : 0, order: i };
    };
    for (const [list, cleared] of [[drafts.toSend, null], [drafts.copied, "Copied"]] as const) {
      for (const d of list) {
        cands.push({
          key: `draft:${d.key}`, kind: "draft", tone: "primary", verdict: d.topic || "Draft", text: d.recipient ? `For ${d.recipient}. ${d.body}` : d.body,
          ...at(d.id), turn: null, writer: d.from ? { id: null, name: d.from, own: false } : own, live: false, contextKey: null, cleared, draftId: d.id,
        });
      }
    }
  }

  if (cands.length === 0 && !input.feed) return null;
  const state = buildFeed(cands, input.feed);
  return state.live.length === 0 && state.hidden.length === 0 ? null : state;
}

export type Column = "left" | "right";

interface ZoneDef<T> {
  /** Left = what Joe must look at, right = what stays put. */
  column: Column;
  /** Sort order inside the column, lowest on top. Longer-lived cards sit higher. */
  order: number;
  derive(ctx: DeriveCtx): T | null;
}

function zone<T>(def: ZoneDef<T>): ZoneDef<T> {
  return def;
}

/** Every dashboard zone. Answers and Plan always sit on top of their column. */
export const ZONES = {
  // The Feed leads the left column; the zones below it are replaced by it and go in the build's last step.
  feed: zone({ column: "left", order: 5, derive: deriveFeed }),
  answers: zone({ column: "left", order: 10, derive: deriveAnswers }),
  waiting: zone({ column: "left", order: 20, derive: deriveWaiting }),
  picks: zone({ column: "left", order: 22, derive: derivePicksZone }),
  waitingElsewhere: zone({ column: "left", order: 25, derive: deriveWaitingElsewhere }),
  drafts: zone({ column: "left", order: 30, derive: deriveDrafts }),
  plan: zone({ column: "right", order: 10, derive: derivePlan }),
  tests: zone({ column: "right", order: 12, derive: deriveTests }),
  result: zone({ column: "left", order: 15, derive: deriveResult }),
  done: zone({ column: "right", order: 17, derive: deriveDone }),
  subchats: zone({ column: "left", order: 26, derive: deriveSubchats }),
  notes: zone({ column: "right", order: 30, derive: deriveNotes }),
  links: zone({ column: "right", order: 40, derive: deriveLinks }),
  changes: zone({ column: "right", order: 50, derive: deriveChanges }),
};

export type ZoneId = keyof typeof ZONES;
export type ZoneState<K extends ZoneId> = NonNullable<ReturnType<(typeof ZONES)[K]["derive"]>>;

export type DrawnZone = { [K in ZoneId]: { id: K; column: Column; state: ZoneState<K> } }[ZoneId];

export interface DashboardState {
  strip: StripState | null;
  /** Zones with something to show, each column's in its own order. */
  left: DrawnZone[];
  right: DrawnZone[];
}

export function deriveDashboard(input: DashboardInput): DashboardState {
  const ctx: DeriveCtx = { input, lastJoe: lastIndexWhere(input.messages, isJoeMessage) };
  const drawn: (DrawnZone & { order: number })[] = [];
  for (const id of Object.keys(ZONES) as ZoneId[]) {
    const def = ZONES[id] as ZoneDef<unknown>;
    const state = def.derive(ctx);
    if (state !== null) drawn.push({ id, column: def.column, state, order: def.order } as DrawnZone & { order: number });
  }
  drawn.sort((a, b) => a.order - b.order);
  const bare = ({ order: _o, ...z }: DrawnZone & { order: number }): DrawnZone => z as DrawnZone;
  return {
    strip: deriveStrip(input),
    left: drawn.filter((z) => z.column === "left").map(bare),
    right: drawn.filter((z) => z.column === "right").map(bare),
  };
}
