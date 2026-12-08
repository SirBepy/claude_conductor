// The preview page a question is about, drawn in miniature above it. A question
// names its page with `preview_slug`; without one it shows the card's (the
// asker's newest). Tapping it opens the page (related-preview.ts).

import { escapeHtml } from "../../../shared/escape-html";
import { invoke } from "../../../shared/ipc";
import { buildPreviewDocumentHtml } from "../preview-panel-document";
import { scopeRoot } from "../shared-mockup-scope";
import { HOST_ID } from "./host";
import type { PreviewMeta, PreviewSnapshot } from "../../../types/ipc.generated";

export function linkedPageHtml(slug: string | undefined): string {
  if (!slug) return "";
  return `<button type="button" class="prompt-qpage" data-act="open-preview" data-slug="${escapeHtml(slug)}" title="Open the preview this question is about" aria-label="Open preview">
    <span class="prompt-qpage__placeholder" aria-hidden="true"><i class="ph ph-monitor-play"></i></span>
    <iframe class="prompt-qpage__frame" sandbox="allow-scripts" tabindex="-1" aria-hidden="true"></iframe>
    <span class="prompt-qpage__open" aria-hidden="true"><i class="ph ph-arrows-out"></i></span>
  </button>`;
}

/** The slug a question's page is looked up under. */
export function questionSlug(own: unknown, card: string | undefined): string | undefined {
  return typeof own === "string" && own.trim() ? own.trim() : card;
}

interface Staged {
  slug: string;
  src: string;
}

/** Looks a slug up among the pages the asker's chat family has pushed. */
async function pageFinder(sessionId: string | undefined): Promise<(slug: string) => PreviewMeta | undefined> {
  const scope = scopeRoot(sessionId ?? null);
  const list = await invoke<PreviewMeta[]>("list_previews", { sessionId: scope }, { background: true });
  return (wanted) => {
    const all = (Array.isArray(list) ? list : []).filter((p) => p.slug === wanted);
    // Two chats of one family can use the same slug: the asker's own page wins.
    return all.filter((p) => p.session_id === sessionId).pop() ?? all.pop();
  };
}

/** Hands `open` the page a card opens by itself: the first question's own if the
 *  chat did push it, else the card's. Only a question that names one needs a lookup. */
export function withOpenableSlug(sessionId: string | undefined, own: unknown, card: string | undefined, open: (slug: string | undefined) => void): void {
  const named = questionSlug(own, card);
  if (named === card || !card) return open(named);
  const host = document.getElementById(HOST_ID);
  void pageFinder(sessionId)
    .then((find) => (find(named!) ? named : card), () => card)
    // On a slow link the card can be answered, minimized or replaced by now.
    .then((slug) => { if (host?.isConnected && host.querySelector(".prompt-card")) open(slug); });
}

export function createLinkedPages(sessionId: string | undefined, cardSlug: string | undefined) {
  // One lookup per slug for the card's life: every pick rebuilds the card.
  const staged = new Map<string, Promise<Staged | null>>();

  async function stage(slug: string): Promise<Staged | null> {
    const scope = scopeRoot(sessionId ?? null);
    const find = await pageFinder(sessionId);
    // A slug the chat never pushed falls back to the card's, so a typo never blanks the picture.
    const meta = find(slug) ?? (cardSlug ? find(cardSlug) : undefined);
    if (!meta) return null;
    const snap = await invoke<PreviewSnapshot>("get_preview", { id: meta.id, sessionId: scope }, { background: true });
    const src = await invoke<string>("render_preview_doc", { html: buildPreviewDocumentHtml(snap.html) }, { background: true });
    return typeof src === "string" && src ? { slug: meta.slug, src } : null;
  }

  return {
    /** Points every picture on the card at its page; run after each rebuild. */
    mount(host: HTMLElement): void {
      for (const tile of host.querySelectorAll<HTMLElement>(".prompt-qpage")) {
        const slug = tile.dataset.slug ?? "";
        let pending = staged.get(slug);
        if (!pending) {
          pending = stage(slug).catch((err) => {
            console.warn("[question-card] linked preview failed", err);
            // A dropped link is not "no such page": the next rebuild asks again.
            staged.delete(slug);
            return null;
          });
          staged.set(slug, pending);
        }
        void pending.then((page) => {
          if (!tile.isConnected) return;
          // No page to show: no tile, and no empty band above the question.
          if (!page) {
            const band = tile.parentElement;
            tile.remove();
            if (band && !band.childElementCount) band.remove();
            return;
          }
          tile.dataset.openSlug = page.slug;
          const frame = tile.querySelector<HTMLIFrameElement>(".prompt-qpage__frame");
          if (!frame) return;
          if (frame.getAttribute("src") === page.src) {
            tile.classList.add("is-loaded");
            return;
          }
          frame.addEventListener("load", () => tile.classList.add("is-loaded"), { once: true });
          frame.src = page.src;
        });
      }
    },
  };
}
