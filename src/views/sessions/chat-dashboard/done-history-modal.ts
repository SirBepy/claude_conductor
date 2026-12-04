// "Full history" on the Plan card's Done lines: every day's finished features, newest first, with a
// search. A line opens to its chats, and a chat opens. Drawn through lit into the shared modal host.

import { html, nothing, render, type TemplateResult } from "lit-html";
import { unsafeHTML } from "lit-html/directives/unsafe-html.js";
import { closeHostCard, ensureModalHost, modalCardSlot, presentHostCard, setBackdropCancel } from "../../../shared/modal";
import { CHAT_KIND_INFO } from "../../../shared/chat/chat-kinds";
import { activeChatOf, type DoneSubRecord, type FeatureChat, type FeatureRow } from "../../../shared/chat/dashboard/features-model";
import type { PreviewMeta } from "../../../types/ipc.generated";
import { dayLabel } from "../project-dashboard/format";
import { fillShortAgo, lineHtml, trailHtml } from "./features-html";
import { closeLineMenu, lineContextMenu } from "./features-menu";
import { readDoneHistory } from "./done-history";
import "./done-history-modal.css";

export interface DoneHistoryModalDeps {
  sessionId: string;
  /** The Done lines already on the card, shown while the whole history is read. */
  shown: readonly FeatureRow[];
  /** Every Done line a whole history makes, the live finished subs included. */
  rows(history: DoneSubRecord[]): FeatureRow[];
  openChat(chat: FeatureChat): void;
  /** The family's previews, newest first, for a line's right-click menu. */
  previews(): readonly PreviewMeta[];
}

/** What a search reads of a line: its title, its ids, and its chats' names and verdicts. */
export function haystack(row: FeatureRow): string {
  return [row.title, row.todoId, row.ticket?.id, ...row.chats.flatMap((c) => [c.name, c.verdict])].filter(Boolean).join("\n").toLowerCase();
}

/** The lines matching every word of `query`, grouped under their day, in the given order. */
export function historyDays(rows: readonly FeatureRow[], query: string, now: number): { label: string; rows: FeatureRow[] }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const days: { day: number; label: string; rows: FeatureRow[] }[] = [];
  for (const r of rows) {
    const hay = words.length > 0 ? haystack(r) : "";
    if (!words.every((w) => hay.includes(w))) continue;
    const day = r.day ?? 0;
    const last = days[days.length - 1];
    if (last && last.day === day) last.rows.push(r);
    else days.push({ day, label: day === 0 ? "No date" : dayLabel(day, now), rows: [r] });
  }
  return days;
}

export function openDoneHistoryModal(deps: DoneHistoryModalDeps): void {
  const slot = modalCardSlot();
  let rows: readonly FeatureRow[] = deps.shown;
  let state: "reading" | "read" | "failed" = "reading";
  let query = "";
  let open: string | null = null;
  let closed = false;
  const close = (): void => {
    closed = true;
    closeLineMenu();
    setBackdropCancel(null);
    closeHostCard();
  };

  const chatOf = (key: string, id: string): FeatureChat | undefined => rows.find((r) => r.key === key)?.chats.find((c) => c.id === id);

  const act = (e: Event): void => {
    const t = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!t) return;
    const name = t.dataset.act!;
    const key = t.dataset.feat ?? "";
    if (name === "pf-chat" || name === "pf-hm-chat") {
      const chat = chatOf(key, t.dataset.chat ?? "");
      if (!chat) return;
      close();
      deps.openChat(chat);
    } else if (name === "pf-hm-line" || name === "pf-fold") {
      open = open === key ? null : key;
      draw();
    }
  };

  const keys = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement;
    if ((e.key === "Enter" || e.key === " ") && t.matches(".pf-row")) {
      e.preventDefault();
      act(e);
    }
  };

  const context = (e: MouseEvent): void => lineContextMenu(e, () => rows, { previews: () => deps.previews(), mount: ensureModalHost(), beforeOpen: close });

  const chatRow = (r: FeatureRow, c: FeatureChat): TemplateResult => html`
    <button type="button" class="pf-hm-chat" data-act="pf-hm-chat" data-feat=${r.key} data-chat=${c.id} title=${c.verdict ?? c.name}>
      <span class="pf-ti" data-st=${c.state}><i class="ph ph-${CHAT_KIND_INFO[c.kind].icon}"></i></span>
      <span class="pf-hm-n">${c.name}</span>
      <span class="pf-hm-v">${c.verdict ?? "Finished"}</span>
    </button>`;

  // The line's markup does not change when it opens, so lit keeps its nodes and the fold transitions.
  const line = (r: FeatureRow): TemplateResult => html`
    <div class="pf-feat pf-hm-feat ${open === r.key ? "is-open" : ""}" data-key=${r.key}>
      ${unsafeHTML(lineHtml(r, { act: "pf-hm-line", open: false, trail: trailHtml(r, { open: null, selOf: activeChatOf }) }))}
      <div class="pf-hm-fold" ?inert=${open !== r.key}><div class="pf-hm-clip"><div class="pf-hm-chats">${r.chats.map((c) => chatRow(r, c))}</div></div></div>
    </div>`;

  const body = (now: number): TemplateResult => {
    const days = historyDays(rows, query, now);
    const note = state === "failed" ? "Could not read the whole history." : state === "reading" ? "Reading the history..." : "";
    const empty = days.length === 0 && state !== "reading" ? (query.trim() ? "No matching features." : "Nothing finished yet.") : "";
    return html`
      ${days.map((d) => html`<div class="pf-hm-day">${d.label}</div>${d.rows.map(line)}`)}
      ${empty ? html`<div class="pf-none">${empty}</div>` : nothing}
      ${note ? html`<div class="pf-none">${note}</div>` : nothing}`;
  };

  function draw(): void {
    if (closed) return;
    render(html`
      <div class="modal-card pf-hm" role="dialog" aria-modal="true" aria-label="Full history">
        <header class="modal-header pf-hm-head">
          <h3>Full history</h3>
          <label class="pf-hm-search"><i class="ph ph-magnifying-glass"></i>
            <input type="search" placeholder="Search finished features" aria-label="Search finished features" autocomplete="off" spellcheck="false"
              @input=${(e: Event) => { query = (e.target as HTMLInputElement).value; draw(); }}>
          </label>
        </header>
        <div class="modal-body pf-hm-body" @click=${act} @keydown=${keys} @contextmenu=${context}>${body(Date.now())}</div>
        <footer class="modal-footer"><button type="button" class="btn btn-primary" @click=${close}>Done</button></footer>
      </div>`, slot);
    for (const el of slot.querySelectorAll<HTMLElement>(".pf-hm-feat")) el.querySelector(".pf-row")?.setAttribute("aria-expanded", String(el.dataset.key === open));
    fillShortAgo(slot);
  }

  setBackdropCancel(close);
  void presentHostCard(draw).then(() => {
    if (!closed) slot.querySelector<HTMLInputElement>(".pf-hm-search input")?.focus();
  });
  void readDoneHistory(deps.sessionId).then(({ records }) => {
    rows = deps.rows(records);
    state = "read";
    draw();
  }, (e) => {
    console.warn("[done-history-modal] list_done_history failed:", e);
    state = "failed";
    draw();
  });
}
