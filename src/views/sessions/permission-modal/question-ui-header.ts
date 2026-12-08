// The top of the question card: the question's type and who asks it on the left,
// the "3/12" pager on the right, and the progress line under both. The builders
// are pure; the two patch functions keep the same nodes on screen, so a step or
// a pick moves them by a transition instead of redrawing them.

import { escapeHtml } from "../../../shared/escape-html";
import { domainVar, nextArrowDisabled } from "./question-ui-templates";
import { DOMAIN_META } from "./types";
import type { Question } from "./types";

export interface CardType {
  icon: string;
  label: string;
  color: string;
}

/** A question that names no domain, and the read-only replay of an answered card. */
export const PLAIN_QUESTION: CardType = { icon: "ph-fill ph-chat-circle-dots", label: "Question", color: "var(--color-primary)" };

/** What the panel at `tab` is: the reply slide (before question 1), a question's
 *  domain, or review (after the last question). */
export function cardTypeAt(tab: number, questions: Question[], degradedBuiltin = false): CardType {
  const q = questions[tab];
  const primary = "var(--color-primary)";
  const meta = q?.domain ? DOMAIN_META[q.domain] : undefined;
  const type: CardType = tab < 0
    ? { icon: "ph-fill ph-chat-text", label: "Reply", color: primary }
    : !q
      ? { icon: "ph-fill ph-list-checks", label: "Review", color: primary }
      : meta
        ? { icon: meta.icon, label: meta.label, color: domainVar(q.domain) }
        : PLAIN_QUESTION;
  // The unplugged glyph says this card did not come from the MCP tool.
  return degradedBuiltin ? { ...type, icon: "ph ph-plugs" } : type;
}

/** The header's left side. The job is one muted line beside the name on desktop;
 *  the phone drops it and puts the name under the type. */
export function headWhoHtml(type: CardType, fromChip: string, task: string | undefined): string {
  const job = task?.trim();
  const jobHtml = job ? `<span class="prompt-who__task" title="${escapeHtml(job)}">${escapeHtml(job)}</span>` : "";
  return `<span class="prompt-who" style="--t:${type.color}"><i class="prompt-who__icon ${type.icon}" aria-hidden="true"></i><span class="prompt-who__text"><span class="prompt-who__type">${type.label}</span>${fromChip}${jobHtml}</span></span>`;
}

/** 0 on the reply slide, N on review: the number counts questions, never panels. */
export function questionNumber(tab: number, count: number): number {
  return Math.max(0, Math.min(tab + 1, count));
}

export function numberLabelHtml(tab: number, count: number): string {
  return `${questionNumber(tab, count)}<span>/${count}</span>`;
}

export function pagerHtml(
  totalPanels: number,
  questions: Question[],
  answeredAt: (qi: number) => boolean,
  activeTab: number,
  firstTab = 0,
): string {
  // Nothing to page between, but the (zero-size) wrapper stays: the phone's
  // fullscreen CSS keys off it to tell a question card from a permission card.
  if (totalPanels - firstTab < 2) return `<span class="prompt-pager"></span>`;
  const nextDisabled = nextArrowDisabled(activeTab, totalPanels, questions, answeredAt);
  const n = questionNumber(activeTab, questions.length);
  return `<span class="prompt-pager">
    <button type="button" class="icon-btn-sq prompt-icon-btn" data-nav="-1" title="Back" ${activeTab === firstTab ? "disabled" : ""}><i class="ph ph-caret-left"></i></button>
    <button type="button" class="prompt-num" aria-haspopup="menu" aria-expanded="false" title="All questions" aria-label="Question ${n} of ${questions.length}, show all">${numberLabelHtml(activeTab, questions.length)}</button>
    <button type="button" class="icon-btn-sq prompt-icon-btn" data-nav="1" title="Next" ${nextDisabled ? "disabled" : ""}><i class="ph ph-caret-right"></i></button>
  </span>`;
}

function segmentLabel(i: number, answered: boolean): string {
  return `Question ${i + 1}, ${answered ? "answered" : "unanswered"}`;
}

/** One segment per question. A lone question gets none: a full-width bar says nothing. */
export function progressHtml(questions: Question[], answeredAt: (qi: number) => boolean, activeTab: number): string {
  if (questions.length < 2) return "";
  const segs = questions.map((_, i) => {
    const done = answeredAt(i);
    // tabindex -1: the keyboard has the arrows and the number's list for this.
    return `<button type="button" tabindex="-1" class="prompt-seg${done ? " is-answered" : ""}${i === activeTab ? " is-current" : ""}" data-seg="${i}" title="Question ${i + 1}" aria-label="${segmentLabel(i, done)}"></button>`;
  }).join("");
  return `<div class="prompt-progress">${segs}</div>`;
}

export function patchProgress(host: HTMLElement, answeredAt: (qi: number) => boolean, activeTab: number): void {
  host.querySelectorAll<HTMLElement>(".prompt-seg").forEach((seg) => {
    const i = Number(seg.dataset.seg);
    const done = answeredAt(i);
    seg.classList.toggle("is-answered", done);
    seg.classList.toggle("is-current", i === activeTab);
    seg.setAttribute("aria-label", segmentLabel(i, done));
  });
}

/** Plays a one-shot class: dropped at animationend so no later patch replays it. */
function playOnce(el: Element, cls: string): void {
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
  el.addEventListener("animationend", () => el.classList.remove(cls), { once: true });
}

/** Brings the header's type and number in line with `tab` after a step. */
export function patchHead(host: HTMLElement, type: CardType, tab: number, count: number): void {
  const who = host.querySelector<HTMLElement>(".prompt-who");
  const label = who?.querySelector(".prompt-who__type");
  if (who && label && label.textContent !== type.label) {
    who.style.setProperty("--t", type.color);
    label.textContent = type.label;
    const icon = who.querySelector(".prompt-who__icon");
    if (icon) {
      icon.className = `prompt-who__icon ${type.icon}`;
      playOnce(icon, "is-swapping");
    }
    playOnce(label, "is-swapping");
  }
  const num = host.querySelector<HTMLElement>(".prompt-num");
  if (!num) return;
  const n = questionNumber(tab, count);
  if (num.textContent !== `${n}/${count}`) {
    num.innerHTML = numberLabelHtml(tab, count);
    num.setAttribute("aria-label", `Question ${n} of ${count}, show all`);
    playOnce(num, "is-ticking");
  }
}

/** A full rebuild swaps the header out. This moves the old progress line back in
 *  and replays the old type and number onto the new nodes first, so a pick that
 *  pages on still reads as movement rather than a redraw. */
export function carryHead(host: HTMLElement, rebuild: () => void): void {
  const progress = host.querySelector<HTMLElement>(".prompt-progress");
  const oldLabel = host.querySelector(".prompt-who__type")?.textContent;
  const oldNum = host.querySelector(".prompt-num")?.textContent;
  rebuild();
  const fresh = host.querySelector<HTMLElement>(".prompt-progress");
  if (progress && fresh && progress.childElementCount === fresh.childElementCount) {
    const states = Array.from(fresh.children, (c) => [c.className, c.getAttribute("aria-label") ?? ""] as const);
    fresh.replaceWith(progress);
    // Reinserting drops the computed style, so the old state is laid out once
    // before the new one lands, or the segments would jump.
    void progress.offsetWidth;
    states.forEach(([cls, aria], i) => {
      const seg = progress.children[i];
      if (!seg) return;
      seg.className = cls;
      seg.setAttribute("aria-label", aria);
    });
  }
  const label = host.querySelector(".prompt-who__type");
  if (oldLabel && label && label.textContent !== oldLabel) {
    playOnce(label, "is-swapping");
    const icon = host.querySelector(".prompt-who__icon");
    if (icon) playOnce(icon, "is-swapping");
  }
  const num = host.querySelector(".prompt-num");
  if (oldNum && num && num.textContent !== oldNum) playOnce(num, "is-ticking");
}
