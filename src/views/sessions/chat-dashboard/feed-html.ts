// The Feed's markup (feed-card.ts owns the DOM and the behaviour). Pure string builders, so a
// unit test can read a row without a document. Every chat mark goes through chatMenuAttr (the
// right-click menu of the chat that wrote the row) and the model-and-effort words are never
// drawn here: a row shows no names, kinds or avatars (docs/chat-dashboard-feed-spec.md, section 2).

import { previewDocument } from "../permission-modal/option-preview-doc";
import { inlineLocalImages } from "../permission-modal/option-preview-images";
import { escapeHtml } from "../../../shared/escape-html";
import { localTime } from "../../../shared/formatters";
import { chatMenuAttr } from "../../../shared/chat/chat-menu-target";
import { renderMarkdown, renderTextBlock } from "../../../shared/chat/chat-transforms";
import type { ChatDetail } from "../../../shared/chat/chat-details";
import { bodyOf, headlineOf } from "../../../shared/chat/chat-message-kinds";
import { dayLabel, isUnseenCleared, type FeedRow } from "../../../shared/chat/dashboard/feed-model";
import { detailKey } from "../../../shared/chat/dashboard/feed-rail-model";
import type { PreviewMeta } from "../../../types/ipc.generated";
import type { FeedContextData, FeedContextMessage } from "./feed-api";

/** What the Context fold has for one row, in memory only (one fetch per opened fold). */
export interface FeedCtx {
  loading: boolean;
  failed: boolean;
  started: FeedContextMessage | null;
  /** Oldest first. */
  earlier: FeedContextMessage[];
  /** Messages remain before the loaded page: Show earlier steps back 2 more. */
  hasMore: boolean;
  /** The fetch ran at least once. */
  loaded: boolean;
}

export function emptyCtx(): FeedCtx {
  return { loading: false, failed: false, started: null, earlier: [], hasMore: false, loaded: false };
}

/** A page of the fold lands before the messages already loaded. */
export function mergeCtx(ctx: FeedCtx, page: FeedContextData, firstPage: boolean): FeedCtx {
  return {
    loading: false, failed: false, loaded: true, hasMore: page.has_more,
    started: firstPage ? page.started_by : ctx.started,
    earlier: [...page.earlier, ...ctx.earlier],
  };
}

export interface FeedHtmlCtx {
  /** The chat this dashboard shows: a row it wrote carries no id of its own. */
  sessionId: string | null;
  /** Keys of the open rows. */
  open: ReadonlySet<string>;
  /** Keys whose Context fold is open. */
  ctxOpen: ReadonlySet<string>;
  ctx: ReadonlyMap<string, FeedCtx>;
  /** The first line of a chat's task, "" until read (sub-kinds.ts). */
  task(chatId: string): string;
  previews: readonly PreviewMeta[];
  now: number;
  /** Rows behind the eye are drawn too. */
  eye: boolean;
  /** `detailKey`s of the open detail cards: their links draw tinted. */
  details: ReadonlySet<string>;
  /** No room for the rail (a one-column window, or no dashboard grid): an open detail unfolds inside its row. */
  inline: boolean;
}

/** One line of text for the closed state: markdown marks and link targets dropped. */
export function plainOf(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A row with no verdict (a handoff, an artifact) leads with its text's first line. */
function split(row: FeedRow): { verdict: string; body: string } {
  if (row.verdict.trim()) return { verdict: row.verdict.trim(), body: row.text };
  const head = headlineOf(row.text);
  return { verdict: plainOf(head), body: bodyOf(row.text) };
}

/** The words a row leads with, and what the Reply strip quotes. */
export function rowVerdict(row: FeedRow): string {
  return split(row).verdict;
}

/** The row's message as one plain line, for the Reply strip. */
export function rowSnippet(row: FeedRow): string {
  return plainOf(split(row).body);
}

const timeOf = (ms: number): string => (ms ? localTime(new Date(ms)) : "");

/** The quote bubble the Context fold draws a message in (one blockquote style app-wide). */
export function ctxQuoteHtml(m: FeedContextMessage, who: string): string {
  const quoted = m.text.split("\n").map((l) => `> ${l}`).join("\n");
  const cls = m.brief ? "fd-q is-brief" : "fd-q";
  return `<div class="${cls}">${renderMarkdown(`> **${who}:**\n${quoted}`)}</div>`;
}

/** Joe's words as the answers model read them stand in where no transcript key finds the message (a sub's
 *  answer with no hand-off call in this chat's transcript). */
function joeFallback(row: FeedRow): FeedContextMessage | null {
  return row.joeText ? { role: "user", text: row.joeText, at_ms: 0, brief: false } : null;
}

/** The fold has nothing to hold: the chat's own row, no message of Joe's to show. A sub's row keeps it for its From line. */
export function noContext(row: FeedRow, c: FeedCtx | undefined): boolean {
  if (!row.writer.own && row.writer.id) return false;
  if (row.joeText || row.startedFor) return false;
  return !row.contextKey || (!!c?.loaded && !c.started && c.earlier.length === 0);
}

/** What the fold holds: only Joe's messages (the chat's own sends are rows or were read already), then the From line. */
export function ctxBodyHtml(row: FeedRow, c: FeedCtx | undefined, h: FeedHtmlCtx): string {
  const parts: string[] = [];
  const started = c?.started ?? (c?.loading && !c.loaded ? null : joeFallback(row));
  if (c?.loading && !c.loaded) parts.push(`<p class="fd-ctx-note">Loading...</p>`);
  else if (c?.failed) parts.push(`<p class="fd-ctx-note">Could not read the chat's earlier messages.</p>`);
  else if (c?.loaded && !started && c.earlier.length === 0) parts.push(`<p class="fd-ctx-note">Nothing earlier to show.</p>`);
  if (c?.hasMore) parts.push(`<button type="button" class="fd-more" data-act="fd-earlier">Show earlier</button>`);
  for (const m of c?.earlier ?? []) parts.push(ctxQuoteHtml(m, m.brief ? "Brief" : "Joe"));
  if (started) parts.push(ctxQuoteHtml(started, started.brief ? "Brief" : "Joe"));
  // No message of Joe's reached this sub: say what the main chat started it for rather than show an empty fold.
  else if (row.startedFor) parts.push(`<p class="fd-ctx-note fd-ctx-started">Started for: ${escapeHtml(row.startedFor)}</p>`);
  const w = row.writer;
  const from = w.own || !w.id
    ? `<span class="fd-from">From this chat</span>`
    : `<button type="button" class="fd-from is-link" data-act="fd-from" data-sub="${escapeHtml(w.id)}"${chatMenuAttr(w.id)}>From ${escapeHtml(w.name)}${h.task(w.id) ? ` &middot; ${escapeHtml(h.task(w.id))}` : ""}</button>`;
  parts.push(from);
  return parts.join("");
}

function previewHtml(row: FeedRow, h: FeedHtmlCtx): string {
  const m = h.previews.find((p) => p.slug === row.previewSlug);
  if (!m) return "";
  return `<button type="button" class="fd-pv" data-act="open-preview" data-slug="${escapeHtml(m.slug)}" title="${escapeHtml(m.title)}: open in the preview panel">`
    + `<span class="cdash-pv-tile is-thumb" data-pv-id="${escapeHtml(m.id)}" data-pv-version="${m.version}" style="--pv-w:1280px"><iframe class="cdash-pv-frame" sandbox="allow-scripts" tabindex="-1" aria-hidden="true"></iframe></span></button>`;
}

/** A row that names a page but is not itself a preview row (which draws the page's own tile) gets the
 *  same Open preview button the question card has. Only when the page is in the list: a button that
 *  resolves to nothing would be a dead click. */
export function openPreviewRowBtnHtml(row: FeedRow, h: FeedHtmlCtx): string {
  if (row.kind === "preview" || !row.previewSlug) return "";
  const m = h.previews.find((p) => p.slug === row.previewSlug);
  if (!m) return "";
  return `<button type="button" class="fd-open-drafts fd-open-pv" data-act="open-preview" data-slug="${escapeHtml(m.slug)}" title="${escapeHtml(m.title)}: open in the preview panel" aria-label="Open preview"><i class="ph ph-monitor-play"></i>Open preview</button>`;
}

const DRILL_LINK = /<a(?:\s[^>]*)?\shref="#d:([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;

/** An open row's text with each `[label](#d:id)` drawn as an underlined link that opens the detail the row's own message
 *  defines (the transcript's drill chips only scan `.msg.assistant`, so a Feed row never got one). An id the message does
 *  not define stays plain text: there is nothing to open, and an anchor with a `#d:` target must never navigate. */
export function linkDetails(html: string, row: FeedRow, open: ReadonlySet<string>): string {
  const known = new Map((row.details ?? []).map((d) => [escapeHtml(d.id), d]));
  return html.replace(DRILL_LINK, (_all, id: string, label: string) => {
    const d = known.get(id);
    if (!d) return label;
    const on = open.has(detailKey(row.key, d.id));
    return `<span class="fd-dlink${on ? " is-on" : ""}" role="button" tabindex="0" data-act="fd-detail" data-d="${id}" aria-expanded="${on}">${label}</span>`;
  });
}

/** One detail card, in the rail (`fd-dcard`) or unfolded inside its row (`fd-dcard is-inline`). Its edge takes the row's tone. */
export function detailCardHtml(row: FeedRow, detail: ChatDetail, inline: boolean): string {
  const off = row.reason !== null;
  const key = detailKey(row.key, detail.id);
  return `<div class="fd-dcard${inline ? " is-inline" : ""}" data-fd-card="${escapeHtml(key)}" data-d="${escapeHtml(detail.id)}" data-tone="${off ? "border" : row.tone}" role="dialog" tabindex="-1" aria-label="${escapeHtml(detail.label)}">`
    + `<div class="fd-dcard-h"><span class="fd-dcard-t">${escapeHtml(detail.label)}<span class="fd-dcard-from">${escapeHtml(split(row).verdict)}</span></span>`
    + `<button type="button" class="fd-dcard-x" data-fd-rail-act="close" aria-label="Close" title="Close"><i class="ph ph-x"></i></button></div>`
    + `<div class="fd-dcard-b" tabindex="0">${renderTextBlock(detail.body_md)}</div></div>`;
}

/** The cards of a row unfolded inside it, in the order the message defines its details. */
function inlineCards(row: FeedRow, h: FeedHtmlCtx): string {
  if (!h.inline) return "";
  return (row.details ?? []).filter((d) => h.details.has(detailKey(row.key, d.id))).map((d) => detailCardHtml(row, d, true)).join("");
}

/** The picture a reply was shown with on its question card: it opens and closes with the row. */
export function replyPictureHtml(row: FeedRow, chat: string | null): string {
  if (!row.replyPreview) return "";
  const doc = previewDocument(inlineLocalImages(row.replyPreview, chat ?? undefined, row.key));
  return `<div class="fd-pic"><div class="fd-pic-in"><iframe class="fd-pic-frame" sandbox="" tabindex="-1" aria-hidden="true" loading="lazy" srcdoc="${escapeHtml(doc)}"></iframe></div></div>`;
}

/** One row. The edge colour is the kind; a row behind the eye loses it and says why. */
export function rowHtml(row: FeedRow, h: FeedHtmlCtx): string {
  const { verdict, body } = split(row);
  const open = h.open.has(row.key);
  const off = row.reason !== null;
  const ctxOpen = h.ctxOpen.has(row.key);
  const plain = plainOf(body);
  const chat = row.writer.id ?? h.sessionId;
  const time = timeOf(row.at);
  const act = off
    ? `<button type="button" class="fd-act fd-restore" data-act="fd-restore" title="Bring it back" aria-label="Bring it back"><i class="ph ph-arrow-counter-clockwise"></i></button>`
    : row.live ? "" : `<button type="button" class="fd-act fd-x" data-act="fd-x" title="Dismiss" aria-label="Dismiss"><i class="ph ph-x"></i></button>`;
  const reply = off ? "" : `<button type="button" class="fd-act fd-reply" data-act="fd-reply" title="Reply (R)" aria-label="Reply" aria-keyshortcuts="R"><i class="ph ph-arrow-bend-up-left"></i></button>`;
  const spin = row.live ? `<i class="ph ph-circle-notch fd-spin" title="Checking" aria-label="Checking"></i>` : "";
  const earlier = row.earlier > 0 ? `<div class="fd-earlier">+${row.earlier} earlier from this turn</div>` : "";
  const drafts = row.kind === "draft" ? `<button type="button" class="fd-open-drafts" data-act="fd-drafts" data-id="${escapeHtml(row.draftId ?? "")}"><i class="ph ph-arrow-square-out"></i>Open in Drafts</button>` : "";
  const resolved = isUnseenCleared(row);
  const reason = off || resolved ? `<span class="fd-reason">${escapeHtml((off ? row.reason : row.cleared) ?? "")}</span>` : "";
  const cls = ["fd-row", "mc-card", open ? "is-open" : "", off ? "is-off" : "", resolved ? "is-resolved" : "", row.live ? "is-live" : ""].filter(Boolean).join(" ");
  const textHtml = body.trim()
    ? `<div class="fd-body"><div class="fd-text">${open ? linkDetails(renderMarkdown(body), row, h.details) : escapeHtml(plain)}</div></div>`
    : "";
  return `<div class="fd-item" data-fd-item="${escapeHtml(row.key)}"><div class="${cls}" role="listitem" tabindex="0" data-fd-key="${escapeHtml(row.key)}" data-tone="${off ? "border" : row.tone}" data-kind="${row.kind}"${chatMenuAttr(chat)} aria-label="${escapeHtml(verdict || "Message")}">`
    + `<div class="fd-top"><span class="fd-verdict">${escapeHtml(verdict)}</span>${reason}<span class="fd-meta">${spin}<time class="fd-at"${row.at ? ` title="${escapeHtml(new Date(row.at).toLocaleString())}"` : ""}>${escapeHtml(time)}</time><span class="fd-acts">${reply}${act}</span></span></div>`
    + `${textHtml}${replyPictureHtml(row, chat)}${open ? inlineCards(row, h) : ""}${earlier}${drafts}${openPreviewRowBtnHtml(row, h)}${row.kind === "preview" ? previewHtml(row, h) : ""}`
    + (noContext(row, h.ctx.get(row.key)) ? "" : `<div class="fd-ctx${ctxOpen ? " is-open" : ""}"><button type="button" class="fd-ctx-t" data-act="fd-ctx" aria-expanded="${ctxOpen}"><span>Context</span><i class="ph ph-caret-down"></i></button>`
      + `<div class="fd-ctx-w"><div class="fd-ctx-in">${ctxOpen ? ctxBodyHtml(row, h.ctx.get(row.key), h) : ""}</div></div></div>`)
    + `</div></div>`;
}

/** The ordered list: rows with a day divider where the day changes, once the rows span days. */
export interface FeedListItem {
  /** A row key, or `day:<label>` for a divider. */
  key: string;
  html: string;
}

export function listItems(rows: readonly FeedRow[], h: FeedHtmlCtx, spans: boolean): FeedListItem[] {
  const out: FeedListItem[] = [];
  let day = "";
  for (const row of rows) {
    if (spans && row.at > 0) {
      const label = dayLabel(row.at, h.now);
      if (label !== day) {
        day = label;
        out.push({ key: `day:${label}`, html: `<div class="fd-item" data-fd-item="day:${escapeHtml(label)}" role="presentation"><div class="fd-day">${escapeHtml(label)}</div></div>` });
      }
    }
    out.push({ key: row.key, html: rowHtml(row, h) });
  }
  return out;
}

/** The header strip's content: the title, Recap & dismiss (dimmed with nothing to dismiss) and the eye. */
export function headHtml(eye: boolean, hiddenCount: number, canRecap: boolean): string {
  const eyeBtn = hiddenCount > 0 || eye
    ? `<button type="button" class="fd-eye" data-act="fd-eye" aria-pressed="${eye}" title="${eye ? "Hide dismissed rows" : `Show ${hiddenCount} dismissed`}" aria-label="${eye ? "Hide dismissed rows" : "Show dismissed rows"}"><i class="ph ${eye ? "ph-eye" : "ph-eye-slash"}"></i></button>`
    : "";
  return `<h4 class="cdash-h fd-h"><i class="ph ph-chats-teardrop"></i><span class="cdash-h-t">Feed</span></h4>`
    + `<button type="button" class="fd-all" data-act="fd-all" title="Recap these messages, then dismiss them"${canRecap ? "" : " disabled"}><i class="ph ph-list-checks"></i>Recap &amp; dismiss</button>${eyeBtn}`;
}

/** The card's fixed frame: the header strip and the list's host. */
export function frameHtml(eye: boolean, hiddenCount: number): string {
  return `<div class="fd-head">${headHtml(eye, hiddenCount, false)}</div><div class="fd-list" role="list"></div>`;
}
