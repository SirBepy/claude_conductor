// Alt-click (desktop) or long-press (phone) on an element of the shared mockup
// opens a small box next to the click that messages the chat owning that element.
// The composed page reports the nearest `data-part` region, or "shell", with the
// click position (see ELEMENT_SCRIPT in daemon/preview/shared.rs); the daemon
// picks the recipient from it, so there is no recipient picker here and only the
// message is sent. A failed send keeps the draft and shows the error inline.

import "./shared-mockup.css";
import { escapeHtml } from "../../shared/escape-html";
import { composerFieldHtml, wireComposerField, type ComposerFieldWiring } from "../../shared/chat/composer-field";
import type { PreviewSnapshot } from "../../types/ipc.generated";
import { boxOrigin, clampPos, elementLabel, elementTarget } from "./shared-mockup-model";

export interface ElementMessageHost {
  frame(): HTMLIFrameElement | null;
  /** The preview in view; the box only opens while it is a shared mockup. */
  snapshot(): PreviewSnapshot | null;
  /** Sends `text` about `element` of preview `id`; resolves to the recipient's name. */
  send(id: string, element: string, text: string): Promise<{ target_name: string }>;
}

export class ElementMessenger {
  private box: HTMLElement | null = null;
  private field: ComposerFieldWiring | null = null;
  /** Grows the box's height (wrapped text, an attachment) back inside the panel. */
  private sizes: ResizeObserver | null = null;
  private element = "";
  private previewId = "";
  private pos = { x: 0, y: 0 };
  private busy = false;
  /** The message went out: the box reads as done and cannot send again. */
  private done = false;
  private readonly onMessage = (e: MessageEvent): void => {
    const frame = this.host.frame();
    if (!frame || e.source !== frame.contentWindow) return;
    const d = e.data as { cc?: string; region?: unknown; x?: unknown; y?: unknown } | null;
    if (d?.cc !== "element") return;
    const snap = this.host.snapshot();
    if (!snap?.shared) return;
    const x = Number(d.x);
    const y = Number(d.y);
    this.open(snap.id, elementTarget(d.region), Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0, frame);
  };
  private readonly onResize = (): void => this.place();

  constructor(private readonly root: HTMLElement, private readonly host: ElementMessageHost) {
    window.addEventListener("message", this.onMessage);
    window.addEventListener("resize", this.onResize);
    if (getComputedStyle(root).position === "static") root.style.position = "relative";
  }

  destroy(): void {
    window.removeEventListener("message", this.onMessage);
    window.removeEventListener("resize", this.onResize);
    this.close();
  }

  /** Drops the box when the preview in view changes: its text was about another page. */
  reset(snapId: string | null): void {
    if (this.box && this.previewId !== snapId) this.close();
  }

  private open(id: string, element: string, x: number, y: number, frame: HTMLIFrameElement): void {
    // Rebuilding the box mid-send would drop the text and status the send still reports into,
    // and its new Send would do nothing until the old one resolved.
    if (this.busy || this.field?.attachments?.isUploading()) return;
    const fr = frame.getBoundingClientRect();
    const pr = this.root.getBoundingClientRect();
    this.pos = boxOrigin({ x, y }, fr, pr);
    this.previewId = id;
    this.element = element;
    this.done = false;
    if (!this.box) {
      const box = document.createElement("div");
      box.className = "pvm-box";
      box.addEventListener("click", (ev) => this.onClick(ev));
      box.addEventListener("keydown", (ev) => this.onKey(ev));
      this.root.appendChild(box);
      this.box = box;
      if (typeof ResizeObserver !== "undefined") {
        this.sizes = new ResizeObserver(() => this.place());
        this.sizes.observe(box);
      }
    }
    this.field?.destroy();
    this.box.innerHTML =
      `<div class="pvm-head"><span class="pvm-to">${escapeHtml(elementLabel(element))}</span><button type="button" class="pvs-x" data-close title="Close"><i class="ph ph-x"></i></button></div>` +
      composerFieldHtml({ inputClass: "pvm-text", placeholder: "Tell them what to change" }) +
      `<span class="pvm-status" role="status"></span>`;
    this.field = wireComposerField(this.box.querySelector<HTMLElement>(".composer-field")!, {
      attachments: { getSessionId: () => this.host.snapshot()?.session_id ?? null },
      keepUntilSent: true,
      canSend: () => !this.done,
      onSend: (message) => this.submit(message),
    });
    this.place();
    this.field?.textarea.focus();
  }

  private onKey(e: KeyboardEvent): void {
    // An Escape the "/" popup used to close itself leaves the box open.
    if (e.key === "Escape" && !e.defaultPrevented) this.close();
  }

  private onClick(e: MouseEvent): void {
    if ((e.target as HTMLElement).closest("[data-close]")) this.close();
  }

  private async submit(message: string): Promise<boolean> {
    const box = this.box;
    if (!box || this.busy) return false;
    const status = box.querySelector<HTMLElement>(".pvm-status")!;
    this.busy = true;
    this.say(status, "Sending...", false);
    try {
      const res = await this.host.send(this.previewId, this.element, message);
      this.done = true;
      const ta = this.field!.textarea;
      // Read-only, not disabled: a disabled control cannot hold focus, and then Escape never reaches the box.
      ta.readOnly = true;
      box.querySelectorAll<HTMLButtonElement>(".composer-plus").forEach((b) => { b.disabled = true; });
      ta.focus();
      this.say(status, `Sent to ${res.target_name}.`, false);
      status.dataset.ok = "true";
      return true;
    } catch (err) {
      this.say(status, err instanceof Error ? err.message : String(err), true);
      return false;
    } finally {
      this.busy = false;
    }
  }

  private say(status: HTMLElement, text: string, error: boolean): void {
    status.textContent = text;
    status.dataset.error = String(error);
    delete status.dataset.ok;
    this.place();
  }

  /** Keeps the box inside the panel at its real size, as the controls popover does. */
  private place(): void {
    const box = this.box;
    if (!box) return;
    this.pos = clampPos(this.pos, { w: box.offsetWidth, h: box.offsetHeight }, { w: this.root.clientWidth, h: this.root.clientHeight });
    box.style.left = `${this.pos.x}px`;
    box.style.top = `${this.pos.y}px`;
  }

  private close(): void {
    this.field?.destroy();
    this.field = null;
    this.sizes?.disconnect();
    this.sizes = null;
    this.box?.remove();
    this.box = null;
  }
}
