// HTML builders for the Backlog panel: the list column, the filter popover, the
// reader and the todo menu. Strings only; backlog-panel.ts owns state, events
// and the DOM writes. Markdown goes through an injected renderer so these stay
// testable without the chat pipeline's dependencies.

import { escapeHtml as esc } from "../../../shared/escape-html";
import { isDueHit } from "./due-highlight";
import type { AiTodoDoc, AiTodoEntry } from "../../../types/ipc.generated";
import {
  UNPLANNED_LABEL, metaLine, readerSections, readerWhy, type ListGroup,
} from "./backlog-model";
import { repoOfTodo, todoKey, type RepoCount } from "./backlog-group";
import { activeFilterCount, type Difficulty, type Origin, type TodoFilters } from "./backlog-filter";

export type MarkdownFn = (md: string) => string;

export interface ListCtx {
  selectedId: string | null;
  /** Rows and plan headings show a drag grip and can be picked up. */
  draggable: boolean;
  /** The project folder the list shows, which the Due card's highlight is keyed by.
   *  A row of a group's merged list uses its own repo's folder instead. */
  cwd: string | null;
}

const SEP = `<i class="bl-sep" aria-hidden="true"></i>`;

/** What a chat working on a todo reads as, in words: a bare coloured dot meant nothing to anyone. */
const LIVE = `<span class="bl-live">In progress</span>`;

/** The repo a todo of a group lives in, as quiet text; empty outside a group. */
function repoNameHtml(t: AiTodoEntry): string {
  const r = repoOfTodo(t);
  return r ? `<span class="bl-repo" title="Todo in ${esc(r.name)}">${esc(r.name)}</span>` : "";
}

export function listHtml(groups: ListGroup[], ctx: ListCtx): string {
  return groups.map((g) => groupHtml(g, ctx)).join("");
}

// ── Search and filter ──────────────────────────────────────────────────────

/** The search box and the filter button beside it. */
export function searchBarHtml(opts: { query: string; filterCount: number; filterOpen: boolean }): string {
  return (
    `<div class="bl-search">` +
    `<label class="bl-search-field"><i class="ph ph-magnifying-glass" aria-hidden="true"></i>` +
    `<input class="bl-search-input" type="text" value="${esc(opts.query)}" placeholder="Search todos" aria-label="Search todos" autocomplete="off" spellcheck="false">` +
    `<button type="button" class="bl-icon bl-search-clear" data-bl-act="search-clear" title="Clear search" aria-label="Clear search"${opts.query ? "" : " hidden"}><i class="ph ph-x"></i></button>` +
    `</label>` +
    filterButtonHtml(opts.filterCount, opts.filterOpen) +
    `</div>`
  );
}

export function filterButtonHtml(count: number, open: boolean): string {
  return (
    `<button type="button" class="bl-fbtn${count > 0 ? " has" : ""}${open ? " is-on" : ""}" data-bl-act="filter" aria-label="Filter todos" aria-haspopup="true" aria-expanded="${open}" title="${count > 0 ? `Filter (${count} on)` : "Filter"}">` +
    `<i class="ph ph-funnel-simple" aria-hidden="true"></i><span class="bl-fdot"></span></button>`
  );
}

function checkRow(label: string, on: boolean, act: string, value: string, count?: number): string {
  return (
    `<button type="button" class="bl-fopt${on ? " is-on" : ""}" role="menuitemcheckbox" aria-checked="${on}" data-bl-act="${act}" data-bl-v="${esc(value)}">` +
    `<i class="ph ph-check bl-fchk" aria-hidden="true"></i><span class="bl-fopt-n">${esc(label)}</span>` +
    (count == null ? "" : `<span class="bl-fopt-c">${count}</span>`) +
    `</button>`
  );
}

const DIFFICULTIES: ReadonlyArray<[Difficulty, string]> = [["EASY", "Easy"], ["MEDIUM", "Medium"], ["HARD", "Hard"], ["NONE", "Not rated"]];
const ORIGINS: ReadonlyArray<[Origin, string]> = [["dev", "Joe"], ["ai", "AI"]];

/** What the filter button opens. A repo row is an eye you switch on and off; every
 *  other row is a tick. `repos` is null outside a project group. */
export function filterPopoverHtml(f: TodoFilters, repos: RepoCount[] | null, canArchive: boolean): string {
  const repoRows = repos
    ? `<div class="bl-fh">Repos</div>` +
      repos
        .map((r) => {
          const on = !f.hiddenRepos.has(r.repoId);
          return (
            `<button type="button" class="bl-fopt bl-fopt-repo${on ? " is-on" : ""}" role="menuitemcheckbox" aria-checked="${on}" data-bl-act="f-repo" data-bl-v="${esc(r.repoId)}">` +
            `<i class="ph ${on ? "ph-eye" : "ph-eye-slash"} bl-feye" aria-hidden="true"></i><span class="bl-fopt-n">${esc(r.name)}</span><span class="bl-fopt-c">${r.count}</span></button>`
          );
        })
        .join("")
    : "";
  return (
    `<div class="bl-pop" role="menu" aria-label="Filter todos">` +
    repoRows +
    `<div class="bl-fh">Status</div>` +
    checkRow("Not started", !f.hideNotStarted, "f-status", "notStarted") +
    checkRow("In progress", !f.hideRunning, "f-status", "running") +
    `<div class="bl-fh">Difficulty</div>` +
    DIFFICULTIES.map(([v, label]) => checkRow(label, !f.hiddenDifficulty.has(v), "f-diff", v)).join("") +
    `<div class="bl-fh">Written by</div>` +
    ORIGINS.map(([v, label]) => checkRow(label, !f.hiddenOrigin.has(v), "f-origin", v)).join("") +
    (canArchive
      ? `<div class="bl-fh">Search</div>` + checkRow("Look in finished todos", f.includeArchived, "f-arch", "archived")
      : "") +
    (activeFilterCount(f) > 0 ? `<button type="button" class="bl-freset" data-bl-act="f-reset">Reset filters</button>` : "") +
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
        `<button type="button" class="bl-row is-archived${on ? " is-on" : ""}" data-bl-id="${esc(key)}" data-bl-archived aria-pressed="${on}" title="${esc(metaLine(t))}">` +
        `<span class="bl-row-m"><span class="bl-title">${esc(t.title)}</span>` +
        `<span class="bl-sub"><span>Archived</span>${repoNameHtml(t)}</span></span></button>`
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

// ── List ───────────────────────────────────────────────────────────────────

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

/** A row is its title. The id and the difficulty are in its tooltip (and under the
 *  title once it is open); a second line appears only when it has something to say:
 *  a chat is on it, or, in a group, which repo it belongs to. */
function rowHtml(t: AiTodoEntry, ctx: ListCtx): string {
  const key = todoKey(t);
  const on = key === ctx.selectedId;
  const own = repoOfTodo(t)?.cwd ?? ctx.cwd;
  const hit = own !== null && isDueHit(t.id, own);
  const grip = ctx.draggable ? `<i class="ph ph-dots-six-vertical bl-grip" aria-hidden="true"></i>` : "";
  const sub = (t.claimed ? LIVE : "") + repoNameHtml(t);
  return (
    `<button type="button" class="bl-row${on ? " is-on" : ""}${hit ? " is-hit" : ""}" data-bl-id="${esc(key)}" aria-pressed="${on}" title="${esc(metaLine(t))}">` +
    `${grip}<span class="bl-row-m"><span class="bl-title">${esc(t.title)}</span>` +
    (sub ? `<span class="bl-sub">${sub}</span>` : "") +
    `</span></button>`
  );
}

// ── Reader ─────────────────────────────────────────────────────────────────

export interface ReaderCtx {
  md: MarkdownFn;
  /** The todo menu button shown: desktop, chat hosted on this machine. */
  actions: boolean;
  /** A finished todo from `done/`: marked as such, and it has no menu (the
   *  actions move, archive and start work on the live backlog). */
  archived?: boolean;
}

/** Under the title, as plain small text: where the todo lives, which one it is,
 *  how hard, who wrote it. Nothing here is a control. */
function metaHtml(e: AiTodoEntry, archived: boolean): string {
  const parts: string[] = [];
  if (archived) parts.push(`<span>Archived</span>`);
  if (e.claimed) parts.push(LIVE);
  const repo = repoOfTodo(e);
  if (repo) parts.push(`<span class="bl-repo">${esc(repo.name)}</span>`);
  parts.push(`<span class="bl-id">${esc(e.id)}</span>`);
  if (e.complexity) parts.push(`<span>${esc(e.complexity.toLowerCase())}</span>`);
  parts.push(`<span>${e.origin === "dev" ? "from Joe" : "AI-written"}</span>`);
  const worth = e.worth != null ? ` title="worth ${e.worth}/10"` : "";
  return `<div class="bl-doc-meta"${worth}>${parts.join(SEP)}</div>`;
}

export function readerHtml(doc: AiTodoDoc, ctx: ReaderCtx): string {
  const e = doc.entry;
  const why = readerWhy(doc);
  const sections = readerSections(doc.sections)
    .map((s) => `<details class="bl-sec"${s.open ? " open" : ""}><summary><i class="ph ph-caret-right bl-sec-caret" aria-hidden="true"></i>${esc(s.label)}</summary><div class="bl-md">${ctx.md(s.markdown)}</div></details>`)
    .join("");
  const menuBtn = ctx.actions && !ctx.archived
    ? `<div class="bl-rtop"><button type="button" class="bl-icon" data-bl-act="menu" title="Start, move or archive" aria-label="Todo actions" aria-haspopup="true"><i class="ph ph-dots-three"></i></button></div>`
    : "";
  const body =
    menuBtn +
    `<div class="bl-doc">` +
    `<h2 class="bl-doc-title">${esc(e.title)}</h2>` +
    metaHtml(e, !!ctx.archived) +
    (e.summary ? `<p class="bl-summary">${esc(e.summary)}</p>` : "") +
    (why ? `<div class="bl-why"><span class="bl-why-label">Why</span><div class="bl-md">${ctx.md(why)}</div></div>` : "") +
    sections +
    `</div>`;
  return body + (ctx.actions && !ctx.archived ? archiveBoxHtml() : "");
}

/** Move select's value for the unplanned group; a heading cannot be empty, so "" is free. */
export const UNPLANNED_VALUE = "";

/** The note and the confirm for Archive; hidden until the menu's Archive opens it. */
function archiveBoxHtml(): string {
  return (
    `<div class="bl-archive" data-bl-archive hidden>` +
    `<textarea class="bl-note" rows="2" placeholder="Note for the done file (optional), e.g. why it is no longer needed"></textarea>` +
    `<div class="bl-archive-row"><button type="button" class="bl-btn" data-bl-act="archive-cancel">Cancel</button>` +
    `<button type="button" class="bl-btn bl-btn-primary" data-bl-act="archive-go"><i class="ph ph-archive"></i>Archive</button></div></div>`
  );
}

/** The menu a right-click on a row (or the reader's ... button) opens. */
export function todoMenuHtml(e: AiTodoEntry, groups: string[]): string {
  const move =
    groups
      .map((g) => `<button type="button" class="bl-mi" role="menuitem" data-bl-act="move-to" data-bl-group="${esc(g)}"><i class="ph ph-check bl-mi-chk" style="${e.group === g ? "" : "visibility:hidden"}" aria-hidden="true"></i>${esc(g)}</button>`)
      .join("") +
    `<button type="button" class="bl-mi" role="menuitem" data-bl-act="move-to" data-bl-group="${UNPLANNED_VALUE}"><i class="ph ph-check bl-mi-chk" style="${e.group == null ? "" : "visibility:hidden"}" aria-hidden="true"></i>${UNPLANNED_LABEL}</button>`;
  const archive = e.claimed
    ? `<button type="button" class="bl-mi" role="menuitem" data-bl-act="archive" disabled title="A chat is working on it"><i class="ph ph-archive" aria-hidden="true"></i>Archive</button>`
    : `<button type="button" class="bl-mi" role="menuitem" data-bl-act="archive"><i class="ph ph-archive" aria-hidden="true"></i>Archive</button>`;
  return (
    `<div class="bl-menu" role="menu">` +
    `<button type="button" class="bl-mi" role="menuitem" data-bl-act="start"><i class="ph ph-play" aria-hidden="true"></i>Start working on this</button>` +
    `<div class="bl-mh">Move to</div>${move}<hr>${archive}` +
    `</div>`
  );
}
