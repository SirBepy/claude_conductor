import { html, nothing, render } from "lit-html";
import { api } from "../../../../shared/api";
import { showToast } from "../../../../shared/toast";
import type { ProjectMcpServer } from "../../../../types/ipc.generated";
import type { ProjectCfg } from "./project-cfg";

/** The project's own MCP servers (a local app's HTTP `/mcp`, or a stdio program
 *  such as Roblox Studio's `mcp.bat`): a list with a sign-in button, an edit and a
 *  remove per row, and an add form. Takes effect on the next turn's spawn, where
 *  the daemon probes each server before writing it in. */

const POLL_MS = 1500;
const POLL_FOR_MS = 120_000;

/** Same rule as the daemon (`project_mcp::check`): the name becomes the tool prefix. */
export function validMcpName(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name) && name !== "cc_conductor";
}

export function validMcpUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** What the add form's one field means: an http(s) URL, or a command line
 *  (program then arguments, double quotes keep a path with spaces together).
 *  `null` is a URL-looking value that is not http(s), or an empty command. */
export function parseMcpTarget(text: string): { url: string; command: string; args: string[] } | null {
  const t = text.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return validMcpUrl(t) ? { url: t, command: "", args: [] } : null;
  const parts: string[] = [];
  for (const m of t.matchAll(/"([^"]*)"|(\S+)/g)) parts.push(m[1] ?? m[2] ?? "");
  const [command, ...args] = parts;
  return command ? { url: "", command, args } : null;
}

/** One line for a listed server: its URL, or its command line. */
export function mcpTargetText(s: ProjectMcpServer): string {
  return s.url || [s.command, ...s.args].map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
}

/** Whether saving `target` over `orig` drops a stored sign-in: only an HTTP
 *  server has one, and it belongs to the URL it was given for. */
export function editSignsOut(orig: ProjectMcpServer, target: { url: string }): boolean {
  return !!orig.url && orig.url !== target.url;
}

async function currentServers(cwd: string): Promise<{ id: string | null; servers: ProjectMcpServer[] }> {
  const projects = (await api.listProjects()) as unknown as ProjectCfg[];
  const proj = projects.find((p) => p.path === cwd);
  return { id: proj?.id ?? null, servers: proj?.mcp_servers ?? [] };
}

async function save(cwd: string, next: ProjectMcpServer[]): Promise<void> {
  const { id } = await currentServers(cwd);
  const projectId = id ?? (await api.ensureProject(cwd)).id;
  await api.updateProject(projectId, { mcp_servers: next });
}

// Which row is mid-edit or mid-confirm. Kept across a redraw (a sign-in poll or a
// save redraws the whole row) and dropped when the pane shows another project or is
// mounted afresh (a new root element).
const ui: { root: Element | null; cwd: string; editing: string | null; confirming: string | null } = {
  root: null,
  cwd: "",
  editing: null,
  confirming: null,
};

export async function renderMcpServersRow(cwd: string): Promise<void> {
  const root = document.getElementById("mcpServersControl");
  if (!cwd || !root) return;
  if (ui.cwd !== cwd || ui.root !== root) Object.assign(ui, { root, cwd, editing: null, confirming: null });
  const { servers } = await currentServers(cwd);
  const httpUrls = servers.filter((s) => s.url).map((s) => s.url);
  const signed: Record<string, boolean> = httpUrls.length
    ? await api.mcpSignedIn(httpUrls).catch(() => ({}))
    : {};
  const redraw = () => renderMcpServersRow(cwd);
  const mode = (editing: string | null, confirming: string | null) => {
    Object.assign(ui, { editing, confirming });
    return redraw();
  };

  const signIn = async (s: ProjectMcpServer) => {
    try {
      const { auth_url } = await api.mcpSignIn(s.url);
      await api.openExternal(auth_url);
      showToast(`Finish signing in to ${s.name} in the browser.`);
      const until = Date.now() + POLL_FOR_MS;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if ((await api.mcpSignedIn([s.url]))[s.url]) {
          showToast(`Signed in to ${s.name}.`);
          break;
        }
      }
    } catch (e) {
      console.error("[project-settings] mcp sign-in failed", e);
      showToast(`Could not start sign-in: ${e}`);
    }
    await redraw();
  };

  // The tokens sit in one file keyed by URL, so they are cleared after the list is
  // saved: the daemon then sees the URL unlisted and spares one another project lists.
  const clearSignIn = async (url: string): Promise<boolean> => {
    if (!url) return false;
    try {
      return (await api.mcpSignOut([url])).signed_out.includes(url);
    } catch (e) {
      console.error("[project-settings] mcp sign-out failed", e);
      return false;
    }
  };

  const remove = async (s: ProjectMcpServer) => {
    ui.confirming = null;
    try {
      await save(cwd, servers.filter((x) => x.name !== s.name));
      const wasSignedOut = await clearSignIn(s.url);
      showToast(wasSignedOut ? `Removed ${s.name} and its sign-in.` : `Removed ${s.name}.`);
    } catch (e) {
      console.error("[project-settings] mcp remove failed", e);
      showToast(`Could not remove ${s.name}: ${e}`);
    }
    await redraw();
  };

  const field = (row: Element | null, cls: string) => row?.querySelector<HTMLInputElement>(`.${cls}`)?.value ?? "";

  const saveEdit = async (orig: ProjectMcpServer) => {
    const row = root.querySelector(".mcp-row.is-editing");
    const name = field(row, "mcp-edit-name").trim();
    const target = parseMcpTarget(field(row, "mcp-edit-target"));
    if (!validMcpName(name)) return showToast("Name: letters, digits, - or _ only.");
    if (!target) return showToast("Enter an http:// or https:// URL, or a command to run.");
    if (name !== orig.name && servers.some((s) => s.name === name)) return showToast(`${name} is already listed.`);
    const next = { name, ...target };
    if (name === orig.name && target.url === orig.url && target.command === orig.command && target.args.join("\n") === orig.args.join("\n")) {
      return void (await mode(null, null));
    }
    ui.editing = null;
    try {
      await save(cwd, servers.map((s) => (s.name === orig.name ? next : s)));
      const wasSignedOut = editSignsOut(orig, target) && (await clearSignIn(orig.url));
      showToast(
        wasSignedOut
          ? `Saved ${name}. Its sign-in belonged to the old URL, so sign in again.`
          : `Saved ${name}. It loads on the next turn.`,
      );
    } catch (e) {
      console.error("[project-settings] mcp edit failed", e);
      showToast(`Could not save ${orig.name}: ${e}`);
    }
    await redraw();
  };

  const add = async () => {
    const name = (root.querySelector<HTMLInputElement>("#mcpNewName")?.value ?? "").trim();
    const target = parseMcpTarget(root.querySelector<HTMLInputElement>("#mcpNewUrl")?.value ?? "");
    if (!validMcpName(name)) return showToast("Name: letters, digits, - or _ only.");
    if (!target) return showToast("Enter an http:// or https:// URL, or a command to run.");
    if (servers.some((s) => s.name === name)) return showToast(`${name} is already listed.`);
    try {
      await save(cwd, [...servers, { name, ...target }]);
      showToast(`Added ${name}. It loads on the next turn.`);
    } catch (e) {
      console.error("[project-settings] mcp add failed", e);
      showToast(`Could not add ${name}: ${e}`);
    }
    await redraw();
  };

  const onEditKey = (e: KeyboardEvent, s: ProjectMcpServer) => {
    if (e.key === "Enter") void saveEdit(s);
    else if (e.key === "Escape") void mode(null, null);
  };

  // The sign-out note shows only while an edit would actually cause it.
  const syncHint = (e: Event, s: ProjectMcpServer) => {
    const row = (e.target as HTMLElement).closest(".mcp-row");
    const target = parseMcpTarget(field(row, "mcp-edit-target"));
    const hint = row?.querySelector<HTMLElement>(".mcp-edit-hint");
    if (hint) hint.hidden = !(signed[s.url] && target && editSignsOut(s, target));
  };

  const editRow = (s: ProjectMcpServer) => html`
    <div class="mcp-row is-editing">
      <input
        class="inline-input mcp-edit-name"
        aria-label="Name"
        .value=${s.name}
        autocomplete="off"
        spellcheck="false"
        @keydown=${(e: KeyboardEvent) => onEditKey(e, s)}
      />
      <input
        class="inline-input mcp-edit-target"
        aria-label="URL or command"
        .value=${mcpTargetText(s)}
        autocomplete="off"
        spellcheck="false"
        @input=${(e: Event) => syncHint(e, s)}
        @keydown=${(e: KeyboardEvent) => onEditKey(e, s)}
      />
      <div class="mcp-edit-hint" hidden>A new URL signs ${s.name} out of the old one. Sign in again after saving.</div>
      <div class="mcp-row-actions">
        <button type="button" class="ps-btn" @click=${() => void mode(null, null)}>Cancel</button>
        <button type="button" class="ps-btn is-primary mcp-edit-save" @click=${() => void saveEdit(s)}>Save</button>
      </div>
    </div>
  `;

  const confirmRow = (s: ProjectMcpServer) => html`
    <div class="mcp-row is-confirming">
      <div class="mcp-row-main">
        <div class="mcp-row-name">Remove ${s.name}?</div>
        <div class="mcp-row-url">
          ${s.url && signed[s.url] ? "Its sign-in goes too." : "Gone from the next chat."}
        </div>
      </div>
      <button type="button" class="ps-btn" @click=${() => void mode(null, null)}>Cancel</button>
      <button type="button" class="ps-btn is-danger mcp-confirm-yes" @click=${() => void remove(s)}>Remove</button>
    </div>
  `;

  const showRow = (s: ProjectMcpServer) => html`
    <div class="mcp-row">
      <div class="mcp-row-main">
        <div class="mcp-row-name">${s.name}</div>
        <div class="mcp-row-url" title=${mcpTargetText(s)}>${mcpTargetText(s)}</div>
      </div>
      ${!s.url
        ? nothing
        : signed[s.url]
          ? html`<span class="mcp-row-state">Signed in</span>`
          : html`<button type="button" class="ps-btn" @click=${() => void signIn(s)}>Sign in</button>`}
      <button type="button" class="mcp-act mcp-row-edit" aria-label=${`Edit ${s.name}`} title="Edit" @click=${() => void mode(s.name, null)}>
        <i class="ph ph-pencil-simple"></i>
      </button>
      <button type="button" class="mcp-act mcp-row-remove" aria-label=${`Remove ${s.name}`} title="Remove" @click=${() => void mode(null, s.name)}>
        <i class="ph ph-trash"></i>
      </button>
    </div>
  `;

  render(
    html`
      ${servers.map((s) => (ui.editing === s.name ? editRow(s) : ui.confirming === s.name ? confirmRow(s) : showRow(s)))}
      <div class="mcp-add">
        <input id="mcpNewName" class="inline-input" placeholder="name (e.g. rodge)" autocomplete="off" spellcheck="false" />
        <input id="mcpNewUrl" class="inline-input" placeholder="http://localhost:PORT/mcp, or a command to run" autocomplete="off" spellcheck="false" />
        <button type="button" class="ps-btn" @click=${() => void add()}>Add</button>
      </div>
    `,
    root,
  );
  root.querySelector<HTMLInputElement>(".mcp-row.is-editing .mcp-edit-name:not([data-focused])")?.focus();
  root.querySelector(".mcp-edit-name")?.setAttribute("data-focused", "");
}
