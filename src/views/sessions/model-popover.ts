/**
 * Model statusline chip + slider popover. Split out of
 * statusbar-popovers.ts (ai_todo 528) - pure move, no behavior change.
 */

import { escapeHtml } from "../../shared/escape-html";
import { readModels, modelDisplayLabel, modelFamilyFromId } from "../../shared/effort-presets";
import { PopoverShell, wireCommitSlider } from "./statusbar-popover-shell";

/** True when there is a real model to pick between. A single configured
 *  model (an account limited to one family, or a pruned settings.models
 *  list) is a confirmation, not a choice - mirrors the account-popover
 *  precedent (todo 930: `listCachedAccounts().length <= 1`). */
export function hasModelChoice(models: readonly string[]): boolean {
  return models.length > 1;
}

export function modelSliderHtml(models: string[], model: string): string {
  const idx = Math.max(0, models.indexOf(model));
  const stops = models.map((m, i) => `
    <span class="sb-model-stop${i === idx ? " active" : ""}">${escapeHtml(modelDisplayLabel(m))}</span>
  `).join("");
  return `
    <input type="range" class="sb-model-slider" aria-label="Model" min="0" max="${models.length - 1}" step="1" value="${idx}">
    <div class="sb-model-stops">${stops}</div>
  `;
}

export interface ModelOpenCtx {
  model: string;
  sessionId: string | null;
  /** The models this chat can run: the bound Endpoint account's own list when
   *  it has one, else the Claude families (modelsForAccount). When omitted,
   *  the Claude families are used, the pre-account behavior. */
  models?: string[];
  /** Present only for a not-yet-started (draft) session: commits locally
   *  instead of round-tripping through set_session_model. */
  onModelChange?: (model: string) => void;
  /** Persist + reflect the chosen model, then close + re-render the chip. */
  onCommit: (model: string) => void;
}

export class ModelPopover {
  private shell = new PopoverShell();

  get isOpen(): boolean { return this.shell.isOpen; }

  open(anchor: HTMLElement, ctx: ModelOpenCtx): void {
    if (!ctx.onModelChange && !ctx.sessionId) {
      if (!ctx.model) { this.shell.close(); return; }
      this.shell.open(anchor, `
        <div class="sb-model-popover-name">${escapeHtml(ctx.model)}</div>
      `, { className: "sb-model-popover" });
      return;
    }
    const models = ctx.models && ctx.models.length > 0 ? ctx.models : readModels({});
    // Exactly one model configured (an account limited to a single family,
    // or a user-pruned settings.models list) is a confirmation, not a choice
    // (todo 930, same reasoning as the account popover) - name it, no slider.
    if (!hasModelChoice(models)) {
      this.shell.open(anchor, `
        <div class="sb-model-popover-name">${escapeHtml(modelDisplayLabel(models[0] ?? ctx.model))}</div>
      `, { className: "sb-model-popover" });
      return;
    }
    const isDraft = !!ctx.onModelChange;
    // ctx.model is a full API id (e.g. "claude-sonnet-4-5-20250929") once a turn
    // has landed, but `models` is the canonical family list - compare families
    // or the active-stop lookup below always misses and defaults to index 0.
    this.shell.open(anchor, this.buildEditableHtml(models, modelFamilyFromId(ctx.model), isDraft), {
      className: "sb-model-popover",
      wire: (el) => {
        wireCommitSlider(el, ".sb-model-slider", models, {
          onChange: ctx.onModelChange,
          sessionId: ctx.sessionId,
          invokeCmd: "set_session_model",
          paramName: "model",
          onCommit: ctx.onCommit,
        });
      },
    });
  }

  close(): void { this.shell.close(); }

  reanchor(anchor: HTMLElement): void { this.shell.reanchor(anchor); }

  private buildEditableHtml(models: string[], model: string, isDraft: boolean): string {
    const hint = isDraft ? "Applies when this chat starts." : "Applies to your next message.";
    return `
      <div class="sb-model-popover-name">Model</div>
      ${modelSliderHtml(models, model)}
      <div class="sb-model-popover-hint">${hint}</div>
    `;
  }
}
