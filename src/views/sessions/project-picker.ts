import { html, render } from "lit-html";
import { unsafeHTML } from "lit-html/directives/unsafe-html.js";
import { ensureModalHost, modalCardSlot, presentHostCard, closeHostCard, setBackdropCancel } from "../../shared/modal";
import type { ProjectGroup } from "../../types/ipc.generated";
import { openLocationModal, resolveRememberedLocation } from "./location-picker";
import { restoreFocus } from "./restore-focus";
import {
  type FavoriteSlots,
  readFavorites,
  writeFavorites,
  slotOf,
  pathForKey,
  isGroupSlotKey,
} from "./project-favorites";
import { PROJECTS_ROOT_SETTINGS_KEY } from "./projects-root";
import { isNoProjectPath } from "../../shared/no-project";
import { fuzzyScore } from "../../shared/chat/caret-popup/fuzzy-score";
import { isTouchPhone } from "../../shared/mobile-viewport";
import { renderAvatar, hydrateCharacterAvatars, hydrateProjectTechIcons } from "../../shared/projects";
import { projectGroupsData, projectStatData, cachedProjectStat, settingsData } from "./new-session-cache";
import { api } from "../../shared/api";
import {
  renderMachineFieldHtml,
  attachMachineFieldHandlers,
  type MachineFieldState,
} from "./machine-field";
import {
  createMachineProjectsState,
  fetchMachineProjects,
  machineProjectStat,
} from "./components/machine-projects";
import {
  type FavoritesRailState,
  type FavoritesRailDeps,
  renderFavoriteRail,
  renderFavoriteHint,
  positionFavoriteHint,
  startFavoriteDrag,
} from "./project-picker/favorites-rail";
import {
  type AddProjectState,
  type AddProjectDeps,
  renderNoMatches,
} from "./project-picker/add-project";
import {
  type PickerRow,
  type GroupRowInfo,
  groupInfos,
  groupInfoForKey,
  groupNameOfRow,
  placeGroupRows,
  repoLine,
  rowKey,
} from "./project-picker/group-rows";
import { listCachedRepoGroups, refreshRepoGroups } from "../../shared/repo-groups";
import { newGithubFlow, resetGithub, handleGithubKey } from "./project-picker/github-add";

export type SortChoice = "name" | "recent" | "todos";
export const SORT_STORAGE_KEY = "claude_companion_sessions_modal_sort";
export const SHOW_TODOS_STORAGE_KEY = "claude_companion_sessions_modal_show_todos";

const SORT_LABELS: Record<SortChoice, string> = {
  name: "Name (A-Z)",
  recent: "Most recent",
  todos: "Most todos",
};

export function readStoredSort(): SortChoice {
  try {
    const v = localStorage.getItem(SORT_STORAGE_KEY);
    if (v === "name" || v === "recent" || v === "todos") return v;
  } catch { /* localStorage may throw in private mode; ignore */ }
  return "name";
}

export function writeStoredSort(choice: SortChoice): void {
  try { localStorage.setItem(SORT_STORAGE_KEY, choice); }
  catch { /* ignore */ }
}

export function readShowTodos(): boolean {
  try {
    const v = localStorage.getItem(SHOW_TODOS_STORAGE_KEY);
    return v !== "false";
  } catch { return true; }
}

export function writeShowTodos(show: boolean): void {
  try { localStorage.setItem(SHOW_TODOS_STORAGE_KEY, String(show)); }
  catch { /* ignore */ }
}

/** Kicks the per-project stat (last-activity + todo count) revalidation once
 *  per project - called after the list is known, never from a render path
 *  (computeRows/row markup read the cache synchronously via
 *  cachedProjectStat() instead, or every keystroke would refire fetches). */
function warmProjectStats(projects: ProjectGroup[], onSettle: () => void): void {
  for (const p of projects) {
    void projectStatData(p.path).ready.then(onSettle).catch(() => {});
  }
}

/** The picker's resolved value. `machineId` is null/undefined for the local
 * machine (the overwhelmingly common case) - only set when the dev picked a
 * peer machine's chip (multi-machine federation, H4). */
export interface PickedProject {
  path: string;
  name: string;
  machineId?: string | null;
}

export async function pickProject(): Promise<PickedProject | null> {
  const { cached, ready } = projectGroupsData();
  return openProjectPickerModal(cached, ready);
}

export function openProjectPickerModal(
  cachedProjects: ProjectGroup[] | undefined,
  projectsReady: Promise<ProjectGroup[]>,
): Promise<PickedProject | null> {
  return new Promise((resolve) => {
    const host = ensureModalHost();
    const slot = modalCardSlot();
    // kebab-menu.ts precedent: Escape returns focus to whatever opened the
    // picker. Captured once, since a later step's own re-render can steal
    // document.activeElement before this modal ever closes.
    const trigger = document.activeElement as HTMLElement | null;
    let resolved = false;
    let onEscapeKeydown: ((e: KeyboardEvent) => void) | null = null;
    const finish = (val: PickedProject | null) => {
      if (resolved) return;
      resolved = true;
      if (onEscapeKeydown) document.removeEventListener("keydown", onEscapeKeydown);
      closeHostCard();
      resolve(val);
    };

    // undefined = still loading (cold cache; renderModal() shows a spinner
    // shell instead of the list until this resolves). Always the LOCAL
    // machine's list - a machine switch (below) never touches this.
    let localProjects: ProjectGroup[] | undefined = cachedProjects;

    // ── Machine picker (multi-machine federation, H4) ───────────────────────
    // In-memory only for this one modal open, per the dev's call - no
    // persistence of the last-picked machine.
    const machineField: MachineFieldState = { machineId: null };
    let selfMachine: import("../../shared/api").SelfMachine | null = null;
    let peerMachines: import("../../shared/api").PeerMachineView[] = [];
    const remoteProjectsState = createMachineProjectsState();

    const currentProjects = (): ProjectGroup[] | undefined =>
      machineField.machineId === null ? localProjects : remoteProjectsState.projects;

    // A peer's rows read the stats that came with its list; the local stat
    // cache is keyed by path alone, so a peer's path must never reach it.
    const statFor = (p: ProjectGroup) =>
      machineField.machineId === null
        ? cachedProjectStat(p.path)
        : machineProjectStat(remoteProjectsState, machineField.machineId, p.path);

    const pickMachine = (machineId: string | null): void => {
      if (machineId === null) {
        renderModal();
        return;
      }
      selectedIdx = 0;
      renderModal();
      fetchMachineProjects(
        remoteProjectsState,
        machineId,
        () => resolved || machineField.machineId !== machineId,
        renderModal,
      );
    };

    // Both desktop and phone (G8) - an older daemon without the federation
    // backend, or a transport that hasn't mapped the command yet, degrades
    // the same way: caught here so the picker just never grows the chip row.
    void api.listMachines().then((res) => {
      if (resolved) return;
      selfMachine = res.self;
      peerMachines = res.peers;
      if (peerMachines.length > 0) renderModal();
    }).catch(() => { /* machine federation unavailable - no chip row, same as zero peers */ });

    // The projects root, if the user has ever set one explicitly. Absent,
    // projectsRoot() infers it; this read only ever upgrades the answer, so
    // the Create row is usable before it resolves. Fetched on the phone too
    // (todo 1058): the daemon resolves this SAME setting server-side when
    // Create actually runs, so this is only for the row's enabled/disabled
    // state and hint text to agree with what the RPC will do.
    const applyStoredRoot = (s: Record<string, unknown> | undefined): boolean => {
      const v = s?.[PROJECTS_ROOT_SETTINGS_KEY];
      if (typeof v !== "string" || v.length === 0) return false;
      addProjectState.projectsRootStored = v;
      return true;
    };
    const settingsRead = settingsData();
    void settingsRead.ready.then((s) => {
      if (!resolved && applyStoredRoot(s)) renderModal();
    }).catch(() => { /* inference covers it */ });

    let sort: SortChoice = readStoredSort();
    let showTodos: boolean = readShowTodos();
    let optionsOpen = false;
    let filter = "";
    // Set true for exactly one renderModal() call: the cold-load -> real-data
    // swap in applyGroups below. Rows read it to stagger their entrance;
    // every later re-render (search, sort, a stat landing) leaves it false so
    // rows just update in place instead of replaying the animation.
    let enterAnimation = false;

    // ── Favourite slots 1-9 (desktop only) ──────────────────────────────────
    let favorites: FavoriteSlots = readFavorites();
    // Drag/hover state shared with favorites-rail.ts (object, not plain
    // `let`s, so its drag handlers and this file's row-hover/hint code stay
    // in sync - see favorites-rail.ts's FavoritesRailState doc).
    const favRailState: FavoritesRailState = { dragOverSlot: null, hoverFavSlot: null };

    // Stored root wins over the inference; see projects-root.ts. Read once per
    // open, refreshed when the user repoints it. Shared with add-project.ts
    // the same way (object, see its AddProjectState doc).
    const addProjectState: AddProjectState = { projectsRootStored: null, github: newGithubFlow() };
    applyStoredRoot(settingsRead.cached);

    const persistFavorites = (next: FavoriteSlots): void => {
      favorites = next;
      writeFavorites(favorites);
      renderModal();
    };

    // Groups only exist for this machine's own list (a peer's project ids and groups are its own).
    const groupInfosNow = (): GroupRowInfo[] =>
      machineField.machineId === null && localProjects ? groupInfos(listCachedRepoGroups(), localProjects) : [];
    const groupByKey = (key: string): GroupRowInfo | undefined =>
      localProjects ? groupInfoForKey(key, listCachedRepoGroups(), localProjects) : undefined;
    void refreshRepoGroups().then(() => { if (!resolved && localProjects) renderModal(); });

    const projectByPath = (path: string): ProjectGroup | undefined =>
      localProjects?.find((p) => p.path.toLowerCase() === path.toLowerCase());

    /** The favourites fast path. Skips BOTH the list and the Location step and
     *  resolves the project's remembered worktree/start folder directly - that
     *  is the whole point of a number key, per Joe 2026-09-26. A slot pointing
     *  at a project that has since been removed or whose folder is gone is
     *  inert rather than an error; the tile already renders as unresolved. */
    const openFavorite = (path: string): boolean => {
      // A group's slot opens its home repo, the group's one main chat (project-groups.md).
      const p = isGroupSlotKey(path) ? groupByKey(path)?.home : projectByPath(path);
      if (!p || p.path_exists === false) return false;
      finish({ ...resolveRememberedLocation(p), machineId: null });
      return true;
    };
    // Keyboard-navigable highlight. Always points at a row in the current
    // filtered/sorted `computeRows()` output. Reset to 0 whenever filter or
    // sort changes (top of the new list).
    let selectedIdx = 0;

    // Escape closes the picker from anywhere in the card (options panel, a
    // row, nowhere in particular), not just the search box - the search
    // input's own @keydown below already owns Escape while it's focused
    // (clear-filter-first idiom), so this skips that case to avoid double
    // handling. Guarded to only act while THIS step's card is the one
    // mounted: the promise stays unresolved through the whole project ->
    // location -> worktree chain, so a stacked sub-modal's Escape must not
    // also close this one underneath it.
    onEscapeKeydown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!slot.querySelector('[data-picker-step="project"]')) return;
      if (document.activeElement?.id === "project-picker-search") return;
      e.preventDefault();
      finish(null);
      restoreFocus(trigger);
    };
    document.addEventListener("keydown", onEscapeKeydown);

    // 0 = exact name, 1 = name starts with, 2 = name contains, 3 = name fuzzy
    // (letters of the query in order, e.g. "mcp" finds "mc_plugins_tag"), 4 = path only
    const matchRank = (p: ProjectGroup, f: string): number => {
      const n = p.name.toLowerCase();
      if (n === f) return 0;
      if (n.startsWith(f)) return 1;
      if (n.includes(f)) return 2;
      if (fuzzyScore(n, f) > 0) return 3;
      return 4;
    };

    // Only ever called once `localProjects` is populated - the search input
    // (the only thing that can trigger computeRows()) doesn't exist in the DOM
    // during the loading-shell render below. Empty while a machine switch's
    // list_machine_projects fetch is still in flight (or failed) - the rows
    // section renders its own loading/error line instead in that case.
    const computeRows = (): PickerRow[] => {
      const list = currentProjects();
      if (!list) return [];
      const f = filter.trim().toLowerCase();
      // A folder that no longer exists is never pickable (selectProjectRow
      // returns early on it), so the row was pure noise - Joe, 2026-09-26,
      // looking at a dozen dead `wf_*` worktree scratch dirs. The daemon
      // already drops the unconfigured ones; what reaches here is a project
      // with real config whose folder moved, hidden rather than deleted so
      // reconnecting the drive brings it straight back.
      // Name fuzzy, path substring only: a long absolute path holds almost
      // any short query's letters in order ("cat" in c:/users/.../taskbar).
      let rows = list.filter((p) => p.path_exists !== false).filter((p) =>
        !f
        || fuzzyScore(p.name.toLowerCase(), f) > 0
        || p.path.toLowerCase().includes(f)
      );
      if (sort === "name") {
        rows = rows.slice().sort((a, b) => a.name.localeCompare(b.name));
      } else if (sort === "todos") {
        rows = rows.slice().sort((a, b) => {
          const ac = statFor(a)?.todoCount ?? 0;
          const bc = statFor(b)?.todoCount ?? 0;
          return bc - ac; // descending: most todos first
        });
      } else {
        // "recent": items with no cached mtime yet (or genuinely 0) sort last.
        rows = rows.slice().sort((a, b) => {
          const am = statFor(a)?.mtime ?? 0;
          const bm = statFor(b)?.mtime ?? 0;
          return bm - am;
        });
      }
      // When a filter is active, promote closer name matches to the top.
      if (f) {
        rows = rows.slice().sort((a, b) => matchRank(a, f) - matchRank(b, f));
      } else {
        // "No project" is where a chat starts by default, not a project to
        // find by name, so it stays on top whatever the sort.
        const np = rows.findIndex((p) => isNoProjectPath(p.path));
        if (np > 0) rows = [rows[np]!, ...rows.slice(0, np), ...rows.slice(np + 1)];
      }
      return placeGroupRows(rows, groupInfosNow(), f);
    };

    // Opens the location picker (worktree + CLAUDE.md start-folder, see
    // location-picker.ts) for every project - it decides on its own whether
    // there's anything to show or whether it can resolve instantly, same as
    // the old direct worktree-picker branch used to. Mirrors the "New
    // project…" footer flow: hide the host, await the sub-modal, then finish
    // on a result or restore + re-render on cancel.
    const selectProjectRow = async (row: PickerRow): Promise<void> => {
      // A group's row picks its home repo (project-groups.md): same location step, same draft.
      const p: ProjectGroup = row.grp?.home ?? row;
      if (p.path_exists === false) return;
      if (machineField.machineId !== null) {
        // The location step reads this machine's worktrees and CLAUDE.md
        // scopes and can create worktrees here, none of which is routed to a
        // peer yet - resolve directly instead of opening it. For the same
        // reason a peer row shows no worktree badge: it would lead nowhere.
        finish({ path: p.path, name: p.name, machineId: machineField.machineId });
        return;
      }
      // Worktrees and start folders are project concepts; a no-project chat
      // just starts in the folder's root.
      if (isNoProjectPath(p.path)) {
        finish({ path: p.path, name: p.name, machineId: null });
        return;
      }
      const result = await openLocationModal(p, () => resolved);
      // An Escape landing before the location card paints (it waits on
      // loadScopes()) still hits this picker's own Escape handler and
      // resolves it. Re-presenting renderModal then would reopen a card
      // whose finish() is a permanent no-op, so close whatever the stale
      // location step left on screen instead (a backstop: the isCancelled
      // callback above already stops the location step from repainting).
      // Only when the slot still holds the LOCATION card: the shared host may
      // already carry a newer picker opened after this one was dismissed (ctrl+n
      // spam), and closing that one strands its promise unresolved, which
      // leaves pending-flow's inFlight guard true so no picker ever opens again.
      if (resolved) {
        if (slot.querySelector('[data-picker-step="location"]')) closeHostCard();
        return;
      }
      if (!result) {
        setBackdropCancel(() => finish(null));
        await presentHostCard(renderModal);
        return;
      }
      finish({ ...result, machineId: null });
    };

    // Add-a-project (empty-results state) and the favourites rail/drag now
    // live in ./project-picker/add-project.ts and ./project-picker/favorites-rail.ts
    // (todo 985) - addProjectDeps/favRailDeps below wire this file's state
    // into them, built right after renderModal so both can call it back.

    const renderModal = () => {
      if (!localProjects) {
        // Shares .project-picker-modal's size/position (not the generic
        // .modal-card-loading spinner box other chain steps use) so the
        // loading -> loaded swap never resizes the card - only the rows
        // inside it change, via the enter-animation branch below.
        render(
          html`<div class="modal-card project-picker-modal project-picker-modal--loading" data-picker-step="project" role="dialog" aria-modal="true" aria-label="Pick project">
            <header class="modal-header"><h3>Pick project</h3></header>
            <div class="modal-body project-picker-body">
              <div class="project-picker-search-skeleton v-skeleton" aria-hidden="true"></div>
              <ul class="project-picker-list" aria-hidden="true">
                ${Array.from({ length: 6 }, () => html`
                  <li class="project-picker-skeleton-row">
                    <div class="project-picker-avatar v-skeleton"></div>
                    <div class="project-picker-info">
                      <span class="project-picker-skeleton-line project-picker-skeleton-line--name v-skeleton"></span>
                      <span class="project-picker-skeleton-line project-picker-skeleton-line--path v-skeleton"></span>
                    </div>
                  </li>
                `)}
              </ul>
            </div>
          </div>`,
          slot,
        );
        return;
      }
      const rows = computeRows();
      const tpl = html`
        <div
          class="modal-card project-picker-modal"
          data-picker-step="project"
          role="dialog"
          aria-modal="true"
          aria-label="Pick project"
        >
          <header class="modal-header">
            <h3>Pick project</h3>
            <div class="project-picker-options-wrap">
              <button
                class="project-picker-options-btn${optionsOpen ? " active" : ""}"
                title="Sort &amp; display options"
                @click=${(e: Event) => { e.stopPropagation(); optionsOpen = !optionsOpen; renderModal(); }}
              ><i class="ph ph-sliders-horizontal"></i></button>
              ${optionsOpen ? html`
                <div class="project-picker-options-overlay" @click=${() => { optionsOpen = false; renderModal(); }}></div>
                <div class="project-picker-options-panel">
                  <div class="options-section-label">Sort</div>
                  ${(["name", "recent", "todos"] as SortChoice[]).map(v => html`
                    <label class="options-radio">
                      <input type="radio" name="pp-sort" .checked=${sort === v} @change=${() => { sort = v; writeStoredSort(v); selectedIdx = 0; renderModal(); }}>
                      ${SORT_LABELS[v]}
                    </label>
                  `)}
                  <div class="options-divider"></div>
                  <label class="options-toggle">
                    <input type="checkbox" .checked=${showTodos} @change=${(e: Event) => { showTodos = (e.target as HTMLInputElement).checked; writeShowTodos(showTodos); renderModal(); }}>
                    Show todos counter
                  </label>
                </div>
              ` : ""}
            </div>
          </header>
          <div class="modal-body project-picker-body">
            ${unsafeHTML(renderMachineFieldHtml(machineField, { self: selfMachine, peers: peerMachines }))}
            <input
              id="project-picker-search"
              class="project-picker-search"
              type="text"
              autocomplete="off"
              placeholder="Search projects..."
              .value=${filter}
              @input=${(e: Event) => {
                // A running clone owns the list area and cannot be cancelled
                // (see handleGithubKey), so the term is locked until it answers.
                if (addProjectState.github.mode === "cloning") {
                  (e.target as HTMLInputElement).value = filter;
                  return;
                }
                filter = (e.target as HTMLInputElement).value;
                resetGithub(addProjectState.github);
                selectedIdx = 0;
                renderModal();
              }}
              @keydown=${(e: KeyboardEvent) => {
                // Favourite keys ctrl+1..ctrl+9, same modifier as the Chats
                // view's ctrl+1..ctrl+9 chat switcher. Ctrl/Cmd never types a
                // character into the search box, so this fires regardless of
                // whatever is already typed there.
                if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
                  const favPath = pathForKey(favorites, e.key);
                  if (favPath && openFavorite(favPath)) {
                    e.preventDefault();
                    return;
                  }
                }
                // The GitHub search lives in the empty-results state; it takes
                // Escape (back to the actions), Enter (start / pick) and the
                // arrows before the local list's own handling below.
                if (handleGithubKey(
                  e,
                  filter.trim(),
                  machineField.machineId === null && computeRows().length === 0,
                  addProjectState,
                  addProjectDeps,
                )) return;
                if (e.key === "Escape") {
                  if (filter !== "") {
                    e.preventDefault();
                    e.stopPropagation();
                    filter = "";
                    selectedIdx = 0;
                    renderModal();
                  } else {
                    finish(null);
                    restoreFocus(trigger);
                  }
                } else if (e.key === "Enter") {
                  const matches = computeRows();
                  if (matches.length > 0) {
                    e.preventDefault();
                    const idx = Math.min(selectedIdx, matches.length - 1);
                    const m = matches[idx]!;
                    if (m.path_exists !== false) void selectProjectRow(m);
                  }
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  const matches = computeRows();
                  if (matches.length > 0) {
                    selectedIdx = Math.min(selectedIdx + 1, matches.length - 1);
                    renderModal();
                  }
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  const matches = computeRows();
                  if (matches.length > 0) {
                    selectedIdx = Math.max(selectedIdx - 1, 0);
                    renderModal();
                  }
                } else if (e.key === "Home") {
                  e.preventDefault();
                  selectedIdx = 0;
                  renderModal();
                } else if (e.key === "End") {
                  e.preventDefault();
                  const matches = computeRows();
                  if (matches.length > 0) {
                    selectedIdx = matches.length - 1;
                    renderModal();
                  }
                }
              }}
            />
            <ul class="project-picker-list" @mouseleave=${() => {
              if (favRailState.hoverFavSlot !== null) { favRailState.hoverFavSlot = null; renderModal(); }
            }}>
              ${(() => {
                if (machineField.machineId !== null && remoteProjectsState.loading) {
                  return html`<li class="project-picker-empty"><i class="ph ph-circle-notch"></i> Loading&hellip;</li>`;
                }
                if (machineField.machineId !== null && remoteProjectsState.error) {
                  return html`<li class="project-picker-empty project-picker-error">${remoteProjectsState.error}</li>`;
                }
                if (rows.length === 0) return renderNoMatches(filter, addProjectState, addProjectDeps);
                return rows.map((p, i) => {
                  const grp = p.grp;
                  const key = rowKey(p);
                  const memberOf = grp ? null : groupNameOfRow(groupInfosNow(), p);
                  const todoCount = grp ? 0 : (statFor(p)?.todoCount ?? 0);
                  const missing = p.path_exists === false;
                  // Capped at 10 rows' worth of delay - past that, further
                  // rows are mostly below the fold anyway, and an unbounded
                  // stagger would make a long list take visibly longer to
                  // finish settling.
                  const riseStyle = enterAnimation
                    ? `position:relative;--v-row-delay:${Math.min(i, 9) * 28}ms`
                    : "position:relative";
                  return html`
                      <li
                        class="project-picker-row${grp ? " pp-group-row" : ""} ${enterAnimation ? "v-row-rise" : ""} ${i === Math.min(selectedIdx, rows.length - 1) ? "selected" : ""} ${missing ? "project-picker-row--missing" : ""}"
                        data-row-idx=${i}
                        style=${riseStyle}
                        @pointerdown=${(e: PointerEvent) => startFavoriteDrag(favRailState, favRailDeps, e, { kind: "row", path: key })}
                        @mouseenter=${() => {
                          const fav = slotOf(favorites, key);
                          const nextHover = fav >= 0 ? fav : null;
                          if (selectedIdx !== i || favRailState.hoverFavSlot !== nextHover) {
                            selectedIdx = i;
                            favRailState.hoverFavSlot = nextHover;
                            renderModal();
                          }
                        }}
                        @click=${() => void selectProjectRow(p)}
                      >
                        <div class="project-picker-avatar">${grp ? html`<i class="ph-fill ph-stack-simple"></i>` : unsafeHTML(renderAvatar(p.avatar, p.path, machineField.machineId))}</div>
                        <div class="project-picker-info">
                          <span class="project-picker-name">${p.name}${(() => {
                            // Only marks that the row is a favourite. Which key
                            // opens it shows on hover, on the rail itself.
                            const fav = slotOf(favorites, key);
                            return fav >= 0
                              ? html`<span class="pp-row-fav-dot" role="img" aria-label="Favourite, ctrl+${fav + 1}"></span>`
                              : "";
                          })()}${grp
                            ? html`<span class="pp-group-tag"><i class="ph-fill ph-stack-simple"></i>Group</span>`
                            : (memberOf ? html`<span class="pp-group-chip" title="Part of the ${memberOf} group">${memberOf}</span>` : "")}</span>
                          <span class="project-picker-path">${grp ? repoLine(grp) : (isNoProjectPath(p.path) ? "Not tied to any project" : p.path)}</span>
                          ${missing ? html`<span class="project-picker-missing-msg">This folder doesn't exist</span>` : ""}
                        </div>
                        ${!grp && machineField.machineId === null && p.worktrees && p.worktrees.length > 0 ? html`<span class="project-picker-wt-badge"><i class="ph ph-git-branch"></i> ${p.worktrees.length}</span>` : ""}
                        ${showTodos && todoCount > 0 ? html`<span class="project-picker-todo-badge">${todoCount}</span>` : ""}
                      </li>
                    `;
                });
              })()}
            </ul>
          </div>
          <footer class="modal-footer pp-footer">
            ${renderFavoriteRail(favRailState, favRailDeps)}
            <button class="btn btn-secondary" @click=${() => finish(null)}>Cancel</button>
          </footer>
        </div>
        ${renderFavoriteHint(favRailState)}
      `;
      render(tpl, slot);
      positionFavoriteHint(slot, host, favRailState);
      attachMachineFieldHandlers(host, machineField, pickMachine);
      hydrateProjectTechIcons(host).catch(() => {});
      hydrateCharacterAvatars(host).catch(() => {});
      // Autofocus the search input on first render. Re-focus on subsequent
      // renders only if focus was already inside the modal (avoid stealing
      // focus from the dropdown). Skipped on a touch phone: grabbing focus here pops
      // the keyboard before the sheet has even finished opening, which the
      // keyboard-open CSS (above) then has to race to react to - leaving the
      // keyboard down until the user deliberately taps the field avoids the
      // race instead of trying to win it.
      const input = host.querySelector<HTMLInputElement>("#project-picker-search");
      const active = document.activeElement;
      const focusIsInsideModal = active instanceof HTMLElement && host.contains(active);
      if (input && !focusIsInsideModal && !isTouchPhone()) {
        // Defer to next tick so lit-html finishes attaching DOM.
        setTimeout(() => input.focus(), 0);
      }
      // Keep the selected row visible when keyboard nav scrolls past the
      // viewport edge. block: "nearest" avoids unnecessary jumps when the
      // row is already fully visible.
      const selectedEl = host.querySelector<HTMLElement>(".project-picker-row.selected");
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: "nearest" });
      }
    };

    // Built once renderModal exists - both close over it as their re-render
    // callback. Safe to read `favorites`/`localProjects`/`resolved` lazily
    // here (closures resolve at call time, not at this declaration), since
    // every call happens from inside renderModal or a drag/async handler,
    // always after this point.
    const favRailDeps: FavoritesRailDeps = {
      getFavorites: () => favorites,
      projectByPath,
      groupByKey,
      openFavorite,
      persistFavorites,
      renderModal,
      isMachineActive: () => machineField.machineId !== null,
      isResolved: () => resolved,
    };
    const addProjectDeps: AddProjectDeps = {
      getLocalProjects: () => localProjects,
      finish,
      isMachineActive: () => machineField.machineId !== null,
      renderModal,
    };

    // Each project's last-activity/todo-count fetch lands separately
    // (warmProjectStats fires one request per project). Re-rendering on
    // every single arrival reshuffles "Most recent"/"Most todos" sort order
    // mid-list as each one lands - rows visibly jump up from the bottom one
    // at a time. Coalesce arrivals that land close together into one
    // re-render instead of one per project.
    let statsRenderTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleStatsRender = (): void => {
      if (resolved || statsRenderTimer) return;
      statsRenderTimer = setTimeout(() => {
        statsRenderTimer = null;
        if (!resolved) renderModal();
      }, 80);
    };

    // Applies a resolved (or revalidated) project list: paints it and kicks
    // per-project stat revalidation. The loading shell already matches the
    // real card's size/position (project-picker-modal), so replacing it is a
    // content-only re-render with a per-row entrance (enterAnimation) rather
    // than another presentHostCard() shrink/expand morph - that whole-card
    // pop on top of the shell's own entrance read as a jarring double motion.
    // A later revalidation just patches in place, same as a sort/filter change.
    const applyGroups = (groups: ProjectGroup[]): void => {
      if (resolved) return;
      const wasLoading = !localProjects;
      localProjects = groups;
      if (wasLoading) {
        enterAnimation = true;
        renderModal();
        enterAnimation = false;
      } else {
        renderModal();
      }
      warmProjectStats(groups, scheduleStatsRender);
    };

    if (localProjects) warmProjectStats(localProjects, scheduleStatsRender);

    setBackdropCancel(() => finish(null));
    void presentHostCard(renderModal);

    // Cold cache: localProjects is undefined and the shell above shows a
    // spinner until this resolves. Warm cache: this still runs, silently
    // revalidating the list (and stats) in the background per the
    // stale-while-revalidate policy - a project added/removed elsewhere shows
    // up on next render.
    // An empty list still renders the modal: its no-matches state carries
    // Create and Browse, the only way out of a zero-project install.
    void projectsReady.then((groups) => {
      if (!groups.length && localProjects) return;
      applyGroups(groups);
    }).catch((err) => {
      console.error("[sessions] list_project_groups failed", err);
      if (!localProjects) {
        alert("No projects detected yet. Run claude in a folder first or add a project.");
        finish(null);
      }
    });
  });
}
