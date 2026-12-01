// The Backlog's filter dialog: the app's shared modal host (shared/modal.ts), so it
// looks and closes like every other dialog (backdrop click, Escape, hardware back).
// The panel owns the filter state; this file draws it and reports what was pressed.

import { html, render } from "lit-html";
import { closeHostCard, modalCardSlot, presentHostCard, setBackdropCancel } from "../../../shared/modal";

export interface FilterModalHost {
  /** The dialog body and whether any filter is on, read fresh on every refresh. */
  body(): { html: string; active: boolean };
  /** A pressed `data-bl-act` row (f-repo, f-status, f-reset, ...). */
  act(act: string, value: string): void;
  /** The dialog went away by itself (backdrop, Escape, Done); the panel clears its flag. */
  closed(): void;
}

export interface FilterModal {
  refresh(): void;
  close(): void;
  contains(node: Node): boolean;
}

export function openFilterModal(host: FilterModalHost): FilterModal {
  let card: HTMLElement | null = null;
  let sig = "";
  let open = true;
  // The host keeps a closed card in the DOM for its 150ms collapse, and lit reuses that very element when
  // the dialog reopens inside the window, so each open's listeners are removed on close or they would stack.
  const listeners = new AbortController();

  const refresh = (): void => {
    if (!card) return;
    const { html: body, active } = host.body();
    const key = `${active}|${body}`;
    if (key === sig) return;
    sig = key;
    // The rows are rebuilt on every change, so the one that has keyboard focus is found again by its identity.
    const focused = document.activeElement instanceof HTMLElement && card.contains(document.activeElement) ? document.activeElement : null;
    const act = focused?.dataset.blAct;
    const value = focused?.dataset.blV;
    card.querySelector<HTMLElement>(".bl-fbody")!.innerHTML = body;
    card.querySelector<HTMLElement>(".bl-freset")!.hidden = !active;
    if (act) {
      [...card.querySelectorAll<HTMLElement>("[data-bl-act]")].find((el) => el.dataset.blAct === act && el.dataset.blV === value)?.focus();
      // Reset hides itself once nothing is filtered; focus on a hidden button goes nowhere, so Done takes it.
      if (!card.contains(document.activeElement)) card.querySelector<HTMLElement>('[data-bl-act="f-done"]')?.focus();
    }
  };

  const close = (): void => {
    if (!open) return;
    open = false;
    listeners.abort();
    // Another dialog may have replaced this card in the host; tearing down the host then would close that one.
    // A card not drawn yet (the host is still collapsing the previous one) is ours to cancel.
    if (!card || card.isConnected) {
      setBackdropCancel(null);
      closeHostCard();
    }
    card = null;
    host.closed();
  };

  const draw = (): void => {
    // Lit renders the frame so closeHostCard's own lit clear removes it; the body below is plain HTML.
    render(
      html`<div class="modal-card bl-fmodal" role="dialog" aria-modal="true" aria-label="Filter todos" data-bl-filter>
        <header class="modal-header"><h3>Filter todos</h3></header>
        <div class="modal-body bl-fbody"></div>
        <footer class="modal-footer">
          <button type="button" class="btn btn-secondary bl-freset" data-bl-act="f-reset" hidden>Reset</button>
          <button type="button" class="btn btn-primary" data-bl-act="f-done">Done</button>
        </footer>
      </div>`,
      modalCardSlot(),
    );
    card = modalCardSlot().querySelector<HTMLElement>(".bl-fmodal");
    if (!card) return;
    const { signal } = listeners;
    card.addEventListener(
      "click",
      (ev) => {
        const t = ev.target as HTMLElement;
        // A press anywhere on a row, not just on its switch, flips that row's switch.
        const row = t.closest<HTMLElement>(".bl-fopt");
        if (row && !t.closest("label.switch")) {
          row.querySelector<HTMLInputElement>("input")?.click();
          return;
        }
        const el = t.closest<HTMLButtonElement>("button[data-bl-act]");
        const act = el?.dataset.blAct;
        if (!el || !act || el.disabled) return;
        if (act === "f-done") close();
        else host.act(act, el.dataset.blV ?? "");
      },
      { signal },
    );
    card.addEventListener(
      "change",
      (ev) => {
        const input = ev.target as HTMLInputElement;
        const act = input.dataset.blAct;
        if (act) host.act(act, input.dataset.blV ?? "");
      },
      { signal },
    );
    card.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
        const items = [...card!.querySelectorAll<HTMLElement>(".bl-fbody input")];
        const at = items.indexOf(ev.target as HTMLElement);
        if (at < 0 && ev.key === "ArrowUp") return;
        ev.preventDefault();
        items[(at + (ev.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      },
      { signal },
    );
    refresh();
    card.querySelector<HTMLElement>(".bl-fbody input")?.focus();
  };

  setBackdropCancel(close);
  void presentHostCard(draw);
  return { refresh, close, contains: (n) => !!card?.contains(n) };
}
