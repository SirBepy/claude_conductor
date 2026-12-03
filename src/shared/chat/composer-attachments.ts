// Attachments controller for the Composer, split out of composer.ts (ai_todo
// 289), mirroring how ComposerPtt/ComposerVoice extract their own concerns.
// Owns the attachment + pasted-log-chip state, the .composer-attachments DOM,
// and clipboard-paste / file-input attach paths. Bound to elements via bind()
// on every Composer.render() (the DOM is fully rebuilt each time), with
// wireInteractive() re-attaching the file-input listener since the input
// element itself is recreated on each render.
//
// Note: attach-by-drop does NOT go through this module's DOM. Tauri v2
// intercepts native OS file drags before the browser's own dragover/drop
// events fire, so the working drop path is sessions.ts's `tauri://drag-drop`
// listener calling attachFromPath() directly. An earlier composer-local
// dragover/dragleave/drop listener (and the CSS drag-over state it drove) was
// dead code left over from before that fix landed; it was removed rather than
// moved here.

import { invoke } from "../ipc";
import { mimeToIcon } from "./attachment-hydrator";
import { openLightbox, type LightboxComposerBridge } from "./lightbox";
import { attachmentGallery } from "./lightbox-gallery-model";
import { rememberImagePath } from "../image-menu/image-paths";
// tauri-plugin-clipboard-api pulls in valibot@0.40.0, which has a ReDoS in
// EMOJI_REGEX (GHSA-vqpr-j7v3-hqw9, valibot >=0.31.0 <1.2.0). Verified unreachable:
// v.emoji()/EMOJI_REGEX is never called anywhere in the plugin's guest-js source
// (only hasFiles/readFiles are imported here). Revisit if: the plugin bumps valibot
// to >=1.2.0, this file starts importing the plugin's monitor/listener API, or we
// migrate off this plugin.
import { hasFiles, readFiles } from "tauri-plugin-clipboard-api";
import { loadAttachmentsMeta, saveAttachmentsMeta, clearAttachmentsMeta } from "./composer-persistence";
import { decorateAttachmentChip, markAttachmentPop, paintUploadProgress, type ChipUploadState } from "./attachment-chip";
import { newUploadId, uploadInChunks, UploadCancelled, UploadFailed, UploadMirrored, type ChunkReply } from "../chunked-upload";
import { imageMimeFromPath } from "../image-mime";
import { downscaleImage } from "../image-downscale";
import { isRemote } from "../transport";
import { perfPhase } from "../perf";
import { rememberAttachmentCopy } from "./attachment-local-copy";

export interface Attachment extends ChipUploadState {
  mime: string;
  data: string; // base64 (no data: prefix); empty while a fresh pick is still being read
  path: string | null;
  filename: string; // original filename for display; derived from uuid path if absent
  /** Staged and shown, but its bytes are not on the daemon yet. A phone photo
   *  can take seconds to upload, and a chip that only appeared afterwards read
   *  as a failed pick and got picked again, sending the image twice. */
  uploading?: boolean;
}

/** A large text paste held as a collapsed "log" chip instead of being dumped
 * into the textarea. In-memory only; inlined into the message text on send. */
export interface PastedBlock {
  name: string;
  text: string;
}

// A phone photo is 2.9-3.8 MB, and over a relay link measured at about 20 KB/s
// the upload alone outlasts the page's patience (16:25Z 2026-12-01: 2 minutes,
// shown as failed although it landed). Over this many bytes the phone re-encodes
// an image before it leaves (`downscaleImage`: longest edge 2000 px, JPEG).
// The desktop uploads over loopback, so it keeps the original bytes.
export const PHONE_PHOTO_TARGET_BYTES = 1_500_000;

// Only camera formats: the re-encode is an opaque JPEG, which would flatten a
// PNG's or WebP's transparency and cut a GIF down to one frame.
const PHONE_REENCODE_MIMES = new Set(["image/jpeg", "image/heic", "image/heif"]);

// Paste payloads at or above this many characters become a pasted_log chip
// rather than landing as a wall of text in the textarea.
export const PASTE_LOG_THRESHOLD = 2000;

export interface ComposerAttachmentsCallbacks {
  /** Active session id, or null. Attachment metadata is persisted/read keyed
   * on this. */
  getSessionId: () => string | null;
  /** The paired machine a not-yet-started chat is aimed at, or null for a chat
   * on this machine. A pending pane's `pending-*` placeholder id is in no
   * machine's chat list, so the id alone cannot route an upload to the host
   * whose `claude` will Read the file; this does. */
  getMachineId?: () => string | null;
  /** Fired whenever the attachment/pasted-block set (re)renders, so the
   * composer can react (it refreshes Send's ready fill). */
  onChange: () => void;
  /** Whose draft a preview's caption box edits. Omitted or undefined = the chat's own
   * composer (the lightbox's registered bridge), null = no caption box; every other box
   * passes itself so a caption typed on its image never lands in the chat's draft. */
  getLightboxBridge?: () => LightboxComposerBridge | null | undefined;
  /** Keep nothing in local storage: for a box whose draft lives only as long as the box. */
  ephemeral?: boolean;
}

export class ComposerAttachments {
  attachments: Attachment[] = [];
  pastedBlocks: PastedBlock[] = [];

  private cb: ComposerAttachmentsCallbacks;
  private attachmentsEl: HTMLElement | null = null;
  private fileInput: HTMLInputElement | null = null;
  // Extra strips showing the same set, such as the one under an open preview's caption.
  private mirrors = new Set<HTMLElement>();
  // Keyed by chip, so removing a chip mid-upload drops its wait too: the
  // daemon pipe has no call timeout, and a hung upload of a chip the user
  // already removed must not hold Send forever.
  private inflight = new Map<Attachment, Promise<void>>();
  private inflightWaiters: (() => void)[] = [];
  // What a phone upload needs to start again: the bytes and the id the PC files them under.
  private uploadJobs = new WeakMap<Attachment,{ blob: Blob; uploadId: string; sessionId: string; whole: boolean }>();

  constructor(cb: ComposerAttachmentsCallbacks) {
    this.cb = cb;
  }

  /** Re-query the DOM refs after a Composer.render() rebuild. */
  bind(root: HTMLElement): void {
    this.attachmentsEl = root.querySelector<HTMLElement>(".composer-attachments");
    this.fileInput = root.querySelector<HTMLInputElement>(".composer-file-input");
  }

  /** Re-attach listeners lost when the file input was recreated. Only called
   * while the composer is interactive (not read-only). */
  wireInteractive(): void {
    this.fileInput?.addEventListener("change", this.onFileInputChange);
  }

  /** The chat the files go to, which can change while the box stays. */
  ownerSessionId(): string | null {
    return this.cb.getSessionId();
  }

  isEmpty(): boolean {
    return this.attachments.length === 0 && this.pastedBlocks.length === 0;
  }

  isUploading(): boolean {
    return this.inflight.size > 0;
  }

  /** Resolves once every staged upload has settled, including any started
   *  while waiting, so a send never ships a chip that has no path yet. */
  async whenUploaded(): Promise<void> {
    while (this.inflight.size > 0) {
      const changed = new Promise<void>((res) => this.inflightWaiters.push(res));
      await Promise.race([Promise.allSettled([...this.inflight.values()]), changed]);
    }
  }

  private dropInflight(a: Attachment): void {
    if (!this.inflight.delete(a)) return;
    const waiters = this.inflightWaiters;
    this.inflightWaiters = [];
    waiters.forEach((wake) => wake());
  }

  // Reads off the event's own target, not `this.fileInput` - a render()
  // between opening the native picker and it resolving swaps in a fresh empty
  // input, and the field then silently sees zero files. Was the mobile
  // "picker opens, nothing attaches" bug (ai_todo 409).
  private onFileInputChange = (e: Event): void => {
    const target = e.target as HTMLInputElement;
    const files = target.files;
    if (!files?.length) return;
    void (async () => {
      await this.dropFiles(Array.from(files));
      target.value = "";
    })();
  };

  async handlePaste(e: ClipboardEvent): Promise<void> {
    if (!e.clipboardData) return;
    const resolved = await resolveClipboardAttachments(e);
    if (resolved) {
      await Promise.all(resolved.map((r) =>
        r.kind === "path" ? this.attachFromPath(r.path) : this.attachBlob(r.blob, r.filename),
      ));
      return;
    }
    // A big plain-text paste becomes a collapsed log chip instead of a wall of
    // text in the textarea. Claude still receives the full text inline on send.
    const text = e.clipboardData.getData("text/plain");
    if (text && text.length >= PASTE_LOG_THRESHOLD) {
      e.preventDefault();
      this.addPastedBlock(text);
    }
  }

  private addPastedBlock(text: string): void {
    const n = this.pastedBlocks.length;
    const name = n === 0 ? "pasted_log.txt" : `pasted_log_${n + 1}.txt`;
    this.pastedBlocks.push({ name, text });
    this.render();
  }

  /** `{ machineId }` only when the chat is aimed at another machine, so a
   * local composer's invoke args stay byte-identical to before. */
  private machineArg(): { machineId?: string } {
    const machineId = this.cb.getMachineId?.();
    return machineId ? { machineId } : {};
  }

  async attachBlob(blob: Blob, filename: string): Promise<void> {
    const mime = blob.type || "application/octet-stream";
    await this.stage({ mime, data: "", path: null, filename }, async (a) => {
      const phone = isRemote();
      let sentBytes = blob.size;
      const done = perfPhase("attach-upload", () => `from=${blob.size}B sent=${sentBytes}B`);
      try {
        let toSend = blob;
        if (phone && PHONE_REENCODE_MIMES.has(blob.type)) {
          toSend = await downscaleImage(blob, PHONE_PHOTO_TARGET_BYTES);
          sentBytes = toSend.size;
          if (toSend !== blob) {
            a.mime = toSend.type || mime;
            // A re-encode is JPEG whatever the pick was, so the name must not claim .heic or .png.
            if (a.mime === "image/jpeg" && !/\.jpe?g$/i.test(filename)) a.filename = filename.replace(/\.\w+$/, "") + ".jpg";
          }
        }
        a.data = await blobToBase64(toSend);
        this.render();
        const sessionId = this.cb.getSessionId();
        if (!sessionId) return;
        if (phone) {
          // Not one all-or-nothing request: chunks the PC acknowledges, so a drop
          // resumes where it stopped and the chip says how far it got.
          this.uploadJobs.set(a, { blob: toSend, uploadId: newUploadId(), sessionId, whole: !!this.cb.getMachineId?.() });
          await this.uploadOnPhone(a);
          return;
        }
        await this.pasteWhole(a, sessionId, false);
      } finally {
        done();
      }
    });
  }

  /** One request with the whole file as base64: the desktop (loopback), a chat on a
   *  paired machine, and the fallback for a chat the chunked route refuses. */
  private async pasteWhole(a: Attachment, sessionId: string, phone: boolean): Promise<boolean> {
    try {
      a.path = await invoke<string>("paste_attachment", {
        sessionId,
        base64Data: a.data,
        mime: a.mime,
        ...this.machineArg(),
      });
      // The sent message draws its thumbnail from this copy instead of
      // reading the same bytes back over the link (`hydrateAttachments`).
      if (phone && a.path) {
        try {
          rememberAttachmentCopy(a.path, a.mime, a.data);
        } catch {
          /* the sent message reads the file back instead */
        }
      }
      return true;
    } catch (err) {
      console.warn("[Composer] paste_attachment not available:", err);
      return false;
    }
  }

  /** Phone upload of `a`: chunked unless the chat needs the one-request path. Ends
   *  with a path, or with the chip in its failed state (Retry resumes). */
  private async uploadOnPhone(a: Attachment): Promise<void> {
    const job = this.uploadJobs.get(a);
    if (!job) return;
    a.uploadError = undefined;
    a.retryUpload = undefined;
    if (!job.whole) {
      try {
        const bytes = await blobBytes(job.blob);
        const path = await uploadInChunks({
          uploadId: job.uploadId,
          mime: a.mime,
          bytes,
          sendChunk: (req) => invoke<ChunkReply>("attachment_upload_chunk", { sessionId: job.sessionId, ...req }),
          onProgress: (sent, total) => {
            const first = !a.progress;
            a.progress = { sent, total };
            // The bar is drawn with the chip, so the first tick rebuilds the strip once;
            // every later one only moves the bar.
            if (first) this.render();
            else paintUploadProgress(a);
          },
          isCancelled: () => !this.attachments.includes(a),
        });
        a.path = path;
        a.progress = undefined;
        this.uploadJobs.delete(a);
        // The bytes are on the PC; a failure to keep the thumbnail copy must not turn this into a failed upload.
        try {
          rememberAttachmentCopy(path, a.mime, a.data);
        } catch {
          /* the sent message reads the file back instead */
        }
        return;
      } catch (err) {
        a.progress = undefined;
        if (err instanceof UploadCancelled) return;
        if (err instanceof UploadMirrored) {
          job.whole = true;
        } else {
          console.warn("[Composer] chunked upload failed:", err);
          const linkDown = err instanceof UploadFailed && err.linkDown;
          this.failUpload(a, linkDown ? "No link to your PC. Tap Retry to carry on." : `Upload failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
    }
    if (await this.pasteWhole(a, job.sessionId, true)) {
      this.uploadJobs.delete(a);
      return;
    }
    this.failUpload(a, "Upload failed. Tap Retry.");
  }

  /** Leaves the chip in place with a Retry that goes on from what the PC holds
   *  (same upload id) instead of losing the photo or waiting silently. */
  private failUpload(a: Attachment, message: string): void {
    a.uploadError = message;
    a.retryUpload = () => this.retryUpload(a);
  }

  private retryUpload(a: Attachment): void {
    if (!this.attachments.includes(a) || a.uploading || !this.uploadJobs.has(a)) return;
    a.uploading = true;
    a.uploadError = undefined;
    a.retryUpload = undefined;
    this.render();
    const done = this.uploadOnPhone(a).finally(() => {
      a.uploading = false;
      this.dropInflight(a);
      this.render();
      this.persist();
    });
    this.inflight.set(a, done);
  }

  /** True while a photo stopped uploading and waits for Retry; a send would ship it without a path. */
  hasFailedUpload(): boolean {
    return this.attachments.some((a) => !!a.uploadError);
  }

  async attachFromPath(srcPath: string): Promise<void> {
    const filename = srcPath.split(/[\\/]/).pop() ?? srcPath;
    // Guessed so the placeholder already has the image tile's shape; the
    // daemon's answer below replaces it.
    const mime = imageMimeFromPath(srcPath) ?? "application/octet-stream";
    await this.stage({ mime, data: "", path: null, filename }, async (a) => {
      const sessionId = this.cb.getSessionId();
      try {
        if (sessionId) {
          const result = await invoke<{ path: string; mime: string; base64: string }>(
            "paste_attachment_from_path",
            { sessionId, path: srcPath, ...this.machineArg() },
          );
          a.mime = result.mime;
          a.data = result.base64;
          a.path = result.path;
          return;
        }
      } catch (err) {
        console.warn("[Composer] paste_attachment_from_path failed:", err);
      }
      // No bytes: the guessed image mime would render a blank tile, while a
      // file chip still names what failed to attach.
      a.mime = "application/octet-stream";
    });
  }

  /** Shows `a` at once as an uploading chip, then runs `work` to fill in its
   *  bytes and path. Removing the chip mid-upload just detaches the object, so
   *  the late result lands nowhere. */
  private async stage(a: Attachment, work: (a: Attachment) => Promise<void>): Promise<void> {
    a.uploading = true;
    markAttachmentPop(a);
    this.attachments.push(a);
    this.render();
    const done = work(a)
      .then(() => {
        // Identical bytes are only known once the upload read them, so the
        // duplicate chip shows briefly and then drops itself.
        const idx = this.attachments.indexOf(a);
        if (idx < 0 || !a.data) return;
        // Images only: two different files that happen to hold the same bytes are
        // still two attachments, and silently dropping one loses a name the user chose.
        const dup =
          a.mime.startsWith("image/") &&
          this.attachments.some((o) => o !== a && o.data === a.data && o.mime === a.mime);
        if (dup) this.attachments.splice(idx, 1);
      })
      .catch((err) => {
        // Bytes never read, so there is nothing to show or send.
        const idx = this.attachments.indexOf(a);
        if (idx >= 0) this.attachments.splice(idx, 1);
        throw err;
      })
      .finally(() => {
        a.uploading = false;
        this.dropInflight(a);
        this.render();
        this.persist();
      });
    this.inflight.set(a, done);
    await done;
  }

  async dropFiles(files: Iterable<File>): Promise<void> {
    // Not sequential: every pick shows its chip now, not after the one before
    // it finishes uploading.
    await Promise.all(Array.from(files, (file) => this.attachBlob(file, file.name)));
  }

  /** Draws this set in `strip` too, until the returned function is called. */
  mirror(strip: HTMLElement): () => void {
    this.mirrors.add(strip);
    this.render();
    return () => {
      // Redrawn so upload progress goes back to painting the box's own chips.
      if (this.mirrors.delete(strip)) this.render();
    };
  }

  render(): void {
    const strips = [this.attachmentsEl, ...this.mirrors].filter((el): el is HTMLElement => !!el);
    if (!strips.length) return;
    strips.forEach((el) => this.draw(el));
    this.cb.onChange();
  }

  private draw(strip: HTMLElement): void {
    strip.innerHTML = "";
    this.attachments.forEach((a) => {
      const div = document.createElement("div");
      const isImage = a.mime.startsWith("image/");
      div.className = `attachment${isImage ? "" : " file-chip"}`;

      if (isImage) {
        // No <img> until the bytes are read: the tile shows the upload spinner alone.
        if (a.data) {
          if (a.path) rememberImagePath(a.data, a.path);
          const img = document.createElement("img");
          img.src = `data:${a.mime};base64,${a.data}`;
          img.alt = a.filename;
          img.addEventListener("click", () => openLightbox({ type: "image", mime: a.mime, base64: a.data, filename: a.filename }, this.cb.getLightboxBridge?.(), attachmentGallery(this.attachments, a)));
          div.appendChild(img);
        }
      } else {
        fillFileCard(div, mimeToIcon(a.mime), a.filename, fileMeta(a.filename, a.data));
        div.addEventListener("click", () => openPreviewIfSupported(a, this.cb.getLightboxBridge?.()));
      }
      decorateAttachmentChip(div, a);

      const rm = document.createElement("button");
      rm.className = "rm";
      rm.title = "Remove";
      rm.innerHTML = '<i class="ph ph-x"></i>';
      rm.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = this.attachments.indexOf(a);
        if (idx >= 0) this.attachments.splice(idx, 1);
        this.dropInflight(a);
        this.render();
        this.persist();
      });
      div.appendChild(rm);
      strip.appendChild(div);
    });

    this.pastedBlocks.forEach((b, i) => {
      const div = document.createElement("div");
      div.className = "attachment file-chip pasted-log";
      div.title = "Pasted text — click to view";
      const lines = b.text.split("\n").length;
      fillFileCard(div, "ph-file-text", b.name, `TXT · ${lines} ${lines === 1 ? "line" : "lines"}`);
      div.addEventListener("click", () =>
        openLightbox({ type: "text", content: b.text, filename: b.name }, this.cb.getLightboxBridge?.()),
      );

      const rm = document.createElement("button");
      rm.className = "rm";
      rm.title = "Remove";
      rm.innerHTML = '<i class="ph ph-x"></i>';
      rm.addEventListener("click", (e) => {
        e.stopPropagation();
        this.pastedBlocks.splice(i, 1);
        this.render();
      });
      div.appendChild(rm);
      strip.appendChild(div);
    });
  }

  /** Reset both the attachment and pasted-log sets and persist the (empty)
   * result. Called on send/clear and on setDraftText. */
  clear(): void {
    this.attachments = [];
    this.pastedBlocks = [];
    this.render();
    this.persist();
  }

  /** Undo a `clear()` after a failed send: puts the attachments/pasted blocks
   * back so the user doesn't lose what they had staged. */
  restoreDraft(attachments: Attachment[], pastedBlocks: PastedBlock[]): void {
    this.attachments = attachments;
    this.pastedBlocks = pastedBlocks;
    this.render();
    this.persist();
  }

  /** Takes up the attachments of an earlier message, known only by path, and reads their
   *  bytes so images draw. */
  async reopen(attachments: Attachment[], pastedBlocks: PastedBlock[]): Promise<void> {
    this.restoreDraft(attachments, pastedBlocks);
    await Promise.all(attachments.map(async (a) => {
      try {
        const r = await invoke<{ mime: string; base64: string }>("read_attachment", { path: a.path, ...this.machineArg() });
        a.mime = r.mime || a.mime;
        a.data = r.base64;
      } catch {
        /* the chip keeps its name, and the path still goes with the message */
      }
    }));
    this.render();
  }

  persist(): void {
    const sessionId = this.cb.getSessionId();
    if (!sessionId || this.cb.ephemeral) return;
    const metas = this.attachments
      .filter((a): a is Attachment & { path: string } => typeof a.path === "string" && a.path.length > 0)
      .map(a => ({ path: a.path, mime: a.mime, filename: a.filename }));
    if (metas.length) saveAttachmentsMeta(sessionId, metas);
    else clearAttachmentsMeta(sessionId);
  }

  /** Re-read any persisted attachment metadata for `sessionId` from disk (the
   * base64 bytes aren't stored in localStorage, only path/mime/filename).
   * Async, so it's raced against further session switches: bails if the
   * active session moved on before it resolves. */
  async hydrate(sessionId: string): Promise<void> {
    const metas = loadAttachmentsMeta(sessionId);
    if (metas.length === 0) return;
    const existingPaths = new Set(this.attachments.map(a => a.path).filter(Boolean));
    const restored: Attachment[] = [];
    for (const m of metas) {
      if (existingPaths.has(m.path)) continue;
      try {
        const r = await invoke<{ mime: string; base64: string }>("read_attachment", {
          path: m.path,
          ...this.machineArg(),
        });
        restored.push({ mime: m.mime || r.mime, data: r.base64, path: m.path, filename: m.filename });
      } catch {
        // Backing file gone (GC'd or deleted). Drop silently.
      }
    }
    if (this.cb.getSessionId() !== sessionId) return;
    if (restored.length === 0) {
      // All metas turned out to be dead; clean the LS entry.
      const stillHave = this.attachments.some(a => a.path && metas.find(m => m.path === a.path));
      if (!stillHave) clearAttachmentsMeta(sessionId);
      return;
    }
    this.attachments = [...this.attachments, ...restored];
    this.render();
    this.persist();
  }

  /** Migrate persisted attachment metadata when a pending placeholder session
   * id swaps to its real id (setSessionId's rename path). */
  migrateSession(prevId: string, newId: string): void {
    const prevAttMeta = loadAttachmentsMeta(prevId);
    if (prevAttMeta.length && loadAttachmentsMeta(newId).length === 0) {
      saveAttachmentsMeta(newId, prevAttMeta);
    }
    clearAttachmentsMeta(prevId);
  }
}

/** The card a non-image attachment is drawn as: icon, name, and its type and size. */
export function fillFileCard(chip: HTMLElement, icon: string, name: string, meta: string): void {
  chip.innerHTML = `<i class="ph ${icon}"></i><span class="att-text"><b class="att-name"></b><small class="att-meta"></small></span>`;
  chip.querySelector(".att-name")!.textContent = name;
  chip.querySelector(".att-meta")!.textContent = meta;
}

/** "PDF · 184 KB". The size comes from the base64 copy, or `bytes` where only that is known;
 *  neither yet (still uploading) leaves the type alone. */
export function fileMeta(filename: string, data: string, bytes?: number): string {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(filename)?.[1]?.toUpperCase() ?? "FILE";
  const size = bytes || (data ? Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0) : 0);
  if (!size) return ext;
  const shown = size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${ext} · ${shown}`;
}

function openPreviewIfSupported(a: Attachment, bridge?: LightboxComposerBridge | null): void {
  if (!a.data) return;
  if (a.mime === "application/pdf") {
    openLightbox({ type: "pdf", base64: a.data, filename: a.filename }, bridge);
  } else if (a.mime.startsWith("text/") || a.mime === "application/json") {
    try {
      const text = atob(a.data);
      openLightbox({ type: "text", content: text, filename: a.filename }, bridge);
    } catch {
      /* non-UTF8 content, no preview */
    }
  }
}

/** True when a clipboard event's DataTransfer carries at least one file item.
 *  Shared by the composer's stray-paste relay (which only needs the boolean
 *  to decide routing) and `resolveClipboardAttachments` below (which needs
 *  the same filter to build the actual blob list) - one predicate, two
 *  different consumption shapes (ai_todo 877). */
export function clipboardHasFile(dt: DataTransfer | null): boolean {
  return Array.from(dt?.items ?? []).some((it) => it.kind === "file");
}

/** A clipboard file item, resolved to either a native OS path (Explorer
 *  copy, read via the clipboard plugin) or a raw blob (e.g. a Win+Shift+S
 *  snip, which has no CF_HDROP path). */
export type ResolvedClipboardAttachment =
  | { kind: "path"; path: string }
  | { kind: "blob"; blob: File; filename: string };

/** Resolve a paste ClipboardEvent's file items into native paths or blobs -
 *  the branching shared by `ComposerAttachments.handlePaste` and the AUQ
 *  card's own paste handler (ai_todo 440: same logic, two separate callers,
 *  since AuqAttachment's persistence deliberately stays separate from
 *  Attachment's - see AuqAttachment's doc comment). Pure: does not call the
 *  `paste_attachment*` IPC itself, does not persist anything - each caller
 *  turns the result into its own stored shape. Returns `null` for a
 *  paste with no file items at all (a plain-text paste), so a caller that
 *  wants a pasted-log-chip fallback (the composer) or wants to no-op (the
 *  AUQ card, which has none) can each handle that on their own. */
export async function resolveClipboardAttachments(
  e: ClipboardEvent,
): Promise<ResolvedClipboardAttachment[] | null> {
  if (!e.clipboardData) return null;
  if (!clipboardHasFile(e.clipboardData)) return null;
  // Snapshot the browser blobs SYNCHRONOUSLY, before any await: WebView2
  // neuters e.clipboardData the moment this handler yields, so getAsFile()
  // returns null afterwards. This is the fallback for pastes with no native
  // file list (e.g. a Win+Shift+S snip, which lands as a raw bitmap on the
  // clipboard with no CF_HDROP paths). Capturing here keeps that path alive.
  // No separate file-kind filter needed: a non-file item's getAsFile()
  // already returns null per spec, so the blob !== null filter below covers it.
  const blobs = Array.from(e.clipboardData.items)
    .map((item) => ({ blob: item.getAsFile(), type: item.type }))
    .filter((b): b is { blob: File; type: string } => b.blob !== null);
  if (blobs.length === 0) return null;
  e.preventDefault();
  // The browser's DataTransfer only ever exposes one file when multiple files
  // are copied from Explorer (a WebView2 limitation), so read the native
  // clipboard file list directly when available. Falls back to the blob(s)
  // snapshotted above when the plugin call fails or finds no file list
  // (non-Windows, view-harness, or a bitmap snip with no paths).
  try {
    if (await hasFiles()) {
      const paths = await readFiles();
      if (paths.length > 0) {
        const resolved: ResolvedClipboardAttachment[] = paths.map((path) => ({ kind: "path", path }));
        return resolved;
      }
    }
  } catch (err) {
    console.warn("[resolveClipboardAttachments] clipboard readFiles failed, falling back to blob paste:", err);
  }
  const resolved: ResolvedClipboardAttachment[] = blobs.map(({ blob, type }) => ({
    kind: "blob",
    blob,
    filename: blob.name || `paste.${type.split("/")[1] ?? "bin"}`,
  }));
  return resolved;
}

/** A blob's bytes without base64: `Blob.arrayBuffer` where it exists, FileReader elsewhere. */
function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer().then((b) => new Uint8Array(b));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** Exported so other paste-image surfaces (e.g. the AUQ card) can reuse the
 *  same base64 conversion without duplicating it. */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
