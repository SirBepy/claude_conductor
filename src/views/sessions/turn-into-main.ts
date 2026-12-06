// "Turn into main chat" (Joe, 2026-12-04). In a project with no main chat the chat itself takes
// the role, or hands off to a fresh one that does. A "No project" chat picks where its main chat
// lives: a new project, an existing one without a main chat, or No project itself. A move into
// another folder is always a new chat, since Claude keys a transcript by folder. The daemon owns
// every rule; this file asks, and shows its refusal.

import { html, nothing, render } from "lit-html";
import { invoke } from "../../shared/ipc";
import { closeHostCard, modalCardSlot, presentHostCard, setBackdropCancel } from "../../shared/modal";
import { showToast } from "../../shared/toast";
import { isRemote } from "../../shared/transport";
import { basename } from "../../shared/path-utils";
import { isValidProjectName, joinProjectPath } from "./projects-root";
import { adoptSubchatsOn } from "./permission-modal/gating";
import {
  defaultHandOff, handOffLine, movesLine, waitingToast, workingLine, type Promoted, type TurnOffer, type TurnPreview,
} from "./turn-into-main-model";
import "../../styles/toggle-switch.css";
import "../../shared/modal.css";
import "./project-picker.css";
import "../settings/subviews/project-groups/project-groups.css";
import "./turn-into-main.css";

/** The select's values: a new folder, the chat's own folder, or `p<index>` of `preview.projects`. */
const NEW = "new";
const HERE = "here";

export async function openTurnIntoMain(chatId: string, offer: Exclude<TurnOffer, null>): Promise<void> {
  const title = offer === "main" ? "Turn into main chat" : "Turn into a project";
  let preview: TurnPreview;
  try {
    preview = await invoke<TurnPreview>("turn_main_preview", { sessionId: chatId });
  } catch (err) {
    showToast(`${title} is not possible: ${message(err)}`);
    return;
  }
  // The phone cannot create a folder or end a chat here, so it has no move.
  const canMove = preview.no_project && !isRemote();
  let target = canMove ? NEW : HERE;
  let name = "";
  let parent = preview.projects_root;
  let handOff = defaultHandOff(preview);
  let busy = false;
  let error = "";
  const slot = modalCardSlot();
  const close = (): void => {
    setBackdropCancel(null);
    closeHostCard();
  };

  const picked = () => (target.startsWith("p") ? preview.projects[Number(target.slice(1))] : undefined);
  const newPath = (): string | null =>
    parent && isValidProjectName(name) ? joinProjectPath(parent, name.trim()) : null;
  const ready = (): boolean => target === HERE || !!picked() || newPath() !== null;
  /** The project a move goes to, by name; null for a switch in the chat's own folder. */
  const moveName = (): string | null => target === HERE ? null : picked()?.name ?? (name.trim() || "the new project");

  const chooseParent = async (): Promise<void> => {
    try {
      const folder = await invoke<string | null>("pick_folder");
      if (folder) {
        parent = folder;
        error = "";
        draw();
      }
    } catch (err) {
      error = `Could not open the folder picker: ${message(err)}`;
      draw();
    }
  };

  const go = async (): Promise<void> => {
    if (busy || !ready()) return;
    busy = true;
    error = "";
    draw();
    const fresh = handOff && preview.forks;
    try {
      let done: string;
      if (target === HERE) {
        const r = await invoke<{ pending?: boolean } | null>("turn_into_main", { sessionId: chatId, handOff: fresh });
        // The daemon turned the mode on at this confirm, so it shows before its nudge re-reads the set.
        if (r?.pending || !fresh) adoptSubchatsOn(chatId);
        done = r?.pending
          ? waitingToast(null, fresh)
          : fresh
          ? "This chat is writing a hand-off. A fresh main chat takes over."
          : preview.no_project ? "This chat is now a main chat." : `This chat is now ${preview.project_name}'s main chat.`;
      } else {
        const path = picked()?.path ?? newPath()!;
        const r = await invoke<{ pending?: boolean; result?: Promoted }>("promote_to_project", { sessionId: chatId, path, handOff: fresh });
        if (r.pending) adoptSubchatsOn(chatId);
        done = r.pending || !r.result
          ? waitingToast(basename(path), fresh)
          : `Now the project "${basename(r.result.project_path)}". ${fresh ? "A hand-off is being written for a fresh main chat." : "The work continues in its new main chat."}`;
      }
      close();
      showToast(done);
      // Imported here: sidebar.ts reaches this file through the chat menu. A failed
      // refresh is not a failed change: the daemon's next push redraws the list.
      const { refreshSessions } = await import("./sidebar");
      await refreshSessions().catch((e) => console.error("[subchats] refresh after turning into main failed", e));
    } catch (err) {
      console.error("[subchats] turning into a main chat failed", err);
      busy = false;
      error = message(err);
      draw();
    }
  };

  const goLabel = (): string => {
    if (busy) return "Working…";
    if (target === NEW) return "Create project and main chat";
    const p = picked();
    return p ? `Make main chat in ${p.name}` : "Turn into main chat";
  };

  const lead = () => {
    if (preview.no_project) return nothing;
    return html`<p class="tim-lead">${handOff ? "Makes a fresh chat" : "Makes this chat"} the main chat of <b>${preview.project_name}</b>. Effort goes up to High.</p>`;
  };

  // The path is itself the control, as in the project picker's Create row.
  const folderButton = () => html`<button type="button" class="pp-root-inline" data-tim-choose ?disabled=${busy}
    title="Change where new projects are created" @click=${() => void chooseParent()}>
    ${parent || "Choose folder"} <i class="ph ${parent ? "ph-pencil-simple" : "ph-folder-open"}"></i></button>`;

  const where = () => html`
    <label class="pg-field">
      <span class="pg-label">Project</span>
      <select class="pg-select" data-tim-target ?disabled=${busy}
        @change=${(e: Event) => { target = (e.target as HTMLSelectElement).value; error = ""; draw(); }}>
        ${canMove ? html`<option value=${NEW} ?selected=${target === NEW}>New project</option>` : nothing}
        ${canMove ? preview.projects.map((p, i) => html`<option value=${`p${i}`} ?selected=${target === `p${i}`}>Existing: ${p.name}</option>`) : nothing}
        ${offer === "main" ? html`<option value=${HERE} ?selected=${target === HERE}>No project (stays here)</option>` : nothing}
      </select>
    </label>
    <div class="tim-reveal ${target === NEW ? "is-open" : ""}" data-tim-new ?inert=${target !== NEW}>
      <div class="tim-reveal-body">
        <div class="pg-field">
          <label class="pg-label" for="timName">Name</label>
          <!-- No type attribute: the global text-field recipe would override .pg-input. -->
          <input class="pg-input" id="timName" data-tim-name spellcheck="false" autocomplete="off" .value=${name} ?disabled=${busy}
            @input=${(e: Event) => { name = (e.target as HTMLInputElement).value; error = ""; draw(); }}
            @keydown=${(e: KeyboardEvent) => { if (e.key === "Enter") void go(); }}>
          <p class="pg-note" data-tim-parent>
            ${name.trim() && !isValidProjectName(name)
              ? html`<span class="tim-bad">That cannot be a folder name.</span>`
              : html`${parent ? "Created in" : "No projects folder yet."} ${folderButton()}`}
          </p>
        </div>
      </div>
    </div>`;

  const draw = (): void => {
    const moving = target !== HERE;
    render(html`
      <div class="modal-card project-picker-modal pg-modal tim-modal" role="dialog" aria-modal="true" aria-label=${title} data-turn-into-main>
        <header class="modal-header"><h3>${title}</h3></header>
        <div class="modal-body project-picker-body tim-body">
          ${lead()}
          ${preview.no_project ? where() : nothing}
          <div class="pg-repos">
            <div class="pg-rrow tim-switch-row">
              <div class="project-picker-avatar"><i class="ph ph-arrows-clockwise"></i></div>
              <div class="project-picker-info">
                <span class="project-picker-name" id="tim-handoff-label">Start fresh with a hand-off</span>
                <span class="pg-note" data-tim-handoff-line>${handOffLine(preview, handOff, moving)}</span>
              </div>
              <label class="switch">
                <input type="checkbox" role="switch" data-tim-handoff aria-labelledby="tim-handoff-label"
                  .checked=${handOff} ?disabled=${busy || !preview.forks}
                  @change=${(e: Event) => { handOff = (e.target as HTMLInputElement).checked; error = ""; draw(); }}>
                <span class="slider"></span>
              </label>
            </div>
          </div>
          ${preview.no_project
            ? html`<div class="tim-reveal ${moving ? "is-open" : ""}" data-tim-moves ?inert=${!moving}>
                <div class="tim-reveal-body"><p class="pg-note">${movesLine(preview.moved, preview.forks)}</p></div>
              </div>`
            : nothing}
          ${preview.working
            ? html`<p class="pg-note tim-working" data-tim-working><i class="ph ph-hourglass-medium"></i> <span>${workingLine(moveName(), handOff && preview.forks)}</span></p>`
            : nothing}
          <div class="pg-error" data-tim-error ?hidden=${!error} role="alert"><i class="ph ph-warning-circle"></i> ${error}</div>
        </div>
        <footer class="modal-footer">
          <button type="button" class="btn-secondary" data-tim-cancel ?disabled=${busy} @click=${close}>Cancel</button>
          <button type="button" class="btn-primary" data-tim-go ?disabled=${!ready() || busy} @click=${() => void go()}><i class="ph ph-tree-structure"></i> ${goLabel()}</button>
        </footer>
      </div>`, slot);
  };
  setBackdropCancel(() => { if (!busy) close(); });
  await presentHostCard(draw);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
