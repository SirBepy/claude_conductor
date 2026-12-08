// The list behind the header's "3/12": every step of the card by its title, with
// its type and whether it is answered. Tapping a row goes there.

import { escapeHtml } from "../../../shared/escape-html";
import { splitAsk } from "./question-state";
import { openCardMenu, type CardMenu } from "./card-menu";
import { cardTypeAt, type CardType } from "./question-ui-header";
import { REPLY_TAB } from "./question-ui-templates";
import type { Question } from "./types";

export interface NumberListDeps {
  host: HTMLElement;
  questions: Question[];
  hasSummary: boolean;
  firstTab: () => number;
  activeTab: () => number;
  answeredAt: (qi: number) => boolean;
  goToTab: (target: number) => void;
}

// Markdown marks mean nothing on a one-line row.
const plain = (text: string): string => text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^[#>\-\s]+|[*_`]/g, "");

function rowHtml(go: number, badge: string, title: string, type: CardType, current: boolean, answered: boolean): string {
  const cls = `prompt-menu__row${current ? " is-current" : ""}${answered ? " is-answered" : ""}${badge.startsWith("<i") ? " is-review" : ""}`;
  const tick = answered ? `<span class="prompt-menu__tick" aria-hidden="true"><i class="ph-bold ph-check"></i></span>` : "";
  return `<button type="button" role="menuitem" class="${cls}" data-go="${go}" style="--t:${type.color}"${answered ? ` aria-description="Answered"` : ""}${current ? ` aria-current="step"` : ""}>
    <span class="prompt-menu__num">${badge}${tick}</span>
    <span class="prompt-menu__two"><span class="prompt-menu__title">${escapeHtml(title)}</span><small class="prompt-menu__sub"><i class="${type.icon}" aria-hidden="true"></i>${type.label}</small></span>
  </button>`;
}

function rowsHtml(deps: NumberListDeps): string {
  const { questions, hasSummary, answeredAt } = deps;
  const at = deps.activeTab();
  const rows: string[] = [];
  if (deps.firstTab() === REPLY_TAB) {
    rows.push(rowHtml(REPLY_TAB, "0", "The reply before the questions", cardTypeAt(REPLY_TAB, questions), at === REPLY_TAB, false));
  }
  questions.forEach((q, i) => {
    const title = q.header?.trim() || plain(splitAsk(q.question).ask);
    rows.push(rowHtml(i, String(i + 1), title, cardTypeAt(i, questions), at === i, answeredAt(i)));
  });
  if (hasSummary) {
    const review = cardTypeAt(questions.length, questions);
    rows.push(rowHtml(questions.length, `<i class="${review.icon}" aria-hidden="true"></i>`, "Review and send", review, at === questions.length, false));
  }
  return rows.join("");
}

/** Centred under the number, kept inside the card on both axes. */
function place(menu: HTMLElement, card: HTMLElement, trigger: HTMLElement): void {
  const c = card.getBoundingClientRect();
  const t = trigger.getBoundingClientRect();
  const width = menu.offsetWidth;
  const left = Math.max(8, Math.min(t.left - c.left + t.width / 2 - width / 2, c.width - width - 8));
  const top = t.bottom - c.top + 4;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.transformOrigin = `${t.left - c.left + t.width / 2 - left}px top`;
  if (c.height > 0) menu.style.setProperty("--menu-room", `${Math.max(120, c.height - top - 8)}px`);
}

export function createNumberList(deps: NumberListDeps) {
  let menu: CardMenu | null = null;
  let open = false;

  const show = (still: boolean): void => {
    const card = deps.host.querySelector<HTMLElement>(".prompt-card");
    const trigger = card?.querySelector<HTMLElement>(".prompt-num");
    if (!card || !trigger) {
      open = false;
      return;
    }
    open = true;
    menu = openCardMenu({
      card, trigger, still,
      className: "prompt-menu--numbers",
      label: "All questions",
      rowsHtml: rowsHtml(deps),
      place: (el) => place(el, card, trigger),
      onPick: (row) => deps.goToTab(Number(row.dataset.go)),
      onClose: () => { open = false; menu = null; },
    });
  };

  return {
    toggle: (): void => {
      if (open) menu?.close();
      else show(false);
    },
    close: (): void => menu?.close(),
    /** After a full rebuild threw the list away: puts it back if it was open. */
    restore: (): void => {
      menu?.drop();
      menu = null;
      if (open) show(true);
    },
  };
}
