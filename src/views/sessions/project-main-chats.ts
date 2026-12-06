// A project knows its main chat (`ProjectConfig.main_chat_id`, kept true by the
// daemon's `subchats/main_pointer.rs`). Two surfaces read it: the new-chat draft,
// which sends to the project's main chat instead of starting a chat of its own, and
// the sidebar, whose Main chats group lists one row per project.
//
// The pointer is read from the project list, not from the chats: the daemon sets it
// when a main chat starts and clears it when the chat closes, and it can lag a crash
// by up to its 60 second heal, so every reader here also checks the chat it names is
// still live before trusting it.

import { api } from "../../shared/api";
import type { Instance } from "../../types/ipc.generated";
import { isSubchatsOn } from "./permission-modal/gating";
import { projectName, sessionSubtitle, setTitleOverride } from "./sessions-helpers";
import { state } from "./state";
import { pausedSubs } from "./put-away";
import { pendingSwitch } from "./turn-into-main-model";
import { isNoProjectPath } from "../../shared/no-project";
import type { RepoGroup } from "../../types/ipc.generated";
import { groupHomedAt, listCachedRepoGroups, onRepoGroupsChanged, refreshRepoGroups } from "../../shared/repo-groups";

interface PointerRow {
  id: string;
  path: string;
  name: string;
  mainChatId: string | null;
}

let rows: PointerRow[] = [];
let loaded = false;
const listeners = new Set<() => void>();

/** Run `cb` after the pointers were re-read. The draft's "Goes to" line and the
 *  sidebar's Main chats group both repaint from it. */
export function onProjectMainChatsChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function samePath(a: string, b: string): boolean {
  const key = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return key(a) === key(b);
}

/** (Re)reads every project's pointer. Safe to call often: a failed read keeps what
 *  was there, so a flaky link never turns every project back into "no main chat". */
export async function loadProjectMainChats(): Promise<void> {
  // Here and not at import time: every boot calls this, and importing the module then stays free of effects.
  setTitleOverride((s) => mainChatTitle(s, state.sessions));
  try {
    const list = (await api.listProjects()) as unknown as Array<{
      id: string;
      path: string;
      name: string;
      main_chat_id?: string | null;
    }>;
    rows = (list ?? []).map((p) => ({ id: p.id, path: String(p.path), name: p.name, mainChatId: p.main_chat_id ?? null }));
    loaded = true;
    for (const cb of listeners) cb();
  } catch (e) {
    console.warn("[main-chats] pointer read failed:", e);
  }
  // The group list rides the same re-read (boot, every settings change): a group's main chat is
  // told apart from a project's by it. Its own change callback repaints, so no await here.
  void refreshRepoGroups();
}

/** False when the pointers have never been read and a read made now fails too. */
export async function ensureProjectMainChats(): Promise<boolean> {
  if (!loaded) await loadProjectMainChats();
  return loaded;
}

// A group created, renamed or deleted repaints the heads and the header the way a pointer move does.
onRepoGroupsChanged(() => { for (const cb of listeners) cb(); });

/** The pending switch of a chat that waits to move into another folder, else null. Until the daemon
 *  carries it out the chat already reads as that folder's main chat: its name and face. */
export function movingTo(s: Instance): { folder: string; project_id: string; project_name: string } | null {
  const waiting = pendingSwitch(s);
  return waiting && waiting.folder !== null ? { ...waiting, folder: waiting.folder } : null;
}

/** The group `s` is the main chat of, or null. A group's main chat is its home repo's main chat,
 *  so this is "the project's pointed chat, in a project that is a group's home". A chat that is
 *  not that pointed chat (a second main chat in the home repo, a plain chat) is never one. */
export function groupOfMainChat(s: Instance, sessions: readonly Instance[]): RepoGroup | null {
  // The pointer moves only at the real switch, so a chat waiting for it is read by its target.
  const waiting = pendingSwitch(s);
  if (waiting) return s.machine ? null : groupHomedAt(listCachedRepoGroups(), waiting.project_id) ?? null;
  const group = groupHomedAt(listCachedRepoGroups(), s.project_id);
  if (!group || standsAlone(s.project_id) || s.machine) return null;
  return pointedChat(s.project_id, sessions)?.session_id === s.session_id ? group : null;
}

/** The "No project" folder: every main chat started there stands alone (its own Plan card, subs and
 *  put-away), so the project has no single main chat for a new chat to go to and no pointer that
 *  decides which of them is "the" main chat. */
function standsAlone(projectId: string): boolean {
  const row = rows.find((r) => r.id === projectId);
  return !!row && isNoProjectPath(row.path);
}

/** What a main chat is called: its project, or its group. Its own chat name is shown nowhere.
 *  Null keeps the chat's name: no main chat, a second main chat beside the project's own, or
 *  one in "No project", where they would all read the same. */
export function mainChatTitle(s: Instance, sessions: readonly Instance[]): string | null {
  if (s.subchat_of || !isSubchatsOn(s.session_id)) return null;
  const moving = movingTo(s);
  if (moving) return groupOfMainChat(s, sessions)?.name ?? moving.project_name;
  if (isNoProjectPath(String(s.cwd ?? "")) || !listedAsProjectMain(s, sessions)) return null;
  return groupOfMainChat(s, sessions)?.name ?? projectName(s);
}

function isOpen(s: Instance): boolean {
  return !s.ended_at && !(s as { end_reason?: unknown }).end_reason && !s.subchat_of;
}

/** The chat a project points at while it is still open and in main-chat mode, even one
 *  that is closing. A pointer at a chat without the mode is stale (the daemon's heal can
 *  lag a flip), and trusting it would drop the project's real main chats from the group. */
function pointedChat(projectId: string, sessions: readonly Instance[]): Instance | null {
  const id = rows.find((r) => r.id === projectId)?.mainChatId;
  const chat = id ? sessions.find((s) => s.session_id === id) : undefined;
  return chat && isOpen(chat) && isSubchatsOn(chat.session_id) ? chat : null;
}

export interface ProjectMainChat {
  chat: Instance;
  projectName: string;
}

/** Where a new chat in the project at `projectPath` goes: its main chat, when the
 *  pointer names a chat that is still open, not on its way out, and in main-chat mode.
 *  Null for every other case, including a pointer that is not loaded yet, which
 *  leaves the draft the ordinary chat it always was. */
export function mainChatFor(projectPath: string, sessions: readonly Instance[]): ProjectMainChat | null {
  const row = rows.find((r) => samePath(r.path, projectPath));
  if (!row || standsAlone(row.id)) return null;
  const chat = pointedChat(row.id, sessions);
  // A put-away chat keeps the pointer (the daemon's reopen needs it) but cannot take a message: the
  // draft is then an ordinary chat, not a send the daemon would refuse with PUT_AWAY.
  if (!chat || chat.closing || chat.hidden_at || !isSubchatsOn(chat.session_id)) return null;
  return { chat, projectName: row.name };
}

/** Every open main chat of a "No project" folder, put away or live, newest first: the dashboard's
 *  "Open main chat" door lists them because the folder has no single main chat (`openableMainFor`
 *  is null there) and a put-away one is in no other list. Empty for any other project. */
export function ownMainChatsFor(projectPath: string, sessions: readonly Instance[]): Array<{ chat: Instance; putAway: boolean; paused: number }> {
  const row = rows.find((r) => samePath(r.path, projectPath));
  if (!row || !standsAlone(row.id)) return [];
  const newest = (s: Instance): number => Date.parse(s.started_at) || 0;
  return sessions
    .filter((s) => s.project_id === row.id && isOpen(s) && !s.closing && !s.machine && s.kind === "interactive" && isSubchatsOn(s.session_id))
    .sort((a, b) => newest(b) - newest(a))
    .map((chat) => ({ chat, putAway: !!chat.hidden_at, paused: chat.hidden_at ? pausedSubs(chat.session_id, sessions).length : 0 }));
}

/** A put-away main chat a new chat in the project would reopen, with how many subs the
 *  pause left. `mainChatFor` skips it (the daemon refuses a message into a put-away
 *  chat), so a draft asks this next. Null when the pointer names no put-away chat. */
export interface ReopenTarget extends ProjectMainChat {
  paused: number;
}

export function reopenTargetFor(projectPath: string, sessions: readonly Instance[]): ReopenTarget | null {
  const row = rows.find((r) => samePath(r.path, projectPath));
  if (!row || standsAlone(row.id)) return null;
  const chat = pointedChat(row.id, sessions);
  if (!chat || chat.closing || !chat.hidden_at || chat.machine) return null;
  return { chat, projectName: row.name, paused: pausedSubs(chat.session_id, sessions).length };
}

/** The project's main chat for the dashboard's "Open main chat" door: the pointed chat whether it
 *  is live or put away, so the door is the one deliberate way to it. Null with no open main chat. */
export function openableMainFor(projectPath: string, sessions: readonly Instance[]): { chat: Instance; putAway: boolean; paused: number } | null {
  const row = rows.find((r) => samePath(r.path, projectPath));
  if (!row || standsAlone(row.id)) return null;
  const chat = pointedChat(row.id, sessions);
  if (!chat || chat.closing || chat.machine) return null;
  const putAway = !!chat.hidden_at;
  return { chat, putAway, paused: putAway ? pausedSubs(chat.session_id, sessions).length : 0 };
}

/** The draft's reopen line: "Reopens <title>: paused, 3 subs" (just "Reopens <title>" when nothing is paused). */
export function reopenLine(t: ReopenTarget): { title: string; paused: string } {
  const n = t.paused;
  return { title: sessionSubtitle(t.chat), paused: n === 0 ? "" : `: paused, ${n} ${n === 1 ? "sub" : "subs"}` };
}

/** Whether a main chat gets a row of its own in the sidebar's Main chats group: the
 *  project's pointed chat does, and so does any main chat whose project has no open
 *  pointer (before the pointers load, or a phone that cannot read them). A second
 *  chat that also has the mode on draws in the group it would otherwise sit in. */
export function listedAsProjectMain(s: Instance, sessions: readonly Instance[]): boolean {
  if (movingTo(s) || standsAlone(s.project_id)) return true;
  const pointed = pointedChat(s.project_id, sessions);
  return !pointed || pointed.session_id === s.session_id;
}

/** Whether `s` is the chat its project's pointer names, still open and in main-chat mode: the
 *  one chat whose close is a put-away (daemon `put_away::is_project_main_chat`). Unlike
 *  `listedAsProjectMain` this is false while the pointers are not loaded, because offering
 *  "Put away" on a chat the daemon would really close hides a destructive close behind a soft word. */
export function isPointedMainChat(s: Instance, sessions: readonly Instance[]): boolean {
  // The daemon's `is_project_main_chat` also needs an interactive chat.
  if (s.machine || s.subchat_of || s.kind !== "interactive") return false;
  // Nor is a chat the daemon has not switched yet: closing it really closes it.
  const waiting = pendingSwitch(s);
  if (waiting && !waiting.was_main) return false;
  // Every open main chat in "No project" is its own; the daemon's `is_no_project_main` says the same.
  if (standsAlone(s.project_id)) return isOpen(s) && isSubchatsOn(s.session_id);
  return pointedChat(s.project_id, sessions)?.session_id === s.session_id;
}

/** The "Goes to ..." line's text, escaped for markup. */
export function goesToLine(main: ProjectMainChat): { title: string; project: string } {
  return { title: sessionSubtitle(main.chat), project: main.projectName };
}

/** Test seam: replaces the loaded pointers. */
export function setProjectMainChatsForTest(next: Array<{ id: string; path: string; name: string; mainChatId: string | null }>): void {
  rows = next;
  loaded = true;
  for (const cb of listeners) cb();
}
