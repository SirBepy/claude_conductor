// Settings > Project groups > New group: a name, the repos (known projects that are in
// no group yet) and which of them hosts the group's one main chat. Drawn in the shared
// modal host with the project picker's own row and footer classes, so it reads as that
// dialog's sibling. Resolves the created group, or null on cancel.

import { html, render } from "lit-html";
import { escapeHtml } from "../../../../shared/escape-html";
import { api } from "../../../../shared/api";
import { showToast } from "../../../../shared/toast";
import { closeHostCard, modalCardSlot, presentHostCard, setBackdropCancel } from "../../../../shared/modal";
import { eligibleRepos, groupFormError, refreshRepoGroups } from "../../../../shared/repo-groups";
import type { ProjectConfig, RepoGroup } from "../../../../types/ipc.generated";
import "../../../../shared/modal.css";
import "../../../sessions/project-picker.css";
import "./project-groups.css";

export async function openNewGroupModal(): Promise<RepoGroup | null> {
  const [projects, groups] = await Promise.all([api.listProjects() as Promise<ProjectConfig[]>, refreshRepoGroups()]);
  const choices = eligibleRepos(projects, groups);

  return new Promise<RepoGroup | null>((resolve) => {
    let name = "";
    const picked: string[] = [];
    let home = "";
    let saving = false;
    let error: string | null = null;
    let card: HTMLElement | null = null;

    const close = (result: RepoGroup | null): void => {
      document.removeEventListener("keydown", onKey);
      closeHostCard();
      resolve(result);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") { e.preventDefault(); close(null); }
    };
    document.addEventListener("keydown", onKey);
    setBackdropCancel(() => close(null));

    const repoRow = (p: ProjectConfig): string => {
      const on = picked.includes(p.id);
      return `
        <li class="project-picker-row ng-row" data-id="${escapeHtml(p.id)}">
          <div class="project-picker-avatar"><i class="ph ph-folder"></i></div>
          <div class="project-picker-info">
            <span class="project-picker-name">${escapeHtml(p.name)}</span>
            <span class="project-picker-path">${escapeHtml(String(p.path))}</span>
          </div>
          ${on && home === p.id ? `<span class="ng-hint is-home"><i class="ph ph-house-simple"></i>home</span>` : ""}
          <label class="switch"><input type="checkbox" class="ng-pick" aria-label="${escapeHtml(`Add ${p.name}`)}"${on ? " checked" : ""}><span class="slider"></span></label>
        </li>`;
    };

    const bodyHtml = (): string => {
      const pickedProjects = picked.map((id) => projects.find((p) => p.id === id)).filter((p): p is ProjectConfig => !!p);
      const problem = groupFormError(name, picked, home);
      return `
        <header class="modal-header"><h3>New group</h3></header>
        <div class="modal-body project-picker-body ng-body">
          <div class="pg-field"><span class="pg-label">Name</span><input class="pg-input" id="ngName" value="${escapeHtml(name)}" autocomplete="off" spellcheck="false" placeholder="Zirtue"></div>
          <div class="pg-field"><span class="pg-label">Repos</span>
            ${choices.length === 0
              ? `<p class="pg-note">Every project is already in a group. Delete or edit one first.</p>`
              : `<ul class="project-picker-list ng-list">${choices.map(repoRow).join("")}</ul>`}
          </div>
          <div class="pg-field"><span class="pg-label">Main chat runs in</span>
            <div class="pg-pick">
              <select class="pg-select" id="ngHome" aria-label="Main chat runs in"${pickedProjects.length === 0 ? " disabled" : ""}>
                ${pickedProjects.length === 0 ? `<option>Pick a repo first</option>` : pickedProjects.map((p) => `<option value="${escapeHtml(p.id)}"${p.id === home ? " selected" : ""}>${escapeHtml(p.name)}${p.id === home ? " (home)" : ""}</option>`).join("")}
              </select>
              <span class="pg-note">The group's one main chat lives here. Its subs can work in any repo of the group.</span>
            </div>
          </div>
          <p class="pg-note ng-foot">Repos stay their own projects: git, worktrees and push gates are still per repo. Deleting the group later keeps every repo and its chats.</p>
          ${error ? `<div class="pg-error" role="alert"><i class="ph ph-warning-circle"></i> ${escapeHtml(error)}</div>` : ""}
        </div>
        <footer class="modal-footer pp-footer">
          <span style="flex:1"></span>
          <button type="button" class="btn-secondary ng-cancel">Cancel</button>
          <button type="button" class="btn-primary ng-create"${saving || problem ? " disabled" : ""} title="${escapeHtml(problem ?? "")}"><i class="ph ph-stack-simple"></i> Create group</button>
        </footer>`;
    };

    const create = async (): Promise<void> => {
      if (saving || groupFormError(name, picked, home)) return;
      saving = true;
      error = null;
      draw();
      try {
        const g = await api.createRepoGroup({ name: name.trim(), repos: picked, homeRepoId: home });
        await refreshRepoGroups();
        showToast(`Created the ${g.name} group.`);
        close(g);
      } catch (e) {
        saving = false;
        error = String(e instanceof Error ? e.message : e).replace(/^invalid_group: /, "");
        draw();
      }
    };

    // Keeps the typed name and the focus across a redraw (a repo toggle redraws the card).
    const draw = (): void => {
      if (!card) return;
      const focusName = document.activeElement?.id === "ngName";
      card.innerHTML = bodyHtml();
      card.querySelector<HTMLInputElement>("#ngName")?.addEventListener("input", (e) => {
        name = (e.target as HTMLInputElement).value;
        const btn = card!.querySelector<HTMLButtonElement>(".ng-create");
        const problem = groupFormError(name, picked, home);
        if (btn) { btn.disabled = saving || !!problem; btn.title = problem ?? ""; }
      });
      card.querySelector<HTMLInputElement>("#ngName")?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void create();
      });
      card.querySelectorAll<HTMLInputElement>(".ng-pick").forEach((box) => {
        box.addEventListener("change", () => {
          const id = box.closest<HTMLElement>(".ng-row")!.dataset["id"]!;
          if (box.checked) picked.push(id);
          else picked.splice(picked.indexOf(id), 1);
          // The first repo picked hosts the main chat until Joe chooses another.
          if (!picked.includes(home)) home = picked[0] ?? "";
          draw();
        });
      });
      card.querySelector<HTMLSelectElement>("#ngHome")?.addEventListener("change", (e) => {
        home = (e.target as HTMLSelectElement).value;
        draw();
      });
      card.querySelector(".ng-cancel")?.addEventListener("click", () => close(null));
      card.querySelector(".ng-create")?.addEventListener("click", () => void create());
      if (focusName) card.querySelector<HTMLInputElement>("#ngName")?.focus();
    };

    void presentHostCard(() => {
      // Rendered through lit so closeHostCard's `render(html``)` clears it again.
      render(html`<div class="modal-card project-picker-modal pg-modal" role="dialog" aria-modal="true" aria-label="New group"></div>`, modalCardSlot());
      card = modalCardSlot().querySelector<HTMLElement>(".pg-modal")!;
      draw();
      card.querySelector<HTMLInputElement>("#ngName")?.focus();
    });
  });
}
