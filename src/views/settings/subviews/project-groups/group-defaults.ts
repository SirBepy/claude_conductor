// The defaults a group's repos inherit: account, ticket tracker, browser, MCP servers
// and broker services. Drawn with the project settings rail's own markup and controls so a repo's
// setting and the group's default read the same; every change saves the whole `defaults`
// struct through `update_repo_group` (docs/architecture/project-groups.md).

import { html, render } from "lit-html";
import { api } from "../../../../shared/api";
import type { Account } from "../../../../shared/api";
import { accountIconBadgeHtml, isApiCreditAccount } from "../../../../shared/account-chip";
import { browserOptions, listBrowsers } from "../../../../shared/browsers";
import { showToast } from "../../../../shared/toast";
import { normalizeTrelloBoard } from "../../../../shared/chat/ticket-refs";
import { listCachedRepoGroups, refreshRepoGroups } from "../../../../shared/repo-groups";
import type { GroupDefaults, RepoGroup } from "../../../../types/ipc.generated";
import { renderBrokerServices } from "../../../sessions/project-dashboard/project-config/broker-row";
import { renderMcpServersList } from "../../../sessions/project-dashboard/project-config/mcp-servers-row";
import "../../../sessions/project-dashboard/project-config/project-settings.css";
import "../../../../shared/account-chip.css";

const TRACKER_LABEL: Record<string, string> = { shortcut: "Shortcut", linear: "Linear", trello: "Trello" };
const needsWorkspace = (kind: string) => kind in TRACKER_LABEL;
const workspacePlaceholder = (kind: string) => (kind === "trello" ? "board id (trello.com/b/<id>)" : "workspace");

function current(groupId: string): RepoGroup | null {
  return listCachedRepoGroups().find((g) => g.id === groupId) ?? null;
}

/** Saves one part of the group's defaults over the stored ones, then reloads the cache.
 *  Reads the stored group fresh so a save never overwrites a part another control just saved. */
function saveDefaults(groupId: string, part: Partial<GroupDefaults>, toast: string): Promise<boolean> {
  // Saves run one after another: each reads the stored defaults and writes them all back,
  // so two overlapping ones would drop the first's part.
  const run = (saveQueue.get(groupId) ?? Promise.resolve(true)).then(() => saveNow(groupId, part, toast));
  saveQueue.set(groupId, run);
  return run;
}

const saveQueue = new Map<string, Promise<boolean>>();

async function saveNow(groupId: string, part: Partial<GroupDefaults>, toast: string): Promise<boolean> {
  try {
    const stored = (await refreshRepoGroups()).find((g) => g.id === groupId);
    if (!stored) throw new Error("this group no longer exists");
    await api.updateRepoGroup(groupId, { defaults: { ...stored.defaults, ...part } });
    await refreshRepoGroups();
    showToast(toast);
    return true;
  } catch (e) {
    console.error("[project-groups] save defaults failed", e);
    showToast(`Could not save: ${String(e instanceof Error ? e.message : e).replace(/^invalid_group: /, "")}`);
    await refreshRepoGroups();
    return false;
  }
}

/** Renders the default rows for `groupId` into `host` (a `.view-project-settings`
 *  box) and wires them. Safe to call again after any change. */
export async function renderGroupDefaults(host: HTMLElement, groupId: string): Promise<void> {
  const group = current(groupId);
  if (!group) return;
  const accounts: Account[] = (await api.listAccounts().catch(() => [] as Account[])).filter((a) => !isApiCreditAccount(a));
  const browsers = await listBrowsers();
  const defaults = group.defaults;
  const redraw = () => renderGroupDefaults(host, groupId);
  const account = accounts.find((a) => a.id === defaults.preferred_account_id) ?? null;
  const kind = defaults.tracker?.kind ?? "";
  const workspace = defaults.tracker?.workspace ?? "";

  const saveAccount = async (id: string): Promise<void> => {
    await saveDefaults(groupId, { preferred_account_id: id || null }, "Group account updated.");
    await redraw();
  };

  const saveBrowser = async (id: string): Promise<void> => {
    await saveDefaults(groupId, { browser: id || null }, "Group browser updated.");
    await redraw();
  };

  const saveTracker = async (select: HTMLSelectElement, input: HTMLInputElement): Promise<void> => {
    const k = select.value;
    if (needsWorkspace(k) && !input.value.trim()) {
      input.placeholder = workspacePlaceholder(k);
      input.hidden = false;
      input.focus();
      return;
    }
    const board = k === "trello" ? normalizeTrelloBoard(input.value) : null;
    if (k === "trello" && !board) {
      showToast("Trello board id: use the id from trello.com/b/<id>.");
      input.focus();
      return;
    }
    const tracker = k ? { kind: k as "shortcut" | "linear" | "trello" | "off", workspace: k === "off" ? "" : (board ?? input.value.trim()) } : null;
    await saveDefaults(groupId, { tracker }, "Group ticket tracker updated.");
    await redraw();
  };

  render(
    html`
      <div class="view-project-settings pg-defaults">
        <div class="ps-group">
          <div class="ps-field">
            <div class="ps-label" title="The Claude account new chats in this group's repos use, unless a repo has its own">Account</div>
            <span class="acc-row-control">
              ${account
                ? html`<span .innerHTML=${accountIconBadgeHtml(account)} style="display:contents"></span>`
                : html`<i class="ph ph-user-circle" style="font-size:20px"></i>`}
              <select id="groupAccountSelect" class="inline-select" aria-label="Group account" @change=${(e: Event) => void saveAccount((e.target as HTMLSelectElement).value)}>
                <option value="">Not set (each repo uses its own or the default)</option>
                ${accounts.map((a) => html`<option value=${a.id} ?selected=${a.id === defaults.preferred_account_id}>${a.label}</option>`)}
              </select>
            </span>
          </div>
          <div class="ps-field">
            <div class="ps-label" title="Where this group's tickets live, so ticket ids in chat link to them">Tickets</div>
            <span class="acc-row-control" id="groupTrackerControl">
              <span class="account-icon-badge"><i class="ph ph-ticket"></i></span>
              <span class="tracker-fields">
                <select id="groupTrackerKind" class="inline-select" aria-label="Group ticket tracker"
                  @change=${(e: Event) => {
                    const select = e.target as HTMLSelectElement;
                    const input = host.querySelector<HTMLInputElement>("#groupTrackerWorkspace")!;
                    // A Shortcut/Linear slug is not a Trello board id, so crossing that line drops it.
                    if ((select.value === "trello") !== (kind === "trello")) input.value = "";
                    void saveTracker(select, input);
                  }}>
                  ${[["", "Not set (each repo follows its git remote)"], ["shortcut", "Shortcut"], ["linear", "Linear"], ["trello", "Trello"], ["off", "None"]].map(
                    ([v, label]) => html`<option value=${v!} ?selected=${v === kind}>${label}</option>`,
                  )}
                </select>
                <input id="groupTrackerWorkspace" class="inline-input" type="text" placeholder=${workspacePlaceholder(kind)}
                  .value=${workspace} ?hidden=${!needsWorkspace(kind)} aria-label="Workspace"
                  @change=${(e: Event) => void saveTracker(host.querySelector<HTMLSelectElement>("#groupTrackerKind")!, e.target as HTMLInputElement)}>
              </span>
            </span>
          </div>
          ${browsers.length || defaults.browser
            ? html`<div class="ps-field ps-browser">
                <div class="ps-label" title="Which of your browsers this group's chats drive in My browser mode">Browser</div>
                <span class="acc-row-control">
                  <span class="account-icon-badge"><i class="ph ph-globe"></i></span>
                  <select id="groupBrowserSelect" class="inline-select" aria-label="Group browser" @change=${(e: Event) => void saveBrowser((e.target as HTMLSelectElement).value)}>
                    <option value="">Not set (each repo uses its own or the default)</option>
                    ${browserOptions(browsers, defaults.browser ?? "").map((o) => html`<option value=${o.id} ?selected=${o.id === defaults.browser}>${o.label}</option>`)}
                  </select>
                </span>
              </div>`
            : ""}
        </div>
        <div class="ps-group">
          <div class="ps-group-title" title="MCP servers every repo of the group loads, unless the repo lists its own. Each is checked before a turn starts and left out if it does not answer or is not found.">MCP servers</div>
          <div class="ps-field" id="mcpServersControl"></div>
        </div>
        <div class="ps-group">
          <div class="ps-group-title" title="Which API services (Shortcut, Linear, Figma ...) the group's chats may call through Conductor, which keeps the tokens out of the chat.">Broker services</div>
          <div class="ps-field" id="groupBrokerControl"></div>
        </div>
      </div>
    `,
    host,
  );

  await renderMcpServersList({
    key: `group:${groupId}`,
    read: async () => current(groupId)?.defaults.mcp_servers ?? [],
    write: async (next) => {
      const ok = await saveDefaults(groupId, { mcp_servers: next }, "Group MCP servers updated.");
      if (!ok) throw new Error("the group's servers were not saved");
    },
  });
  const broker = host.querySelector<HTMLElement>("#groupBrokerControl");
  if (broker) {
    renderBrokerServices(broker, defaults.broker_services ?? null, {
      unsetHint: "Not set: each repo gets its tracker's service and Figma.",
      onChange: (next) => void saveDefaults(groupId, { broker_services: next }, "Group broker services updated.").then(redraw),
    });
  }
}
