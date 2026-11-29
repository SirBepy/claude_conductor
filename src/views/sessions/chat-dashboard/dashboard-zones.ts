// One renderer per dashboard zone (src/shared/chat/dashboard/dashboard-model.ts
// says what each zone holds). Typed against ZoneId, so a zone added to the
// model's ZONES without a renderer here fails typecheck. Every card inside a
// zone is the transcript's own renderMessage output, so a card reads the same
// in both views; only the zone frames and the strip are dashboard markup.

import { escapeHtml } from "../../../shared/escape-html";
import { localTime } from "../../../shared/formatters";
import { renderBlocks, renderMessage } from "../../../shared/chat/chat-transforms";
import { stripAuqAnswerBlock, stripAuqExtraBlock } from "../../../shared/chat/chat-event-to-message";
import type { RenderedMessage } from "../../../shared/chat/chat-classifiers";
import { type AttachTab, type DashImage, type StripState, type ZoneId, type ZoneState } from "../../../shared/chat/dashboard/dashboard-model";
import { initialPlanUi, renderPlan, type PlanUi } from "./plan-card";
import { renderDone } from "./done-card";
import { plainUserText } from "../../../shared/chat/dashboard/answers-model";
import { basename } from "../../../shared/path-utils";
import type { LinkItem } from "../../../shared/chat/dashboard/links-model";
import type { PreviewMeta } from "../../../types/ipc.generated";
import type { SubCounts } from "../../../shared/chat/dashboard/subs-model";
import { trackerOfUrl, trackerSvg } from "../../../shared/tracker-icons";

/** The quick-view buttons in the Attachments card. */
export const QUICK_VIEWS = [
  { id: "plan", label: "Bigger plan", icon: "ph-map-trifold", none: "No bigger plan yet" },
  { id: "decided", label: "Decided", icon: "ph-seal-check", none: "Nothing decided yet" },
  { id: "memory", label: "Project memory", icon: "ph-brain", none: "No project memory yet" },
] as const;
export type QuickViewId = (typeof QUICK_VIEWS)[number]["id"];

/** What the dashboard remembers between derives. In memory only: none of it
 *  needs to survive a reload (each is one click to redo). */
export interface DashUi extends PlanUi {
  /** Index into the strip's messages Joe picked from "N earlier", or null for the latest. */
  stripPick: number | null;
  stripExpanded: boolean;
  earlierOpen: boolean;
  /** The Previews tab's "N more by other chats" fold is open. */
  pvOthersOpen: boolean;
  /** Key of the Done task whose details are open, or null. */
  doneOpen: string | null;
  /** Id of the finished sub whose finish card is open under its row, or null. */
  doneCard: string | null;
  /** Sub ids Joe dismissed from the Done card that are still animating out. */
  doneLeaving: Set<string>;
  /** The Attachments tab Joe picked, or null for the default (the first tab with
   *  something in it, Previews first). Lives here, not in the card's HTML, so a
   *  redraw keeps it. */
  linksTab: AttachTab | null;
}

export function initialUi(): DashUi {
  return { ...initialPlanUi(), stripPick: null, stripExpanded: false, earlierOpen: false, pvOthersOpen: false, doneOpen: null, doneCard: null, doneLeaving: new Set(), linksTab: null };
}

export interface ZoneCtx {
  ui: DashUi;
  /** The chat's status line is running (or holding messages): the Plan card
   *  hosts it, so its idle footer is left out. */
  busy: boolean;
  /** When the view saw the last turn end (ms): the idle footer's "since". */
  idleAt?: number | null;
  /** The chat's unfinished subs by state, or null when it has none (the Plan card's foot counts them). */
  subs?: SubCounts | null;
  /** Whether each quick view has anything to read; a view not listed has not
   *  been looked up yet and draws as if it has. */
  quick?: Partial<Record<QuickViewId, boolean>>;
  /** The name a Previews tab group is labelled with, by the chat that pushed it. */
  previewOwner?: (sessionId: string) => string;
  /** The context chip a finished sub ended with, "" until it has been read. */
  ctxChip?: (subId: string) => string;
  /** Percent of its window a finished sub ended with, null until it has been read. */
  ctxPct?: (subId: string) => number | null;
  /** The chat this dashboard shows: names the asker on the Plan card's missed-question lines. */
  chat?: { id: string; name: string } | null;
}

// renderMessage is the costly part of a derive pass and a row object is
// replaced, never mutated, when it changes, so the HTML is cached per object.
const cardCache = new WeakMap<RenderedMessage, string>();
export function cardHtml(m: RenderedMessage): string {
  let html = cardCache.get(m);
  if (html === undefined) {
    html = renderMessage(m);
    cardCache.set(m, html);
  }
  return html;
}

const head = (icon: string, title: string, extra = ""): string =>
  `<h4 class="cdash-h"><i class="ph ${icon}"></i><span class="cdash-h-t">${escapeHtml(title)}</span>${extra}</h4>`;

function stampOf(m: RenderedMessage): string {
  if (!m.ts) return "";
  const ms = m.ts < 1e10 ? m.ts * 1000 : m.ts;
  return localTime(new Date(ms));
}

// ---- Joe's message strip -----------------------------------------------------------

export { plainUserText };

export function renderStrip(strip: StripState | null, ui: DashUi): string {
  if (!strip) return "";
  const msgs = strip.messages;
  const idx = ui.stripPick !== null && ui.stripPick < msgs.length ? ui.stripPick : msgs.length - 1;
  const m = msgs[idx]!;
  const earlier = msgs.length - 1;
  const stamp = stampOf(m);
  const body = renderBlocks(stripAuqExtraBlock(stripAuqAnswerBlock(m.content ?? [])), true, true);
  const back = idx !== msgs.length - 1
    ? `<button type="button" class="cdash-strip-btn" data-act="strip-latest">Back to latest</button>` : "";
  const more = earlier > 0
    ? `<button type="button" class="cdash-strip-btn${ui.earlierOpen ? " on" : ""}" data-act="strip-earlier" aria-expanded="${ui.earlierOpen}"><i class="ph ph-clock-counter-clockwise"></i>${earlier} earlier</button>` : "";
  const list = ui.earlierOpen && earlier > 0
    ? `<div class="cdash-pop" role="listbox">${msgs.map((x, i) => `<button type="button" class="cdash-pop-row${i === idx ? " on" : ""}" data-act="strip-pick" data-i="${i}"><span class="cdash-pop-t">${escapeHtml(plainUserText(x))}</span>${stampOf(x) ? `<em>${escapeHtml(stampOf(x))}</em>` : ""}</button>`).reverse().join("")}</div>`
    : "";
  return `<div class="cdash-strip-row"><span class="cdash-strip-l"><i class="ph ph-user"></i>You${stamp ? `<em>${escapeHtml(stamp)}</em>` : ""}</span>`
    + `<div class="cdash-strip-msg${ui.stripExpanded ? " open" : ""}" data-act="strip-expand" role="button" tabindex="0" title="${ui.stripExpanded ? "Click to clamp" : "Click to show it all"}"><div class="cdash-strip-text">${body}</div></div>`
    + `${back}${more}</div>${list}`;
}

// ---- Zones -------------------------------------------------------------------------

/** A fixed host: the Feed (feed-card.ts) draws its header strip and rows inside it and keeps open
 *  rows, folds and exit animations across a re-derive. The zone's frame is the card itself. */
function renderFeed(): string {
  return `<section class="cdash-zone cdash-card cdash-feed"><div class="fd-host"></div></section>`;
}

/** The clock alone for today, the day and clock for an earlier one. */
export function whenLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const clock = localTime(d);
  if (d.toDateString() === new Date(now).toDateString()) return clock;
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const day = d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
  return `${day}, ${clock}`;
}

/** The full date and time of a finish, for the opened Done row: "19 Nov, 6:26 pm" (the year only
 *  when it is not this one). The locale picks the day/month order and the 12 or 24 hour clock. */
export function fullWhenLabel(ms: number, now = Date.now()): string {
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Date(ms).toLocaleString(undefined, {
    ...(sameYear ? {} : { year: "numeric" }), day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
  });
}

function renderPlanZone(s: ZoneState<"plan">, ctx: ZoneCtx): string {
  return renderPlan(s, { ui: ctx.ui, busy: ctx.busy, idleAt: ctx.idleAt ?? null, subs: ctx.subs ?? null, card: cardHtml, chat: ctx.chat ?? null });
}

const LINK_ICON: Record<LinkItem["kind"], string> = {
  pr: "ph-git-pull-request",
  ci: "ph-play-circle",
  ticket: "ph-ticket",
  link: "ph-link-simple",
  draft: "ph-git-pull-request",
};

/** The same chip markup file-refs.ts builds, so the dashboard's click handler
 *  for file refs (which opens Code mode or the editor) serves it unchanged. */
export function fileChipHtml(path: string, extra = ""): string {
  const folder = /[\\/]$/.test(path);
  return `<span class="file-ref" tabindex="0" role="button" data-path="${escapeHtml(path)}" title="${escapeHtml(path)}"><i class="ph ${folder ? "ph-folder" : "ph-file"}"></i><span class="file-ref-name">${escapeHtml(basename(path))}</span></span>${extra}`;
}

function quickButtons(ctx: ZoneCtx): string {
  return `<div class="cdash-qv" role="group" aria-label="Quick views">${QUICK_VIEWS.map((q) => {
    const none = ctx.quick?.[q.id] === false;
    return `<button type="button" class="cdash-qv-btn${none ? " is-none" : ""}" data-act="quick-view" data-view="${q.id}" title="${escapeHtml(none ? q.none : q.label)}"><i class="ph ${q.icon}"></i>${escapeHtml(q.label)}</button>`;
  }).join("")}</div>`;
}

function linkRow(l: LinkItem): string {
  const host = l.url ? (() => { try { return new URL(l.url).hostname.replace(/^www\./, ""); } catch { return ""; } })() : "draft";
  const mark = l.kind === "ticket" && l.url ? trackerOfUrl(l.url) : null;
  const inner = `${mark ? trackerSvg(mark, "cdash-tk") : `<i class="ph ${LINK_ICON[l.kind]}"></i>`}<span class="cdash-lname">${escapeHtml(l.label)}</span><span class="cdash-lsub">${escapeHtml(host)}</span>`;
  return l.url
    ? `<a class="cdash-link cdash-lrow" href="${escapeHtml(l.url)}" title="${escapeHtml(l.url)}" data-link-kind="${l.kind}">${inner}</a>`
    : `<span class="cdash-link cdash-lrow is-draft" data-link-kind="${l.kind}">${inner}</span>`;
}

function fileRow(f: { path: string; touched: boolean }): string {
  // The name only: the chip's title carries the full path.
  return `<div class="cdash-lrow cdash-frow">${fileChipHtml(f.path, f.touched ? `<i class="ph ph-pencil-simple cdash-touched" title="Edited by the chat"></i>` : "")}</div>`;
}

/** The Attachments card's tabs: what each is called and what its empty list says. */
const TAB_LABEL: Record<AttachTab, string> = { links: "Links", files: "Files", previews: "Previews", images: "Images" };
const TAB_EMPTY: Record<AttachTab, string> = {
  links: "No links yet.",
  files: "No files yet.",
  previews: "This chat made no previews.",
  images: "No images in this chat yet.",
};

/** How many tiles a tab mounts. Each preview row is a live scripted frame plus two IPC calls to
 *  stage, and each image row a decoded picture, so a chat with dozens ends in a row that opens
 *  the panel or the gallery (which list them all) instead of mounting every one. */
const PV_ROWS_MAX = 8;
const IMG_ROWS_MAX = 12;
const PREVIEW_VIEW_W = 1280;

function tabCounts(s: ZoneState<"links">): Record<AttachTab, number> {
  return { links: s.links.length, files: s.files.length, previews: s.previews?.own.length ?? 0, images: s.images.length };
}

/** The tab the card is on: Joe's pick while it still exists, else the first tab with something in it. */
export function activeAttachTab(s: ZoneState<"links">, picked: AttachTab | null): AttachTab {
  if (picked && s.tabs.includes(picked)) return picked;
  const count = tabCounts(s);
  return s.tabs.find((t) => count[t] > 0) ?? s.tabs[0] ?? "links";
}

/** Clock time, not "5m ago": the card redraws only when its HTML changes, and a
 *  ticking age would rebuild (and reload) every preview frame once a minute. */
function pvStamp(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : localTime(d);
}

/** One preview as a row: a live miniature of its page (chat-dashboard.ts's mount stages it), the
 *  title and a muted time. The row opens the preview panel on it. */
function previewRow(m: PreviewMeta): string {
  const meta = m.created_at ? pvStamp(m.created_at) : "";
  return `<button type="button" class="cdash-lrow cdash-prow" data-act="open-preview" data-slug="${escapeHtml(m.slug)}" title="${escapeHtml(m.title)}: open in the preview panel">`
    + `<span class="cdash-pv-tile is-thumb" data-pv-id="${escapeHtml(m.id)}" data-pv-version="${m.version}" style="--pv-w:${PREVIEW_VIEW_W}px"><iframe class="cdash-pv-frame" sandbox="allow-scripts" tabindex="-1" aria-hidden="true"></iframe></span>`
    + `<span class="cdash-lname">${escapeHtml(m.title)}</span>${meta ? `<span class="cdash-lmeta">${escapeHtml(meta)}</span>` : ""}</button>`;
}

function previewRows(items: readonly PreviewMeta[]): string {
  const shown = items.slice(0, PV_ROWS_MAX).map(previewRow).join("");
  const rest = items.length - PV_ROWS_MAX;
  return shown + (rest > 0
    ? `<button type="button" class="cdash-lrow cdash-lmore" data-act="open-preview" data-slug="${escapeHtml(items[PV_ROWS_MAX]!.slug)}" title="Open the rest in the preview panel"><i class="ph ph-arrow-square-out"></i>${rest} more in the preview panel</button>` : "");
}

/** A tab with nothing in it: its one-line note, or nothing at all where the card is
 *  drawn quiet (the opened sub view, which says nothing the empty list does not). */
const none = (tab: AttachTab, quiet: boolean): string => (quiet ? "" : `<p class="cdash-lnone">${TAB_EMPTY[tab]}</p>`);

function previewsTab(s: ZoneState<"links">, ctx: ZoneCtx, quiet: boolean): string {
  const p = s.previews;
  if (!p) return none("previews", quiet);
  const open = ctx.ui.pvOthersOpen;
  const own = p.own.length > 0 ? previewRows(p.own) : none("previews", quiet);
  const fold = p.otherCount > 0
    ? `<button type="button" class="cdash-pv-others" data-act="pv-others" aria-expanded="${open}"><i class="ph ph-stack"></i>${p.otherCount} more by other chats<i class="ph ${open ? "ph-caret-up" : "ph-caret-down"}"></i></button>`
      + (open ? p.others.map((g) => {
        const by = ctx.previewOwner?.(g.owner) ?? "Another chat";
        return `<div class="cdash-pv-group"><div class="cdash-pv-owner">${escapeHtml(by)}</div>${previewRows(g.items)}</div>`;
      }).join("") : "")
    : "";
  return own + fold;
}

/** One image as a row: a small picture (chat-dashboard.ts's mount points it at the bytes), what it is
 *  and who it came from. The row opens the same gallery a picture in the Messages view does. */
function imageRow(img: DashImage): string {
  return `<button type="button" class="cdash-lrow cdash-irow" data-act="open-image" data-index="${img.index}" title="${escapeHtml(img.title)}: open in the gallery">`
    + `<span class="cdash-ithumb"><img alt="" decoding="async" data-gimg="${img.index}" data-size="${img.size}"></span>`
    + `<span class="cdash-lname">${escapeHtml(img.title)}</span><span class="cdash-lmeta">${escapeHtml(img.label)}</span></button>`;
}

function imagesTab(s: ZoneState<"links">, quiet: boolean): string {
  if (s.images.length === 0) return none("images", quiet);
  const shown = s.images.slice(0, IMG_ROWS_MAX).map(imageRow).join("");
  const rest = s.images.length - IMG_ROWS_MAX;
  return shown + (rest > 0
    ? `<button type="button" class="cdash-lrow cdash-lmore" data-act="open-image" data-index="${s.images[IMG_ROWS_MAX]!.index}" title="Open the rest in the gallery"><i class="ph ph-images"></i>${rest} more in the gallery</button>` : "");
}

/** Attachments: one scrollable list at a time, a tab for each of Previews, Images, Files and
 *  Links, a fixed height whatever the tab holds. The card opens on Joe's pick, else on the first tab with something in it (Previews
 *  first). A tab with nothing in it stays, muted, so the tabs never
 *  move. */
function renderLinks(s: ZoneState<"links">, ctx: ZoneCtx): string {
  const count = tabCounts(s);
  const total = count.links + count.files + count.previews + count.images;
  return `<section class="cdash-zone cdash-card cdash-links">${head("ph-paperclip", "Attachments", total > 0 ? `<span class="cdash-count">${total}</span>` : "")}`
    + `${attachTabs(s, ctx)}${quickButtons(ctx)}</section>`;
}

/** The tab strip and the list under it: the Attachments card's body, also drawn in the opened sub
 *  view (sub-peek.ts, `quiet`: no empty-list sentences). */
export function attachTabs(s: ZoneState<"links">, ctx: ZoneCtx, quiet = false): string {
  const tab = activeAttachTab(s, ctx.ui.linksTab);
  const count = tabCounts(s);
  const tabBtn = (id: AttachTab): string =>
    `<button type="button" class="cdash-ltab${tab === id ? " on" : ""}${count[id] === 0 ? " is-empty" : ""}" role="tab" aria-selected="${tab === id}" tabindex="${tab === id ? 0 : -1}" data-act="links-tab" data-tab="${id}">${TAB_LABEL[id]}<span class="cdash-lcount">${count[id]}</span></button>`;
  const list = tab === "links" ? (s.links.length > 0 ? s.links.map(linkRow).join("") : none("links", quiet))
    : tab === "files" ? (s.files.length > 0 ? s.files.map(fileRow).join("") : none("files", quiet))
    : tab === "previews" ? previewsTab(s, ctx, quiet)
    : imagesTab(s, quiet);
  return `<div class="cdash-ltabs" role="tablist">${s.tabs.map(tabBtn).join("")}</div>`
    + `<div class="cdash-llist" role="tabpanel" data-tab="${tab}">${list}</div>`;
}

function renderChanges(s: ZoneState<"changes">): string {
  const rows = s.files.map((f) => `<div class="cdash-change">${fileChipHtml(f.path)}<em>${f.edits} ${f.edits === 1 ? "edit" : "edits"}</em></div>`).join("");
  return `<section class="cdash-zone cdash-card cdash-changes">${head("ph-git-diff", "Changes", `<span class="cdash-count">${s.files.length} ${s.files.length === 1 ? "file" : "files"}</span>`)}${rows}</section>`;
}

/** Done: what the chat's subs finished, one row per task (done-card.ts). Clear all
 *  dismisses every task at once. */
function renderDoneZone(s: ZoneState<"done">, ctx: ZoneCtx): string {
  // A main chat's Done card owns its DOM inside a fixed host (done-lines-card.ts), like Plan's `.pf-host`:
  // a re-derive never rebuilds the card, the opened line or the popup's anchor.
  if (s.lines) return `<section class="cdash-zone cdash-card cdash-done is-lines"><div class="dl-host"></div></section>`;
  const count = `<span class="cdash-count">${s.tasks.length}</span>`;
  const clear = `<button type="button" class="dn-clear" data-act="done-clear">Clear all</button>`;
  return `<section class="cdash-zone cdash-card cdash-done">${head("ph-check-circle", "Done", count + clear)}`
    + renderDone(s, {
      open: ctx.ui.doneOpen,
      card: ctx.ui.doneCard,
      leaving: ctx.ui.doneLeaving,
      cardHtml,
      ctxChip: ctx.ctxChip ?? (() => ""),
      ctxPct: ctx.ctxPct ?? (() => null),
      when: (ms) => whenLabel(ms),
      full: (ms) => fullWhenLabel(ms),
    })
    + `</section>`;
}

/** A fixed host like the Feed's: the Subchats card (subs-card.ts) draws inside it,
 *  so a re-derive never replaces the avatars under Joe's pointer or wipes the
 *  message he is typing to a sub. */
function renderSubchats(): string {
  return `<section class="cdash-zone cdash-card cdash-subs">${head("ph-users-three", "Subchats")}<div class="sx-host"></div></section>`;
}

/** A fixed host like the Feed's: the Autopilot picks card (picks-card.ts) draws
 *  inside it, so a re-derive never wipes the overrule box Joe is typing into. */
function renderPicks(): string {
  return `<section class="cdash-zone cdash-card cdash-picks">${head("ph-seal-question", "Autopilot picks")}<div class="pk-host"></div></section>`;
}

/** A fixed host like the Feed's: the Test progress card (test-progress-card.ts) patches its
 *  bars and counts in place inside it, so a tick of the numbers replays no motion. */
function renderTests(): string {
  return `<section class="cdash-zone cdash-card cdash-tests">${head("ph-test-tube", "Tests")}<div class="tp-host"></div></section>`;
}

export const ZONE_VIEWS: { [K in ZoneId]: (state: ZoneState<K>, ctx: ZoneCtx) => string } = {
  feed: renderFeed,
  picks: renderPicks,
  plan: renderPlanZone,
  tests: renderTests,
  done: renderDoneZone,
  subchats: renderSubchats,
  links: renderLinks,
  changes: renderChanges,
};

export function renderZone<K extends ZoneId>(id: K, state: ZoneState<K>, ctx: ZoneCtx): string {
  return (ZONE_VIEWS[id] as (s: ZoneState<K>, c: ZoneCtx) => string)(state, ctx);
}
