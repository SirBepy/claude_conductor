// HTML builders for the Backlog panel: the list column, the reader and its
// footer. Strings only; backlog-panel.ts owns state, events and the DOM writes.
// Markdown goes through an injected renderer so these stay testable without
// the chat pipeline's dependencies.

import { escapeHtml as esc } from "../../../shared/escape-html";
import { isDueHit } from "./due-highlight";
import type { AiTodoDoc, AiTodoEntry } from "../../../types/ipc.generated";
import {
  UNPLANNED_LABEL, metaLine, readerSections, readerWhy, worthDots, type ListGroup,
} from "./backlog-model";
import { repoOfTodo, startLabel, todoKey, type RepoChip } from "./backlog-group";

export type MarkdownFn = (md: string) => string;

export interface ListCtx {
  selectedId: string | null;
  /** Rows and plan headings show a drag grip and can be picked up. */
  draggable: boolean;
  /** The project folder the list shows, which the Due card's highlight is keyed by.
   *  A row of a group's merged list uses its own repo's folder instead. */
  cwd: string | null;
}

/** The little repo name on a row or in the reader: which repo of the group a todo lives in. */
function repoTagHtml(t: AiTodoEntry, cls: string): string {
  const r = repoOfTodo(t);
  return r
    ? `<span class="${cls}" title="Todo in ${esc(r.name)}"><i class="ph ph-git-branch" aria-hidden="true"></i><span class="bl-repo-n">${esc(r.name)}</span></span>`
    : "";
}

/** The filter chips above a group's list: All repos, then one per repo with its todo count. */
export function repoBarHtml(chips: RepoChip[], activeId: string | null): string {
  return (
    `<div class="bl-repos" role="group" aria-label="Filter by repo">` +
    chips
      .map((c) => {
        const on = c.repoId === activeId;
        return (
          `<button type="button" class="bl-repo-chip${on ? " is-on" : ""}" data-bl-act="repo" data-bl-repo="${c.repoId == null ? "" : esc(c.repoId)}" aria-pressed="${on}">` +
          `<span class="bl-repo-chip-n">${esc(c.label)}</span><span class="bl-repo-chip-c">${c.count}</span></button>`
        );
      })
      .join("") +
    `</div>`
  );
}

export function listHtml(groups: ListGroup[], ctx: ListCtx): string {
  return groups.map((g) => groupHtml(g, ctx)).join("");
}

/** The search box above the list: the field, its clear button, and (where the
 *  daemon can read this machine's `done/` folder) the Include archived switch. */
export function searchBarHtml(opts: { query: string; includeArchived: boolean; canArchive: boolean }): string {
  return (
    `<div class="bl-search">` +
    `<label class="bl-search-field"><i class="ph ph-magnifying-glass" aria-hidden="true"></i>` +
    `<input class="bl-search-input" type="text" value="${esc(opts.query)}" placeholder="Search todos" aria-label="Search todos" autocomplete="off" spellcheck="false">` +
    `<button type="button" class="bl-icon bl-search-clear" data-bl-act="search-clear" title="Clear search" aria-label="Clear search"${opts.query ? "" : " hidden"}><i class="ph ph-x"></i></button>` +
    `</label>` +
    (opts.canArchive
      ? `<div class="bl-search-arch" title="Also look in finished todos (the done folder)"><span>Include archived</span>` +
        `<label class="switch"><input type="checkbox" class="bl-search-arch-in" aria-label="Include archived"${opts.includeArchived ? " checked" : ""}><span class="slider"></span></label></div>`
      : "") +
    `</div>`
  );
}

/** Archived search hits, under their own heading so they never read as backlog. */
export function archivedGroupHtml(rows: AiTodoEntry[], truncated: boolean, selectedId: string | null): string {
  if (rows.length === 0) return "";
  const items = rows
    .map((t) => {
      const key = todoKey(t);
      const on = key === selectedId;
      return (
        `<button type="button" class="bl-row is-archived${on ? " is-on" : ""}" data-bl-id="${esc(key)}" data-bl-archived aria-pressed="${on}">` +
        `<span class="bl-row-m"><span class="bl-title">${esc(t.title)}</span>` +
        `<span class="bl-meta"><i class="ph ph-archive" aria-hidden="true"></i><span>${esc(t.id)} · archived</span>${repoTagHtml(t, "bl-repo")}</span></span></button>`
      );
    })
    .join("");
  return (
    `<section class="bl-group is-archived-group">` +
    `<header class="bl-group-h"><span class="bl-group-name">Archived</span><span class="bl-group-n">${rows.length}${truncated ? "+" : ""}</span></header>` +
    `<div class="bl-group-items">${items}</div>` +
    (truncated ? `<p class="bl-quiet bl-more">Showing the newest ${rows.length}. Narrow the search to see the rest.</p>` : "") +
    `</section>`
  );
}

function groupHtml(g: ListGroup, ctx: ListCtx): string {
  const planned = g.name != null;
  const label = planned ? g.name! : UNPLANNED_LABEL;
  const grip = planned && ctx.draggable ? `<i class="ph ph-dots-six-vertical bl-grip" aria-hidden="true"></i>` : "";
  return (
    `<section class="bl-group${planned ? "" : " is-unplanned"}" data-group="${planned ? esc(g.name!) : ""}" data-planned="${planned}">` +
    `<header class="bl-group-h"${planned && ctx.draggable ? ` data-bl-group-grab` : ""}>${grip}<span class="bl-group-name">${esc(label)}</span>` +
    `<span class="bl-group-n">${g.items.length}</span></header>` +
    `<div class="bl-group-items">${g.items.map((t) => rowHtml(t, ctx)).join("")}<div class="bl-group-end"></div></div>` +
    `</section>`
  );
}

function rowHtml(t: AiTodoEntry, ctx: ListCtx): string {
  const key = todoKey(t);
  const on = key === ctx.selectedId;
  const own = repoOfTodo(t)?.cwd ?? ctx.cwd;
  const hit = own !== null && isDueHit(t.id, own);
  // A claimed row swaps the origin dot for the live pulse: both are one glyph slot.
  const mark = t.claimed
    ? `<span class="bl-pulse" title="A chat is on it"></span>`
    : `<span class="bl-dot ${t.origin === "dev" ? "dev" : "ai"}" title="${t.origin === "dev" ? "Joe's" : "AI-written"}"></span>`;
  const grip = ctx.draggable ? `<i class="ph ph-dots-six-vertical bl-grip" aria-hidden="true"></i>` : "";
  return (
    `<button type="button" class="bl-row${on ? " is-on" : ""}${hit ? " is-hit" : ""}" data-bl-id="${esc(key)}" aria-pressed="${on}">` +
    `${grip}<span class="bl-row-m"><span class="bl-title">${esc(t.title)}</span>` +
    `<span class="bl-meta">${mark}<span>${esc(metaLine(t))}</span>${repoTagHtml(t, "bl-repo")}</span></span></button>`
  );
}

export interface ReaderCtx {
  md: MarkdownFn;
  /** Footer shown: desktop, chat hosted on this machine. */
  actions: boolean;
  /** Plan group names for the move select, in plan order. */
  groups: string[];
  /** A finished todo from `done/`: marked as such, and it has no footer (the
   *  actions move, archive and start work on the live backlog). */
  archived?: boolean;
}

export function readerHtml(doc: AiTodoDoc, ctx: ReaderCtx): string {
  const e = doc.entry;
  const why = readerWhy(doc);
  const dots = worthDots(e.worth);
  const origin = e.origin === "dev"
    ? `<span class="bl-tag bl-tag-dev"><i class="ph ph-user"></i>Joe</span>`
    : `<span class="bl-tag"><i class="ph ph-sparkle"></i>AI</span>`;
  const meta =
    (ctx.archived ? `<span class="bl-tag bl-tag-archived"><i class="ph ph-archive"></i>Archived</span>` : "") +
    (repoOfTodo(e) ? `<span class="bl-tag bl-tag-repo"><i class="ph ph-git-branch"></i>${esc(repoOfTodo(e)!.name)}</span>` : "") +
    (e.claimed ? `<span class="bl-tag bl-tag-live"><span class="bl-pulse"></span>A chat is on it</span>` : "") +
    origin +
    `<span class="bl-id">${esc(e.id)}</span>` +
    (e.complexity ? `<span class="bl-cx">${esc(e.complexity.toLowerCase())}</span>` : "") +
    (dots
      ? `<span class="bl-worth" title="worth ${e.worth}/10">${"<i></i>".repeat(dots.on)}${"<i class=\"off\"></i>".repeat(dots.total - dots.on)}</span>`
      : "");
  const sections = readerSections(doc.sections)
    .map((s) => `<details class="bl-sec"${s.open ? " open" : ""}><summary><i class="ph ph-caret-right bl-sec-caret" aria-hidden="true"></i>${esc(s.label)}</summary><div class="bl-md">${ctx.md(s.markdown)}</div></details>`)
    .join("");
  const body =
    `<div class="bl-doc">` +
    `<div class="bl-doc-meta">${meta}</div>` +
    `<h2 class="bl-doc-title">${esc(e.title)}</h2>` +
    (e.summary ? `<p class="bl-summary">${esc(e.summary)}</p>` : "") +
    (why ? `<div class="bl-why"><span class="bl-why-label">Why</span><div class="bl-md">${ctx.md(why)}</div></div>` : "") +
    sections +
    `</div>`;
  return body + (ctx.actions && !ctx.archived ? footerHtml(e, ctx.groups) : "");
}

/** Move select's value for the unplanned group; a heading cannot be empty, so "" is free. */
export const UNPLANNED_VALUE = "";

function footerHtml(e: AiTodoEntry, groups: string[]): string {
  const options =
    groups.map((g) => `<option value="${esc(g)}"${e.group === g ? " selected" : ""}>${esc(g)}</option>`).join("") +
    `<option value="${UNPLANNED_VALUE}"${e.group == null ? " selected" : ""}>${UNPLANNED_LABEL}</option>`;
  const archiveTitle = e.claimed ? ` disabled title="A chat is working on it"` : ` title="Move to done"`;
  return (
    `<div class="bl-archive" data-bl-archive hidden>` +
    `<textarea class="bl-note" rows="2" placeholder="Note for the done file (optional), e.g. why it is no longer needed"></textarea>` +
    `<div class="bl-archive-row"><button type="button" class="bl-btn" data-bl-act="archive-cancel">Cancel</button>` +
    `<button type="button" class="bl-btn bl-btn-primary" data-bl-act="archive-go"><i class="ph ph-archive"></i>Archive</button></div></div>` +
    `<div class="bl-actions">` +
    `<button type="button" class="bl-btn bl-btn-primary" data-bl-act="start"><i class="ph ph-chat-circle-text"></i>${esc(startLabel(e))}</button>` +
    `<label class="bl-move" title="Move to a plan group"><i class="ph ph-stack"></i><select data-bl-act="move" aria-label="Move to group">${options}</select></label>` +
    `<button type="button" class="bl-btn" data-bl-act="archive"${archiveTitle}><i class="ph ph-archive"></i>Archive</button>` +
    `<button type="button" class="bl-icon" data-bl-act="source" title="View source file" aria-label="View source file"><i class="ph ph-file-text"></i></button>` +
    `</div>`
  );
}
