import { api } from "../../../../shared/api";
import { showToast } from "../../../../shared/toast";
import {
  defaultSource, groupOfProject, groupSetsField, listCachedRepoGroups, type GroupDefaultField,
} from "../../../../shared/repo-groups";
import type { ProjectConfig, RepoGroup } from "../../../../types/ipc.generated";
import type { ProjectCfg } from "./project-cfg";

/** What a repo's field holds when it sets nothing of its own (so the group's applies). */
const UNSET: Record<GroupDefaultField, unknown> = {
  preferred_account_id: null,
  tracker: null,
  mcp_servers: [],
  broker_services: null,
  browser: null,
};

const FIELD_NAME: Record<GroupDefaultField, string> = {
  preferred_account_id: "Account",
  tracker: "Tickets",
  mcp_servers: "MCP servers",
  broker_services: "Broker services",
  browser: "Browser",
};

/** The tag text and icon a repo's field shows next to its label, or null for none. */
export function sourceTag(project: ProjectCfg, group: RepoGroup | null, field: GroupDefaultField): { own: boolean; resettable: boolean } | null {
  if (!group) return null;
  const src = defaultSource(project as unknown as Pick<ProjectConfig, GroupDefaultField>, group, field);
  if (src === "group") return { own: false, resettable: false };
  // "own" only means something while the group sets the same field: otherwise nothing is overridden.
  return src === "own" && groupSetsField(group, field) ? { own: true, resettable: true } : null;
}

/** Tags this repo's Account, Tickets, Browser, MCP servers and Broker services "from group"
 *  or "own" (own is orange and has a reset that clears the repo's value so the
 *  group's applies again), and says at the top which group the repo is in. A repo
 *  in no group shows none of it. `redraw` repaints the rows after a reset. */
export async function renderGroupSources(cwd: string, redraw: () => Promise<void>): Promise<void> {
  const slots = [...document.querySelectorAll<HTMLElement>("[data-src]")];
  const note = document.getElementById("groupNote");
  if (!cwd || (slots.length === 0 && !note)) return;
  const groups = listCachedRepoGroups();
  const projects = (await api.listProjects()) as unknown as ProjectCfg[];
  const proj = projects.find((p) => p.path === cwd);
  const group = proj ? groupOfProject(groups, proj.id) : null;

  if (note) {
    note.hidden = !group;
    note.textContent = group
      ? `In the ${group.name} group. Settings tagged from group follow it; change one here and only this repo overrides it.`
      : "";
  }
  for (const slot of slots) {
    const field = slot.dataset["src"] as GroupDefaultField;
    const tag = proj ? sourceTag(proj, group, field) : null;
    slot.replaceChildren();
    if (!tag || !group || !proj) continue;
    const chip = document.createElement("span");
    chip.className = `ps-src-chip${tag.own ? " is-own" : ""}`;
    chip.innerHTML = tag.own ? `<i class="ph ph-pencil-simple"></i>own` : `<i class="ph-fill ph-stack-simple"></i>from group`;
    slot.append(chip);
    if (!tag.resettable) continue;
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "ps-src-reset";
    reset.title = `Back to the ${group.name} group's ${FIELD_NAME[field].toLowerCase()}`;
    reset.setAttribute("aria-label", `Reset ${FIELD_NAME[field]} to the group`);
    reset.innerHTML = `<i class="ph ph-arrow-counter-clockwise"></i>`;
    reset.onclick = () => {
      void (async () => {
        reset.disabled = true;
        try {
          await api.updateProject(proj.id, { [field]: UNSET[field] });
          showToast(`${FIELD_NAME[field]} follows ${group.name} again.`);
        } catch (e) {
          console.error("[project-settings] reset to group failed", e);
          showToast(`Could not reset ${FIELD_NAME[field].toLowerCase()}: ${e}`);
        }
        await redraw();
      })();
    };
    slot.append(reset);
  }
}
