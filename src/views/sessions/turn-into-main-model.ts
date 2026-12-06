// The pure half of "Turn into main chat" (turn-into-main.ts): who is offered the action, and the
// lines the dialog shows. Kept apart from the dialog so the menu can ask without loading it.

import { isNoProjectPath } from "../../shared/no-project";
import { isRemote } from "../../shared/transport";
import type { Instance, RepoGroup, TurningMain } from "../../types/ipc.generated";
import { isMirrored, isSubchat } from "./sessions-helpers";

/** From this context percent the dialog's hand-off switch starts on (Joe, 2026-12-04: the same
 *  point the long-chat card first offers a hand-off). */
export const HAND_OFF_FROM_PCT = 50;

export interface PromoteMoved {
  subs: number;
  remote_subs: number;
  cards: number;
}

export interface TurnTarget {
  name: string;
  path: string;
}

export interface TurnPreview {
  project_name: string;
  no_project: boolean;
  context_pct: number | null;
  /** The chat has a conversation, so there is something to copy or hand off. */
  forks: boolean;
  moved: PromoteMoved;
  stays_behind: string[];
  /** Projects without a main chat; filled only for a No project chat. */
  projects: TurnTarget[];
  /** Where a new project's folder goes by default; null when the daemon cannot tell. */
  projects_root: string | null;
}

export interface Promoted {
  project_id: string;
  project_path: string;
  successor_id: string;
  forked: boolean;
  moved: PromoteMoved;
  stays_behind: string[];
}

/** The switch `s` still waits to carry out; the chat already reads as a main chat. A failed one
 *  waits for nothing: the daemon's card asks about it. */
export function pendingSwitch(s: Instance | undefined): TurningMain | null {
  const t = s?.turning_main;
  return t && !t.failed ? t : null;
}

/** Whether a main chat already covers `chat`'s project: an open one of the project itself, or of
 *  the home repo of a group the project is in, or a chat still waiting to become one of them.
 *  Pass the put-away chats in `sessions` too. "No
 *  project" is never covered, since every main chat there stands alone. The daemon applies the
 *  same rule (`turn_main::covering_main`); this only keeps the menu from offering a refusal. */
export function hasCoveringMain(
  chat: Instance,
  sessions: readonly Instance[],
  isMain: (id: string) => boolean,
  groups: readonly RepoGroup[],
): boolean {
  if (isNoProjectPath(chat.cwd)) return false;
  const ids = new Set([chat.project_id]);
  const home = groups.find((g) => g.repos.includes(chat.project_id))?.home_repo_id;
  if (home) ids.add(home);
  const onItsWay = (s: Instance): boolean => {
    const t = pendingSwitch(s);
    return !!t && ids.has(t.project_id);
  };
  return sessions.some(
    (s) => s.session_id !== chat.session_id && !s.ended_at && !s.end_reason && !isSubchat(s) && !isMirrored(s)
      && (onItsWay(s) || (ids.has(s.project_id) && !isNoProjectPath(s.cwd) && s.kind !== "external" && isMain(s.session_id))),
  );
}

/** What the chat menu offers: `main` turns a chat into a main chat, `project` moves a No project
 *  main chat into a project, null shows nothing. */
export type TurnOffer = "main" | "project" | null;

export function turnOffer(
  chat: Instance | undefined,
  cwd: string | null | undefined,
  isMain: boolean,
  covered: boolean,
): TurnOffer {
  if (!chat || chat.ended_at || chat.end_reason || isSubchat(chat) || chat.jarvis || chat.worker_of) return null;
  // A chat on its way into a project reads as that project's main chat, which has no such offer.
  if (isMain) return !isRemote() && isNoProjectPath(cwd ?? chat.cwd) && !pendingSwitch(chat)?.folder ? "project" : null;
  return covered ? null : "main";
}

export function defaultHandOff(preview: Pick<TurnPreview, "forks" | "context_pct">): boolean {
  return preview.forks && (preview.context_pct ?? 0) >= HAND_OFF_FROM_PCT;
}

/** The line under the hand-off switch: the fill, then what the switch's position does. `moving`
 *  is a move into another folder, which always starts a new chat. */
export function handOffLine(preview: Pick<TurnPreview, "forks" | "context_pct">, on: boolean, moving: boolean): string {
  if (!preview.forks) return "No conversation yet, so there is nothing to hand off";
  const used = preview.context_pct === null ? "Context use unknown" : `${preview.context_pct}% context used`;
  if (moving) return `${used}: ${on ? "a hand-off is written, then a fresh chat carries on" : "the new main chat gets a full copy"}`;
  return `${used}: ${on ? "this chat writes it, then closes into History" : "this chat stays"}`;
}

/** What a move into another folder carries and leaves, in one paragraph. */
export function movesLine(moved: PromoteMoved, forks: boolean): string {
  const subs = moved.subs + moved.remote_subs;
  const parts: string[] = [];
  if (subs > 0) parts.push(`${subs} sub${subs === 1 ? "" : "s"}`);
  if (moved.cards > 0) parts.push(`${moved.cards} sub card${moved.cards === 1 ? "" : "s"}`);
  const family = parts.length ? `Moves with it: ${parts.join(", ")}, the decisions log, Answers and previews. ` : "";
  const empty = forks ? "" : "The chat has no conversation yet, so the new one starts empty. ";
  return `${family}${empty}This chat ends in History; files it wrote stay in the No project folder.`;
}
