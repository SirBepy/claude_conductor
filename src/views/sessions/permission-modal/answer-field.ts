// The AUQ card's answer box: the shared message box (composer-field.ts) wired for a card whose
// markup is rebuilt on every render. One "/" and "@" provider for the card's lifetime; one wiring
// per mounted box, which must be destroyed explicitly - DOM removal alone leaves the popup's
// document-level listener behind.

import { SlashProvider } from "../../../shared/chat/caret-popup/providers/slash";
import { FileProvider } from "../../../shared/chat/caret-popup/providers/file";
import {
  wireComposerField, type ComposerFieldWiring, type WireComposerFieldOpts,
} from "../../../shared/chat/composer-field";

export interface AuqAnswerFields {
  /** Wire the box this render just built. Call destroyAll() before rebuilding it. */
  attach(row: HTMLElement, opts: Omit<WireComposerFieldOpts, "slash" | "file">): ComposerFieldWiring | null;
  /** Tear down every box wired since the last destroyAll(). */
  destroyAll(): void;
  /** Stop the underlying providers - call once, on card teardown. */
  stop(): void;
}

export function createAuqAnswerFields(cwd?: string | null): AuqAnswerFields {
  const slash = new SlashProvider();
  void slash.start(cwd ?? null);
  const file = cwd ? new FileProvider() : undefined;
  file?.start(cwd!);
  let fields: ComposerFieldWiring[] = [];
  return {
    attach(row, opts) {
      const field = wireComposerField(row, { ...opts, slash, file });
      if (field) fields.push(field);
      return field;
    },
    destroyAll() {
      fields.forEach((f) => f.destroy());
      fields = [];
    },
    stop: () => {
      slash.stop();
      file?.stop();
    },
  };
}
