import { html, nothing, render } from "lit-html";
import { api } from "../../../../shared/api";
import { showToast } from "../../../../shared/toast";
import { BROKER_SERVICES } from "../../../../shared/repo-groups";
import type { ProjectCfg } from "./project-cfg";

/** Which API services (Shortcut, Linear, Figma ...) a chat may call through the
 *  broker (`api_read` / `api_write`). `null` is "not set": the tracker plus Figma.
 *  A list is exactly that set, and an empty list binds nothing on purpose
 *  (docs/architecture/api-broker.md, "Binding"). The same control draws a
 *  project's own list and a group's default list. */
export function renderBrokerServices(
  root: HTMLElement,
  value: string[] | null,
  opts: { unsetHint: string; onChange: (next: string[] | null) => void },
): void {
  const toggle = (id: string) => {
    const set = new Set(value ?? []);
    if (!set.delete(id)) set.add(id);
    opts.onChange(BROKER_SERVICES.map((s) => s.id).filter((s) => set.has(s)));
  };
  const hint = value === null ? opts.unsetHint : value.length === 0 ? "Binds no service: chats cannot call any API." : "";
  render(
    html`
      <div class="bs-chips" role="group" aria-label="Broker services">
        ${BROKER_SERVICES.map(
          (s) => html`<button
            type="button"
            class="bs-chip${value?.includes(s.id) ? " is-on" : ""}"
            data-service=${s.id}
            aria-pressed=${value?.includes(s.id) ? "true" : "false"}
            @click=${() => toggle(s.id)}
          >${s.label}</button>`,
        )}
      </div>
      <div class="bs-hint">
        ${hint}
        ${value !== null
          ? html`<button type="button" class="bs-default" @click=${() => opts.onChange(null)}>Use the default</button>`
          : nothing}
      </div>
    `,
    root,
  );
}

/** A project's own broker services, saved on the project; unset follows its group,
 *  else the tracker plus Figma. */
export async function renderBrokerRow(cwd: string): Promise<void> {
  const root = document.getElementById("brokerServicesControl");
  if (!cwd || !root) return;
  const projects = (await api.listProjects()) as unknown as ProjectCfg[];
  const proj = projects.find((p) => p.path === cwd);
  const own = proj?.broker_services ?? null;
  const save = async (next: string[] | null): Promise<void> => {
    try {
      const id = proj?.id ?? (await api.ensureProject(cwd)).id;
      await api.updateProject(id, { broker_services: next });
      showToast("Broker services updated for new turns.");
    } catch (e) {
      console.error("[project-settings] update broker services failed", e);
      showToast(`Could not update broker services: ${e}`);
    }
    await renderBrokerRow(cwd);
  };
  renderBrokerServices(root, own, {
    unsetHint: root.dataset["unsetHint"] || "Not set: the tracker's service and Figma.",
    onChange: (next) => void save(next),
  });
}
