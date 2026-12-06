/**
 * Model and effort in one popover, both sliders at once: the desktop statusline's
 * model and effort chip and the phone sheet's model chip open it. It stays open
 * after a pick, so both can be set in one visit.
 */

import { escapeHtml } from "../../shared/escape-html";
import { EFFORTS, modelDisplayLabel, modelFamilyFromId } from "../../shared/effort-presets";
import { chatModelLabel } from "../../shared/model-name";
import { hasModelChoice, modelSliderHtml } from "./model-popover";
import { effortSliderHtml } from "./effort-popover";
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

export class ModelEffortPopover {
  private shell = new PopoverShell();
  private el: HTMLElement | null = null;
  /** Moves a section's slider to a value set elsewhere (Alt+Up while open). */
  private follow: Partial<Record<Section, (value: string) => void>> = {};

  get isOpen(): boolean { return this.shell.isOpen; }

  open(anchor: HTMLElement, ctx: ModelEffortOpenCtx): void {
    const canCommit = !!ctx.sessionId;
    const modelEditable = hasModelChoice(ctx.models) && (!!ctx.onModelChange || canCommit);
    const effortEditable = ctx.effortEditable && (!!ctx.onEffortChange || canCommit);
    const modelName = ctx.model ? chatModelLabel(ctx.model) : modelDisplayLabel(ctx.models[0] ?? "");
    const hint = ctx.onModelChange ? "Applies when this chat starts." : "Applies to your next message.";
    const family = modelFamilyFromId(ctx.model);
    const html = [
      this.sectionHtml("model", "Model", modelName, modelEditable ? modelSliderHtml(ctx.models, family) : ""),
      ctx.effort ? this.sectionHtml("effort", "Effort", ctx.effort, effortEditable ? effortSliderHtml(ctx.effort) : "") : "",
      modelEditable || effortEditable ? `<div class="sb-model-popover-hint">${hint}</div>` : "",
    ].join("");
    this.follow = {};
    this.shell.open(anchor, html, {
      className: "sb-model-effort-popover",
      onClose: () => { this.el = null; this.follow = {}; },
      wire: (el) => {
        this.el = el;
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-label", "Model and effort");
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

  private sectionHtml(kind: Section, label: string, value: string, slider: string): string {
    // The value is printed whole beside the label: a long model name is cut short
    // under its slider stop, never here.
    return `
      <div class="sb-me-section" data-me="${kind}">
        <div class="sb-me-head"><span class="sb-model-popover-name">${label}</span><span class="sb-me-value">${escapeHtml(value)}</span></div>
        ${slider}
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
    const slider = section?.querySelector<HTMLInputElement>("input[type=range]");
    if (!section || !slider) return;
    const value = section.querySelector<HTMLElement>(".sb-me-value")!;
    const stops = section.querySelectorAll<HTMLElement>(`.sb-${kind}-stop`);
    let committed = Number(slider.value);
    const paint = (i: number): void => {
      const option = options[i];
      if (option === undefined) return;
      stops.forEach((s, n) => s.classList.toggle("active", n === i));
      value.textContent = label(option);
    };
    slider.addEventListener("input", () => paint(Number(slider.value)));
    slider.addEventListener("change", () => {
      const i = Number(slider.value);
      const next = options[i];
      if (next === undefined) return;
      void commitChoice(next, cfg).then((ok) => {
        if (ok) { committed = i; return; }
        slider.value = String(committed);
        paint(committed);
      });
    });
    this.follow[kind] = (v) => {
      const i = options.indexOf(keyOf(v) as T);
      if (i < 0 || i === committed) return;
      committed = i;
      slider.value = String(i);
      paint(i);
    };
  }
}
