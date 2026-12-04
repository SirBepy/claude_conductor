// A main chat's dashboard on the phone: three swipe pages under a tab strip
// (docs/design/phone-dashboard/). Chat is the pane's own transcript and message
// box, moved into the first page; "Needs you" and "Progress" are the dashboard's
// left and right columns. The dashboard element stays one node with all its
// listeners and spans the last two pages, so no card knows it was paged.

import { PEEK_SETTLED_EVENT } from "../permission-modal/drag-handle";
import "./phone-pages.css";

export const PHONE_PAGE = { chat: 0, needs: 1, progress: 2 } as const;
export type PhonePage = (typeof PHONE_PAGE)[keyof typeof PHONE_PAGE];

export const PHONE_VIEW = "pages";

/** On the pane while the statusline row is brought back (phone-pages.css). */
export const CHIPS_OPEN = "cdp-chips-open";

const TABS: readonly { label: string; empty: string }[] = [
  { label: "Chat", empty: "" },
  { label: "Needs you", empty: "Nothing needs you right now." },
  { label: "Progress", empty: "No plan or tests yet." },
];

export interface PhonePagesParts {
  pane: HTMLElement;
  /** The dashboard's own root (`.cdash`). */
  dash: HTMLElement;
  strip: HTMLElement;
  left: HTMLElement;
  right: HTMLElement;
  /** The pane was rebuilt under the pages: its owner must dispose them. */
  onDropped: () => void;
}

/** The pane's rows that belong to the Chat page: everything from below the
 *  header and the statusline through the message box. */
function chatRows(pane: HTMLElement, dash: HTMLElement): Element[] {
  const rows = [...pane.children].filter((el) => el !== dash);
  const last = rows.findIndex((el) => el.classList.contains("composer-shell"));
  const first = rows.findIndex((el) => !el.matches(".session-header, .session-statusbar, .session-statusbar-host"));
  return first < 0 ? [] : rows.slice(first, last < 0 ? rows.length : last + 1);
}

/** The element being typed or pressed in, if it is one of these nodes or inside one. */
function focusedIn(nodes: Iterable<Element>): HTMLElement | null {
  const at = document.activeElement;
  return at instanceof HTMLElement && [...nodes].some((n) => n.contains(at)) ? at : null;
}

/** Moving a node out of the document resets its scroll offset and blurs what is in it. */
function keepingPlace(root: Element, focused: HTMLElement | null, move: () => void): void {
  const msgs = root.querySelector<HTMLElement>(".session-messages");
  const top = msgs?.scrollTop ?? 0;
  move();
  if (msgs) msgs.scrollTop = top;
  if (focused?.isConnected) focused.focus({ preventScroll: true });
}

export class PhonePages {
  /** The latest-message cards, one at the top of each column page. */
  readonly strips: readonly HTMLElement[];
  private readonly tabs: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly chat: HTMLElement;
  private page: PhonePage = PHONE_PAGE.needs;
  /** The width the page offsets were last set for: a scroll event during a resize reads stale offsets. */
  private width = 0;
  private readonly resize: ResizeObserver | null;
  private readonly cards: MutationObserver;
  private readonly rebuilt: MutationObserver;
  private atChat = false;

  constructor(private readonly parts: PhonePagesParts) {
    const { pane, dash, strip, left, right } = parts;

    this.tabs = document.createElement("nav");
    this.tabs.className = "cdp-tabs";
    this.tabs.setAttribute("role", "tablist");
    this.tabs.innerHTML = TABS.map((t, i) =>
      `<button type="button" role="tab" class="cdp-tab" data-page="${i}" aria-selected="false"><span>${t.label}</span><span class="cdp-count" hidden></span></button>`,
    ).join("") + `<span class="cdp-ink" aria-hidden="true"></span>`;
    this.tabs.addEventListener("click", (e) => {
      const tab = (e.target as HTMLElement).closest<HTMLElement>(".cdp-tab");
      if (tab) this.go(Number(tab.dataset.page) as PhonePage);
    });

    this.scroller = document.createElement("div");
    this.scroller.className = "cdp-scroller";
    this.chat = document.createElement("div");
    this.chat.className = "cdp-page cdp-chat";

    const rows = chatRows(pane, dash);
    // Joe mid-typing when the pages appear stays on the page he is typing in.
    const typing = focusedIn(rows);
    if (typing) this.page = PHONE_PAGE.chat;
    keepingPlace(pane, typing, () => {
      if (rows[0]) rows[0].before(this.scroller);
      else pane.appendChild(this.scroller);
      this.chat.append(...rows);
      this.scroller.append(this.chat, dash);
    });
    this.scroller.before(this.tabs);

    const grid = left.parentElement!;
    const pageOf = (i: PhonePage, ...nodes: Element[]): HTMLElement => {
      const page = document.createElement("div");
      page.className = "cdp-page cdp-col";
      page.dataset.page = String(i);
      const empty = document.createElement("p");
      empty.className = "cdp-empty";
      empty.textContent = TABS[i]!.empty;
      page.append(...nodes, empty);
      return page;
    };
    const second = document.createElement("div");
    second.className = "cdash-strip";
    second.hidden = true;
    this.strips = [strip, second];
    grid.append(pageOf(PHONE_PAGE.needs, strip, left), pageOf(PHONE_PAGE.progress, second, right));
    dash.classList.add("cdp-dash");

    this.scroller.addEventListener("scroll", () => this.onScroll(), { passive: true });
    this.resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.layout());
    this.resize?.observe(this.scroller);
    const shell = this.chat.querySelector(".composer-shell");
    if (shell) this.resize?.observe(shell);
    // A question or permission card mounts inside the message box, at any time.
    this.cards = new MutationObserver(() => this.placeCardBar());
    this.cards.observe(this.chat.querySelector(".session-composer") ?? this.chat, { childList: true, subtree: true });
    // A chat switch rewrites the pane long before the next chat attaches; the
    // pages' pane attributes must not dress that chat in the meantime.
    this.rebuilt = new MutationObserver(() => {
      if (this.tabs.parentElement !== pane) parts.onDropped();
    });
    this.rebuilt.observe(pane, { childList: true });

    this.paintTabs(this.page);
    this.layout();
  }

  get current(): PhonePage {
    return this.page;
  }

  /** Scrolls to a page, as a tap on its tab does. */
  go(page: PhonePage, smooth = true): void {
    const calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.page = page;
    this.paintTabs(page);
    this.scroller.scrollTo?.({ left: page * this.scroller.clientWidth, behavior: smooth && !calm ? "smooth" : "auto" });
  }

  /** The numbers on the Needs you and Progress tabs. Zero shows nothing. */
  setCounts(needsYou: number, working: number): void {
    const say = (page: PhonePage, n: number, what: string): void => {
      const tab = this.tabs.querySelector<HTMLElement>(`.cdp-tab[data-page="${page}"]`)!;
      const chip = tab.querySelector<HTMLElement>(".cdp-count")!;
      const text = n > 0 ? String(n) : "";
      if (chip.textContent !== text) chip.textContent = text;
      chip.hidden = !text;
      if (text) tab.setAttribute("aria-label", `${TABS[page]!.label}, ${n} ${what}`);
      else tab.removeAttribute("aria-label");
    };
    say(PHONE_PAGE.needs, needsYou, "waiting on you");
    say(PHONE_PAGE.progress, working, "working");
  }

  /** The first draw has happened, so an empty column is really empty. */
  drawn(): void {
    this.parts.dash.classList.add("cdp-drawn");
  }

  private paintTabs(page: PhonePage): void {
    this.tabs.querySelectorAll<HTMLElement>(".cdp-tab").forEach((t) => {
      t.setAttribute("aria-selected", String(Number(t.dataset.page) === page));
    });
    this.tabs.style.setProperty("--cdp-at", String(page));
  }

  private onScroll(): void {
    const w = this.scroller.clientWidth;
    if (!w || w !== this.width) return;
    const at = this.scroller.scrollLeft / w;
    const page = Math.round(at) as PhonePage;
    if (page !== this.page) {
      this.page = page;
      this.paintTabs(page);
    }
    this.tabs.style.setProperty("--cdp-at", at.toFixed(3));
    this.placeCardBar();
  }

  /** Keeps the page in view across a width change, and places it the first time there is a width. */
  private layout(): void {
    const w = this.scroller.clientWidth;
    // A hidden pane loses its scroll offset, so coming back counts as a new width.
    if (w !== this.width) {
      this.width = w;
      if (w) this.scroller.scrollLeft = this.page * w;
    }
    this.placeCardBar();
  }

  /** A pinned card (the collapsed question bar, the permission card) shows at
   *  the bottom of every page: on Chat it stands above the message box, and it
   *  slides down as that page leaves. It stays mounted in the message box; CSS
   *  pins it to the pane from there. */
  private placeCardBar(): void {
    const { pane } = this.parts;
    const composer = this.chat.querySelector<HTMLElement>(".session-composer");
    const w = this.scroller.clientWidth;
    const away = w ? Math.min(1, Math.max(0, this.scroller.scrollLeft / w)) : 1;
    const above = composer ? Math.max(0, pane.getBoundingClientRect().bottom - composer.getBoundingClientRect().top) : 0;
    pane.style.setProperty("--cdp-bar-bottom", `${Math.round(above * (1 - away))}px`);
    const host = composer?.querySelector<HTMLElement>("#prompt-card-host.prompt-card-host--composer");
    // A question card with its pager is the full-screen one: nothing shows around it.
    const card = host && !host.querySelector(".prompt-card__header .prompt-pager")
      ? host.querySelector<HTMLElement>(".prompt-card, .prompt-collapsed")
      : null;
    if (card) this.resize?.observe(card);
    pane.style.setProperty("--cdp-bar-h", `${card ? card.offsetHeight + 8 : 0}px`);
    // The transcript's padding under a card is measured where the card then
    // stood; arriving on Chat moves it, which no resize reports.
    const atChat = w > 0 && this.scroller.scrollLeft < 1;
    if (atChat && !this.atChat) host?.dispatchEvent(new CustomEvent(PEEK_SETTLED_EVENT));
    this.atChat = atChat;
  }

  /** Puts the pane's rows back; the dashboard element leaves with the pages. */
  dispose(): void {
    this.resize?.disconnect();
    this.cards.disconnect();
    this.rebuilt.disconnect();
    const { pane } = this.parts;
    keepingPlace(this.chat, focusedIn(this.chat.children), () => this.scroller.before(...this.chat.children));
    this.tabs.remove();
    this.scroller.remove();
    pane.classList.remove(CHIPS_OPEN);
    pane.style.removeProperty("--cdp-bar-bottom");
    pane.style.removeProperty("--cdp-bar-h");
  }
}
