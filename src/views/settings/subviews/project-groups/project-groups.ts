// Settings > Project groups: the groups of repos worked on as one product
// (docs/architecture/project-groups.md). The list opens a group's page: its repos
// (rename, change the home, add, remove), the defaults its repos inherit, and Delete
// group. New group opens the dialog in new-group-modal.ts. Desktop-only: the daemon's
// group writers are not reachable from a phone.

import { html, nothing, render } from "lit-html";
import { unsafeHTML } from "lit-html/directives/unsafe-html.js";
import { api } from "../../../../shared/api";
import { showToast } from "../../../../shared/toast";
import { monogramHue } from "../../../../shared/monogram";
import { hydrateCharacterAvatars, hydrateProjectTechIcons, renderGroupFace } from "../../../../shared/projects";
import {
  eligibleRepos, homeRepoOfGroup, inheritSummary, listCachedRepoGroups, refreshRepoGroups, reposOfGroup,
} from "../../../../shared/repo-groups";
import type { ProjectConfig, RepoGroup } from "../../../../types/ipc.generated";
import { settingsHeader } from "../../ui";
import { renderGroupDefaults } from "./group-defaults";
import { openNewGroupModal } from "./new-group-modal";
import "./project-groups.css";

interface State {
  openId: string | null;
  renaming: boolean;
  confirmingDelete: boolean;
  projects: ProjectConfig[];
}

const refusal = (e: unknown): string => String(e instanceof Error ? e.message : e).replace(/^(invalid_group|repo_in_other_group): /, "");

export async function renderProjectGroupsView(root: HTMLElement): Promise<() => void> {
  const st: State = { openId: null, renaming: false, confirmingDelete: false, projects: [] };
  let alive = true;

  const load = async (): Promise<void> => {
    const [projects] = await Promise.all([api.listProjects() as Promise<ProjectConfig[]>, refreshRepoGroups()]);
    st.projects = projects;
  };

  const draw = async (): Promise<void> => {
    if (!alive) return;
    await load();
    if (!alive) return;
    const groups = listCachedRepoGroups();
    const open = groups.find((g) => g.id === st.openId) ?? null;
    if (!open) Object.assign(st, { openId: null, renaming: false, confirmingDelete: false });
    render(open ? editorPage(open) : listPage(groups), root);
    void hydrateProjectTechIcons(root);
    void hydrateCharacterAvatars(root);
    if (open) {
      const host = root.querySelector<HTMLElement>("#pgDefaultsHost");
      if (host) await renderGroupDefaults(host, open.id);
    }
  };

  const go = (openId: string | null): void => {
    Object.assign(st, { openId, renaming: false, confirmingDelete: false });
    void draw();
  };

  /** One edit of the open group; a refusal from the daemon is shown as it was worded. */
  const edit = async (id: string, patch: Parameters<typeof api.updateRepoGroup>[1], ok?: string): Promise<void> => {
    try {
      await api.updateRepoGroup(id, patch);
      if (ok) showToast(ok);
    } catch (e) {
      console.error("[project-groups] update failed", e);
      showToast(`Could not save: ${refusal(e)}`);
    }
    await draw();
  };

  const newGroup = async (): Promise<void> => {
    const g = await openNewGroupModal();
    if (g) go(g.id);
  };

  const removeRepo = (g: RepoGroup, id: string): Promise<void> => {
    const left = g.repos.filter((r) => r !== id);
    return edit(g.id, { repos: left, home_repo_id: g.home_repo_id === id ? left[0] : g.home_repo_id }, "Removed from the group.");
  };

  const deleteGroup = async (g: RepoGroup): Promise<void> => {
    try {
      await api.deleteRepoGroup(g.id);
      await refreshRepoGroups();
      showToast(`Deleted the ${g.name} group. Its repos and chats are untouched.`);
      go(null);
    } catch (e) {
      console.error("[project-groups] delete failed", e);
      showToast(`Could not delete the group: ${refusal(e)}`);
      st.confirmingDelete = false;
      await draw();
    }
  };

  const chip = (p: ProjectConfig) =>
    html`<span class="pg-repo" style="--pg-h:hsl(${monogramHue(String(p.path))} 48% 48%)">${p.name}</span>`;

  const face = (g: RepoGroup) => unsafeHTML(renderGroupFace(homeRepoOfGroup(g, st.projects)));

  function listPage(groups: RepoGroup[]) {
    const newBtn = html`<button class="icon-btn pg-new-btn" title="New group" aria-label="New group" @click=${() => void newGroup()}><i class="ph ph-plus"></i></button>`;
    return html`
      <div class="view view-settings-project-groups">
        ${settingsHeader("Project groups", { end: newBtn })}
        <div class="view-body">
          <div class="kit-section">
            <div class="kit-section-title">Groups</div>
            <p class="pg-explainer">Repos worked on as one product. Each stays its own project; a group adds one main chat, a combined git chip and defaults its repos inherit.</p>
            ${groups.length === 0
              ? html`<div class="pg-empty"><i class="ph ph-stack-simple"></i><span>No groups yet.</span></div>`
              : groups.map((g) => {
                  const repos = reposOfGroup(g, st.projects);
                  return html`
                    <div class="kit-row kit-nav-row v-focusable pg-group-row" role="button" tabindex="0" data-group=${g.id}
                      @click=${() => go(g.id)}
                      @keydown=${(e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(g.id); } }}>
                      <span class="pg-row-face">${face(g)}</span>
                      <span class="kit-row-label">${g.name}</span>
                      <span class="pg-count">${repos.length} ${repos.length === 1 ? "repo" : "repos"}</span>
                      <span class="kit-nav-arrow">›</span>
                    </div>`;
                })}
            <button type="button" class="btn-secondary pg-new" @click=${() => void newGroup()}><i class="ph ph-plus"></i> New group</button>
          </div>
        </div>
      </div>`;
  }

  function editorPage(g: RepoGroup) {
    const repos = reposOfGroup(g, st.projects);
    const home = repos.find((p) => p.id === g.home_repo_id);
    const addable = eligibleRepos(st.projects, listCachedRepoGroups(), g.id).filter((p) => !g.repos.includes(p.id));
    const rename = (input: HTMLInputElement): void => {
      const next = input.value.trim();
      st.renaming = false;
      if (!next || next === g.name) return void draw();
      void edit(g.id, { name: next }, "Renamed.");
    };
    return html`
      <div class="view view-settings-project-group">
        ${settingsHeader(g.name, { onBack: () => go(null) })}
        <div class="view-body">
          <div class="pg-col">
            <div class="pg-head">
              <div class="pg-icon">${face(g)}</div>
              <div class="pg-head-text">
                <h2>
                  ${st.renaming
                    ? html`<input class="pg-input pg-rename" .value=${g.name} aria-label="Group name" autocomplete="off" spellcheck="false"
                        @keydown=${(e: KeyboardEvent) => {
                          if (e.key === "Enter") rename(e.target as HTMLInputElement);
                          else if (e.key === "Escape") { st.renaming = false; void draw(); }
                        }}
                        @blur=${(e: Event) => { if (st.renaming) rename(e.target as HTMLInputElement); }}>`
                    : html`${g.name}
                        <button type="button" class="pg-icon-btn pg-rename-btn" title="Rename" aria-label="Rename group"
                          @click=${() => { st.renaming = true; void draw().then(() => root.querySelector<HTMLInputElement>(".pg-rename")?.focus()); }}><i class="ph ph-pencil-simple"></i></button>`}
                </h2>
                <p>Defaults every repo inherits unless it sets its own. One main chat for the group, running in ${home?.name ?? "its home repo"}.</p>
              </div>
            </div>

            <div class="pg-sec">Repos</div>
            <div class="pg-repos">
              ${repos.map((p) => {
                const isHome = p.id === g.home_repo_id;
                const summary = inheritSummary(p, g);
                return html`
                  <div class="pg-rrow" data-repo=${p.id}>
                    ${chip(p)}
                    <span class="pg-fill"></span>
                    ${isHome
                      ? html`<span class="pg-inh is-home"><i class="ph ph-house-simple"></i>home</span>`
                      : html`<button type="button" class="pg-link pg-make-home" @click=${() => void edit(g.id, { home_repo_id: p.id }, `${p.name} hosts the main chat now.`)}>Make home</button>`}
                    <span class="pg-inh${summary === "inherits all" ? "" : " is-own"}">${summary === "inherits all" ? nothing : html`<i class="ph ph-pencil-simple"></i>`}${summary}</span>
                    <button type="button" class="pg-icon-btn pg-remove" title=${repos.length === 1 ? "A group needs at least one repo" : "Remove from the group"}
                      aria-label=${`Remove ${p.name} from the group`} ?disabled=${repos.length === 1}
                      @click=${() => void removeRepo(g, p.id)}><i class="ph ph-x"></i></button>
                  </div>`;
              })}
              ${addable.length > 0
                ? html`<label class="pg-add"><i class="ph ph-plus"></i>
                    <select class="pg-add-select" aria-label="Add a repo to the group"
                      @change=${(e: Event) => {
                        const id = (e.target as HTMLSelectElement).value;
                        if (id) void edit(g.id, { repos: [...g.repos, id] }, "Added to the group.");
                      }}>
                      <option value="">Add a repo to the group</option>
                      ${addable.map((p) => html`<option value=${p.id}>${p.name}</option>`)}
                    </select></label>`
                : nothing}
            </div>

            <div class="pg-sec">Group defaults</div>
            <div class="pg-panel" id="pgDefaultsHost"></div>

            ${st.confirmingDelete
              ? html`<div class="pg-danger is-confirming">
                  <span>Delete ${g.name}? Its repos, chats and files stay as they are.</span>
                  <span class="pg-danger-actions">
                    <button type="button" class="ps-btn pg-delete-cancel" @click=${() => { st.confirmingDelete = false; void draw(); }}>Cancel</button>
                    <button type="button" class="ps-btn is-danger pg-delete-yes" @click=${() => void deleteGroup(g)}>Delete group</button>
                  </span>
                </div>`
              : html`<div class="pg-danger">
                  <span>Deleting the group keeps every repo, its chats and its settings.</span>
                  <button type="button" class="pg-delete" @click=${() => { st.confirmingDelete = true; void draw(); }}>Delete group</button>
                </div>`}
          </div>
        </div>
      </div>`;
  }

  await draw();
  return () => { alive = false; };
}
