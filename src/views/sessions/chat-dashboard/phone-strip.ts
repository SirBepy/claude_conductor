// The phone's latest-message card (docs/design/phone-dashboard/): no sender, no
// time at rest, a tap opens the time and the full text, and an icon alone lists
// the earlier messages. Each swipe column page holds its own card. Its nodes
// are built once and patched, so the open list and the height can transition.

import type { StripState } from "../../../shared/chat/dashboard/dashboard-model";
import { escapeHtml } from "../../../shared/escape-html";
import { plainUserText, stampOf, stripBody, type DashUi } from "./dashboard-zones";
import type { PhoneCard } from "./chat-view-pref";
import "./phone-strip.css";

const SKELETON = `<div class="cdash-strip-row">`
  + `<div class="cdash-strip-msg" data-act="strip-expand" role="button" tabindex="0"><em class="cdash-strip-time"></em><div class="cdash-strip-text"></div></div>`
  + `<button type="button" class="cdash-strip-hist" data-act="strip-earlier" aria-label="Earlier messages"><i class="ph ph-clock-counter-clockwise"></i></button>`
  + `</div><div class="cdash-pop" role="listbox"></div>`;

/** This file's own run per card: `getAnimations()` would also end the CSS transitions. */
const runs = new WeakMap<HTMLElement, Animation>();

/** Grows or shrinks `el` from the height it had to the one it has now. Reduced
 *  motion keeps the timing and fades instead of moving. A redraw that changes
 *  nothing (`from` 0) leaves a running animation alone. */
function animateFrom(el: HTMLElement, from: number): void {
  if (!from || typeof el.animate !== "function") return;
  // A tap during a run: the run must end before the new height can be read.
  runs.get(el)?.cancel();
  const to = el.offsetHeight;
  if (!to || from === to) return;
  const css = getComputedStyle(el);
  const duration = parseFloat(css.getPropertyValue("--motion-base")) || 200;
  const easing = css.getPropertyValue("--motion-ease").trim() || "ease-out";
  const calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  runs.set(el, el.animate(
    calm ? [{ opacity: 0.4 }, { opacity: 1 }] : [{ height: `${from}px`, overflow: "hidden" }, { height: `${to}px`, overflow: "hidden" }],
    { duration, easing },
  ));
}

export class PhoneStrip {
  private body = "";
  private rows = "";
  private shown = "";

  constructor(private readonly el: HTMLElement) {}

  draw(strip: StripState | null, ui: DashUi, card: PhoneCard, decorate: (root: HTMLElement) => void): void {
    this.el.hidden = !strip;
    if (!strip) return;
    if (!this.el.firstElementChild) this.el.innerHTML = SKELETON;
    const q = (sel: string): HTMLElement => this.el.querySelector<HTMLElement>(sel)!;
    const msg = q(".cdash-strip-msg");
    const text = q(".cdash-strip-text");
    const hist = q(".cdash-strip-hist");
    const pop = q(".cdash-pop");

    const msgs = strip.messages;
    const idx = ui.stripPick !== null && ui.stripPick < msgs.length ? ui.stripPick : msgs.length - 1;
    const m = msgs[idx]!;
    const earlier = msgs.length > 1;
    const body = stripBody(m);
    const shown = `${card}|${ui.stripExpanded}|${idx}`;
    // Only a change Joe can see as one animates: the same message redrawn does not.
    const from = this.shown && (shown !== this.shown || body !== this.body) ? msg.offsetHeight : 0;
    this.shown = shown;

    this.el.dataset.card = card;
    this.el.classList.toggle("has-hist", earlier);
    msg.classList.toggle("open", ui.stripExpanded);
    msg.setAttribute("aria-expanded", String(ui.stripExpanded));
    q(".cdash-strip-time").textContent = stampOf(m);
    if (body !== this.body) {
      this.body = body;
      text.innerHTML = body;
      decorate(text);
    }
    // Before measuring: in the one-line look the icon takes width from the text.
    hist.hidden = !earlier;
    animateFrom(msg, from);

    const open = earlier && ui.earlierOpen;
    hist.setAttribute("aria-expanded", String(open));
    const rows = msgs.map((x, i) => {
      const at = stampOf(x);
      return `<button type="button" class="cdash-pop-row" data-act="strip-pick" data-i="${i}"><span class="cdash-pop-t">${escapeHtml(plainUserText(x))}</span>${at ? `<em>${escapeHtml(at)}</em>` : ""}</button>`;
    }).reverse().join("");
    if (rows !== this.rows) {
      this.rows = rows;
      pop.innerHTML = rows;
    }
    pop.querySelectorAll<HTMLElement>(".cdash-pop-row").forEach((r) => r.classList.toggle("on", Number(r.dataset.i) === idx));
    pop.classList.toggle("is-open", open);
    pop.inert = !open;
  }
}
