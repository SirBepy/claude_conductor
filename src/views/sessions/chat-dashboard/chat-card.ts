// The chat card joined under the merged Plan card's lines: one chat of the open line, in one of five
// views (Steps, Chat, Previews, Images, Questions). Owns the card's DOM, patched part by part so a
// redraw never drops a scroll offset, the message box or the transcript, and reads what its views show.

import { invoke } from "../../../shared/ipc";
import type { CallOptions } from "../../../shared/transport";
import { openLightbox } from "../../../shared/chat/lightbox";
import { MCP_WRITE_PLAN_TOOL } from "../../../shared/chat/tool-meta";
import type { AnchoredPopoverHandle } from "../../../shared/chat/anchored-popover";
import type { Composer } from "../../../shared/chat/composer";
import type { ChatEvent, Instance, PreviewMeta } from "../../../types/ipc.generated";
import type { FeatureChat } from "../../../shared/chat/dashboard/features-model";
import { questionSlides, type ChatQuestion, type QuestionCardSlide } from "../../../shared/chat/dashboard/chat-questions-model";
import { onCorrection, withCorrections } from "../../../shared/chat/dashboard/sent-corrections";
import { bodyHtml, footHtml, hasNoSteps, headerHtml, questionActHtml, takesComposer, type CardView, type ChatCardData, type PlanStepText, type SubImage } from "./chat-card-html";
import { frontIndex, middleSlide, stepTrack, wireDrag } from "./chat-card-track";
import { CardTranscript } from "./chat-card-transcript";
import { openRowsPopup, viewRowsHtml } from "./features-popup";
import { mountSubComposer } from "./sub-composer";

/** A working chat's pictures and questions are read again after this long; a chat that stopped keeps
 *  what it has until its state or step changes. */
const FRESH_MS = 20_000;
/** Image data URLs kept so a redraw does not read the bytes again. */
const URLS_KEPT = 16;
/** How long after a failed read before a draw tries it again. */
const RETRY_MS = 5_000;

/** How often, and how many times, an asking chat's questions are read again while none reads as open. */
const ASK_RETRY_MS = 1_500;
const ASK_RETRIES = 3;

/** What a read of a chat was taken at: a different one later means the read may be out of date. */
const sigOf = (chat: FeatureChat): string => `${chat.state}|${chat.item.progress}`;

/** The view Joe chose, kept from chat to chat and window to window until a reload. */
let keptView: CardView = "steps";
/** Chats Joe picked Steps on, until a reload: `keptView` alone cannot tell his pick from the default,
 *  and a chat with no steps must not go back to its messages when he returns to it. */
const stepsPicked = new Set<string>();

export interface ChatCardDeps {
  /** The main chat's folder, for a sub the instance list carries no folder for. */
  cwd(): string | null;
  instance(id: string): Instance | undefined;
  /** The family's previews, newest first (preview-tiles.ts). */
  previews(): readonly PreviewMeta[];
  /** Called after the body was rewritten, so the preview frames in it get their page (preview-tiles.ts `mount`). */
  drawn?(): void;
  openChat(chat: FeatureChat): void;
  /** A waiting question card, brought back up to be answered. */
  answer(chatId: string, cardId: string): void;
  /** An answered one, brought back up to be corrected. */
  correct(chat: FeatureChat, slide: QuestionCardSlide): void;
}

interface Read<T> {
  at: number;
  /** The chat's state and step when it was read. */
  sig: string;
  value: T;
}

async function lastPlan(chatId: string, cwd: string | null): Promise<PlanStepText[] | null> {
  const { events } = await invoke<{ events: ChatEvent[] }>("load_dashboard_digest", { sessionId: chatId, ...(cwd ? { cwd } : {}) });
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "tool_use" || e.tool_name !== MCP_WRITE_PLAN_TOOL) continue;
    let steps = (e.input as { steps?: unknown } | null)?.steps;
    if (typeof steps === "string") steps = JSON.parse(steps);
    if (!Array.isArray(steps)) continue;
    return (steps as Partial<PlanStepText>[]).flatMap((s) => (typeof s?.text === "string" ? [{ text: s.text, status: typeof s.status === "string" ? s.status : "pending" }] : []));
  }
  return null;
}

export class ChatCard {
  private root: HTMLElement | null = null;
  private chat: FeatureChat | null = null;
  /** `chat|view` of what the body shows: a change fades the new content in and starts it at the top. */
  private key = "";
  private html = { head: "", body: "", foot: "" };
  private activeStep = "";
  private comp: { id: string; root: HTMLElement; composer: Composer } | null = null;
  private transcript: CardTranscript | null = null;
  /** The view the shown chat opened on or Joe picked on it, held while it stays shown: steps that
   *  arrive while he reads its messages do not switch the view under him. */
  private held: { id: string; view: CardView } | null = null;
  private view: CardView = "steps";
  private readonly questions = new Map<string, Read<ChatQuestion[]>>();
  private readonly images = new Map<string, Read<SubImage[]>>();
  private readonly plans = new Map<string, PlanStepText[] | null>();
  private readonly reading = new Set<string>();
  /** Re-reads made for an asking chat that listed no open question, by chat and read signature. */
  private readonly askRetries = new Map<string, number>();
  /** When each read that has nothing to show last failed. */
  private readonly failedAt = new Map<string, number>();
  private readonly urls = new Map<string, string>();
  /** Ids whose bytes could not be read: tried once, never in a loop. */
  private readonly unreadable = new Set<string>();
  private popup: { handle: AnchoredPopoverHandle; sig: string } | null = null;
  private disposed = false;
  private readonly unlisten = onCorrection((chatId) => this.redraw(chatId));

  constructor(private readonly deps: ChatCardDeps) {}

  /** Draws `chat` into the card's `.pf-card-in`. */
  show(root: HTMLElement, chat: FeatureChat): void {
    if (this.root !== root) {
      this.clear();
      this.root = root;
    }
    this.chat = chat;
    this.read(chat);
    this.draw();
    this.comp?.composer.refreshOfflineState();
  }

  /** The card is shut or gone: the message box and the drawn content go with it. */
  clear(): void {
    this.popup?.handle.close();
    this.dropComposer();
    this.dropTranscript();
    if (this.root) for (const el of this.root.querySelectorAll(".pf-hd, .pf-in, .pf-foot")) el.textContent = "";
    this.root = null;
    this.chat = null;
    this.key = "";
    this.html = { head: "", body: "", foot: "" };
    this.activeStep = "";
  }

  /** Joe shut the card: the next opening picks its view afresh. A card only hidden (`clear`) keeps it. */
  letGo(): void {
    this.held = null;
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten();
    this.clear();
  }

  /** The chat whose message box holds text or the cursor, so the card stays on it. */
  writingTo(): string | null {
    const c = this.comp;
    return c && (!c.composer.isDraftEmpty() || c.root.contains(document.activeElement)) ? c.id : null;
  }

  private data(chat: FeatureChat): ChatCardData {
    const questions = this.questions.get(chat.id)?.value;
    return {
      previews: this.deps.previews().filter((m) => m.session_id === chat.id),
      images: this.images.get(chat.id)?.value ?? null,
      questions: questions ? withCorrections(chat.id, questions) : null,
      closedSteps: this.plans.has(chat.id) ? this.plans.get(chat.id)! : undefined,
      failed: { images: this.failedAt.has(`images:${chat.id}`), questions: this.failedAt.has(`questions:${chat.id}`), plan: this.failedAt.has(`plan:${chat.id}`) },
    };
  }

  // ---- Reading ------------------------------------------------------------------------------

  private read(chat: FeatureChat): void {
    const sig = sigOf(chat);
    const stale = (have: Read<unknown> | undefined): boolean => !have || have.sig !== sig || (chat.state === "working" && Date.now() - have.at > FRESH_MS);
    const run = <T>(tag: string, load: () => Promise<T>, keep: (value: T) => void, hasOld: boolean): void => {
      const busy = `${tag}:${chat.id}`;
      if (this.reading.has(busy) || Date.now() - (this.failedAt.get(busy) ?? 0) < RETRY_MS) return;
      this.reading.add(busy);
      void load()
        .then((value) => {
          this.failedAt.delete(busy);
          keep(value);
        })
        .catch((e) => {
          console.warn(`[chat-card] reading ${tag} failed:`, e);
          // What is already shown stays; with nothing to show, the card says so.
          if (!hasOld) this.failedAt.set(busy, Date.now());
        })
        .finally(() => {
          this.reading.delete(busy);
          this.redraw(chat.id);
          // A draw that came while this read was out skipped its own read (`reading` above), so
          // nothing would ask again until the chat's state next changed: a question that opened
          // meanwhile stayed "Not answered" for as long as the chat waited on it.
          const now = this.chat;
          if (!this.disposed && now?.id === chat.id && sigOf(now) !== sig) this.read(now);
        });
    };
    const into = <T>(map: Map<string, Read<T[]>>, tag: string, load: (opts?: CallOptions) => Promise<T[]>, after?: (value: T[]) => void): void => {
      const have = map.get(chat.id);
      if (!stale(have)) return;
      // A re-read of what is already shown is nobody's wait; a failed one counts as a read of
      // what is shown, so it is not asked again at once.
      const again = have ? () => load({ background: true }).catch((e) => (console.warn(`[chat-card] re-reading ${tag} failed:`, e), have.value)) : () => load();
      run(tag, again, (value) => {
        map.set(chat.id, { at: Date.now(), sig, value });
        after?.(value);
      }, !!have);
    };
    into(this.questions, "questions", async (opts) => (await invoke<{ questions?: ChatQuestion[] }>("list_chat_questions", { sessionId: chat.id }, opts))?.questions ?? [], (value) => this.expectOpenQuestion(chat, sig, value));
    into(this.images, "images", async (opts) => ((await invoke<{ images?: SubImage[] }>("list_session_images", { sessionId: chat.id }, opts))?.images ?? []).filter((i) => typeof i?.id === "string"));
    if (chat.state !== "done" || chat.steps || this.plans.has(chat.id)) return;
    const cwd = this.deps.instance(chat.id)?.cwd ?? this.deps.cwd();
    run("plan", () => lastPlan(chat.id, cwd ? String(cwd) : null), (steps) => this.plans.set(chat.id, steps), false);
  }

  /** A chat that is asking holds a card, so a read that lists none open was taken before the card
   *  reached the daemon (the transcript line comes first). It is read again a few times, then left:
   *  "asking" also covers a permission or secret card, which has no question to list. */
  private expectOpenQuestion(chat: FeatureChat, sig: string, value: ChatQuestion[]): void {
    const key = `${chat.id}|${sig}`;
    if (chat.state !== "asking" || value.some((q) => q.state === "open")) {
      this.askRetries.delete(key);
      return;
    }
    const tried = this.askRetries.get(key) ?? 0;
    if (tried >= ASK_RETRIES) return;
    this.askRetries.set(key, tried + 1);
    setTimeout(() => {
      const have = this.questions.get(chat.id);
      if (have) have.sig = "";
      if (!this.disposed && this.chat?.id === chat.id) this.read(this.chat);
    }, ASK_RETRY_MS);
  }

  private redraw(chatId: string): void {
    if (!this.disposed && this.chat?.id === chatId) this.draw();
  }

  // ---- Drawing ------------------------------------------------------------------------------

  /** The view this chat shows: Joe's, except that a chat with no steps shows its messages where
   *  Steps would be, unless he picked Steps on it. */
  private viewOf(chat: FeatureChat, data: ChatCardData): CardView {
    if (this.held && this.held.id !== chat.id) this.held = null;
    if (this.held) return this.held.view;
    if (keptView !== "steps") return keptView;
    if (stepsPicked.has(chat.id)) return "steps";
    const none = hasNoSteps(chat, data);
    if (none === null) return "steps";
    this.held = { id: chat.id, view: none ? "chat" : "steps" };
    return this.held.view;
  }

  private draw(): void {
    const root = this.root;
    const chat = this.chat;
    const head = root?.querySelector<HTMLElement>(".pf-hd");
    const box = root?.querySelector<HTMLElement>(".pf-in");
    const foot = root?.querySelector<HTMLElement>(".pf-foot");
    if (!chat || !head || !box || !foot || this.disposed) return;
    const data = this.data(chat);
    const view = this.viewOf(chat, data);
    this.view = view;
    const focus = this.focusMark(root!);

    const headNow = headerHtml(chat, view);
    if (headNow !== this.html.head) {
      this.popup?.handle.close();
      head.innerHTML = headNow;
      this.html.head = headNow;
    }

    const key = `${chat.id}|${view}`;
    const fresh = key !== this.key;
    const bodyNow = bodyHtml(chat, view, data);
    const bodyChanged = fresh || bodyNow !== this.html.body;
    if (bodyChanged) {
      const kept = fresh ? null : this.offsets(box);
      box.innerHTML = bodyNow;
      this.html.body = bodyNow;
      this.key = key;
      if (fresh) {
        this.activeStep = "";
        box.classList.remove("is-swap");
        // Read the layout so the class re-added below starts the fade again.
        void box.offsetWidth;
        box.classList.add("is-swap");
      } else this.restore(box, kept!);
      const track = box.querySelector<HTMLElement>(".pf-track");
      if (track) {
        track.addEventListener("scroll", () => this.syncArrows(), { passive: true });
        if (track.classList.contains("pf-track-media")) wireDrag(track);
      }
    }

    const wantComposer = takesComposer(chat, view);
    if (this.comp && (this.comp.id !== chat.id || chat.state === "done" || chat.state === "queued")) this.dropComposer();
    const footNow = wantComposer ? "" : footHtml(chat, view, data);
    if (footNow !== this.html.foot) {
      foot.innerHTML = footNow;
      this.html.foot = footNow;
    }
    if (wantComposer) this.placeComposer(foot, chat);
    else this.comp?.root.remove();
    foot.classList.toggle("is-comp", wantComposer);
    foot.hidden = !wantComposer && footNow === "";
    // The footer changes with the view or the chat, and fades in with the content above it.
    if (fresh) {
      foot.classList.remove("is-swap");
      void foot.offsetWidth;
      foot.classList.add("is-swap");
    }

    if (bodyChanged) {
      this.centreStep(box);
      this.deps.drawn?.();
    }
    this.placeTranscript(box, chat);
    this.syncArrows();
    this.hydrateImages();
    this.reopenPopup(view, data);
    focus?.();
  }

  /** The scroll offsets inside the body, by position: a redraw of the same view keeps them. */
  private offsets(box: HTMLElement): [number, number][] {
    return [...box.querySelectorAll<HTMLElement>(".pf-scroll, .pf-track, .pf-qs")].map((el) => [el.scrollLeft, el.scrollTop]);
  }

  private restore(box: HTMLElement, kept: [number, number][]): void {
    box.querySelectorAll<HTMLElement>(".pf-scroll, .pf-track, .pf-qs").forEach((el, i) => {
      const at = kept[i];
      if (at) [el.scrollLeft, el.scrollTop] = at;
    });
  }

  /** The step being worked on sits in the middle; again whenever it moves on. */
  private centreStep(box: HTMLElement): void {
    const scroll = box.querySelector<HTMLElement>(".pf-scroll");
    const active = scroll?.querySelector<HTMLElement>(".cdash-step--active");
    const text = active?.textContent ?? "";
    if (!scroll || !active || text === this.activeStep) return;
    this.activeStep = text;
    scroll.scrollTop = active.offsetTop - (scroll.clientHeight - active.offsetHeight) / 2;
  }

  /** Greys the arrow that has nowhere to go, and gives the question in front its own button. */
  private syncArrows(): void {
    const track = this.root?.querySelector<HTMLElement>(".pf-track");
    const foot = this.root?.querySelector<HTMLElement>(".pf-foot");
    if (!track || !foot) return;
    const max = track.scrollWidth - track.clientWidth;
    const prev = foot.querySelector<HTMLButtonElement>('[data-act="pf-prev"]');
    const next = foot.querySelector<HTMLButtonElement>('[data-act="pf-next"]');
    if (prev) prev.disabled = track.scrollLeft < 4;
    if (next) next.disabled = track.scrollLeft >= max - 4;
    const act = foot.querySelector<HTMLElement>(".pf-qact");
    const slide = track.querySelectorAll<HTMLElement>(".pf-qs")[frontIndex(track)];
    if (!act || !slide) return;
    const html = questionActHtml(slide.dataset.card ?? "", slide.classList.contains("is-wait") ? "waiting" : slide.classList.contains("is-dead") ? "dead" : "answered");
    if (act.dataset.html === html) return;
    act.dataset.html = html;
    act.innerHTML = html;
  }

  /** Points each drawn picture at its bytes; the `img` is new after every redraw of the body. */
  private hydrateImages(): void {
    for (const el of this.root?.querySelectorAll<HTMLImageElement>("img[data-pfimg]") ?? []) {
      const id = el.dataset.pfimg ?? "";
      if (!id || el.getAttribute("src")) continue;
      const have = this.urls.get(id);
      if (have) {
        el.src = have;
        continue;
      }
      if (this.reading.has(`url:${id}`) || this.unreadable.has(id)) continue;
      this.reading.add(`url:${id}`);
      void invoke<string>("dashboard_gallery_image", { id })
        .then((url) => {
          if (typeof url !== "string" || !url.startsWith("data:")) {
            this.unreadable.add(id);
            return;
          }
          if (this.urls.size >= URLS_KEPT) this.urls.delete(this.urls.keys().next().value as string);
          this.urls.set(id, url);
        })
        .catch(() => { this.unreadable.add(id); /* no bytes: the frame stays empty */ })
        .finally(() => {
          this.reading.delete(`url:${id}`);
          if (!this.disposed) this.hydrateImages();
        });
    }
  }

  /** What puts the cursor back on the card's button after its part was rewritten under it. */
  private focusMark(root: HTMLElement): (() => void) | null {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !root.contains(el) || !el.dataset.act) return null;
    const pick = `[data-act="${el.dataset.act}"]` + (["slug", "image"] as const).map((k) => (el.dataset[k] ? `[data-${k}="${CSS.escape(el.dataset[k]!)}"]` : "")).join("");
    return () => {
      if (!el.isConnected) root.querySelector<HTMLElement>(pick)?.focus({ preventScroll: true });
    };
  }

  // ---- The transcript -----------------------------------------------------------------------

  /** Mounts the shown chat's messages into the Chat view's box, and drops them when the box is gone. */
  private placeTranscript(body: HTMLElement, chat: FeatureChat): void {
    const box = body.querySelector<HTMLElement>(":scope > .pf-chatview");
    if (this.transcript && this.transcript.box !== box) this.dropTranscript();
    if (!box) return;
    if (this.transcript) {
      this.transcript.refresh();
      return;
    }
    const cwd = this.deps.instance(chat.id)?.cwd ?? this.deps.cwd();
    this.transcript = new CardTranscript(chat.id, box, {
      cwd: cwd ? String(cwd) : undefined,
      busy: this.deps.instance(chat.id)?.busy === true,
      instance: () => this.deps.instance(chat.id),
      finished: () => this.chat?.state === "done",
      answer: (cardId) => this.deps.answer(chat.id, cardId),
    });
  }

  private dropTranscript(): void {
    this.transcript?.destroy();
    this.transcript = null;
  }

  // ---- The message box ----------------------------------------------------------------------

  private placeComposer(foot: HTMLElement, chat: FeatureChat): void {
    if (!this.comp) {
      const root = document.createElement("div");
      root.className = "sx-msg pf-msg";
      foot.appendChild(root);
      const composer = mountSubComposer(root, chat.id, {
        instance: (id) => this.deps.instance(id),
        cwd: () => this.deps.cwd(),
        name: () => this.chat?.name ?? "The chat",
        offlineLabel: (id) => {
          const m = this.deps.instance(id)?.machine;
          return m && m.online === false ? m.label : null;
        },
      });
      this.comp = { id: chat.id, root, composer };
    } else if (this.comp.root.parentElement !== foot) foot.appendChild(this.comp.root);
  }

  private dropComposer(): void {
    this.comp?.composer.destroy();
    this.comp?.root.remove();
    this.comp = null;
  }

  // ---- Clicks -------------------------------------------------------------------------------

  /** Handles a click on one of the card's `data-act`s; true when it was one of them. */
  act(name: string, t: HTMLElement): boolean {
    const chat = this.chat;
    const track = this.root?.querySelector<HTMLElement>(".pf-track") ?? null;
    switch (name) {
      case "pf-dd-view":
        if (this.popup) this.popup.handle.close();
        else if (chat) this.openPopup(this.view, this.data(chat), true);
        return true;
      case "pf-prev":
      case "pf-next":
        if (track) stepTrack(track, name === "pf-next" ? 1 : -1);
        return true;
      case "pf-open":
        if (track) middleSlide(track)?.click();
        return true;
      case "pf-answer":
        if (chat) this.deps.answer(chat.id, t.dataset.card ?? "");
        return true;
      case "pf-correct": {
        const slide = chat ? questionSlides(this.data(chat).questions ?? []).find((s) => s.key === t.dataset.card) : undefined;
        if (chat && slide) this.deps.correct(chat, slide);
        return true;
      }
      case "pf-open-chat":
        if (chat) this.deps.openChat(chat);
        return true;
      case "pf-image": {
        // The clicked picture's own bytes: the url cache holds only the last few.
        const src = t.querySelector("img")?.getAttribute("src") || this.urls.get(t.dataset.image ?? "") || "";
        const m = /^data:([^;]+);base64,(.*)$/.exec(src);
        if (m) openLightbox({ type: "image", mime: m[1]!, base64: m[2]! });
        return true;
      }
      default:
        return false;
    }
  }

  private openPopup(view: CardView, data: ChatCardData, focus: boolean | string, scroll = -1): void {
    const anchor = this.root?.querySelector<HTMLElement>(".pf-dd-view");
    if (!anchor) return;
    anchor.setAttribute("aria-expanded", "true");
    const rows = viewRowsHtml(view, data);
    const handle = openRowsPopup({
      anchor,
      title: "View",
      heading: false,
      rows,
      focus,
      still: scroll >= 0,
      scroll,
      pick: (key) => {
        keptView = key as CardView;
        this.held = this.chat ? { id: this.chat.id, view: keptView } : null;
        if (this.chat && keptView === "steps") stepsPicked.add(this.chat.id);
        else if (this.chat) stepsPicked.delete(this.chat.id);
        this.draw();
        this.root?.querySelector<HTMLElement>(".pf-dd-view")?.focus({ preventScroll: true });
      },
      onClose: () => {
        if (this.popup?.handle === handle) this.popup = null;
        anchor.setAttribute("aria-expanded", "false");
        if (anchor.isConnected && (!document.activeElement || document.activeElement === document.body)) anchor.focus({ preventScroll: true });
      },
    });
    this.popup = { handle, sig: rows };
  }

  /** A count that arrived while the view list was open shows in it. */
  private reopenPopup(view: CardView, data: ChatCardData): void {
    if (!this.popup || this.popup.sig === viewRowsHtml(view, data)) return;
    const held = document.activeElement?.closest<HTMLElement>(".pf-pop-row")?.dataset.key ?? false;
    this.popup.handle.close();
    this.openPopup(view, data, held, 0);
  }
}
