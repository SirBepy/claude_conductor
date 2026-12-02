// Composer: textarea + send button + image paste support. Phase 5b ships
// without IPC wiring (the paste handler best-effort calls `paste_image` if
// it exists, falls back to attaching base64 only). Phase 6 wires the IPC
// command and converts attachments to <file:path> mention text on send.

import type { ContentBlock, Recurrence } from "../../types/ipc.generated";
import { openSchedulePicker } from "./schedule-picker";
import { ScheduledEditGoneError } from "./scheduled-edit-gone";
import { openComposerMenu, type ComposerMenuItem } from "./composer-menu";
import { wireSendGestures } from "./composer-send-gestures";
import { SlashProvider } from "./caret-popup/providers/slash";
import { FileProvider } from "./caret-popup/providers/file";
import type { SuggestProvider } from "./caret-popup/types";
import { insertAtCaret } from "./caret-popup/insert-at-caret";
import type { ChatRenderer } from "./chat-renderer";
import { parseBuiltin, HANDLERS, type BuiltinContext } from "./builtins";
import { ComposerCore } from "./composer-core/core";
import { ComposerVoice, voiceDictationEnabled } from "./voice/composer-voice";
import { ComposerPtt } from "./voice/composer-ptt";
import "./composer-core/core.css";
import "./voice/voice.css";
import "./builtins/register";
import "./caret-popup/popup.css";
import { ComposerAttachments, type Attachment, type PastedBlock } from "./composer-attachments";
import { loadDraft, saveDraft, clearDraft } from "./composer-persistence";
import { recordSent, moveSentOutbox } from "./sent-outbox";
import { ComposerDraftSync } from "./composer-draft-sync";
import { openFrozenChoice } from "./composer-frozen-choice";
import { ComposerUndo } from "./composer-undo";
import { ComposerHighlight } from "./composer-highlight";
import { ComposerStrayInput } from "./composer-stray-input";
import { SkillScopeWarning } from "./composer-skill-scope";
import {
  setLightboxComposerBridge,
  clearLightboxComposerBridge,
  type LightboxComposerBridge,
} from "./lightbox";
import { isMobileViewport } from "../mobile-viewport";
import * as shortcuts from "../shortcuts";
export { discardComposerDraft, moveComposerDraft } from "./composer-persistence";

export interface ComposerOptions {
  /** A second composer living beside the chat's own (the dashboard Subchats card's
   * message box). It keeps every field behaviour (skills popup, image paste, send
   * button, keyboard rules) but registers none of the process-wide hooks the chat's
   * own composer owns: the type-anywhere relay (two relays would each insert the
   * same keystroke), the lightbox caption bridge, the Escape shortcut and
   * push-to-talk. Without this, mounting or destroying it would take those from
   * the chat's composer. */
  embedded?: boolean;
  onSend: (blocks: ContentBlock[]) => Promise<void> | void;
  /** Why a read-only composer is read-only, when "click Take over" is not the way out
   * (a put-away chat is only reopened). Null keeps the Take over wording. */
  readOnlyReason?: () => string | null;
  projectDir?: string | null;
  getRenderer?: () => ChatRenderer | null;
  /** The paired machine this composer's chat is aimed at while it is still a
   * pending draft (or null). Routes attachment uploads and reads to that
   * machine's disk, since the placeholder session id names no host. */
  getMachineId?: () => string | null;
  /** True while the active session's turn is in flight. When busy, Enter stages
   * the message (via onStage) instead of sending it. */
  isBusy?: () => boolean;
  /** Non-null while the active session's account is out of usage (a rate-limit
   * rejection blocked it). The composer stays enabled: a send schedules the
   * draft for `resetsAtIso` (the daemon's own reset+60s delay) instead of
   * sending immediately. `placeholder`, if given, replaces the textarea's
   * idle placeholder text (e.g. naming the account and raw reset time). */
  isBlocked?: () => { resetsAtIso: string; resetsAtLabel: string; placeholder?: string } | null;
  /** True while the active session is frozen (`Instance.frozen`). A send
   * opens a hold-vs-send-now popover instead of sending directly. */
  isFrozen?: () => boolean;
  /** Non-null (the host machine's label) while the active session is mirrored
   * in from a paired peer machine that has gone offline (multi-machine
   * federation). Disables the composer like a read-only session, but with its
   * own placeholder text instead of the "Take over" copy. */
  isOffline?: () => string | null;
  /** Stage the built blocks as a held message (while busy, or frozen-hold). */
  onStage?: (blocks: ContentBlock[]) => boolean | void;
  /** True when a held set exists for the active session. When not busy but
   * held items exist, a normal send bundles them via flushHeldWithDraft. */
  hasHeld?: () => boolean;
  /** Ctrl+Z pop-back: pull the last-staged held message off the queue. */
  popLastHeld?: () => ContentBlock[] | null;
  /** Flush the held set together with the current draft as one message. The
   * composer clears itself after calling, and restores the draft on false. */
  flushHeldWithDraft?: (draftBlocks: ContentBlock[]) => Promise<boolean | void> | boolean | void;
  /** Interrupt + flush the held set now (same as the chip's "Send now").
   * Ctrl+Enter on an empty draft routes here instead of a normal send. */
  sendQueuedNow?: () => Promise<void> | void;
  /** Fired on draft input/blur so a deferred auto-flush can retry. */
  onDraftActivity?: () => void;
  /** Fired whenever an attachment or pasted block is added, removed or cleared.
   * Separate from onDraftActivity: that one drives the held-message auto-flush,
   * which must not run when clearComposer() empties the set mid-send. */
  onAttachmentsChange?: () => void;
  /** Schedule the current draft to fire later instead of sending it now. When
   * omitted, Send's right-click / long-press menu has no Schedule row. The
   * composer builds the blocks from the draft and clears itself before calling. */
  onSchedule?: (blocks: ContentBlock[], fireAtUtcIso: string, recurrence: Recurrence | null) => Promise<void> | void;
  /** Resolves the active session's account's next usage-window reset (already
   * +60s-buffered), surfaced as a "Next token reset" preset in the schedule
   * popover. Omit to skip that preset. */
  getNextTokenReset?: () => Promise<Date | null> | Date | null;
}

/** A Feed row the next send answers (docs/chat-dashboard-feed-spec.md, section 7): the strip above the box quotes it. */
export interface ReplyTarget {
  /** The row's key, for the caller. */
  key: string;
  verdict: string;
  /** A short plain-text snippet of the row's message. */
  quote: string;
  /** The row's edge colour as a theme token name ("primary", "danger", ...). */
  tone: string;
  /** A muted line beside the verdict ("Reply goes to <sub>"); null for none. */
  note: string | null;
  /** Leads the message when it goes to this chat (`> Re: <verdict>`); null leads with nothing. */
  lead: string | null;
  /** Takes the send instead of `onSend` and every check that describes THIS chat (busy, frozen,
   *  held, out of usage): a reply to a sub goes through that sub's own send-or-hold path. */
  sendTo?: (blocks: ContentBlock[]) => Promise<void>;
  /** The send went through (or was staged): the row it answers is cleared. */
  onSent?: () => void;
}

let _composerInstanceCount = 0;

/** The one live (not destroyed) top-level composer per session id. A send that
 *  fails after its composer was torn down (a remount mid-send) hands the draft
 *  to the composer now showing that session, instead of into a detached box. */
const liveComposers = new Map<string, Composer>();

export interface ScheduledEdit {
  /** When/how often it fires, shown in the edit bar. */
  label: string;
  /** Saves the edited text onto the existing schedule; reject to keep editing. */
  onSave: (blocks: ContentBlock[]) => Promise<void>;
}

export class Composer {
  private root: HTMLElement;
  private opts: ComposerOptions;
  private sessionId: string | null = null;
  private disabled = false;
  // The readOnly this session was mounted with (external/automated). Kept
  // separate from `disabled` so a live isOffline() flip can be layered on top
  // and later removed without forgetting the underlying read-only state.
  private baseReadOnly = false;
  private textarea: HTMLTextAreaElement | null = null;
  private highlightEl: HTMLElement | null = null;
  private noticeEl: HTMLElement | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private slash: SlashProvider | null = null;
  private file: FileProvider | null = null;
  private core: ComposerCore | null = null;
  private destroyed = false;
  private sending = false;
  private scheduledEdit: ScheduledEdit | null = null;
  // The Feed row the next send answers. In memory only: nothing about it survives a reload.
  private reply: ReplyTarget | null = null;
  // The reply a send just cleared, so a send that fails brings the strip back with the text.
  private clearedReply: ReplyTarget | null = null;
  // Guards syncTall's own re-measure against recursing through onResize.
  private syncingTall = false;
  // Wall-clock of the last keystroke; feeds isComposing() so an auto-flush
  // doesn't fire out from under the user mid-type.
  private lastKeyAt = 0;
  // Wall-clock of the last time the box was emptied (a send, a stage, a discard);
  // a question card held back while Joe types opens on it.
  private lastClearAt = 0;
  private attChangeQuiet = false;
  private undo: ComposerUndo;
  private highlight: ComposerHighlight;
  private cv: ComposerVoice;
  private ptt: ComposerPtt;
  private att: ComposerAttachments;
  private strayInput: ComposerStrayInput;
  private micBtn: HTMLButtonElement | null = null;
  // Cross-surface sync: debounced push + reconcile-on-open/regain-visibility.
  // One instance per Composer, itself created fresh per window/pane.
  private draftSync = new ComposerDraftSync();
  private scopeWarn: SkillScopeWarning;

  // Identity the lightbox holds onto, so clearLightboxComposerBridge() can tell
  // "still mine" from "a successor already took over". Built as a field, not in
  // the ctor body, only so the ctor's register call has it in hand.
  private lightboxBridge: LightboxComposerBridge = {
    getDraftText: () => this.getDraftText(),
    setDraftText: (text, clearAttachments) => this.setDraftText(text, clearAttachments),
    getCwd: () => this.opts.projectDir ?? null,
    isVoiceRecording: () => this.cv.state === "recording" || this.cv.state === "connecting",
    onVoiceStateChange: (cb) => this.cv.subscribe((s) => cb(s === "recording" || s === "connecting")),
    send: () => void this.send(),
  };

  private _visibilityHandler = (): void => {
    if (document.visibilityState === "hidden") this.draftSync.flush();
    else if (document.visibilityState === "visible") void this.reconcileFromDaemon();
  };

  // An app window that is merely behind another one never fires
  // visibilitychange, so window focus is the only cue that a draft sent from
  // the phone meanwhile should disappear from an already-open chat.
  private _windowFocusHandler = (): void => {
    void this.reconcileFromDaemon();
  };

  constructor(root: HTMLElement, opts: ComposerOptions) {
    this.root = root;
    this.opts = opts;
    this.undo = new ComposerUndo({
      getTextarea: () => this.textarea,
      getAttachments: () => this.att.attachments,
      getPastedBlocks: () => this.att.pastedBlocks,
      isVoiceUsed: () => this.cv.isUsed,
      isDraftEmpty: () => this.isDraftEmpty(),
      getSessionId: () => this.sessionId,
      setDraftText: (text) => this.setDraftText(text),
      send: () => this.send(),
      hasHeld: opts.hasHeld,
      popLastHeld: opts.popLastHeld,
      sendQueuedNow: opts.sendQueuedNow,
    });
    this.cv = new ComposerVoice({
      onAfterEdit: () => { this.autoResize(); this.updateHighlight(); this.updateSendState(); this.persistDraft(); this.opts.onDraftActivity?.(); },
      onHighlightOnly: () => this.updateHighlight(),
    });
    this.highlight = new ComposerHighlight({
      getText: () => this.textarea?.value ?? "",
      isRecording: () => this.cv.state === "recording",
      getVolatileLen: () => this.cv.volatileLen,
      getCommitPos: () => this.cv.commitPos,
    });
    // Push-to-talk (desktop only): hold the bound key / mouse side-button to
    // record, release to stop.
    this.ptt = new ComposerPtt({
      start: (pos) => this.cv.startForPtt(pos),
      stop: () => this.cv.stopForPtt(),
      currentInsertPos: () => this.undo.currentInsertPos(),
      isMobile: () => isMobileViewport(),
      isDisabled: () => this.disabled,
    });
    this.att = new ComposerAttachments({
      getSessionId: () => this.sessionId,
      getMachineId: () => this.opts.getMachineId?.() ?? null,
      // An attached or pasted image changes whether the draft is empty without
      // any keystroke, and the quick-reply strip above the box hides on that.
      onChange: () => { this.updateSendState(); if (!this.attChangeQuiet) this.opts.onAttachmentsChange?.(); },
      getLightboxBridge: () => (this.opts.embedded ? this.lightboxBridge : undefined),
    });
    this.strayInput = new ComposerStrayInput({
      getTextarea: () => this.textarea,
      isDisabled: () => this.disabled,
      handlePaste: (e) => { void this.att.handlePaste(e); },
    });
    // Establish positioning context so the absolute-anchored popup lands
    // above the composer instead of falling back to a distant ancestor.
    if (getComputedStyle(this.root).position === "static") {
      this.root.style.position = "relative";
    }
    this.slash = new SlashProvider();
    this.scopeWarn = new SkillScopeWarning({
      getProjectDir: () => this.opts.projectDir ?? null,
      getSessionId: () => this.sessionId,
      getEntries: () => this.slash?.entries() ?? [],
      refreshEntries: async () => {
        await this.slash?.refresh();
      },
      // Passed as an argument, not stored: send() can return early (disabled,
      // re-entry) before reading it, and a leftover flag would skip the scope
      // check on the user's next, unrelated send.
      sendAnyway: () => void this.send({ skipScope: true }),
      sendWithEnable: () => void this.send(),
      notice: (text) => this.showNotice(text),
    });
    // Repaint once the registry lands so already-typed /commands colorize,
    // and a restored draft naming an off-here skill shows its warning.
    void this.slash.start(opts.projectDir ?? null).then(() => {
      this.updateHighlight();
      this.scopeWarn.update(this.textarea?.value ?? "");
    });
    this.file = new FileProvider();
    this.file.start(opts.projectDir ?? null);
    this.render();
    document.addEventListener("visibilitychange", this._visibilityHandler);
    window.addEventListener("focus", this._windowFocusHandler);
    if (opts.embedded) return;
    this.strayInput.mount();
    shortcuts.register("blur-composer", () => { this.textarea?.blur(); });
    this.ptt.mount();
    // The lightbox's caption box hands its text to whichever Composer is
    // mounted. Registering here rather than at each pane's mount site is what
    // keeps a pane that forgets (pending-pane did) from leaving the preview
    // bound to the previous session's composer.
    setLightboxComposerBridge(this.lightboxBridge);
    _composerInstanceCount++;
    if (_composerInstanceCount > 1) {
      console.warn(
        `[composer] ${_composerInstanceCount} instances alive — leak suspect`,
      );
    }
  }

  destroy(): void {
    if (!this.opts.embedded) clearLightboxComposerBridge(this.lightboxBridge);
    document.removeEventListener("visibilitychange", this._visibilityHandler);
    window.removeEventListener("focus", this._windowFocusHandler);
    this.draftSync.flush(); // not cancel - a teardown mid-debounce must not lose the last edit
    this.destroyed = true;
    if (this.sessionId && liveComposers.get(this.sessionId) === this) liveComposers.delete(this.sessionId);
    if (!this.opts.embedded) {
      this.strayInput.destroy();
      shortcuts.unregister("blur-composer");
      this.ptt.destroy();
    }
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.cv.destroy();
    this.core?.destroy();
    this.core = null;
    this.slash?.stop();
    this.slash = null;
    this.file?.stop();
    this.file = null;
    if (!this.opts.embedded) _composerInstanceCount = Math.max(0, _composerInstanceCount - 1);
  }

  setSessionId(id: string, opts: { readOnly?: boolean } = {}): void {
    const prevId = this.sessionId;
    const inMemoryDraft = this.textarea?.value ?? "";
    const isRename = !!prevId && prevId !== id;
    // Migrate any stored draft when a pending placeholder swaps to its real
    // session id, so the persisted text follows the session across the rename.
    if (isRename) {
      this.draftSync.flush(); // the outgoing session may become unreachable - don't lose its edit
      const prevStored = loadDraft(prevId!);
      if (prevStored && !loadDraft(id)) saveDraft(id, prevStored);
      clearDraft(prevId!);
      this.att.migrateSession(prevId!, id);
      moveSentOutbox(prevId!, id);
    }
    if (prevId && liveComposers.get(prevId) === this) liveComposers.delete(prevId);
    this.sessionId = id;
    if (!this.opts.embedded && !this.destroyed) liveComposers.set(id, this);
    this.baseReadOnly = !!opts.readOnly;
    this.disabled = this.baseReadOnly || !!this.opts.isOffline?.();
    this.draftSync.setSession();
    this.render();
    const stored = loadDraft(id);
    const restored = inMemoryDraft || stored || "";
    if (this.textarea && restored) {
      this.textarea.value = restored;
      this.autoResize();
      this.updateHighlight();
      this.updateSendState();
      if (stored && !inMemoryDraft) saveDraft(id, stored);
    }
    // A placeholder->real rename: the daemon never knew the placeholder id.
    if (isRename && restored) {
      this.draftSync.notifyTyped(id, restored);
      this.draftSync.flush();
    }
    // Refresh DOM so any in-memory attachments are visible in the rebuilt
    // .composer-attachments host, then async-rehydrate any persisted metas
    // from disk.
    this.att.render();
    void this.att.hydrate(id);
    void this.reconcileFromDaemon(); // one round trip on session open; guards focus itself
  }

  /** Apply the daemon's composer draft if it's newer and this composer isn't
   *  currently focused - NEVER overwrite an input the user is typing into. */
  private async reconcileFromDaemon(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    const remoteText = await this.draftSync.reconcile(sid);
    if (remoteText === null) return;
    if (document.activeElement === this.textarea) return;
    if (!this.textarea || this.textarea.value === remoteText) return;
    this.textarea.value = remoteText;
    // "" is the daemon's clear tombstone - another surface sent this draft,
    // so drop the local copy too instead of storing an empty string.
    if (remoteText) saveDraft(sid, remoteText);
    else clearDraft(sid);
    this.autoResize();
    this.updateHighlight();
    this.updateSendState();
  }

  /** Idle placeholder text. Offline (mirrored session's host machine dropped)
   * beats every other state - it's the only one that isn't a fact about THIS
   * session's own turn, so it must survive even a read-only/blocked overlap.
   * Read-only beats blocked (a read-only pane can't be blocked in a way that
   * matters to the user). */
  private computePlaceholder(): string {
    const offlineLabel = this.opts.isOffline?.();
    if (offlineLabel) return `${offlineLabel} is offline`;
    if (this.baseReadOnly) return this.opts.readOnlyReason?.() ?? "Read-only - click Take over to interact";
    const blocked = this.opts.isBlocked?.();
    if (blocked?.placeholder) return blocked.placeholder;
    return isMobileViewport()
      ? "Type a message. Tap send to send."
      : "Type a message. Shift+Enter for newline. Paste images.";
  }

  /** Re-check isBlocked() and refresh the idle placeholder without a full
   * re-render. Called by the chat pane whenever instances-changed lands, so
   * the composer reflects a block/reset that happened while it was mounted. */
  refreshBlockedState(): void {
    if (this.textarea) this.textarea.placeholder = this.computePlaceholder();
  }

  /** Re-check isOffline() (the mirrored session's host machine went offline/
   * back online) and toggle the composer's disabled state + placeholder
   * without a full re-render, so a draft in progress survives the flip.
   * Called by the chat pane on instances-changed, same trigger as
   * refreshBlockedState. */
  refreshOfflineState(): void {
    const next = this.baseReadOnly || !!this.opts.isOffline?.();
    if (next !== this.disabled) {
      this.disabled = next;
      if (this.textarea) this.textarea.disabled = next;
      if (this.sendBtn) this.sendBtn.disabled = next;
      this.root.querySelectorAll<HTMLButtonElement>(".composer-attach, .composer-attach-in").forEach((b) => { b.disabled = next; });
      if (this.micBtn) this.micBtn.disabled = next;
      this.updateSendState();
    }
    this.refreshBlockedState();
  }

  private showNotice(text: string): void {
    if (!this.noticeEl) return;
    this.noticeEl.textContent = text;
    this.noticeEl.hidden = false;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      if (this.noticeEl) this.noticeEl.hidden = true;
    }, 4000);
  }

  private render(): void {
    const placeholder = this.computePlaceholder();
    // .composer-file-input's native-picker click is mobile-only (the paperclip
    // buttons are hidden above the phone breakpoint, desktop attaches by paste
    // or drop); narrowed from a mixed accept list so Android favours
    // its streamlined Photo Picker over the generic Files app, which appeared
    // to silently drop the picked file on-device (ai_todo 409).
    // Two paperclips, one visible at a time (composer.css): .composer-attach-in
    // sits inside the field while the message is one line, .composer-attach
    // stacks above Send once it wraps, so wrapped text gets the full width back.
    const dis = this.disabled ? "disabled" : "";
    const sendTitle = this.opts.onSchedule ? "Send (Enter). Right-click or hold to schedule." : "Send";
    this.root.innerHTML = `
      <div class="composer-attachments"></div>
      <div class="composer-scope-warning" hidden></div>
      <div class="composer-edit-bar" hidden>
        <i class="ph ph-clock-countdown"></i>
        <span class="composer-edit-label"></span>
        <button type="button" class="composer-scope-link composer-edit-cancel">Cancel edit</button>
      </div>
      <div class="composer-reply" hidden>
        <span class="composer-reply-in">
          <span class="composer-reply-top"><span class="composer-reply-v"></span><span class="composer-reply-note"></span></span>
          <span class="composer-reply-q"></span>
        </span>
        <button type="button" class="composer-reply-x icon-btn" title="Cancel the reply" aria-label="Cancel the reply"><i class="ph ph-x"></i></button>
      </div>
      <div class="composer-row">
        <div class="composer-input-wrap cc-typing-wrap">
          <div class="composer-highlight cc-typing-highlight" aria-hidden="true"></div>
          <textarea class="composer-textarea cc-typing-input" rows="1" placeholder="${placeholder}" ${dis}></textarea>
          <button type="button" class="composer-attach-in icon-btn" ${dis} title="Attach image">
            <i class="ph ph-paperclip"></i>
          </button>
        </div>
        <div class="composer-actions">
          <button class="composer-mic icon-btn" ${dis} title="Voice dictation (tap to start/stop)">
            <i class="ph ph-microphone"></i>
          </button>
          <button type="button" class="composer-attach icon-btn" ${dis} title="Attach image">
            <i class="ph ph-paperclip"></i>
          </button>
          <div class="composer-send-wrap">
            <button class="composer-send icon-btn" ${dis} title="${sendTitle}">
              <i class="ph ph-paper-plane-right"></i>
            </button>
            <span class="composer-send-ring" aria-hidden="true"></span>
            ${this.opts.embedded ? "" : '<span class="held-chip-slot"></span>'}
          </div>
        </div>
      </div>
      <div class="composer-notice" hidden></div>
      <input type="file" class="composer-file-input" accept="image/*" multiple hidden>
    `;
    this.textarea = this.root.querySelector<HTMLTextAreaElement>(".composer-textarea");
    this.highlightEl = this.root.querySelector<HTMLElement>(".composer-highlight");
    this.noticeEl = this.root.querySelector<HTMLElement>(".composer-notice");
    this.scopeWarn.bind(this.root.querySelector<HTMLElement>(".composer-scope-warning"));
    this.root.querySelector(".composer-edit-cancel")?.addEventListener("click", () => this.cancelScheduledEdit());
    this.renderEditBar();
    this.root.querySelector(".composer-reply-x")?.addEventListener("click", () => {
      this.setReply(null);
      this.textarea?.focus();
    });
    this.renderReply();
    this.sendBtn = this.root.querySelector<HTMLButtonElement>(".composer-send");
    this.micBtn = this.root.querySelector<HTMLButtonElement>(".composer-mic");
    this.att.bind(this.root);
    // The popup/highlight backdrop were inside root.innerHTML, so they're
    // gone after the swap. Rebuild the core on every render (mirrors the
    // instance-per-mount contract the popup already used) and keep the
    // provider's cache.
    this.core?.destroy();
    this.core = null;
    if (this.textarea) {
      const interactive = !this.disabled && !!this.slash && !!this.file;
      this.core = new ComposerCore({
        textarea: this.textarea,
        highlightEl: this.highlightEl,
        anchor: this.root,
        providers: interactive
          ? ([this.slash, this.file] as unknown as SuggestProvider<unknown>[])
          : [],
        paste: interactive ? { handlePaste: (e) => this.att.handlePaste(e) } : undefined,
        computeHighlightHtml: () => this.highlight.computeHtml(),
        onInput: interactive
          ? () => {
              this.lastKeyAt = Date.now();
              this.undo.resetChain();
              this.persistDraft();
              this.updateSendState();
              this.scopeWarn.update(this.textarea?.value ?? "");
              this.opts.onDraftActivity?.();
            }
          : undefined,
        onEnter: interactive ? () => void this.send() : undefined,
        onCtrlEnter: interactive ? () => this.undo.handleCtrlEnter() : undefined,
        onUndoQueued: interactive ? () => this.undo.handleUndoQueued() : undefined,
        // An Escape that closed the "/"-suggest popup must not also fall
        // through to the document-level blur-composer shortcut.
        stopPropagationOnPopupConsume: true,
        isMobileViewport: () => isMobileViewport(),
        onResize: () => this.syncTall(),
      });
    }
    if (!this.disabled && this.textarea && this.slash && this.file) {
      this.textarea.addEventListener("blur", () => {
        this.opts.onDraftActivity?.();
        this.draftSync.flush();
      });
      const sendWrap = this.root.querySelector<HTMLElement>(".composer-send-wrap");
      if (this.sendBtn && sendWrap) {
        // Before the click listener below: the gesture module swallows the click
        // that follows a hold or swipe, and listener order decides that.
        wireSendGestures(this.sendBtn, sendWrap, {
          onMenu: () => this.openSendMenu(this.sendBtn!),
          onSwipeUp: () => {
            this.textarea?.focus();
            void this.cv.toggle(this.undo.currentInsertPos());
          },
          swipeUpEnabled: voiceDictationEnabled,
          isDisabled: () => this.disabled,
        });
      }
      this.sendBtn?.addEventListener("click", () => void this.send());
      this.root.querySelectorAll<HTMLElement>(".composer-attach, .composer-attach-in").forEach((b) => {
        b.addEventListener("click", () => this.att.openFilePicker());
      });
      this.att.wireInteractive();
      this.micBtn?.addEventListener("click", () => {
        if (this.disabled) return;
        this.textarea?.focus();
        const pos = this.textarea?.selectionStart ?? this.textarea?.value.length ?? 0;
        void this.cv.toggle(pos);
      });
      // Re-warm the STT sidecar on hover so a stale (idle-shut-down) engine is
      // hot again by the time the click lands. Throttled inside warm().
      this.micBtn?.addEventListener("pointerenter", () => {
        if (!this.disabled) this.cv.warm();
      });
      if (this.micBtn && this.textarea) {
        this.cv.mount(this.micBtn, this.textarea);
        // Chat is now open: pre-warm so the first dictation click is instant.
        this.cv.warm();
      }
    }
    this.autoResize();
    this.updateHighlight();
    this.updateSendState();
    this.scopeWarn.update(this.textarea?.value ?? "");
  }

  /** Send keeps its chip even with nothing to send (composer.css) and only takes
   * the accent fill once the draft (text + attachments + pasted blocks) has
   * something in it. Never disabled for an empty draft: Enter on one is a
   * no-op already, and a held set can still flush through it. */
  private updateSendState(): void {
    this.sendBtn?.classList.toggle("composer-send--ready", !this.disabled && !this.isDraftEmpty());
  }

  /** Flips the actions column (paperclip above Send) once the message wraps.
   * Measured with the flag off: the in-field paperclip's right padding is what
   * makes text wrap, and measuring with the flag on would give the text its full
   * width back, unwrap it, drop the flag and loop. */
  private syncTall(): void {
    const row = this.root.querySelector<HTMLElement>(".composer-row");
    if (!row || !this.textarea || this.syncingTall) return;
    const was = row.classList.contains("composer-row--tall");
    row.classList.remove("composer-row--tall");
    const tall = this.textarea.scrollHeight > 44;
    row.classList.toggle("composer-row--tall", tall);
    if (tall === was) return;
    // The flip changes the textarea's right padding. Without CSS field-sizing the
    // inline height was fixed under the old padding, so size it once more.
    this.syncingTall = true;
    try {
      this.autoResize();
    } finally {
      this.syncingTall = false;
    }
  }

  private autoResize(): void {
    this.core?.autoResize();
  }

  // Repaint the highlight backdrop (colors known /slash commands) behind the
  // transparent-text textarea, and keep it scroll-aligned. Delegates to the
  // shared core; `this.highlight` supplies the voice-volatile split this
  // composer alone needs.
  private updateHighlight(): void {
    this.core?.updateHighlight();
  }


  /** Right-click / long-press on Send: Schedule (only with something to
   *  schedule) and, when dictation is enabled, Voice. The mic button itself
   *  only surfaces while actively recording (see composer-mic in voice.css). */
  private openSendMenu(anchor: HTMLElement): void {
    const items: ComposerMenuItem[] = [];
    // Re-warm on menu open so Voice is hot by the time it's clicked, even if
    // the sidecar idle-shut-down since the chat opened. Throttled inside warm().
    this.cv.warm();
    if (voiceDictationEnabled()) {
      items.push({
        icon: "microphone",
        label: "Voice dictation",
        run: () => {
          this.textarea?.focus();
          void this.cv.toggle(this.undo.currentInsertPos());
        },
      });
    }
    // While a scheduled message is being edited, Schedule would create a second item
    // next to the one under edit; Send already keeps the original's time.
    // A reply to a sub's row goes to that sub, which has no schedule: scheduling it would put it in this chat.
    if (this.opts.onSchedule && !this.isDraftEmpty() && !this.scheduledEdit && !this.hasSubReply()) {
      items.push({ icon: "clock", label: "Schedule message", run: () => this.openSchedule(anchor) });
    }
    if (items.length === 0) {
      if (this.opts.onSchedule) this.showNotice(this.scheduledEdit ? "Cancel the edit to schedule a new message." : "Nothing to schedule yet.");
      return;
    }
    openComposerMenu(anchor, items);
  }

  private openSchedule(anchor: HTMLElement): void {
    if (this.isDraftEmpty() || this.scheduledEdit || this.hasSubReply()) return;
    openSchedulePicker({
      anchor,
      nextTokenReset: this.opts.getNextTokenReset?.(),
      onConfirm: async (result) => {
        // The picker has already closed, so a silent return would read as a
        // scheduled message that never was.
        if (this.sending) {
          this.showNotice("Still sending - pick a time again in a moment.");
          return;
        }
        if (this.att.isUploading()) await this.waitForUploads();
        if (this.att.hasFailedUpload()) {
          this.showNotice("A photo did not upload. Tap Retry on it, or remove it.");
          return;
        }
        const text = (this.textarea?.value ?? "").trim();
        // The draft can be emptied while the upload wait is open; an empty
        // schedule would be created otherwise (send() guards the same way).
        if (!text && this.att.isEmpty()) return;
        // A reply to this chat's own row keeps its quote line when scheduled.
        const reply = this.reply;
        const blocks = this.undo.buildBlocks(this.ledText(text));
        const savedAttachments = this.att.attachments;
        const savedPastedBlocks = this.att.pastedBlocks;
        this.clearComposer();
        // A refused schedule (e.g. the draft has no account yet) throws so the
        // typed message goes back instead of vanishing.
        void (async () => {
          try {
            await this.opts.onSchedule?.(blocks, result.fireAtUtcIso, result.recurrence);
            this.clearedReply = null;
            reply?.onSent?.();
          } catch (err) {
            console.error("[Composer] schedule failed", err);
            this.restoreDraft(text, savedAttachments, savedPastedBlocks);
          }
        })();
      },
    });
  }

  /** Drop files onto the composer (e.g. a future external drop zone). */
  async dropFiles(files: Iterable<File>): Promise<void> {
    return this.att.dropFiles(files);
  }

  /** Attach a file already on disk by path. Called by sessions.ts's
   * `tauri://drag-drop` listener, the actual working drop path in Tauri v2. */
  async attachFromPath(srcPath: string): Promise<void> {
    return this.att.attachFromPath(srcPath);
  }

  /** Holds a send or schedule while a staged image is still uploading:
   *  going now would ship the chip with no path, and the image would never
   *  reach Claude. `sending` blocks a second Send meanwhile, which would
   *  otherwise clear the draft out from under the waiting one. */
  private async waitForUploads(): Promise<void> {
    this.sending = true;
    this.sendBtn?.classList.add("spinning");
    try {
      await this.att.whenUploaded();
    } finally {
      this.sendBtn?.classList.remove("spinning");
      this.sending = false;
    }
  }

  private builtinCtx(): BuiltinContext {
    return {
      sessionId: this.sessionId,
      projectDir: this.opts.projectDir ?? null,
      getRenderer: this.opts.getRenderer ?? (() => null),
      pane: this.root.closest<HTMLElement>(".session-pane") ?? this.root.parentElement,
    };
  }

  private async send(opts: { skipScope?: boolean } = {}): Promise<void> {
    if (this.disabled) return;
    if (this.sending) {
      console.warn("[composer] re-entry blocked — double-fire suspect");
      return;
    }
    // Send pressed mid-dictation: the sidecar is still transcribing, so the
    // textarea may be missing the last word or two. Flush first - the send
    // button shows a brief spinner (same `.spinning` affordance as elsewhere)
    // so this reads as instant rather than a stall, while `finishForSend`
    // actually waits for the trailing transcript to land before the text
    // below is read.
    // The same wait covers a rewrite still running after the key was released
    // (state is already idle then): Send gives it a short grace, then goes out
    // with the raw dictation.
    if (this.cv.state === "recording" || this.cv.rewritePending) {
      this.sending = true;
      this.sendBtn?.classList.add("spinning");
      try {
        await this.cv.finishForSend();
      } finally {
        this.sendBtn?.classList.remove("spinning");
        this.sending = false;
      }
    }
    // Only awaited when needed: with nothing uploading, send stays
    // synchronous up to onSend, which callers like the lightbox rely on.
    if (this.att.isUploading()) await this.waitForUploads();
    if (this.att.hasFailedUpload()) {
      this.showNotice("A photo did not upload. Tap Retry on it, or remove it.");
      return;
    }
    const text = (this.textarea?.value ?? "").trim();
    const empty = !text && this.att.isEmpty();

    // Editing a still-scheduled message: Send saves the new text back onto the
    // same schedule instead of sending it now. A refused save puts the draft
    // back and keeps the edit open, so nothing is lost.
    const edit = this.scheduledEdit;
    if (edit) {
      if (empty) return;
      this.sending = true;
      const blocks = this.undo.buildBlocks(text);
      const savedAttachments = this.att.attachments;
      const savedPastedBlocks = this.att.pastedBlocks;
      // Saving an edit answers no row: a reply being drafted stays for the next send.
      this.clearComposerKeepingReply();
      try {
        await edit.onSave(blocks);
        this.scheduledEdit = null;
        this.renderEditBar();
      } catch (err) {
        console.error("[Composer] scheduled edit save failed", err);
        // The item fired or was deleted: every retry would fail the same way, so the
        // text carries on as a plain draft (the save already toasted why).
        if (err instanceof ScheduledEditGoneError) {
          this.scheduledEdit = null;
          this.renderEditBar();
        }
        this.restoreDraft(text, savedAttachments, savedPastedBlocks);
      } finally {
        this.sending = false;
      }
      return;
    }

    const builtin = text ? parseBuiltin(text) : null;
    // The handlers act on the chat window around the composer (clear starts a
    // fresh chat in the pane, cost writes to its transcript). An embedded
    // composer has no such window, so the draft stays put and says where to go.
    if (builtin && this.opts.embedded) {
      this.showNotice(`/${builtin.name} works in the chat itself. Open it to use it.`);
      return;
    }
    if (builtin) {
      this.sending = true;
      const handler = HANDLERS[builtin.name];
      if (handler) {
        try {
          await handler(builtin, this.builtinCtx());
        } catch (e) {
          console.error("[builtin]", builtin.name, e);
        }
      }
      // A slash command answers no row: a reply being drafted stays for the next send.
      this.clearComposerKeepingReply();
      this.sending = false;
      return;
    }

    // A leading /skill scoped to other projects: enable it here (restarting
    // the chat) before sending, or `claude` refuses it. Never mid-turn, since
    // the restart would cut the running turn off.
    const offHere = text && !opts.skipScope ? this.scopeWarn.needsEnable(text) : null;
    if (offHere) {
      if (this.opts.isBusy?.()) {
        this.showNotice("Enabling a skill restarts the chat, so send it once this turn finishes.");
        return;
      }
      this.sending = true;
      const ok = await this.scopeWarn.enable(offHere);
      this.sending = false;
      if (!ok) return;
    }

    // Every branch below clears the box, and several can end without the text
    // reaching the daemon. Ctrl+Z walks this back even when nothing surfaced.
    if (text && this.sessionId) recordSent(this.sessionId, text);

    // A reply to a row a sub wrote goes to that sub alone, through its own send-or-hold path:
    // none of the checks below describe the sub, and this chat is not told.
    const reply = this.reply;
    if (reply?.sendTo && !empty) {
      await this.sendReply(reply, text);
      return;
    }
    // A reply to this chat's own row (or to a sub that is gone) leads with a quote of the row.
    const led = this.ledText(text);
    // Once the send settled the cleared reply is spent: a later unrelated restoreDraft must not revive it.
    const sent = (): void => {
      this.clearedReply = null;
      reply?.onSent?.();
    };

    // Account is out of usage: schedule the draft for the reset instead of
    // sending (or staging) it now. Skips the schedule-picker popover - the
    // fire time is dictated by the daemon's own reset+60s delay, not a
    // user-picked time. Builtins above still run immediately.
    const blocked = this.opts.isBlocked?.();
    if (blocked) {
      if (empty) return;
      this.sending = true;
      const blocks = this.undo.buildBlocks(led);
      const savedBlockedAttachments = this.att.attachments;
      const savedBlockedPastedBlocks = this.att.pastedBlocks;
      this.clearComposer();
      try {
        await this.opts.onSchedule?.(blocks, blocked.resetsAtIso, null);
        sent();
        this.showNotice(`Scheduled for ${blocked.resetsAtLabel}.`);
      } catch (err) {
        console.error("[Composer] blocked-schedule failed", err);
        this.restoreDraft(text, savedBlockedAttachments, savedBlockedPastedBlocks);
      } finally {
        this.sending = false;
      }
      return;
    }

    // Frozen: ask hold-vs-send-now instead of silently staging like busy does
    // - freezes can persist indefinitely, so ask every time, not just once.
    if (this.opts.isFrozen?.()) {
      if (empty) return;
      const anchor = this.sendBtn ?? this.textarea;
      if (!anchor) return;
      // Set before the await, not after: the choice popover is async, and
      // an Enter re-fired while it's still open must not re-enter this
      // branch and stack a second popover on top of the first.
      this.sending = true;
      const choice = await openFrozenChoice(anchor);
      if (choice === null) {
        this.sending = false;
        return; // dismissed - draft stays put
      }
      const blocks = this.undo.buildBlocks(led);
      const savedAttachments = this.att.attachments;
      const savedPastedBlocks = this.att.pastedBlocks;
      // Send now is a real send: stay quiet like the other send paths. A hold keeps
      // the refresh, since nothing is in flight to answer for it.
      this.clearComposer(choice === "hold");
      try {
        if (choice === "hold") {
          this.opts.onStage?.(blocks);
        } else {
          await this.opts.onSend(blocks);
        }
        sent();
      } catch (err) {
        console.error("[Composer] frozen-choice send failed", err);
        this.restoreDraft(text, savedAttachments, savedPastedBlocks);
      } finally {
        this.sending = false;
      }
      return;
    }

    // While the turn is in flight: stage as a held message instead of sending.
    // Builtins above still run immediately; only real messages are held.
    if (this.opts.isBusy?.()) {
      if (empty) return;
      // Staging into an unattached controller no-ops, so clear only once taken.
      if (this.opts.onStage?.(this.undo.buildBlocks(led)) === false) {
        this.showNotice("Couldn't queue that - your message is still here.");
        return;
      }
      this.clearComposer();
      sent();
      return;
    }

    // Not busy, but a held set exists: a normal send bundles the held messages
    // with this draft into ONE message (handled by the held controller).
    if (this.opts.hasHeld?.()) {
      const draftBlocks = empty ? [] : this.undo.buildBlocks(led);
      const savedHeldAttachments = this.att.attachments;
      const savedHeldPastedBlocks = this.att.pastedBlocks;
      this.clearComposer(false);
      void Promise.resolve(this.opts.flushHeldWithDraft?.(draftBlocks)).then((ok) => {
        if (ok !== false) {
          sent();
          return;
        }
        this.restoreDraft(text, savedHeldAttachments, savedHeldPastedBlocks);
        this.showNotice("Couldn't send that - your message is still here.");
      }).catch((err) => {
        // flushHeldWithDraft restages a failed send into the held queue
        // itself now, so this text is not lost - just log; restoring the
        // draft too would duplicate it against the restaged held item.
        console.error("[Composer] flushHeldWithDraft rejected unexpectedly", err);
        sent();
      });
      return;
    }

    if (empty) return;
    const blocks = this.undo.buildBlocks(led);
    const savedAttachments = this.att.attachments;
    const savedPastedBlocks = this.att.pastedBlocks;
    // The box is empty from here on, so a second Enter is a no-op by itself.
    // `sending` stays false across onSend on purpose: a first send that spawns a
    // chat can take seconds, and the next message must not be dropped silently
    // meanwhile.
    this.clearComposer(false);
    try {
      await this.opts.onSend(blocks);
      sent();
    } catch (err) {
      console.error("[Composer] onSend failed", err);
      this.restoreDraft(text, savedAttachments, savedPastedBlocks);
    }
  }

  /** Start editing a scheduled message: its text becomes the draft, and Send
   *  saves back onto the schedule (`onSave`) until Cancel edit or a successful
   *  save ends it. The scheduled item itself is never touched here. */
  beginScheduledEdit(text: string, edit: ScheduledEdit): void {
    this.scheduledEdit = edit;
    this.renderEditBar();
    this.setDraftText(text);
  }

  /** Abandon the edit: the draft goes away and the original stays scheduled. */
  private cancelScheduledEdit(): void {
    if (!this.scheduledEdit) return;
    this.scheduledEdit = null;
    this.clearComposer();
    this.renderEditBar();
  }

  private renderEditBar(): void {
    const bar = this.root.querySelector<HTMLElement>(".composer-edit-bar");
    if (!bar) return;
    const edit = this.scheduledEdit;
    bar.hidden = !edit;
    const label = bar.querySelector<HTMLElement>(".composer-edit-label");
    if (label) label.textContent = edit ? `Editing scheduled message (${edit.label}). Send keeps the schedule.` : "";
  }

  /** Focus the textarea. Public so the held-messages controller can return
   * focus here after closing the unsent-messages dropdown. */
  focus(): void {
    this.textarea?.focus();
  }

  /** Reset the input, attachments, pasted blocks and persisted draft. Public so
   * the held-messages controller can clear after bundling the draft.
   * `refreshStrip` false is for the two real-send paths only: they clear at send
   * time, while the chat still reads as finished until the daemon answers, so a
   * refresh would bring the quick-reply strip back for that gap. Every other
   * clear (schedule, discard, slash command) must refresh, or the strip stays
   * hidden over an empty box. */
  clearComposer(refreshStrip = true): void {
    this.lastClearAt = Date.now();
    // The reply goes with the text it was for; a failed send hands both back (restoreDraft).
    if (this.reply) {
      this.clearedReply = this.reply;
      this.reply = null;
      this.renderReply();
    }
    if (this.textarea) this.textarea.value = "";
    this.autoResize();
    this.updateHighlight();
    // Reset voice state; stop an in-flight recording so a send mid-dictation
    // doesn't leave the controller running against stale anchor positions.
    this.cv.reset();
    this.attChangeQuiet = !refreshStrip;
    // The textarea is already empty, so this clear's own change event is what
    // lets the strip show again.
    try { this.att.clear(); } finally { this.attChangeQuiet = false; }
    this.updateSendState();
    // Explicit clear: send/discard only, never blur or navigate-away.
    if (this.sessionId) {
      clearDraft(this.sessionId);
      void this.draftSync.clear(this.sessionId);
    }
  }

  /** Undo a `clearComposer()` after a failed send: puts the text, attachments
   * and pasted blocks back, in front of anything typed since. */
  private restoreDraft(text: string, attachments: Attachment[], pastedBlocks: PastedBlock[]): void {
    // This composer was torn down mid-send, so its textarea is detached: the visible
    // box is the live composer for the same session, which reads its text from the
    // field, not from storage, until a reconcile.
    if (this.destroyed) {
      const live = this.sessionId ? liveComposers.get(this.sessionId) : undefined;
      if (live && live !== this) {
        live.restoreDraft(text, attachments, pastedBlocks);
        return;
      }
    }
    // In front of anything typed since the clear (the box stays live while the
    // send is in flight), so a failure never overwrites what the user carried on writing.
    const lost = this.clearedReply;
    this.clearedReply = null;
    if (lost && !this.reply) this.setReply(lost);
    const typed = this.textarea?.value ?? "";
    if (this.textarea) {
      this.textarea.value = typed.trim() ? `${text}

${typed}` : text;
      this.textarea.focus();
    }
    this.att.restoreDraft([...attachments, ...this.att.attachments], [...pastedBlocks, ...this.att.pastedBlocks]);
    this.autoResize();
    this.updateHighlight();
    this.updateSendState();
    this.persistDraft();
  }

  /** Replace the draft's text. `clearAttachments` (default true) also wipes
   * staged attachments/pasted blocks - used by the scheduled-message-edit
   * caller, which only stores a flattened prompt string. The lightbox caption
   * round-trip passes false so dismissing a preview never drops attachments.
   * `focus` false is for a chat opening on a phone, where a focus from code
   * leaves Android's keyboard without voice, swipe or suggestions. */
  setDraftText(text: string, clearAttachments = true, focus = true): void {
    this.undo.resetChain();
    if (clearAttachments) this.att.clear();
    if (this.textarea) {
      this.textarea.value = text;
      if (focus) this.textarea.focus();
    }
    this.autoResize();
    this.updateHighlight();
    this.updateSendState();
    this.persistDraft();
    this.opts.onDraftActivity?.();
  }

  /** Insert `text` at the caret (the end, if the box never had a caret),
   * spaced off the word before it. Goes through insertAtCaret so undo, the
   * highlight and draft persistence all see it as typed input. */
  insertText(text: string): void {
    const ta = this.textarea;
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const pad = start > 0 && !/\s$/.test(ta.value.slice(0, start)) ? " " : "";
    insertAtCaret(ta, pad + text, start, end);
    ta.focus();
  }

  /** Plain text of the current draft, attachments aside (lightbox draft mirror). */
  getDraftText(): string {
    return this.textarea?.value ?? "";
  }

  /** Build blocks for the current draft without clearing it (for bundling). */
  getDraftBlocks(): ContentBlock[] {
    const text = (this.textarea?.value ?? "").trim();
    if (this.isDraftEmpty()) return [];
    return this.undo.buildBlocks(this.ledText(text));
  }

  // ---- Reply strip ---------------------------------------------------------------------

  /** Quotes a Feed row above the box so the next send answers it; null takes the strip down. */
  setReply(target: ReplyTarget | null): void {
    this.reply = target;
    this.clearedReply = null;
    this.renderReply();
    if (target) this.textarea?.focus();
  }

  /** Clears the box for a send that is not the reply (a schedule edit, a slash command): the strip stays. */
  private clearComposerKeepingReply(): void {
    const keep = this.reply;
    this.clearComposer();
    if (!keep) return;
    this.reply = keep;
    this.clearedReply = null;
    this.renderReply();
  }

  getReply(): ReplyTarget | null {
    return this.reply;
  }

  /** True while the draft answers a row a sub wrote: it goes to that sub, never to this chat's
   *  held queue, so a controller that bundles drafts into THIS chat's messages must skip it. */
  hasSubReply(): boolean {
    return !!this.reply?.sendTo;
  }

  /** The text with the reply's quote line in front, for a send that stays in this chat. */
  private ledText(text: string): string {
    const lead = this.reply?.lead;
    if (!lead) return text;
    return text ? `${lead}\n\n${text}` : lead;
  }

  private renderReply(): void {
    const strip = this.root.querySelector<HTMLElement>(".composer-reply");
    if (!strip) return;
    const r = this.reply;
    strip.hidden = !r;
    if (!r) return;
    strip.dataset.tone = r.tone;
    const set = (sel: string, text: string): void => {
      const el = strip.querySelector<HTMLElement>(sel);
      if (el) el.textContent = text;
    };
    set(".composer-reply-v", r.verdict);
    set(".composer-reply-note", r.note ?? "");
    set(".composer-reply-q", r.quote);
  }

  /** A reply that goes to another chat: the box clears, the text goes through `sendTo`, and a failure
   *  puts the text and the strip back. */
  private async sendReply(reply: ReplyTarget, text: string): Promise<void> {
    const blocks = this.undo.buildBlocks(text);
    const savedAttachments = this.att.attachments;
    const savedPastedBlocks = this.att.pastedBlocks;
    this.clearComposer(false);
    try {
      await reply.sendTo!(blocks);
      this.clearedReply = null;
      reply.onSent?.();
    } catch (err) {
      console.error("[Composer] reply send failed", err);
      this.restoreDraft(text, savedAttachments, savedPastedBlocks);
    }
  }

  isDraftEmpty(): boolean {
    const text = (this.textarea?.value ?? "").trim();
    return !text && this.att.isEmpty();
  }

  /** Programmatically send a plain-text message, bypassing busy/held checks.
   * On failure, surfaces the failed text in the composer for manual retry -
   * but only when the box is empty, so this can never clobber an unrelated
   * draft the user already had typed. */
  async sendText(text: string): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    const blocks: ContentBlock[] = [{ type: "text", text }];
    try {
      await this.opts.onSend(blocks);
    } catch (err) {
      console.error("[Composer] sendText failed", err);
      if (this.isDraftEmpty()) this.setDraftText(text);
    } finally {
      this.sending = false;
    }
  }

  /** What a question card needs to know before it takes the screen: whether a
   *  message is being written (text in a focused box), and when the box last saw a
   *  keystroke or was emptied. */
  typingSnapshot(): { writing: boolean; lastKeyAt: number; lastClearAt: number } {
    const hasText = (this.textarea?.value ?? "").trim().length > 0;
    const focused = !!this.textarea && document.activeElement === this.textarea;
    return { writing: hasText && focused, lastKeyAt: this.lastKeyAt, lastClearAt: this.lastClearAt };
  }

  /** True while the user is actively composing: focused with a non-empty draft,
   * or a keystroke within the last 2s. Gates auto-flush. */
  isComposing(): boolean {
    if (!this.textarea) return false;
    const hasText = (this.textarea.value ?? "").trim().length > 0;
    const focused = document.activeElement === this.textarea;
    if (focused && hasText) return true;
    return Date.now() - this.lastKeyAt < 2000;
  }

  private persistDraft(): void {
    if (!this.sessionId) return;
    // An open scheduled-message edit lives in memory only: a reload or crash
    // that skips destroy() would otherwise bring its text back as an ordinary
    // draft with no edit bar, and sending that duplicates the still-scheduled
    // original. Whatever draft was stored before the edit stays untouched.
    if (this.scheduledEdit) return;
    const text = this.textarea?.value ?? "";
    if (text) saveDraft(this.sessionId, text);
    else clearDraft(this.sessionId);
    this.draftSync.notifyTyped(this.sessionId, text); // even "" - discard/send clears explicitly instead
  }
}
