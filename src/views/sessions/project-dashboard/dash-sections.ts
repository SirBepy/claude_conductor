// The built-in dashboard cards: Your todos, Next up, Ship state, Running
// (Chats and Reports have their own files). Each returns nothing when its builtin id is hidden.
import { html, nothing, type TemplateResult } from "lit-html";
import { shortAgo, summarize, whenLabel } from "./format";
import { pageSlice } from "./paging";
import {
  card, dot, hidden, icon, isGroup, kv, quiet, repoTag, row, type DashCtx,
} from "./dash-parts";
import type { CommitRow, RepoShip } from "./types";
import { dayLabel, doAllIds, doAllIdsIn, dueTotal, dueVisible, MISSED_SELECTION } from "./due-model";
import { state } from "../state";
import { backlogSwitch } from "../../../shared/backlog-switch";
import { dueSelection } from "../backlog-panel/due-highlight";

export function yourTodos(c: DashCtx): TemplateResult | typeof nothing {
  if (hidden(c, "your_todos")) return nothing;
  if (c.snap.your_todos.length === 0) return nothing;
  const { slice, pager } = pageSlice(c, "your_todos", c.snap.your_todos);
  const rows = slice.map((t) => {
    const done = c.doneTodos.has(t.id);
    return html`<label class="pd-row pd-todo ${done ? "is-done" : ""}" .pdCtx=${{ kind: "todo", todo: t }}>
      <input type="checkbox" .checked=${done} @change=${() => c.act.toggleTodo(t)}>
      <span class="pd-t">${t.text}</span>${repoTag(c, t.repo_cwd)}
      ${t.by_ai ? html`<span class="pd-m">from a chat</span>` : nothing}
    </label>`;
  });
  return card("Your todos", rows, { id: "your_todos", trailing: pager });
}

/** Todos with a due date: five day counts, a pill for the missed, and one button for everything owed now.
 *  Absent unless something is due soon or missed, so a quiet project shows no empty card. */
export function dueCard(c: DashCtx): TemplateResult | typeof nothing {
  if (hidden(c, "due")) return nothing;
  const due = c.snap.due;
  if (!due || !dueVisible(due)) return nothing;
  const picked = dueSelection();
  // A draft starts in its own folder, and runDueAll sends only that repo's ids, so the label counts the same ones.
  const owed = c.mode === "draft"
    ? (state.pendingNewSession ? doAllIdsIn(due, state.pendingNewSession.projectPath).length : 0)
    : doAllIds(due).length;
  const missed = due.missed_ids.length;
  const cells = due.days.map((d, i) => html`<button type="button" class="pd-due-day ${i === 0 ? "is-today" : ""} ${picked === d.date ? "on" : ""} ${d.count === 0 ? "is-zero" : ""}"
    data-pd-due-day=${d.date} ?disabled=${!backlogSwitch.shown} @click=${() => c.act.toggleDue(d.date)}>
    <span class="pd-due-n">${d.count}</span><span class="pd-due-l">${dayLabel(d.date, i)}</span></button>`);
  const doAll = owed > 0
    ? html`<button type="button" class="pd-chip" data-pd-due-all
        @click=${(e: Event) => c.act.runDueAll(e.currentTarget as HTMLElement)}>Do all due (${owed})</button>`
    : nothing;
  const pill = missed > 0
    ? html`<button type="button" class="pd-due-missed ${picked === MISSED_SELECTION ? "on" : ""}" data-pd-due-missed ?disabled=${!backlogSwitch.shown}
        @click=${() => c.act.toggleDue(MISSED_SELECTION)}>${missed} missed</button>`
    : nothing;
  return card("Due", html`<div class="pd-due-days">${cells}</div>${pill}`, { id: "due", trailing: doAll, count: dueTotal(due) });
}

// The plan is long and mostly prose, so the card shows only what is next: a few
// items cut to their headline, paged. The full text stays in each row's tooltip.
const PLAN_ROWS = 3;
const SCHEDULED_ROWS = 2;

export function nextUp(c: DashCtx): TemplateResult | typeof nothing {
  if (hidden(c, "next_up")) return nothing;
  const scheduled = c.snap.scheduled.slice(0, SCHEDULED_ROWS);
  const { slice, pager } = pageSlice(c, "next_up", c.snap.plan, PLAN_ROWS);
  const body: TemplateResult[] = slice.map((p) => row(icon(p.priority ? "star" : "circle"),
    p.id ? `#${p.id} ${summarize(p.text)}` : summarize(p.text),
    { tag: repoTag(c, p.repo_cwd), title: p.text, ctx: { kind: "plan", id: p.id, text: p.text } }));
  body.push(...scheduled.map((s, i) => row(icon("alarm"), s.label,
    { tag: repoTag(c, s.repo_cwd), meta: whenLabel(s.fire_at_ms, c.nowMs), gap: i === 0 && body.length > 0 })));
  if (!body.length) body.push(quiet("Nothing queued"));
  const single = !isGroup(c) ? c.snap.target.repos[0]?.cwd : null;
  const link = single
    ? html`<a class="pd-link" @click=${() => c.act.openFile(`${single}/.claude/todos/PLAN.md`)}>PLAN.md</a>`
    : nothing;
  return card("Next up", body, { id: "next_up", trailing: html`${pager}${link}` });
}

const UNPUSHED_ROWS = 3;
const PUSHED_ROWS = 2;

function commitRow(m: CommitRow, c: DashCtx): TemplateResult {
  // The hash is only ever wanted on the clipboard, so a click copies it rather than the row showing it.
  return row(icon("git-commit"), m.message, {
    meta: shortAgo(m.timestamp_ms, c.nowMs),
    title: `${m.message}\nClick to copy ${m.short_sha}`,
    onClick: () => c.act.copyText(m.short_sha, "commit hash"),
    ctx: { kind: "commit", sha: m.short_sha },
  });
}

/** One repo's state, then its recent commits split under Unpushed (N) and
 *  Pushed. The count is the branch's real ahead count, which can exceed the
 *  rows the snapshot carries. With no upstream nothing is known to be pushed,
 *  so every commit sits under Unpushed. */
function shipDetail(r: RepoShip, c: DashCtx): TemplateResult[] {
  const out: TemplateResult[] = [
    kv("Working tree", r.dirty_count > 0 ? `${r.dirty_count} changed` : "clean", r.dirty_count > 0 ? "warn" : "good"),
  ];
  if (r.behind > 0) out.push(kv("Behind", `${r.behind} commit${r.behind === 1 ? "" : "s"}`, "warn"));
  const unpushed = r.recent_commits.filter((m) => !m.pushed).slice(0, UNPUSHED_ROWS);
  const pushed = r.recent_commits.filter((m) => m.pushed).slice(0, PUSHED_ROWS);
  if (!r.has_upstream || r.ahead > 0) {
    const label = r.has_upstream ? `Unpushed (${r.ahead})` : "Unpushed (no upstream)";
    out.push(html`<div class="pd-sub" data-pd-commits="unpushed">${label}</div>`, ...unpushed.map((m) => commitRow(m, c)));
  }
  if (pushed.length) out.push(html`<div class="pd-sub" data-pd-commits="pushed">Pushed</div>`, ...pushed.map((m) => commitRow(m, c)));
  return out;
}

/** A group's repos, one row each: name, branch, and what is not shipped yet. */
function shipRows(ship: RepoShip[]): TemplateResult[] {
  return ship.map((r) => {
    const pending = [
      !r.has_upstream ? "no upstream" : r.ahead > 0 ? `${r.ahead} unpushed` : "",
      r.dirty_count > 0 ? `${r.dirty_count} changed` : "",
    ].filter(Boolean).join(", ");
    return row(icon("git-branch"), html`${r.name} <code class="pd-branch">${r.branch}</code>`, {
      trailing: html`<span class="pd-m ${pending ? "warn" : ""}">${pending || "clean"}</span>`,
    });
  });
}

export function shipState(c: DashCtx): TemplateResult | typeof nothing {
  if (hidden(c, "ship")) return nothing;
  const ship = c.snap.ship;
  let body: TemplateResult | TemplateResult[];
  if (ship.length === 0) body = quiet("No git state");
  else if (ship.length === 1) body = shipDetail(ship[0]!, c);
  else body = shipRows(ship);
  return card("Ship state", body, { id: "ship" });
}

export function running(c: DashCtx): TemplateResult | typeof nothing {
  if (hidden(c, "running")) return nothing;
  const all = c.snap.servers;
  const { slice: servers, pager } = pageSlice(c, "running", all);
  const body: TemplateResult[] = servers.map((s) => row(dot("ok"),
    html`${s.name} <span class="pd-muted">:${s.port}</span>`, {
      tag: repoTag(c, s.repo_cwd),
      onClick: () => c.act.openUrl(`http://localhost:${s.port}`),
      title: `Open http://localhost:${s.port}`,
      ctx: { kind: "server", port: s.port },
    }));
  if (!body.length) body.push(quiet("Nothing running"));
  return card("Running", body, { id: "running", trailing: pager, count: all.length });
}
