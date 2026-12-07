// The window "Recap & dismiss" opens (feed-card.ts): what the Feed's rows still ask of Joe, then a fold
// with a recap of what he already dealt with (daemon/methods/feed_recap.rs writes both). The rows are
// dismissed only once the recap is on screen, so closing early or a failed read dismisses nothing.

import { html, render, type TemplateResult } from "lit-html";
import { closeHostCard, modalCardSlot, presentHostCard, setBackdropCancel } from "../../../shared/modal";
import type { FeedRow } from "../../../shared/chat/dashboard/feed-model";
import type { FeedRecap, FeedRecapItem, FeedRecapRow } from "./feed-api";
import { rowSnippet, rowVerdict } from "./feed-html";
import "./feed-recap.css";

/** The daemon reads at most this many (feed_recap.rs MAX_ROWS). */
export const RECAP_MAX_ROWS = 200;

/** What a row holds beyond its own line. The folded sends come first: the daemon cuts the end off a long one. */
function recapMore(r: FeedRow): string {
  const details = (r.details ?? []).map((d) => `[${d.label}] ${d.body_md}`);
  const folded = (r.folded ?? []).map((f) => {
    const row: FeedRow = { ...f, earlier: 0, reason: null };
    return `[Earlier] ${rowVerdict(row)}: ${rowSnippet(row)}`;
  });
  return [...folded, ...details].join(" ");
}

/** The rows as the recap reads them: the words Joe would see, and what is behind them. */
export function recapRows(rows: readonly FeedRow[]): FeedRecapRow[] {
  return rows.map((r) => ({
    key: r.key,
    at: r.at,
    from: r.writer.own ? "this chat" : r.writer.name,
    sub_id: r.writer.own ? null : r.writer.id,
    verdict: rowVerdict(r),
    text: rowSnippet(r),
    more: recapMore(r),
  }));
}

export interface RecapWindow {
  /** How many rows are being read. */
  count: number;
  load(): Promise<FeedRecap>;
  /** The recap is on screen: the rows can go. */
  shown(): void;
  /** The Feed colour of a row, so an item keeps the edge its message had. */
  tone(key: string): string;
}

type State = { kind: "loading" } | { kind: "failed"; why: string } | { kind: "done"; recap: FeedRecap };

/** Closes the open recap window, if any. */
let closeOpen: (() => void) | null = null;

export function closeRecap(): void {
  closeOpen?.();
}

export function openRecap(w: RecapWindow): void {
  closeRecap();
  const opener = document.activeElement as HTMLElement | null;
  let state: State = { kind: "loading" };
  let foldOpen = false;
  let closed = false;
  let card: HTMLElement | null = null;
  // Counts reads, so only the newest one is drawn.
  let reads = 0;

  const alive = (): boolean => !closed && !!card?.isConnected;

  const close = (): void => {
    if (closed) return;
    closed = true;
    closeOpen = null;
    document.removeEventListener("keydown", onKey, true);
    // Another dialog may have taken the shared host since: it is not ours to close.
    if (card?.isConnected) closeHostCard();
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  };
  closeOpen = close;

  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || !alive()) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };

  const item = (it: FeedRecapItem, i: number, settled: boolean): TemplateResult => {
    const tone = settled ? "border" : it.urgent ? "danger" : w.tone(it.keys[0] ?? "");
    return html`<li class="fd-row mc-card fdr-item" data-tone=${tone} style="--fd-i:${i}">
      <div class="fd-top"><span class="fd-verdict">${it.title}</span>${it.keys.length > 1 ? html`<span class="fd-reason">${it.keys.length} messages</span>` : ""}</div>
      ${it.line ? html`<div class="fdr-line">${it.line}</div>` : ""}
    </li>`;
  };

  const body = (): TemplateResult => {
    if (state.kind === "loading") {
      return html`<div class="fdr-wait" role="status"><i class="ph ph-circle-notch fdr-spin"></i>Reading ${w.count} ${w.count === 1 ? "message" : "messages"} and your answers...</div>`;
    }
    if (state.kind === "failed") {
      return html`<div class="fdr-failed" role="alert">
        <p>The recap did not come back. Nothing was dismissed.</p>
        <p class="fdr-why">${state.why}</p>
        <button type="button" class="fd-open-drafts fdr-again" @click=${() => void read()}><i class="ph ph-arrow-clockwise"></i>Try again</button>
      </div>`;
    }
    const { read: open, settled } = state.recap;
    const dealt = settled.reduce((n, it) => n + it.keys.length, 0);
    return html`<div class="fdr-done">
      ${open.length > 0
        ? html`<ul class="fdr-list">${open.map((it, i) => item(it, i, false))}</ul>`
        : html`<p class="fdr-none">Nothing here needs you.</p>`}
      ${dealt > 0
        ? html`<div class="fdr-fold${foldOpen ? " is-open" : ""}">
            <button type="button" class="fdr-fold-t" aria-expanded=${String(foldOpen)} @click=${toggleFold}><i class="ph ph-caret-right"></i>${dealt} you already dealt with</button>
            <div class="fdr-fold-w" ?inert=${!foldOpen}><div class="fdr-fold-in"><ul class="fdr-list">${settled.map((it, i) => item(it, i, true))}</ul></div></div>
          </div>`
        : ""}
    </div>`;
  };

  const view = (): TemplateResult => html`<div class="modal-card cdash-qvm-card fd-recap" role="dialog" aria-modal="true" aria-label="Recap" tabindex="-1">
    <div class="cdash-qvm-head"><span class="cdash-qvm-title">Recap</span><button type="button" class="cdash-qvm-x fdr-x" aria-label="Close" title="Close" @click=${close}><i class="ph ph-x"></i></button></div>
    <div class="cdash-qvm-body fdr-body">${body()}</div>
  </div>`;

  const draw = (): void => {
    render(view(), modalCardSlot());
    card = modalCardSlot().querySelector<HTMLElement>(".fd-recap");
  };

  /** A new state into the same window, its height gliding to the new content's. */
  const swap = (next: State): void => {
    const from = card?.offsetHeight ?? 0;
    state = next;
    draw();
    // The control that was focused (Try again) can be gone with the old state.
    if (card && !card.contains(document.activeElement)) card.focus({ preventScroll: true });
    const to = card?.offsetHeight ?? 0;
    if (!card || from === 0 || to === from || typeof card.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    card.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  };

  function toggleFold(): void {
    foldOpen = !foldOpen;
    draw();
  }

  async function read(): Promise<void> {
    const mine = ++reads;
    if (state.kind !== "loading") swap({ kind: "loading" });
    try {
      const recap = await w.load();
      if (!alive() || mine !== reads) return;
      swap({ kind: "done", recap });
      w.shown();
    } catch (err) {
      if (!alive() || mine !== reads) return;
      console.warn("[feed] the recap failed; nothing was dismissed", err);
      swap({ kind: "failed", why: err instanceof Error ? err.message : String(err) });
    }
  }

  document.addEventListener("keydown", onKey, true);
  void presentHostCard(() => {
    draw();
    card?.focus({ preventScroll: true });
    setBackdropCancel(close);
    void read();
  });
}
