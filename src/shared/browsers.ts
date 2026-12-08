// Joe's browser profiles as the daemon sees them (`browser_status`): the ones that
// have the bridge extension or are connected. A browser's id ("brave/Profile 8", or
// the bare app for "whichever profile") is what settings and projects store.
import { api } from "./api";

export interface BrowserRow {
  id: string;
  app: "chrome" | "edge" | "brave";
  /** The name Joe gave it, else the browser's own. */
  name: string;
  /** The browser's own name for the profile: "Brave Work". */
  browserName: string;
  connected: boolean;
}

export const BROWSER_APP_LABEL: Record<BrowserRow["app"], string> = { chrome: "Chrome", edge: "Edge", brave: "Brave" };

/** Empty when the daemon cannot say (the phone, an older daemon). */
export async function listBrowsers(): Promise<BrowserRow[]> {
  try {
    return (await api.browserStatus()).browsers ?? [];
  } catch {
    return [];
  }
}

/** The default browser Settings holds, as an id. */
export function defaultBrowserId(settings: Record<string, unknown>): string {
  const app = settings["claudeBrowserMineApp"];
  const profile = settings["claudeBrowserMineProfile"];
  const known = app === "edge" || app === "brave" ? app : "chrome";
  return typeof profile === "string" && profile.trim() ? `${known}/${profile.trim()}` : known;
}

/** What to call `id`, also when no row has it (removed, or any profile of an app). */
export function browserLabel(rows: readonly BrowserRow[], id: string): string {
  const row = rows.find((r) => r.id === id);
  if (row) return row.name;
  const [app, folder] = id.split("/", 2);
  const label = BROWSER_APP_LABEL[app as BrowserRow["app"]] ?? app!;
  return folder ? `${label} ${folder} (not found)` : `${label}, last one connected`;
}

/** The options a browser select offers: every row, plus `keep` when no row is it. */
export function browserOptions(rows: readonly BrowserRow[], keep: string): { id: string; label: string }[] {
  const options = rows.map((r) => ({ id: r.id, label: r.name }));
  if (keep && !options.some((o) => o.id === keep)) options.push({ id: keep, label: browserLabel(rows, keep) });
  return options;
}
