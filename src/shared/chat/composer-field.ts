// The one message box: a raised field holding the text and its attachments, a "+" menu and a
// Send chip beside it. Every place that sends text to Claude (main chat, new chat, a sub, a
// preview reply, the question card, draft revise, a plan step note, the lightbox caption, a
// shared-mockup element, an overruled pick) renders composerFieldHtml and wires it with
// wireComposerField, so they cannot drift apart. The main Composer layers drafts, replies,
// holding and scheduling on top.
//
// Send only sends: everything else lives in the "+" menu. Skills ("/") and pasting work in every
// box. Enter policy comes from ComposerCore: desktop Enter sends, Shift+Enter is a newline, and
// on a phone Enter is always a newline.

import type { ContentBlock } from "../../types/ipc.generated";
import { escapeHtml } from "../escape-html";
import { showToast } from "../toast";
import { isMobileViewport } from "../mobile-viewport";
import { ComposerCore } from "./composer-core/core";
import type { ComposerCoreOptions } from "./composer-core/types";
import type { SuggestProvider } from "./caret-popup/types";
import { SlashProvider } from "./caret-popup/providers/slash";
import { FileProvider } from "./caret-popup/providers/file";
import { ComposerAttachments, type Attachment, type PastedBlock } from "./composer-attachments";
import type { LightboxComposerBridge } from "./lightbox";
import { openComposerMenu, type ComposerMenuItem } from "./composer-menu";
import { ComposerHighlight } from "./composer-highlight";
import { ComposerVoice, voiceDictationEnabled } from "./voice/composer-voice";
import { draftBlocks } from "./draft-blocks";
import { nextSendOrder, PutBack } from "./restore-order";
import { blocksToText } from "./content-blocks";
import { readProjectDir, sessionFolder, type ProjectDir } from "./session-folder";
import "./composer.css";
import "./composer-core/core.css";
import "./caret-popup/popup.css";
import "./voice/voice.css";

/** One line of text is at most this tall (--control-h is 36px, 44px on a phone). */
const ONE_LINE_PX = 44;

export interface ComposerFieldHtmlOpts {
  placeholder: string;
  value?: string;
  /** Hook class(es) for the textarea, used by the host to find it. */
  inputClass?: string;
  /** Extra attributes for the textarea, e.g. `data-ask-input`. */
  inputAttrs?: string;
  /** Hook class(es) for the send button. */
  sendClass?: string;
  sendTitle?: string;
  /** Extra class(es) on the row, e.g. `composer-field--docked`. */
  rowClass?: string;
  /** Extra class(es) and attributes on the attachment strip inside the field. */
  attachmentsClass?: string;
  attachmentsAttrs?: string;
  /** Markup placed after the Send button, inside its wrap (the held-message chip). */
  afterSend?: string;
  /** Markup placed at the end of the row (the draft-revise presets). */
  after?: string;
  /** A read-only box: every control starts disabled. */
  disabled?: boolean;
}

export function composerFieldHtml(o: ComposerFieldHtmlOpts): string {
  const value = o.value ?? "";
  const dis = o.disabled ? " disabled" : "";
  const extra = (c: string | undefined): string => (c ? ` ${c}` : "");
  const plus = (place: string): string =>
    `<button type="button" class="icon-btn composer-plus ${place}" title="Add" aria-label="Add an attachment and more"${dis}>` +
    `<i class="ph ph-plus"></i></button>`;
  return (
    `<div class="composer-row composer-field${extra(o.rowClass)}">` +
      `<div class="composer-input-wrap cc-typing-wrap">` +
        `<div class="composer-attachments${extra(o.attachmentsClass)}"${extra(o.attachmentsAttrs)}></div>` +
        `<div class="composer-line">` +
          `<div class="composer-highlight cc-typing-highlight" aria-hidden="true"></div>` +
          `<textarea class="composer-textarea cc-typing-input${extra(o.inputClass)}" rows="1"` +
            ` placeholder="${escapeHtml(o.placeholder)}"${extra(o.inputAttrs)}${dis}>${escapeHtml(value)}</textarea>` +
          plus("composer-plus-in") +
        `</div>` +
      `</div>` +
      `<div class="composer-actions">` +
        `<button type="button" class="icon-btn composer-mic" title="Voice dictation (tap to start/stop)"${dis}>` +
          `<i class="ph ph-microphone"></i></button>` +
        plus("composer-plus-up") +
        `<div class="composer-send-wrap">` +
          `<button type="button" class="icon-btn composer-send composer-field-send${extra(o.sendClass)}"` +
            ` title="${escapeHtml(o.sendTitle ?? "Send")}" aria-label="${escapeHtml(o.sendTitle ?? "Send")}"${dis}>` +
            `<i class="ph ph-paper-plane-right"></i></button>` +
          (o.afterSend ?? "") +
        `</div>` +
      `</div>` +
      `<input type="file" class="composer-file-input" multiple hidden>` +
      (o.after ?? "") +
    `</div>`
  );
}

/** Where a box files what is attached to it. */
export interface FieldAttachSource {
  getSessionId(): string | null;
  /** The paired machine the target chat is aimed at, when the id alone cannot route there. */
  getMachineId?(): string | null;
}

/** A host that stores and draws its own attachments (the question card): the box only hands it
 *  what was pasted or picked, and watches the strip to know whether anything is in it. */
export interface ExternalAttachments {
  paste(e: ClipboardEvent): void;
  addFiles(files: File[]): void;
}

export interface DraftFiles {
  attachments: Attachment[];
  pastedBlocks: PastedBlock[];
}

export interface ComposerFieldWiring {
  core: ComposerCore;
  textarea: HTMLTextAreaElement;
  sendBtn: HTMLButtonElement | null;
  /** The box's own attachments, null when the host passed none or keeps its own. */
  attachments: ComposerAttachments | null;
  /** Send what is in the box, as Enter does. */
  submit(): void;
  /** Empty the box (text, attachments, dictation), keeping highlight, size and button in step. */
  clear(): void;
  /** Re-sync Send and the "+" placement after a host-side value, attachment or busy change. */
  sync(): void;
  /** True between a press on Send and the send itself (an upload or dictation still settling):
   *  a host that redraws on its own clock waits, or the message never goes. */
  preparing(): boolean;
  /** Ends a running dictation, for a host that takes the box off screen but keeps it. */
  finishDictation(): void;
  setDisabled(disabled: boolean): void;
  destroy(): void;
}

export interface WireComposerFieldOpts
  extends Omit<ComposerCoreOptions, "textarea" | "highlightEl" | "onEnter" | "providers" | "paste"> {
  /** Takes the draft: `message` is the text with its attachment mentions, `blocks` the same as
   *  content blocks, `text` only what was typed, `files` what was attached. The box empties first;
   *  returning false or throwing puts the draft back. */
  onSend?(message: string, blocks: ContentBlock[], text: string, files: DraftFiles): boolean | void | Promise<boolean | void>;
  /** The host runs the whole send itself: Enter and Send only call this. */
  onSubmit?(): void;
  /** Extra gate on sending beyond "the box holds something" (e.g. a busy flag). */
  canSend?(): boolean;
  /** Replaces "the box holds something" (a question card's Send is also its Next). */
  isReady?(): boolean;
  /** Replaces what Enter does, where it differs from pressing Send. */
  onEnterKey?(): void;
  /** Enter stays a newline on desktop too (the lightbox caption, which mirrors another box). */
  enterIsNewline?: boolean;
  /** Send stays clickable while not ready; the host decides what an empty send means. */
  keepEnabled?: boolean;
  /** The draft stays in the box while onSend runs and is emptied only once it is taken, for a
   *  box that reports the send's progress beside it. */
  keepUntilSent?: boolean;
  disabled?: boolean;
  attachments?: ComposerAttachments | FieldAttachSource;
  external?: ExternalAttachments;
  /** Project folder for the "/" and "@" suggestions. Left out, a box with attachments follows
   *  the folder of the chat they go to. */
  projectDir?: string | null;
  slash?: SlashProvider;
  file?: FileProvider;
  voice?: ComposerVoice;
  /** Rows the host adds under Attach and Voice in the "+" menu; read when the menu opens. */
  menu?(anchor: HTMLElement): ComposerMenuItem[];
  /** True when `menu` can ever return a row, so a box with no attachments keeps its "+". */
  hasMenu?: boolean;
}

/** Wires a row built by composerFieldHtml. Returns null if the row has no textarea. The host
 *  must call destroy() before dropping or rebuilding it. */
export function wireComposerField(row: HTMLElement, opts: WireComposerFieldOpts): ComposerFieldWiring | null {
  const found = row.querySelector<HTMLTextAreaElement>(".composer-textarea");
  if (!found) return null;
  const textarea: HTMLTextAreaElement = found;
  // A draft written into the markup would leave the caret in front of it.
  if (document.activeElement !== textarea) textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  const sendBtn = row.querySelector<HTMLButtonElement>(".composer-send");
  const strip = row.querySelector<HTMLElement>(".composer-attachments");
  const micBtn = row.querySelector<HTMLButtonElement>(".composer-mic");
  const fileInput = row.querySelector<HTMLInputElement>(".composer-file-input");
  const plusBtns = Array.from(row.querySelectorAll<HTMLButtonElement>(".composer-plus"));

  let disabled = !!opts.disabled;
  let sending = false;
  let destroyed = false;
  let preparing = false;
  let syncingTall = false;
  let mounted = false;
  let core: ComposerCore | null = null;
  let menu: { close(): void } | null = null;

  const source = opts.attachments;
  const att: ComposerAttachments | null = !source
    ? null
    : source instanceof ComposerAttachments
      ? source
      : createFieldAttachments(source);
  const ownSlash = opts.slash ? null : new SlashProvider();
  const slash = opts.slash ?? ownSlash!;
  // Followed at each fetch: the preview panel's box changes chats without being rewired.
  const projectDir: ProjectDir =
    opts.projectDir !== undefined ? opts.projectDir : att ? () => sessionFolder(att.ownerSessionId()) : null;
  const ownFile = opts.file || !projectDir ? null : new FileProvider();
  const file = opts.file ?? ownFile;
  const ownVoice = opts.voice
    ? null
    : new ComposerVoice({
        onAfterEdit: () => { core?.autoResize(); core?.updateHighlight(); sync(); opts.onInput?.(); },
        onHighlightOnly: () => core?.updateHighlight(),
      });
  const voice = opts.voice ?? ownVoice!;
  const ownHighlight = ownVoice
    ? new ComposerHighlight({
        getText: () => textarea.value,
        isRecording: () => voice.state === "recording",
        getVolatileLen: () => voice.volatileLen,
        getCommitPos: () => voice.commitPos,
      })
    : null;

  const hasMenu = !!att || !!opts.external || !!opts.hasMenu || voiceDictationEnabled();
  row.classList.toggle("composer-row--no-plus", !hasMenu);

  const attached = (): boolean => (att ? !att.isEmpty() : !!strip && strip.childElementCount > 0);
  const isEmpty = (): boolean => !textarea.value.trim() && !attached();
  const ready = (): boolean =>
    !disabled && !sending && (opts.isReady ? opts.isReady() : !isEmpty()) && (opts.canSend?.() ?? true);

  /** "+" leaves the field and stacks above Send once the field grows: wrapped text or anything
   *  attached. Text is measured in the one-line layout: the in-field "+" takes padding that makes
   *  text wrap, and measuring the grown layout would unwrap it, drop the flag and loop. --measure
   *  borrows that layout while --tall stays on, because taking --tall off hides the "+" above Send
   *  and CSS restarts its move on every keystroke. */
  function syncTall(): void {
    if (syncingTall) return;
    const was = row.classList.contains("composer-row--tall");
    row.classList.add("composer-row--measure");
    const tall = (!!strip && strip.childElementCount > 0) || textarea.scrollHeight > ONE_LINE_PX;
    row.classList.remove("composer-row--measure");
    row.classList.toggle("composer-row--tall", tall);
    if (tall === was) return;
    // The "+" plays its move only for a flip in a box already up: a box that opens grown
    // (a host redrawing its card) stays still.
    if (mounted) row.classList.add("composer-row--moved");
    // The flip changes the textarea's right padding. Without CSS field-sizing the inline
    // height was fixed under the old padding, so size it once more.
    syncingTall = true;
    try {
      core?.autoResize();
    } finally {
      syncingTall = false;
    }
  }

  function sync(): void {
    if (sendBtn) {
      const isReady = ready();
      sendBtn.classList.toggle("composer-send--ready", isReady);
      sendBtn.disabled = disabled || (!opts.keepEnabled && !isReady);
    }
    syncTall();
  }

  function repaint(): void {
    core?.autoResize();
    core?.updateHighlight();
    sync();
  }

  const putBack = new PutBack<Attachment, PastedBlock>();

  function clear(): void {
    textarea.value = "";
    putBack.reset();
    voice.reset();
    att?.clear();
    repaint();
  }

  function restore(order: number, text: string, attachments: Attachment[], pasted: PastedBlock[]): void {
    // In front of anything typed while the send was in flight.
    const merged = putBack.merge(
      order,
      { text, attachments, pasted },
      { text: textarea.value, attachments: att?.attachments ?? [], pasted: att?.pastedBlocks ?? [] },
    );
    textarea.value = merged.text;
    if (att) att.restoreDraft(merged.attachments, merged.pasted);
    repaint();
  }

  const dictating = (): boolean => voice.state === "recording" || voice.rewritePending;

  /** Runs what a send has to wait for. False when the box was dropped meanwhile, which is said
   *  out loud: the press on Send must not vanish. */
  async function settle(wait: () => Promise<void>): Promise<boolean> {
    sending = true;
    preparing = true;
    try {
      await wait();
    } finally {
      sending = false;
      preparing = false;
    }
    if (destroyed) showToast("Not sent: the box closed before your message was ready.");
    return !destroyed;
  }

  async function sendDraft(): Promise<void> {
    if (!opts.onSend || !ready()) return;
    // Only awaited when needed, so a plain send reaches onSend synchronously.
    if (dictating() || att?.isUploading()) {
      const settled = await settle(async () => {
        if (dictating()) await voice.finishForSend();
        if (!att?.isUploading()) return;
        sendBtn?.classList.add("spinning");
        try {
          await att.whenUploaded();
        } finally {
          sendBtn?.classList.remove("spinning");
        }
      });
      if (!settled) return;
    }
    if (att?.hasFailedUpload()) {
      showToast("A photo did not upload. Tap Retry on it, or remove it.");
      return;
    }
    const text = textarea.value.trim();
    const attachments = att?.attachments ?? [];
    const pasted = att?.pastedBlocks ?? [];
    const blocks = draftBlocks(text, attachments, pasted, voice.isUsed);
    if (!blocks.length && !opts.isReady) return;
    const keep = !!opts.keepUntilSent;
    const order = nextSendOrder();
    if (keep) {
      sending = true;
      sync();
    } else {
      clear();
    }
    let taken = false;
    try {
      taken = (await opts.onSend(blocksToText(blocks), blocks, text, { attachments, pastedBlocks: pasted })) !== false;
    } catch (err) {
      console.error("[composer-field] send failed", err);
    }
    if (keep) {
      sending = false;
      if (destroyed) return;
      if (taken) clear();
      else sync();
    } else if (!taken) {
      restore(order, text, attachments, pasted);
    }
  }

  /** The send of a host that runs its own. */
  function submitToHost(): void {
    if (opts.keepEnabled || ready()) opts.onSubmit!();
  }

  function submit(): void {
    if (disabled || preparing) return;
    if (destroyed) {
      showToast("Not sent: that box has closed.");
      return;
    }
    if (!opts.onSubmit) void sendDraft();
    else afterDictation(submitToHost);
  }

  /** Runs a host's own action, once any running dictation has landed in the box. */
  function afterDictation(run: () => void): void {
    if (!dictating()) run();
    else void settle(() => voice.finishForSend()).then((settled) => { if (settled) run(); });
  }

  /** A box that keeps its draft while sending, or that the host made read-only, takes no input:
   *  what arrived meanwhile would be wiped with the sent draft or could never be sent. */
  const closedToInput = (): boolean => textarea.readOnly || (sending && !!opts.keepUntilSent);
  const onBeforeInput = (e: Event): void => { if (closedToInput()) e.preventDefault(); };

  function pickFiles(accept: string): void {
    if (!fileInput) return;
    fileInput.accept = accept;
    fileInput.value = "";
    fileInput.click();
  }

  function openMenu(anchor: HTMLElement): void {
    if (closedToInput()) return;
    const items: ComposerMenuItem[] = [];
    if (att || opts.external) {
      // Two rows because a picker limited to images is what opens the phone's photo picker.
      items.push({ icon: "image", label: "Attach image", run: () => pickFiles("image/*") });
      items.push({ icon: "paperclip", label: "Attach file", run: () => pickFiles("") });
    }
    // Re-warm on menu open so dictation is hot by the time it is clicked. Throttled inside warm().
    voice.warm();
    if (voiceDictationEnabled()) {
      items.push({
        icon: "microphone",
        label: "Voice dictation",
        run: () => {
          textarea.focus();
          void voice.toggle(textarea.selectionStart ?? textarea.value.length);
        },
      });
    }
    items.push(...(opts.menu?.(anchor) ?? []));
    menu = openComposerMenu(anchor, items);
  }

  const takePaste: ((e: ClipboardEvent) => void) | null = att
    ? (e) => { void att.handlePaste(e); }
    : opts.external
      ? (e) => opts.external!.paste(e)
      : null;
  const paste = disabled || !takePaste
    ? undefined
    : { handlePaste: (e: ClipboardEvent) => { if (closedToInput()) e.preventDefault(); else takePaste(e); } };
  const {
    onSend: _onSend, onSubmit: _onSubmit, canSend: _canSend, isReady: _isReady, onEnterKey, keepEnabled: _keepEnabled,
    keepUntilSent: _keepUntilSent,
    disabled: _disabled, attachments: _attachments, external: _external, projectDir: _projectDir, slash: _slash,
    file: _file, voice: _voice, menu: _menu, hasMenu: _hasMenu, enterIsNewline, onInput, onResize, computeHighlightHtml,
    ...coreOpts
  } = opts;

  core = new ComposerCore({
    ...coreOpts,
    textarea,
    highlightEl: row.querySelector<HTMLElement>(".composer-highlight"),
    anchor: coreOpts.anchor ?? row,
    providers: disabled ? [] : ([slash, ...(file ? [file] : [])] as unknown as SuggestProvider<unknown>[]),
    paste,
    computeHighlightHtml: computeHighlightHtml ?? (ownHighlight ? () => ownHighlight.computeHtml() : undefined),
    onInput: disabled ? undefined : () => { sync(); onInput?.(); },
    onEnter: disabled || enterIsNewline
      ? undefined
      : onEnterKey ? () => { if (!disabled && !preparing) afterDictation(onEnterKey); } : submit,
    onResize: (h) => { syncTall(); onResize?.(h); },
    isMobileViewport: coreOpts.isMobileViewport ?? (() => isMobileViewport()),
  });

  if (ownSlash) void ownSlash.start(projectDir).then(() => core?.updateHighlight());
  ownFile?.start(projectDir);

  const onSendClick = (): void => submit();
  const onPlusClick = (e: Event): void => openMenu(e.currentTarget as HTMLElement);
  const onMicClick = (): void => {
    if (disabled || closedToInput()) return;
    textarea.focus();
    void voice.toggle(textarea.selectionStart ?? textarea.value.length);
  };
  // Re-warm the STT sidecar on hover so a stale (idle-shut-down) engine is hot again by the
  // time the click lands. Throttled inside warm().
  const onMicEnter = (): void => { if (!disabled) voice.warm(); };
  const onExternalPick = (e: Event): void => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) opts.external?.addFiles(files);
  };

  att?.bind(row);
  // A preview opened from this box's own attachment captions this box, never the chat behind it.
  if (att) {
    fieldBridges.set(att, {
      getDraftText: () => textarea.value,
      setDraftText: (text) => {
        if (textarea.value === text) return;
        textarea.value = text;
        repaint();
        opts.onInput?.();
      },
      getCwd: () => readProjectDir(projectDir),
      send: submit,
      attachments: {
        paste: (e) => { void att.handlePaste(e); },
        addFiles: (files) => { void att.dropFiles(files); },
        mirror: (el) => att.mirror(el),
      },
    });
  }
  // Anything that lands in or leaves the strip (this box's own attachments or a host's) moves
  // the "+" and Send's fill, whoever drew it.
  const watcher = strip && typeof MutationObserver !== "undefined" ? new MutationObserver(() => sync()) : null;
  if (strip) watcher?.observe(strip, { childList: true });
  // Dropped once played, or the next measure (which hides and shows the "+") would replay it.
  const onPlusMoved = (e: Event): void => {
    if ((e.target as Element).classList.contains("composer-plus")) row.classList.remove("composer-row--moved");
  };
  row.addEventListener("animationend", onPlusMoved);

  if (!disabled) {
    textarea.addEventListener("beforeinput", onBeforeInput);
    sendBtn?.addEventListener("click", onSendClick);
    plusBtns.forEach((b) => b.addEventListener("click", onPlusClick));
    att?.wireInteractive();
    if (opts.external) fileInput?.addEventListener("change", onExternalPick);
    micBtn?.addEventListener("click", onMicClick);
    micBtn?.addEventListener("pointerenter", onMicEnter);
    if (micBtn) voice.mount(micBtn, textarea);
  }
  att?.render();
  core.autoResize();
  core.updateHighlight();
  sync();
  mounted = true;

  return {
    core,
    textarea,
    sendBtn,
    attachments: att,
    submit,
    clear,
    sync,
    preparing: () => preparing,
    finishDictation: () => { if (dictating()) void voice.finishForSend(); },
    setDisabled: (next) => {
      disabled = next;
      textarea.disabled = next;
      if (micBtn) micBtn.disabled = next;
      plusBtns.forEach((b) => { b.disabled = next; });
      sync();
    },
    destroy: () => {
      destroyed = true;
      core?.destroy();
      watcher?.disconnect();
      row.removeEventListener("animationend", onPlusMoved);
      row.classList.remove("composer-row--moved");
      // Its rows act on this box.
      menu?.close();
      textarea.removeEventListener("beforeinput", onBeforeInput);
      sendBtn?.removeEventListener("click", onSendClick);
      plusBtns.forEach((b) => b.removeEventListener("click", onPlusClick));
      // The file input keeps its listener: the host may redraw while the native picker is
      // open, and that pick still has to arrive.
      micBtn?.removeEventListener("click", onMicClick);
      micBtn?.removeEventListener("pointerenter", onMicEnter);
      ownVoice?.destroy();
      ownSlash?.stop();
      ownFile?.stop();
    },
  };
}

/** The caption owner for a box's own attachments: the box last wired to them. */
const fieldBridges = new WeakMap<ComposerAttachments, LightboxComposerBridge>();

/** Looks the box up at each call, so a preview left open across a redraw captions the new one. */
function followingBridge(att: ComposerAttachments): LightboxComposerBridge | null {
  if (!fieldBridges.has(att)) return null;
  const live = (): LightboxComposerBridge => fieldBridges.get(att)!;
  return {
    getDraftText: () => live().getDraftText(),
    setDraftText: (text) => live().setDraftText(text),
    getCwd: () => live().getCwd?.() ?? null,
    send: () => live().send?.(),
    attachments: {
      paste: (e) => live().attachments?.paste(e),
      addFiles: (files) => live().attachments?.addFiles(files),
      mirror: (el) => att.mirror(el),
    },
  };
}

/** Attachments for a box with no composer behind it. Held in memory only: stored under the chat's
 *  id they would reappear in that chat's own composer. A host whose box is redrawn keeps one of
 *  these and passes it back in, so what was attached survives the redraw. */
export function createFieldAttachments(source: FieldAttachSource): ComposerAttachments {
  const att: ComposerAttachments = new ComposerAttachments({
    getSessionId: () => source.getSessionId(),
    getMachineId: source.getMachineId ? () => source.getMachineId!() : undefined,
    onChange: () => {},
    getLightboxBridge: () => followingBridge(att),
    ephemeral: true,
  });
  return att;
}
