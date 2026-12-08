// The popover both of the card's lists use: the question numbers and the chats
// that are asking. It lives inside the card, over a veil that takes the click
// which closes it, so that click never also picks an option underneath.

// Mirrors --motion-base (tokens.css); the timer is only the fallback for a
// transitionend that never comes.
const CLOSE_MS = 200;

export interface CardMenuSpec {
  card: HTMLElement;
  /** The button that opened it: gets aria-expanded and the focus back. */
  trigger: HTMLElement;
  className: string;
  label: string;
  /** Rows as `<button class="prompt-menu__row">`. */
  rowsHtml: string;
  headHtml?: string;
  place?: (menu: HTMLElement) => void;
  onPick: (row: HTMLElement) => void;
  onClose: () => void;
  /** A rebuild putting an open list back: no entrance. */
  still?: boolean;
  /** A dialog in the middle of the window instead of a popover on the card. */
  modal?: boolean;
}

export interface CardMenu {
  close: () => void;
  /** Removes it at once, for a card that is being rebuilt or torn down. */
  drop: () => void;
}

/** A thumb drawn over the rows, so the list keeps its full width and dividers. */
function wireThumb(menu: HTMLElement): () => void {
  const scroll = menu.querySelector<HTMLElement>(".prompt-menu__scroll")!;
  const thumb = menu.querySelector<HTMLElement>(".prompt-menu__thumb")!;
  const sync = (): void => {
    const { scrollHeight, clientHeight, scrollTop, offsetTop } = scroll;
    const over = scrollHeight - clientHeight;
    thumb.hidden = over <= 1;
    if (over <= 1) return;
    const height = Math.max(24, (clientHeight * clientHeight) / scrollHeight);
    thumb.style.height = `${height}px`;
    thumb.style.transform = `translateY(${offsetTop + (scrollTop / over) * (clientHeight - height)}px)`;
  };
  scroll.addEventListener("scroll", sync);
  return sync;
}

export function openCardMenu(spec: CardMenuSpec): CardMenu {
  const { card, trigger } = spec;
  // A modal <dialog> draws in the top layer, so it escapes the card's box while
  // staying its child: the card going away takes it along.
  const dialog = spec.modal ? document.createElement("dialog") : null;
  const veil = dialog ?? document.createElement("div");
  veil.className = dialog ? "prompt-menu-modal" : "prompt-menu-veil";
  const menu = document.createElement("div");
  menu.className = `prompt-menu ${spec.className}${spec.still ? " is-still" : ""}`;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", spec.label);
  menu.innerHTML = `${spec.headHtml ?? ""}<div class="prompt-menu__scroll">${spec.rowsHtml}</div><span class="prompt-menu__thumb" aria-hidden="true"></span>`;
  if (dialog) {
    dialog.setAttribute("aria-label", spec.label);
    dialog.append(menu);
    card.append(dialog);
    // jsdom has no showModal.
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  } else {
    card.append(veil, menu);
  }
  trigger.setAttribute("aria-expanded", "true");
  spec.place?.(menu);
  wireThumb(menu)();

  const rows = (): HTMLElement[] => Array.from(menu.querySelectorAll<HTMLElement>(".prompt-menu__row"));
  const current = rows().find((r) => r.classList.contains("is-current")) ?? rows()[0];
  // Also for a list put back by a rebuild: with focus on the page, Escape and
  // Ctrl+Enter would reach the card behind the list.
  current?.scrollIntoView?.({ block: "nearest" });
  current?.focus({ preventScroll: true });

  let gone = false;
  const release = (): void => {
    gone = true;
    document.removeEventListener("pointerdown", outside, true);
    trigger.setAttribute("aria-expanded", "false");
  };
  const drop = (): void => {
    if (!gone) release();
    veil.remove();
    menu.remove();
  };
  const close = (): void => {
    if (gone) return;
    const hadFocus = menu.contains(document.activeElement);
    release();
    menu.classList.add("is-closing");
    // A dialog stops being modal at once and stays drawn while it fades out.
    if (!dialog) veil.remove();
    else if (typeof dialog.close === "function") dialog.close();
    const gonePast = (): void => { menu.remove(); dialog?.remove(); };
    menu.addEventListener("transitionend", (e) => { if (e.target === menu) gonePast(); });
    setTimeout(gonePast, CLOSE_MS + 120);
    // Without `overlay` a closed dialog drops into the card's box, so it goes at once.
    if (dialog && !window.CSS?.supports?.("overlay", "auto")) gonePast();
    if (hadFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    spec.onClose();
  };
  // Anywhere outside the card; inside it the veil already catches the click.
  const outside = (e: Event): void => {
    const t = e.target as Node;
    if (!card.contains(t)) close();
  };
  document.addEventListener("pointerdown", outside, true);
  veil.addEventListener("click", (e) => { e.stopPropagation(); close(); });

  menu.addEventListener("click", (e) => {
    e.stopPropagation();
    const target = e.target as Element;
    if (target.closest("[data-menu-close]")) return close();
    const row = target.closest<HTMLElement>(".prompt-menu__row");
    if (!row) return;
    close();
    spec.onPick(row);
  });
  // The dialog's own Escape would close it without the card hearing.
  dialog?.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  // The card's own keys page between questions; none of them may from in here.
  (dialog ?? menu).addEventListener("keydown", (event) => {
    const e = event as KeyboardEvent;
    e.stopPropagation();
    // Tab leaves a popover, so it closes first and the tab moves on from its button.
    // A dialog holds the Tab inside itself.
    if (e.key === "Tab") return dialog ? undefined : close();
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const list = rows();
    const at = list.indexOf(document.activeElement as HTMLElement);
    list[Math.max(0, Math.min(list.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  });

  return { close, drop };
}
