// Which projects have chats open, and what state each chat is in. A "project" here is a main
// chat with all its subs (they may run in other repos), plus the plain chats of the same project
// that are busy. Finished and idle chats are left out on purpose: Joe only asked for open ones.

import type { Instance } from "../../types/ipc.generated";
import { isSubchatsOn } from "./permission-modal/gating";
import { mainChatInfo, type SubKind } from "./main-chat";
import { groupOfMainChat, listedAsProjectMain, mainChatTitle } from "./project-main-chats";
import { projectName, sessionSubtitle } from "./sessions-helpers";
import { isNoProjectPath } from "../../shared/no-project";

/** Fired on `document` by every sidebar render, so an open list follows the chats without the
 *  sidebar importing it. */
export const SIDEBAR_RENDERED_EVENT = "cc-sidebar-rendered";

/** Red asks, yellow works, indigo waits on something of its own, grey is open but not running. */
export type ChatState = "asking" | "working" | "waiting" | "idle";

export const CHAT_STATE_ORDER: readonly ChatState[] = ["asking", "working", "waiting", "idle"];

export interface ListChat {
  id: string;
  name: string;
  /** A sub's type icon is read off its brief, any other chat's off its name. */
  isSub: boolean;
  state: ChatState;
  /** The state in words, for the tooltip and screen readers. */
  note: string;
}

export interface ListProject {
  key: string;
  name: string;
  cwd: string;
  machineId: string | null;
  /** The chat a click on the project's own row opens. */
  openId: string;
  mainWorking: boolean;
  putAway: boolean;
  chats: ListChat[];
}

const SUB_STATE: Record<Exclude<SubKind, "finished">, ChatState> = {
  asking: "asking", working: "working", waiting: "waiting",
  queued: "idle", paused: "idle", limited: "idle", stopped: "idle",
};

const NOTE: Record<ChatState, string> = {
  asking: "asks you", working: "working", waiting: "waiting", idle: "not running",
};

const isEnded = (s: Instance): boolean => !!s.ended_at || !!(s as { end_reason?: unknown }).end_reason;

/** The state of a chat that is not a sub, or null when it is only sitting idle. */
function ownState(s: Instance, sessions: readonly Instance[]): ChatState | null {
  const asks = mainChatInfo(s, sessions).hoverRows.some((r) => r.id === s.session_id && r.kind === "asking");
  if (asks) return "asking";
  if (s.frozen) return null;
  if (s.busy || s.local_task_running === true || s.awaiting === "working") return "working";
  return s.awaiting === "waiting" ? "waiting" : null;
}

const byState = (a: ListChat, b: ListChat): number => CHAT_STATE_ORDER.indexOf(a.state) - CHAT_STATE_ORDER.indexOf(b.state);

/** Every project with at least one open chat: live ones before put-away ones, then the busiest. */
export function chatsByProject(sessions: readonly Instance[], hidden: ReadonlySet<string>): ListProject[] {
  const open = sessions.filter((s) => s.kind === "interactive" && !isEnded(s));
  const isMain = (s: Instance): boolean =>
    !s.subchat_of && (isSubchatsOn(s.session_id) || open.some((o) => o.subchat_of === s.session_id));
  const mains = open.filter(isMain);
  const mainIds = new Set(mains.map((s) => s.session_id));
  const out = new Map<string, ListProject>();
  /** Where a project's plain chats go: its own main chat's entry, never a group's. */
  const plainHome = new Map<string, string>();
  const homeKey = (s: Instance): string => `${s.machine?.id ?? ""}:${s.project_id}`;

  const entry = (key: string, s: Instance, name: string, putAway: boolean): ListProject => {
    let p = out.get(key);
    if (!p) {
      p = { key, name, cwd: String(s.cwd ?? ""), machineId: s.machine?.id ?? null, openId: s.session_id, mainWorking: false, putAway, chats: [] };
      out.set(key, p);
    }
    return p;
  };

  for (const main of mains) {
    const putAway = !!main.hidden_at || hidden.has(main.session_id);
    const p = entry(main.session_id, main, mainChatTitle(main, sessions) ?? sessionSubtitle(main), putAway);
    if (!groupOfMainChat(main, sessions) && !isNoProjectPath(p.cwd) && listedAsProjectMain(main, sessions)) {
      plainHome.set(homeKey(main), p.key);
    }
    const own = main.closing ? null : ownState(main, sessions);
    p.mainWorking = own === "working";
    if (own) p.chats.push({ id: main.session_id, name: "Main chat", isSub: false, state: own, note: NOTE[own] });
    for (const sub of mainChatInfo(main, open).subs) {
      if (sub.kind === "finished") continue;
      p.chats.push({ id: sub.id, name: sub.name, isSub: true, state: SUB_STATE[sub.kind], note: sub.progress });
    }
  }

  for (const s of open) {
    if (mainIds.has(s.session_id) || s.closing || s.subchat_finished) continue;
    // A sub whose main chat is gone has no entry to sit under, so it lists as a plain chat.
    if (s.subchat_of && mainIds.has(s.subchat_of)) continue;
    const state = ownState(s, sessions);
    if (!state) continue;
    const putAway = !!s.hidden_at || hidden.has(s.session_id);
    const home = plainHome.get(homeKey(s));
    const p = home ? out.get(home)! : entry(`project:${homeKey(s)}`, s, projectName(s), putAway);
    p.putAway &&= putAway;
    p.chats.push({ id: s.session_id, name: sessionSubtitle(s), isSub: false, state, note: NOTE[state] });
  }

  const list = [...out.values()].filter((p) => p.chats.length > 0);
  for (const p of list) p.chats.sort(byState);
  return list.sort((a, b) => Number(a.putAway) - Number(b.putAway) || b.chats.length - a.chats.length || a.name.localeCompare(b.name));
}
