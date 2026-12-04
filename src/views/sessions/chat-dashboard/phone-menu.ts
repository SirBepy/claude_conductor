// The paged phone header is only a name and the ⋮, so what its chips said lives
// in that menu: model and effort, account and usage (the statusline's own row),
// the subchat list and the chat's history.

import type { ItemDesc } from "../chat-menu-items";
import { currentChatDashboard } from "./chat-dashboard";
import { OPEN_MODEL_EFFORT } from "./phone-menu-event";

/** On the pane while the statusline row is brought back (phone-pages.css). */
export const CHIPS_OPEN = "cdp-chips-open";

/** The paged chat's own rows of the ⋮ menu; none for any other chat. */
export function phoneMenuItems(anchor: HTMLElement | null): ItemDesc[] {
  const dash = currentChatDashboard();
  if (dash?.layout !== "pages") return [];
  const header = dash.pane.querySelector<HTMLElement>(".session-header");
  const config = header?.querySelector(".meta-cfg-combo-text")?.textContent ?? "";
  const chips = dash.pane.classList.contains(CHIPS_OPEN);
  const subs = header?.querySelector<HTMLElement>(".sub-count-btn");
  const subList: ItemDesc[] = subs
    ? [{ icon: "tree-structure", label: `Subchats (${subs.textContent?.trim() ?? ""})`, run: () => { subs.click(); } }]
    : [];
  return [
    {
      icon: "brain",
      label: config ? `Model and effort: ${config}` : "Model and effort",
      run: config && header && anchor
        ? () => { header.dispatchEvent(new CustomEvent(OPEN_MODEL_EFFORT, { detail: anchor })); }
        : undefined,
      disabledReason: config ? undefined : "Not known until the chat answers",
    },
    {
      icon: "gauge",
      label: "Account and usage",
      isOn: chips,
      checkDot: chips,
      run: () => { dash.pane.classList.toggle(CHIPS_OPEN); },
    },
    ...subList,
    {
      icon: "clock-counter-clockwise",
      label: "History",
      run: () => { dash.openHistory(); },
    },
  ];
}
