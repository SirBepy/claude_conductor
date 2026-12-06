// The chat card under the lines as markup (chat-card.ts owns the DOM around it): the two dropdowns,
// the five views and their footers. Pure: strings in, strings out. The Chat view's rows are the app's
// transcript, mounted into its empty box by chat-card-transcript.ts.

import { escapeHtml } from "../../../shared/escape-html";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import { CHAT_KIND_INFO } from "../../../shared/chat/chat-kinds";
import { renderMarkdown } from "../../../shared/chat/chat-transforms";
import { shortDateTime } from "../../../shared/formatters";
import type { PreviewMeta } from "../../../types/ipc.generated";
import type { FeatureChat } from "../../../shared/chat/dashboard/features-model";
import { parseAnswer, questionSlides, type ChatQuestion, type QuestionCardSlide } from "../../../shared/chat/dashboard/chat-questions-model";
import { NO_ANSWER_TEXT } from "../permission-modal/question-state";
import { stepListHtml } from "./features-html";
import { CARD_TRANSCRIPT_HTML } from "./chat-card-transcript";

const esc = escapeHtml;

export type CardView = "steps" | "chat" | "previews" | "images" | "questions";

export const VIEWS: readonly CardView[] = ["steps", "chat", "previews", "images", "questions"];

export const VIEW_INFO: Record<CardView, { icon: string; name: string }> = {
  steps: { icon: "ph-list-checks", name: "Steps" },
  chat: { icon: "ph-chat-text", name: "Chat" },
  previews: { icon: "ph-monitor-play", name: "Previews" },
  images: { icon: "ph-image", name: "Images" },
  questions: { icon: "ph-chat-circle-dots", name: "Questions" },
};

/** One transcript image as the daemon lists it (`list_session_images`), oldest first. */
export interface SubImage {
  id: string;
  at_ms?: number | null;
}

export interface PlanStepText {
  text: string;
  status: string;
}

/** What the card has read about the shown chat; null (or undefined) while a read is under way. */
export interface ChatCardData {
  previews: readonly PreviewMeta[];
  images: readonly SubImage[] | null;
  questions: readonly ChatQuestion[] | null;
  /** The last plan of a finished chat whose card item carries none: undefined while read, null for none. */
  closedSteps: readonly PlanStepText[] | null | undefined;
  /** The reads that failed with nothing to show: said so, and tried again on a later draw. */
  failed?: { images?: boolean; questions?: boolean; plan?: boolean };
}

/** The images newest first (a list with no times keeps its order, reversed). */
export const newestImages = (list: readonly SubImage[]): SubImage[] =>
  list.map((img, i) => ({ img, i })).sort((a, b) => (b.img.at_ms ?? 0) - (a.img.at_ms ?? 0) || b.i - a.i).map((x) => x.img);

/** Whether the chat has no steps to show; null while that is not known (a queued chat has not started,
 *  or a finished chat's plan is still unread). */
export function hasNoSteps(c: FeatureChat, data: ChatCardData): boolean | null {
  if (c.state === "queued") return null;
  if (c.steps?.length) return false;
  if (c.state !== "done" || c.steps) return true;
  return data.closedSteps === undefined ? null : !data.closedSteps?.length;
}

/** How many things a view holds for the chat, null while unknown. Steps and Chat are never counted empty. */
export function countOf(view: CardView, data: ChatCardData): number | null {
  if (view === "steps" || view === "chat") return 1;
  if (view === "previews") return data.previews.length;
  if (view === "images") return data.images?.length ?? null;
  return data.questions ? questionSlides(data.questions).length : null;
}

export const isWaiting = (data: ChatCardData): boolean => !!data.questions?.some((q) => q.state === "open");

export function headerHtml(c: FeatureChat, view: CardView): string {
  const info = CHAT_KIND_INFO[c.kind];
  const caret = `<i class="ph ph-caret-down pf-dd-c"></i>`;
  return `<button type="button" class="pf-dd pf-dd-chat" data-act="pf-dd-chat" data-st="${c.state}" aria-haspopup="dialog" aria-expanded="false" aria-label="Chat: ${esc(c.name)}"${c.gone ? "" : chatMenuAttr(c.id)}><i class="ph ph-${info.icon}"></i><span class="pf-dd-n">${esc(c.name)}</span>${caret}</button>`
    + `<button type="button" class="pf-dd pf-dd-view" data-act="pf-dd-view" aria-haspopup="dialog" aria-expanded="false" aria-label="View: ${VIEW_INFO[view].name}"><i class="ph ${VIEW_INFO[view].icon}"></i><span class="pf-dd-n">${VIEW_INFO[view].name}</span>${caret}</button>`;
}

const emptyHtml = (icon: string, text: string): string => `<div class="pf-empty"><i class="ph ${icon}"></i><span>${text}</span></div>`;
const readingHtml = `<div class="pf-empty" aria-busy="true"></div>`;
const unreadHtml = (what: string): string => emptyHtml("ph-warning", `Could not read the ${what}.`);

const queuedHtml = (c: FeatureChat, what: string): string => c.item.pausedByYou
  ? emptyHtml("ph-pause", "Paused. It will not start until you resume it.")
  : emptyHtml("ph-hourglass", `${esc(c.why || "Queued")}. Its ${what} once it starts.`);

function stepsViewHtml(c: FeatureChat, data: ChatCardData): string {
  if (c.state === "queued") return queuedHtml(c, "plan shows");
  const finished = c.state === "done";
  const steps = c.steps ?? (finished ? data.closedSteps : null);
  if (!steps || steps.length === 0) {
    if (finished && !c.steps && data.closedSteps === undefined) return data.failed?.plan ? unreadHtml("plan") : readingHtml;
    if (c.item.kind === "waiting") return emptyHtml("ph-hourglass", esc(c.why));
    return emptyHtml("ph-list-checks", finished ? "No plan recorded." : "No plan yet.");
  }
  // A waiting, paused, usage-limited or stopped chat says why its steps stand still.
  const icon = c.item.kind === "waiting" ? "ph-hourglass" : "ph-clock";
  const why = c.state === "idle" && c.why ? `<div class="pf-why"><i class="ph ${icon}"></i><span>${esc(c.why)}</span></div>` : "";
  return `<div class="pf-stepsview">${why}<div class="pf-scroll">${stepListHtml(steps, finished)}</div></div>`;
}

const optionHtml = (label: string, picked: boolean): string =>
  `<div class="pf-opt${picked ? " is-pick" : ""}"><i class="ph ph-${picked ? "check-circle" : "circle"}"></i><span>${esc(label)}</span></div>`;

const noteHtml = (label: string, text: string): string => `<div class="pf-jnote"><b>${label}</b><span>${esc(text)}</span></div>`;

const stateHtml = (text: string): string => `<div class="pf-qstate">${text}</div>`;

/** A choice nothing can pick any more: plain text, so it does not look like a control to press. */
const deadOptionHtml = (label: string): string => `<div class="pf-opt is-dead"><span>${esc(label)}</span></div>`;

function questionHtml(q: ChatQuestion): string {
  const options = q.options ?? [];
  const emptied = q.answer === NO_ANSWER_TEXT;
  const parsed = q.answer && !emptied ? parseAnswer(q.answer, options) : null;
  const dead = q.state === "unanswered";
  let body = options.map((o) => (dead ? deadOptionHtml(o) : optionHtml(o, !!parsed?.picks.includes(o)))).join("");
  if (parsed?.own) body += optionHtml(parsed.own, true);
  if (parsed && parsed.notes.length > 0) body += noteHtml("Your note", parsed.notes.join("\n"));
  if (q.state === "skipped" || dead) body += stateHtml(dead ? "Not answered, and no longer open. Write your answer to the chat instead." : "Skipped");
  if (q.corrected) body += stateHtml(emptied ? "Corrected: no answer" : "Corrected");
  else if (emptied) body += stateHtml("No answer");
  return `<div class="pf-q"><div class="pf-qt">${renderMarkdown(q.question)}</div>${body}</div>`;
}

function questionSlideHtml(s: QuestionCardSlide): string {
  return `<div class="pf-slide pf-qs${s.waiting ? " is-wait" : ""}${s.dead ? " is-dead" : ""}" data-card="${esc(s.key)}">${s.questions.map(questionHtml).join("")}${s.note ? noteHtml("Your note", s.note) : ""}</div>`;
}

function previewSlideHtml(m: PreviewMeta): string {
  return `<button type="button" class="pf-slide pf-mslide" data-act="open-preview" data-slug="${esc(m.slug)}" title="${esc(m.title)}: open in the preview panel">`
    + `<span class="pf-media cdash-pv-tile is-thumb" data-pv-id="${esc(m.id)}" data-pv-version="${m.version}" style="--pv-w:1280px"><iframe class="cdash-pv-frame" sandbox="allow-scripts" tabindex="-1" aria-hidden="true"></iframe></span>`
    + `<span class="pf-cap">${esc(m.title)}</span></button>`;
}

/** The gallery names no file, so an image is captioned with when it appeared. */
function imageSlideHtml(img: SubImage, i: number): string {
  const cap = img.at_ms && img.at_ms > 0 ? shortDateTime(img.at_ms) : `Image ${i + 1}`;
  return `<button type="button" class="pf-slide pf-mslide" data-act="pf-image" data-image="${esc(img.id)}" title="Open the picture"><span class="pf-media"><img alt="" decoding="async" draggable="false" data-pfimg="${esc(img.id)}"></span><span class="pf-cap">${esc(cap)}</span></button>`;
}

export function bodyHtml(c: FeatureChat, view: CardView, data: ChatCardData): string {
  if (view === "steps") return stepsViewHtml(c, data);
  if (view === "chat") return c.state === "queued" ? queuedHtml(c, "messages show") : CARD_TRANSCRIPT_HTML;
  if (view === "questions") {
    if (!data.questions) return data.failed?.questions ? unreadHtml("questions") : readingHtml;
    const slides = questionSlides(data.questions);
    return slides.length === 0 ? emptyHtml("ph-chat-circle", "No questions in this chat.") : `<div class="pf-track pf-track-q">${slides.map(questionSlideHtml).join("")}</div>`;
  }
  if (view === "previews") {
    return data.previews.length === 0 ? emptyHtml("ph-monitor-play", "No previews yet.") : `<div class="pf-track pf-track-media">${data.previews.map(previewSlideHtml).join("")}</div>`;
  }
  if (!data.images) return data.failed?.images ? unreadHtml("images") : readingHtml;
  return data.images.length === 0 ? emptyHtml("ph-image", "No images yet.") : `<div class="pf-track pf-track-media">${newestImages(data.images).map(imageSlideHtml).join("")}</div>`;
}

const isOwnView = (view: CardView): boolean => view === "steps" || view === "chat";

/** The Steps and Chat views of a chat still going take the message box as their footer. */
export const takesComposer = (c: FeatureChat, view: CardView): boolean => isOwnView(view) && c.state !== "queued" && c.state !== "done" && !c.gone;

const ARROWS = `<span class="pf-sp"></span><button type="button" class="pf-btn is-icon" data-act="pf-prev" aria-label="Previous"><i class="ph ph-caret-left"></i></button><button type="button" class="pf-btn is-icon" data-act="pf-next" aria-label="Next"><i class="ph ph-caret-right"></i></button>`;

/** The footer of every view that does not hold the message box ("" for none). The Questions view's own
 *  button depends on the slide in front, so it is filled into `.pf-qact` as the slides move. */
export function footHtml(c: FeatureChat, view: CardView, data: ChatCardData): string {
  if (isOwnView(view)) {
    if (c.state !== "done") return "";
    return `<span class="pf-btn is-static"><i class="ph ph-check-circle"></i>Finished</span><span class="pf-sp"></span><button type="button" class="pf-btn" data-act="pf-open-chat"><i class="ph ph-arrow-square-out"></i>Open chat</button>`;
  }
  if (!countOf(view, data)) return "";
  const lead = view === "questions" ? `<span class="pf-qact"></span>` : `<button type="button" class="pf-btn" data-act="pf-open"><i class="ph ph-arrows-out-simple"></i>Open</button>`;
  return lead + ARROWS;
}

/** The button for the question card in front: a waiting one is answered, an answered one corrected,
 *  and one nothing holds any more has none (Correct would send a correction of nothing). */
export function questionActHtml(cardId: string, st: "waiting" | "answered" | "dead"): string {
  if (st === "dead") return "";
  return st === "waiting"
    ? `<button type="button" class="pf-btn is-go" data-act="pf-answer" data-card="${esc(cardId)}"><i class="ph ph-arrow-square-out"></i>Answer</button>`
    : `<button type="button" class="pf-btn" data-act="pf-correct" data-card="${esc(cardId)}"><i class="ph ph-pencil-simple"></i>Correct</button>`;
}
