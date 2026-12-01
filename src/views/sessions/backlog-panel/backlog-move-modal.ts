// The Backlog's Move to dialog: the plan groups a todo can go to, in the app's shared modal
// host like the filter dialog (backlog-filter-modal.ts). It picks one group and closes; the
// panel does the write.

import { html, render } from "lit-html";
import { closeHostCard, modalCardSlot, presentHostCard, setBackdropCancel } from "../../../shared/modal";

export interface MoveModalHost {
  /** Dialog heading, e.g. the todo's title. */
  title: string;
  /** The rows, from `moveBodyHtml`. */
  body: string;
  /** A group row was pressed (`""` is the unplanned group). Not called for the todo's current group. */
  pick(group: string): void;
  /** The dialog went away (a pick, Cancel, backdrop, Escape, back). */
  closed(): void;
}

export interface MoveModal {
  close(): void;
  contains(node: Node): boolean;
}

export function openMoveModal(host: MoveModalHost): MoveModal {
  let card: HTMLElement | null = null;
  let open = true;
  // See backlog-filter-modal.ts: the host reuses a closed card's element for 150ms.
  const listeners = new AbortController();

  const close = (): void => {
    if (!open) return;
    open = false;
    listeners.abort();
    if (!card || card.isConnected) {
      setBackdropCancel(null);
      closeHostCard();
    }
    card = null;
    host.closed();
  };

  const draw = (): void => {
    render(
      html`<div class="modal-card bl-fmodal bl-mmodal" role="dialog" aria-modal="true" aria-label="Move to" data-bl-move>
        <header class="modal-header"><h3>Move to</h3><span class="bl-mtitle"></span></header>
        <div class="modal-body bl-fbody bl-mbody"></div>
        <footer class="modal-footer"><button type="button" class="btn btn-secondary" data-bl-act="m-cancel">Cancel</button></footer>
      </div>`,
      modalCardSlot(),
    );
    card = modalCardSlot().querySelector<HTMLElement>(".bl-mmodal");
    if (!card) return;
    card.querySelector<HTMLElement>(".bl-mtitle")!.textContent = host.title;
    card.setAttribute("aria-label", `Move to: ${host.title}`);
    card.querySelector<HTMLElement>(".bl-mbody")!.innerHTML = host.body;
    const { signal } = listeners;
    card.addEventListener(
      "click",
      (ev) => {
        const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-bl-act]");
        const act = el?.dataset.blAct;
        if (act === "m-cancel") close();
        else if (act === "move-to") {
          const current = el!.classList.contains("is-on");
          const group = el!.dataset.blGroup ?? "";
          close();
          if (!current) host.pick(group);
        }
      },
      { signal },
    );
    card.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
        const items = [...card!.querySelectorAll<HTMLButtonElement>(".bl-mbody button")];
        const at = items.indexOf(ev.target as HTMLButtonElement);
        if (at < 0 && ev.key === "ArrowUp") return;
        ev.preventDefault();
        items[(at + (ev.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      },
      { signal },
    );
    (card.querySelector<HTMLElement>(".bl-mopt.is-on") ?? card.querySelector<HTMLElement>(".bl-mopt"))?.focus();
  };

  setBackdropCancel(close);
  void presentHostCard(draw);
  return { close, contains: (n) => !!card?.contains(n) };
}
