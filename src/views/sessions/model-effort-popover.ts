/**
 * Model and effort in one popup, a row of equal buttons for each: the desktop
 * statusline's model and effort chip and the phone sheet's model chip open it. It
 * stays open after a pick, so both can be set in one visit. A phone shows it as a
 * centred popup over a dimmed screen, the desktop as a popover on its chip.
 */

import { escapeHtml } from "../../shared/escape-html";
import { EFFORTS, modelDisplayLabel, modelFamilyFromId } from "../../shared/effort-presets";
import { chatModelLabel } from "../../shared/model-name";
import { isMobileViewport } from "../../shared/mobile-viewport";
import { hasModelChoice } from "./model-popover";
import { PopoverShell, commitChoice, type CommitChoiceCfg } from "./statusbar-popover-shell";

export interface ModelEffortOpenCtx {
  model: string;
  models: string[];
  effort: string;
  /** False for an external (read-only) session: its effort is shown, not set. */
  effortEditable: boolean;
  sessionId: string | null;
  /** Both set only for a not-yet-started chat, which commits locally. */
  onModelChange: ((model: string) => void) | null;
  onEffortChange: ((effort: string) => void) | null;
  onModelCommit: (model: string) => void;
  onEffortCommit: (effort: string) => void;
}

type Section = "model" | "effort";

/** One row of equal buttons. A model name can be any length and a chat can offer any
 *  number of models, so the buttons wrap and cut a long name short: the chosen value
 *  is printed whole in the head above. */
function segmentsHtml(kind: Section, labels: readonly string[], active: number): string {
  const buttons = labels.map((label, i) => (
    `<button type="button" role="radio" class="sb-me-seg${i === active ? " active" : ""}" aria-checked="${i === active}" `
    + `tabindex="${i === active || (active < 0 && i === 0) ? 0 : -1}" data-i="${i}" title="${escapeHtml(label)}">${escapeHtml(label)}</button>`
  )).join("");
  return `<div class="sb-me-segs" role="radiogroup" aria-label="${kind === "model" ? "Model" : "Effort"}">${buttons}</div>`;
}

export class ModelEffortPopover {
  private shell = new PopoverShell();
  private el: HTMLElement | null = null;
  /** Moves a section's selection to a value set elsewhere (Alt+Up while open). */
  private follow: Partial<Record<Section, (value: string) => void>> = {};

  get isOpen(): boolean { return this.shell.isOpen; }

  open(anchor: HTMLElement, ctx: ModelEffortOpenCtx): void {
    const canCommit = !!ctx.sessionId;
    const modelEditable = hasModelChoice(ctx.models) && (!!ctx.onModelChange || canCommit);
    const effortEditable = ctx.effortEditable && (!!ctx.onEffortChange || canCommit);
    const modelName = ctx.model ? chatModelLabel(ctx.model) : modelDisplayLabel(ctx.models[0] ?? "");
    const hint = ctx.onModelChange ? "Applies when this chat starts." : "Applies to your next message.";
    const modelRow = modelEditable
      ? segmentsHtml("model", ctx.models.map(modelDisplayLabel), ctx.models.indexOf(modelFamilyFromId(ctx.model)))
      : "";
    const effortRow = effortEditable ? segmentsHtml("effort", EFFORTS, EFFORTS.indexOf(ctx.effort as typeof EFFORTS[number])) : "";
    const html = [
      this.sectionHtml("model", "Model", modelName, modelRow),
      ctx.effort ? this.sectionHtml("effort", "Effort", ctx.effort, effortRow) : "",
      modelEditable || effortEditable ? `<div class="sb-model-popover-hint">${hint}</div>` : "",
    ].join("");
    this.follow = {};
    this.shell.open(anchor, html, {
      className: "sb-model-effort-popover",
      popup: isMobileViewport(),
      onClose: () => { this.el = null; this.follow = {}; },
      wire: (el) => {
        this.el = el;
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-label", "Model and effort");
        // A popup covers the screen, so the keyboard starts inside it.
        if (isMobileViewport()) {
          el.setAttribute("aria-modal", "true");
          el.querySelector<HTMLElement>(".sb-me-seg[tabindex='0']")?.focus();
        }
        this.wireSection(el, "model", ctx.models, modelDisplayLabel, modelFamilyFromId, {
          onChange: ctx.onModelChange,
          sessionId: ctx.sessionId,
          invokeCmd: "set_session_model",
          paramName: "model",
          onCommit: ctx.onModelCommit,
        });
        this.wireSection(el, "effort", EFFORTS, (e) => e, (e) => e, {
          onChange: ctx.onEffortChange,
          sessionId: ctx.sessionId,
          invokeCmd: "set_session_effort",
          paramName: "effort",
          onCommit: ctx.onEffortCommit,
        });
      },
    });
  }

  /** Follows values changed outside the popover. */
  sync(model: string, effort: string): void {
    if (!this.el) return;
    if (model) this.follow.model?.(model);
    if (effort) this.follow.effort?.(effort);
  }

  close(): void { this.shell.close(); }

  reanchor(anchor: HTMLElement): void { this.shell.reanchor(anchor); }

  private sectionHtml(kind: Section, label: string, value: string, segments: string): string {
    // The value is printed whole beside the label: a long model name is cut short
    // on its button, never here.
    return `
      <div class="sb-me-section" data-me="${kind}">
        <div class="sb-me-head"><span class="sb-model-popover-name">${label}</span><span class="sb-me-value">${escapeHtml(value)}</span></div>
        ${segments}
      </div>
    `;
  }

  private wireSection<T extends string>(
    root: HTMLElement,
    kind: Section,
    options: readonly T[],
    label: (v: T) => string,
    keyOf: (v: string) => string,
    cfg: CommitChoiceCfg<T>,
  ): void {
    const section = root.querySelector<HTMLElement>(`[data-me="${kind}"]`);
    const group = section?.querySelector<HTMLElement>(".sb-me-segs");
    if (!section || !group) return;
    const value = section.querySelector<HTMLElement>(".sb-me-value")!;
    const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>(".sb-me-seg"));
    let committed = buttons.findIndex((b) => b.classList.contains("active"));
    // The head's text before any pick: a model the list does not know has no active button.
    const startValue = value.textContent ?? "";
    /** Paints choice `i`; -1 paints none, back to how the popup opened. */
    const paint = (i: number): void => {
      const option = options[i];
      if (option === undefined && i >= 0) return;
      buttons.forEach((b, n) => {
        b.classList.toggle("active", n === i);
        b.setAttribute("aria-checked", String(n === i));
        b.tabIndex = n === i || (i < 0 && n === 0) ? 0 : -1;
      });
      value.textContent = option === undefined ? startValue : label(option);
    };
    // Only the newest pick may undo itself: an older one failing late must not repaint over it.
    let latest = 0;
    const pick = (i: number): void => {
      const next = options[i];
      if (next === undefined || i === committed) return;
      const before = committed;
      const mine = ++latest;
      paint(i);
      committed = i;
      void commitChoice(next, cfg).then((ok) => {
        if (ok || mine !== latest) return;
        committed = before;
        paint(before);
      });
    };
    buttons.forEach((b, i) => b.addEventListener("click", () => pick(i)));
    group.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (!step || at < 0) return;
      e.preventDefault();
      const to = Math.min(buttons.length - 1, Math.max(0, at + step));
      if (to === at) return;
      buttons[to]?.focus();
      pick(to);
    });
    this.follow[kind] = (v) => {
      const i = options.indexOf(keyOf(v) as T);
      if (i < 0 || i === committed) return;
      committed = i;
      paint(i);
    };
  }
}
