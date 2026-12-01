// Upload-in-progress overlay and pop-in motion for a staged attachment chip,
// shared by the composer's strip and the question card's strip. Both strips
// rebuild every chip from scratch on each render (innerHTML = ""), and one
// upload renders several times (placeholder, bytes read, upload done), so the
// pop is keyed on the attachment object and resumed with a negative
// animation-delay rather than restarting on each rebuild.

/** Set inline on the chip, so the CSS keyframes and this cutoff never drift. */
export const ATTACHMENT_POP_MS = 380;

const popStartedAt = new WeakMap<object, number>();
/** The chip element last drawn for an attachment, so a progress tick moves its bar
 *  without rebuilding the strip (which would decode the photo's data URL again). */
const chipEls = new WeakMap<object, HTMLElement>();

/** Call once when an attachment is first staged by the user. Restored or
 *  rehydrated attachments never get this, so switching chats does not replay
 *  the pop on chips that were already there. */
export function markAttachmentPop(a: object): void {
  popStartedAt.set(a, performance.now());
}

/** What a chip shows about its upload, beyond the plain spinner. */
export interface ChipUploadState {
  uploading?: boolean;
  /** Bytes the PC holds so far, of `total`; set by the chunked upload. */
  progress?: { sent: number; total: number };
  /** Why the upload stopped; the chip then offers Retry. */
  uploadError?: string;
  retryUpload?: () => void;
}

export function uploadPercent(p: { sent: number; total: number }): number {
  return p.total > 0 ? Math.min(100, Math.floor((p.sent / p.total) * 100)) : 0;
}

export function decorateAttachmentChip(div: HTMLElement, a: object & ChipUploadState): void {
  chipEls.set(a, div);
  const started = popStartedAt.get(a);
  if (started !== undefined) {
    const elapsed = performance.now() - started;
    if (elapsed < ATTACHMENT_POP_MS) {
      div.classList.add("attachment--pop");
      div.style.animationDuration = `${ATTACHMENT_POP_MS}ms`;
      div.style.animationDelay = `${-elapsed}ms`;
    } else {
      popStartedAt.delete(a);
    }
  }
  if (a.uploadError) {
    div.classList.add("upload-failed");
    div.title = a.uploadError;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "attachment-retry";
    retry.innerHTML = '<i class="ph ph-arrow-clockwise"></i><span>Retry</span>';
    retry.addEventListener("click", (e) => {
      e.stopPropagation();
      a.retryUpload?.();
    });
    div.appendChild(retry);
    return;
  }
  if (a.uploading) {
    div.classList.add("uploading");
    div.setAttribute("aria-busy", "true");
    div.title = "Uploading...";
    const progress = document.createElement("span");
    progress.className = "attachment-progress";
    progress.innerHTML = '<i class="ph ph-circle-notch"></i>';
    div.appendChild(progress);
    if (a.progress) {
      const bar = document.createElement("span");
      bar.className = "attachment-bar";
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-valuemin", "0");
      bar.setAttribute("aria-valuemax", "100");
      bar.innerHTML = "<span></span>";
      div.appendChild(bar);
      paintUploadProgress(a);
    }
  }
}

/** Moves the bar of `a`'s drawn chip to its current progress. A chip not drawn
 *  yet (or already replaced) is left for the next render. */
export function paintUploadProgress(a: object & ChipUploadState): void {
  const div = chipEls.get(a);
  const bar = div?.querySelector<HTMLElement>(".attachment-bar");
  const fill = bar?.firstElementChild as HTMLElement | null | undefined;
  if (!div || !bar || !fill || !a.progress) return;
  const pct = uploadPercent(a.progress);
  fill.style.width = `${pct}%`;
  bar.setAttribute("aria-valuenow", String(pct));
  div.title = `Uploading ${pct}%`;
}
