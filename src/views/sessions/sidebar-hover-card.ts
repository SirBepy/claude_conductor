import { invoke } from "../../shared/ipc";
import { isRemote } from "../../shared/transport";
import type { ContextStatus, Instance } from "../../types/ipc.generated";
import { state } from "./state";
import { cwdToProjectName, sessionSubtitle } from "./sessions-helpers";
import { ctxPctOf, ctxStatusCache } from "./session-statusbar-helpers";
import { questionProgressFor } from "./question-progress";
import { buildHoverCardHtml } from "./sidebar-hover-card-html";
import { mainChatInfo, showsSubs } from "./main-chat";
import { tierLabel } from "../../shared/model-name";
import { CLOSES_WHEN_SUBS_FINISH } from "./sidebar-row-visuals";
import { pendingSwitch, waitingLine } from "./turn-into-main-model";
import { putAwayLine, putAwayMainOf } from "./put-away";
import { mainChatTitle } from "./project-main-chats";

/** Desktop-only hover card for a sidebar row: plan steps or question list,
 *  a state line with a timer, and the context %. The phone gets none (Joe,
 *  2026-11-03: the tap-shown tooltip there was in the way), so this never
 *  binds when the transport is remote or the pointer cannot hover. */
const SHOW_DELAY_MS = 350;
const PAD = 10;

let card: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let currentSession: string | null = null;
/** Set while the card was raised by a long-press: the phone has no right-click, so the card
 *  carries the one button that opens the chat menu. */
let touchMenu: ((li: HTMLElement, sessionId: string) => void) | null = null;

function ensureCard(): HTMLElement {
  if (card?.isConnected) return card;
  card = document.createElement("div");
  card.className = "info-tooltip cc-row-card";
  document.body.appendChild(card);
  return card;
}

export function hideHoverCard(): void {
  touchMenu = null;
  if (timer) { clearTimeout(timer); timer = null; }
  if (card) card.style.display = "none";
  currentSession = null;
}

function place(li: HTMLElement, el: HTMLElement): void {
  const a = li.getBoundingClientRect();
  const t = el.getBoundingClientRect();
  let left = a.right + PAD;
  if (left + t.width > window.innerWidth - PAD) left = a.left - t.width - PAD;
  left = Math.max(PAD, left);
  let top = a.top + a.height / 2 - t.height / 2;
  top = Math.max(PAD, Math.min(top, window.innerHeight - PAD - t.height));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function contextPct(sessionId: string): number | null {
  return ctxPctOf(ctxStatusCache.get(sessionId));
}

const FACT_ICON: Record<string, string> = { scheduled: "ph-clock-countdown", held: "ph-paper-plane-tilt" };

/** What the head no longer shows on its face, one line each, only when there is something to say. */
function factsFor(li: HTMLElement | null, s: Instance, main: ReturnType<typeof mainChatInfo> | null): Array<{ icon: string; text: string }> {
  const out: Array<{ icon: string; text: string }> = [];
  // First: it is the one thing about a put-away chat that changes what Joe can do with it.
  const away = putAwayMainOf(s, state.sessions);
  if (away) out.push({ icon: "ph-pause-circle", text: s.subchat_of ? "Paused with its main chat" : putAwayLine(away, state.sessions) });
  for (const f of (li?.dataset.facts ?? "").split(",").filter(Boolean)) {
    const word = f.split(" ")[1] ?? "";
    out.push({ icon: FACT_ICON[word] ?? "ph-dot", text: f });
  }
  if (s.machine) out.push({ icon: "ph-desktop", text: `On ${s.machine.label}${s.machine.online === false ? " (offline)" : ""}` });
  if (s.autopilot) out.push({ icon: "ph-robot", text: "Autopilot active" });
  if (main?.closesWhenSubsFinish) out.push({ icon: "ph-hourglass-medium", text: CLOSES_WHEN_SUBS_FINISH });
  const switching = pendingSwitch(s);
  if (switching) out.push({ icon: "ph-hourglass-medium", text: waitingLine(switching) });
  return out;
}

/** The card of one chat as markup, or null when the chat is gone. `li` is its sidebar row, which
 *  carries the state class and the row's facts. */
export function rowCardHtml(li: HTMLElement | null, sessionId: string): string | null {
  const s = state.sessions.find((x) => x.session_id === sessionId);
  if (!s) return null;
  // Read fresh on every render so the rows track the subs while the card is up.
  const main = showsSubs(sessionId, state.sessions) ? mainChatInfo(s, state.sessions) : null;
  return buildHoverCardHtml({
    subs: main?.hoverRows,
    title: sessionSubtitle(s),
    // A main chat is already titled by its project, so the line under it does not repeat it.
    project: mainChatTitle(s, state.sessions) === null ? cwdToProjectName(String(s.cwd ?? "")) : "",
    tier: tierLabel(s.model, s.effort),
    st: li?.dataset.st ?? "",
    plan: s.progress?.plan,
    question: questionProgressFor(sessionId),
    stateSince: s.progress?.state_since,
    contextPct: contextPct(sessionId),
    now: Date.now(),
    facts: factsFor(li, s, main),
  });
}

function render(li: HTMLElement, sessionId: string): void {
  const html = rowCardHtml(li, sessionId);
  if (html === null) return hideHoverCard();
  const el = ensureCard();
  el.innerHTML = html;
  if (touchMenu) {
    el.insertAdjacentHTML("beforeend", `<button type="button" class="hc-menu-btn"><i class="ph ph-dots-three"></i> Menu</button>`);
    el.querySelector<HTMLButtonElement>(".hc-menu-btn")?.addEventListener("click", () => {
      const open = touchMenu;
      hideHoverCard();
      open?.(li, sessionId);
    });
  }
  el.style.display = "block";
  place(li, el);
}

function show(li: HTMLElement, sessionId: string): void {
  currentSession = sessionId;
  render(li, sessionId);
  // Context % is a daemon computation, so it loads after the card is up. The
  // cached value is only the instant first paint: the statusbar refreshes that
  // shared cache for the selected chat alone, so a background chat's entry
  // would otherwise stay frozen at its first hover. The card re-renders in
  // place only when the number moved and the pointer is still on this row.
  const shown = contextPct(sessionId);
  void invoke<ContextStatus | null>("context_status", { sessionId })
    .then((r) => {
      if (!r) return;
      ctxStatusCache.set(sessionId, r);
      if (ctxPctOf(r) === shown) return;
      if (currentSession === sessionId && li.isConnected) render(li, sessionId);
    })
    .catch(() => { /* no transcript yet: the line just stays absent */ });
}

export function attachSidebarHoverCard(listEl: HTMLElement): void {
  if (listEl.dataset.hoverCardWired === "1") return;
  // jsdom (the unit-test DOM) has no matchMedia; assume a hover-capable pointer there.
  const canHover = typeof window.matchMedia !== "function" || window.matchMedia("(hover: hover)").matches;
  if (isRemote() || !canHover) return;
  listEl.dataset.hoverCardWired = "1";

  listEl.addEventListener("mouseover", (e) => {
    const target = e.target as HTMLElement;
    // A row's own [data-tip] anchors (battery, badges) keep their small
    // tip; the card waits for the pointer to rest on plain row space.
    if (target.closest("[data-tip]")) { hideHoverCard(); return; }
    const li = target.closest<HTMLElement>("li[data-session-id]");
    const id = li?.dataset.sessionId;
    if (!li || !id) { hideHoverCard(); return; }
    if (id === currentSession) return;
    hideHoverCard();
    timer = setTimeout(() => show(li, id), SHOW_DELAY_MS);
  });
  listEl.addEventListener("mouseleave", hideHoverCard);
  listEl.addEventListener("mousedown", hideHoverCard);
  listEl.addEventListener("scroll", hideHoverCard, true);
}

/** The long-press card (phone): shown at once, with a Menu button, until the next tap anywhere else. */
export function showTouchHoverCard(li: HTMLElement, onMenu: (li: HTMLElement, sessionId: string) => void): void {
  const id = li.dataset.sessionId;
  if (!id) return;
  hideHoverCard();
  touchMenu = onMenu;
  show(li, id);
  const dismiss = (e: Event): void => {
    if (card?.contains(e.target as Node)) return;
    document.removeEventListener("pointerdown", dismiss, true);
    hideHoverCard();
  };
  // Next tick: the finger that raised the card is still down and its pointerup must not close it.
  setTimeout(() => document.addEventListener("pointerdown", dismiss, true), 0);
}
