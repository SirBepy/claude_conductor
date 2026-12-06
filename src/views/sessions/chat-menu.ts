// Chat action blocks, each a DOM fragment the caller appends:
//   - buildRowMenuBlock: sidebar-ctx-menu.ts (the sidebar row's right-click
//     menu), four flat items
//   - buildItemsBlock: any other item list, such as a sub's right-click menu
// The phone's bottom sheet draws its own rows (more-sheet/sheet-rows.ts) from
// the same item builders and closeItemDesc.

import { closeChat, closeVerb, type CloseVia } from "./close-chat";
import { positionSubmenu } from "./position-dropdown";
import {
  buildChatItems,
  buildAgentItems,
  type ChatMenuCtx,
  type ItemDesc,
} from "./chat-menu-items";

export type { ChatMenuCtx };

// ── Submenu positioning ──────────────────────────────────────────────────────

let _activeSub: HTMLElement | null = null;

function closeSub(): void {
  _activeSub?.remove();
  _activeSub = null;
}

export function positionAndShowSubmenu(sub: HTMLElement, parentItem: HTMLElement): void {
  closeSub();
  document.body.appendChild(sub);
  _activeSub = sub;
  positionSubmenu(sub, parentItem);
}

// ── Build helper ─────────────────────────────────────────────────────────────

function makeItem(desc: ItemDesc): HTMLButtonElement {
  const btn = document.createElement("button");
  const classes = ["smore-item"];
  if (desc.danger) classes.push("smore-danger");
  if (desc.isOn) classes.push("is-on");
  if (desc.children) classes.push("smore-has-sub");
  else if (!desc.run || desc.disabledReason) classes.push("is-disabled");
  btn.className = classes.join(" ");
  if (desc.disabledReason) btn.title = desc.disabledReason;
  btn.innerHTML =
    `<i class="ph ph-${desc.icon}"></i>${desc.label}` +
    (desc.checkDot ? `<span class="smore-check-dot"></span>` : "") +
    (desc.children ? `<i class="ph ph-caret-right smore-sub-caret"></i>` : "");
  return btn;
}

// ── Close / Delete draft ──────────────────────────────────────────────────────

/** A chat menu's last item: Close session, Put away or Delete draft. Null for a chat already
 *  put away: there is nothing left to close, and the way back is a reopen. */
export function closeItemDesc(ctx: ChatMenuCtx, via: CloseVia): ItemDesc | null {
  if (ctx.kind === "draft") {
    return { icon: "x-circle", label: "Delete draft", danger: true, run: () => ctx.onDiscard?.() };
  }
  if (ctx.putAway) return null;
  const sessionId = ctx.sessionId;
  // A project's main chat is put away, not closed (pc-1806): the word and the icon say it is not
  // destructive, and it is never a danger-red item.
  const putAway = closeVerb(sessionId) === "Put away";
  return {
    icon: putAway ? "archive" : "x-circle",
    label: putAway ? "Put away" : "Close session",
    danger: !putAway,
    run: () => { if (sessionId) void closeChat(sessionId, via); },
  };
}

function makeCloseItem(ctx: ChatMenuCtx, closeMenu: () => void, via: CloseVia): HTMLButtonElement | null {
  const item = closeItemDesc(ctx, via);
  if (!item) return null;
  const closeBtn = makeItem(item);
  closeBtn.addEventListener("click", () => {
    closeSub();
    closeMenu();
    void item.run?.();
  });
  return closeBtn;
}

/**
 * The sidebar row's right-click menu: four flat items, no submenus (Joe,
 * 2026-11-09): Copy PID, Freeze, Hide, Close. A draft row has no process to
 * freeze or hide, so it gets only Delete draft. A pinned sub's row also gets
 * Unpin from sidemenu (the chat menu is the only other place to unpin). Items come from the same
 * builders as the full menu, so their labels, disabled reasons and actions
 * cannot drift from it.
 */
export function buildRowMenuBlock(ctx: ChatMenuCtx, closeMenu: () => void): HTMLElement {
  const frag = document.createElement("div");
  frag.className = "chat-menu-block";

  if (ctx.kind === "live") {
    const chatItems = buildChatItems(ctx);
    const picks = [
      buildAgentItems(ctx).find((i) => i.label === "Copy PID"),
      chatItems.find((i) => /hide chat$/i.test(i.label)),
      // Only a pinned sub's row is in the sidemenu because of the pin, so only it needs the way out.
      ctx.isSub && ctx.isPinned ? chatItems.find((i) => i.label === "Unpin from sidemenu") : undefined,
    ];
    for (const item of picks) {
      if (!item) continue;
      const btn = makeItem(item);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (btn.classList.contains("is-disabled")) return;
        closeMenu();
        void item.run?.();
      });
      frag.appendChild(btn);
    }
  }

  const closeItem = makeCloseItem(ctx, closeMenu, "row menu");
  if (closeItem) frag.appendChild(closeItem);
  return frag;
}

/**
 * A flat block of items from any ItemDesc list, for menus that are not the
 * "This chat" one: a sub's right-click menu builds its
 * items in chat-menu-items.ts and gets the same look, disabled reasons and
 * danger styling as every other chat menu here.
 */
export function buildItemsBlock(items: ItemDesc[], closeMenu: () => void): HTMLElement {
  const frag = document.createElement("div");
  frag.className = "chat-menu-block";
  for (const item of items) {
    const btn = makeItem(item);
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (item.children) {
        openChildren(btn, item.children, closeMenu);
        return;
      }
      if (btn.classList.contains("is-disabled")) return;
      closeMenu();
      void item.run?.();
    });
    frag.appendChild(btn);
  }
  return frag;
}

/** The submenu of an item that has `children`, beside its parent. Picking a child closes
 *  both levels; a disabled child only shows its reason. */
function openChildren(parent: HTMLElement, children: ItemDesc[], closeMenu: () => void): void {
  const sub = document.createElement("div");
  sub.className = "session-more-menu smore-submenu chat-menu-submenu";
  sub.dataset.subFor = parent.textContent ?? "";
  for (const child of children) {
    const btn = makeItem(child);
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (btn.classList.contains("is-disabled")) return;
      closeSub();
      closeMenu();
      void child.run?.();
    });
    sub.appendChild(btn);
  }
  positionAndShowSubmenu(sub, parent);
}

/** Must be called once to close the active submenu on outside clicks.
 * Call this at module level so it's registered once. */
document.addEventListener("click", (e) => {
  if (_activeSub && !_activeSub.contains(e.target as Node)) {
    closeSub();
  }
}, true);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && _activeSub) closeSub();
});

/** Close the active submenu (exported so parent menus can call it on close). */
export function closeActiveChatSubmenu(): void {
  closeSub();
}
