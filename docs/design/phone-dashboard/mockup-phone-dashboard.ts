// Design board, round 3: the approved phone dashboard (three swipe pages, header H3, head stack B)
// with the cards a main chat has today. Never shipped.
// Real: the dashboard model (deriveDashboard with mainChat over a real ChatRenderer fed events), the
// zone frames (renderZone), the Feed, the merged Plan card's feature lines and chat card, the
// Autopilot picks card, the Test progress card and, in `?solo=` mode, the question card. Only the
// `.pd-*` pieces are proposal markup: the header, the tab strip, the latest-message card, the head
// stack and the composer.
import "./mockup-phone-dashboard-shim";
import "./mockup-phone-dashboard-phosphor.css";
import "../../../vendor/tauri_kit/frontend/styleguide/themes/theme-void.css";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/inputs.css";
import "../../../src/styles/toggle-switch.css";
import "../../../src/shared/chat/chat.css";
import "../../../src/views/sessions/sessions.css";
import "../../../src/views/sessions/session-header.css";
import "../../../src/views/sessions/sessions-mobile.css";
import "../../../src/views/sessions/sidebar-ring.css";
import "../../../src/views/sessions/session-statusbar.css";
import "../../../src/views/sessions/session-avatar.css";
import "../../../src/views/sessions/chat-dashboard/chat-dashboard.css";
import "../../../src/views/sessions/chat-dashboard/dashboard-extras.css";
import "../../../src/views/sessions/chat-dashboard/feed-card.css";
import "../../../src/views/sessions/chat-dashboard/feed-rail.css";
import "../../../src/views/sessions/chat-dashboard/features-card.css";
import "../../../src/views/sessions/chat-dashboard/picks-card.css";
import "../../../src/views/sessions/chat-dashboard/test-progress-card.css";
import baseRaw from "../../../src/styles/base.css?raw";
import sessionsRaw from "../../../src/views/sessions/sessions.css?raw";
import headerRaw from "../../../src/views/sessions/session-header.css?raw";
import mobileRaw from "../../../src/views/sessions/sessions-mobile.css?raw";
import dashRaw from "../../../src/views/sessions/chat-dashboard/chat-dashboard.css?raw";
import extrasRaw from "../../../src/views/sessions/chat-dashboard/dashboard-extras.css?raw";
import feedRaw from "../../../src/views/sessions/chat-dashboard/feed-card.css?raw";
import railRaw from "../../../src/views/sessions/chat-dashboard/feed-rail.css?raw";
import featuresRaw from "../../../src/views/sessions/chat-dashboard/features-card.css?raw";
import picksRaw from "../../../src/views/sessions/chat-dashboard/picks-card.css?raw";
import testsRaw from "../../../src/views/sessions/chat-dashboard/test-progress-card.css?raw";
import { ChatRenderer } from "../../../src/shared/chat/chat-renderer";
import { deriveDashboard, rowMs, type DashboardState, type DrawnZone } from "../../../src/shared/chat/dashboard/dashboard-model";
import { derivePicks, normalisePicks } from "../../../src/shared/chat/dashboard/picks-model";
import { normaliseRuns } from "../../../src/shared/chat/dashboard/test-progress-model";
import { renderZone, initialUi, cardHtml, plainUserText, type ZoneCtx } from "../../../src/views/sessions/chat-dashboard/dashboard-zones";
import { fillShortAgo } from "../../../src/views/sessions/chat-dashboard/features-html";
import { FeaturesCard } from "../../../src/views/sessions/chat-dashboard/features-card";
import { FeedCard } from "../../../src/views/sessions/chat-dashboard/feed-card";
import { setFeedApi } from "../../../src/views/sessions/chat-dashboard/feed-api";
import { PicksCard } from "../../../src/views/sessions/chat-dashboard/picks-card";
import { TestProgressCard } from "../../../src/views/sessions/chat-dashboard/test-progress-card";
import { renderQuestionUI } from "../../../src/views/sessions/permission-modal/question-ui";
import { countSubs, type SubCardItem } from "../../../src/shared/chat/dashboard/subs-model";
import { subCardRow, SUBCARD_TOOL } from "../../../src/shared/chat/subchat-cards";
import { ringHtml, type RingSpec } from "../../../src/views/sessions/sidebar-ring";

// ---- Phone-mode css ---------------------------------------------------------------------------
// The app's phone rules hang on viewport media queries, and this board sits in a wide panel, so a
// 390px stage alone would draw the desktop branch. Every width-conditional @media block of the real
// stylesheets is copied here with its condition made always-true (max-width >= 390) or always-false
// (min-width > 390), which is what a 390px viewport evaluates. Nothing else in the css is changed.
function widthMediaBlocks(css: string): string {
  const out: string[] = [];
  const re = /@media\s*([^{]*?)\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    if (!/(max|min)-width/.test(m[1]!)) continue;
    let depth = 1;
    let i = re.lastIndex;
    while (i < css.length && depth > 0) {
      const c = css[i++];
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    const cond = m[1]!
      .replace(/\(\s*max-width:\s*([\d.]+)px\s*\)/g, (_s, n) => (Number(n) >= 390 ? "(min-width: 0px)" : "(max-width: 0px)"))
      .replace(/\(\s*min-width:\s*([\d.]+)px\s*\)/g, (_s, n) => (Number(n) <= 390 ? "(min-width: 0px)" : "(max-width: 0px)"));
    out.push(`@media ${cond}{${css.slice(re.lastIndex, i - 1)}}`);
    re.lastIndex = i;
  }
  return out.join("\n");
}
const phoneStyle = document.createElement("style");
phoneStyle.id = "pd-phone-css";
phoneStyle.textContent = [baseRaw, sessionsRaw, headerRaw, mobileRaw, dashRaw, extrasRaw, feedRaw, railRaw, featuresRaw, picksRaw, testsRaw].map(widthMediaBlocks).join("\n");
document.head.appendChild(phoneStyle);

// ---- Fixture: a busy main chat ----------------------------------------------------------------

const SEND = "mcp__cc_conductor__send_message";
const ASK = "mcp__cc_conductor__ask_user_question";
const NOW = Date.now();
const ago = (min: number) => NOW - min * 60_000;
let seq = 0;
const ok = (id: string) => ({ type: "tool_result", tool_use_id: id, output: { type: "text", text: "{}" }, is_error: false, timestamp: 0 });
const user = (text: string, ts: number) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: ts });
const tool = (name: string, input: unknown, ts: number) => {
  const id = `t${++seq}`;
  return [{ type: "tool_use", tool_name: name, input, id, timestamp: ts }, { ...ok(id), timestamp: ts }];
};
const QUESTION = "Should a phone swipe back to Needs you when a new row lands?";

const renderer = new ChatRenderer(document.createElement("div"));
const feed = (events: unknown[]) => { for (const ev of events) renderer.handleEvent(ev as never); };
feed([
  user("Put the dashboard on the phone for main chats and redo the phone header.", ago(190)),
  user("does the phone get the same cards as desktop?", ago(150)),
  ...tool(SEND, { kind: "answer", verdict: "Yes, same cards", tone: "good", question: "does the phone get the same cards as desktop?", text: "The phone draws the same cards.\nOnly the columns become swipe pages." }, ago(149)),
  user("start on the three pages and the header. Keep the chat view reachable.", ago(80)),
  ...tool(SEND, { kind: "report", verdict: "Phone daemon reads are in", tone: "good", text: "The Feed, picks and test progress now reach the phone." }, ago(55)),
  ...tool(SEND, { kind: "blocker", verdict: "Needs the Trello token", tone: "warn", text: "The board id check cannot run without it.\nAdd the Trello key and token in the key window." }, ago(40)),
  ...tool(SEND, { kind: "do_this", verdict: "Plug in the test phone", tone: "warn", text: "The swipe has to be checked with a real finger." }, ago(30)),
  { type: "tool_use", tool_name: ASK, id: "q1", timestamp: ago(12), input: { questions: [{ question: QUESTION, options: [{ label: "Stay where I am" }, { label: "Swipe back" }] }] } },
]);

const HOVER = (word: string, text: string, queue: { waitingFor: string | null; place: number | null; behind: string | null } | null = null) => ({
  stateWord: word, step: { n: 3, total: 6, text }, plan: null, action: { text, at: ago(1) }, queue, resetsAt: null, gaming: false,
});
const steps = (now: number) => ["Read the todo", "Build the markup", "Wire the cards", "View specs", "Commit"]
  .map((text, i) => ({ text, status: i < now ? "completed" : i === now ? "in_progress" : "pending" }))
  .map((s) => ({ ...s, status: s.status === "completed" ? "done" : s.status === "in_progress" ? "active" : "pending" }));
const sub = (id: string, name: string, over: Partial<SubCardItem> = {}): SubCardItem => ({
  id, name, kind: "working", closing: false, model: "claude-sonnet-4-6", effort: "high", progress: "step 3 of 5",
  startedAt: new Date(ago(75)).toISOString(), finishedAt: null, ring: { kind: "solid", tone: "working", glow: true } as RingSpec,
  hover: HOVER("Working", "Wire the cards"), steps: steps(2), ...over,
});
const done = (id: string, name: string, finished: number): SubCardItem =>
  sub(id, name, { kind: "finished", progress: "finished", startedAt: new Date(ago(finished + 45)).toISOString(), finishedAt: ago(finished), ring: { kind: "none" }, hover: HOVER("Finished", "Commit"), steps: steps(5) });
const subs: SubCardItem[] = [
  sub("s1", "pc-1817-three-swipe-pages"),
  sub("s2", "pc-1818-phone-header"),
  sub("s3", "pc-1818-header-mockups", { kind: "asking", progress: "needs your input", ring: { kind: "solid", tone: "attention", pulse: true } as RingSpec, hover: HOVER("Asking", "Pick the tab label"), steps: steps(1) }),
  sub("s4", "pc-1820-head-stack", { kind: "queued", progress: "next in line", startedAt: null, ring: { kind: "solid", tone: "dim" } as RingSpec, hover: HOVER("Queued", "Waits for the header", { waitingFor: "writer slot", place: 1, behind: "pc-1818-phone-header" }), steps: null }),
  done("s5", "pc-1816-phone-daemon-reads", 100),
  done("s6", "pc-1816-phone-review", 90),
  done("s7", "pc-1805-attachments-card", 160),
];
const finishEntry = (subId: string, name: string, ts: number, verdict: string, text: string) => subCardRow({
  tool_name: SUBCARD_TOOL,
  input: { id: `card-${subId}`, ts, parent_id: "main", kind: "finish", sub_id: subId, sub_name: name, round: 1, model: "sonnet", effort: "high", verdict, tone: "good", text, points: [], done: ["Built it"], not_done: [], waiting_on: [], your_move: [], facts: null, sum: null, set_key: null },
});
const subRows = [
  finishEntry("s7", "pc-1805-attachments-card", ago(160), "Four tabs built", "Links, Files, Previews and Images."),
  finishEntry("s5", "pc-1816-phone-daemon-reads", ago(100), "pc-1816: phone rows in", "Tests pass."),
].filter(Boolean);

const picksRaw0 = {
  owner: "main",
  picks: [
    { id: "p1", date: new Date(ago(70)).toISOString(), who: "pc-1817", question: "Which page does the phone open on?", options: ["Needs you", "Chat"], pick: "Needs you", reason: "It is what you check from the phone.", landed: "", status: "unreviewed" },
    { id: "p2", date: new Date(ago(35)).toISOString(), who: "pc-1818", question: "Show the model name in the header?", options: ["Hide it", "Show it"], pick: "Hide it", reason: "It is in the menu already.", landed: "", status: "unreviewed" },
  ],
};
const testRuns = normaliseRuns([
  { runner: "vitest", passed: 412, failed: 2, total: 640, failing: ["phone header keeps 44px targets", "tab strip follows the scroll"], failing_more: 0, state: "running", at_ms: NOW },
  { runner: "cargo", passed: 1893, failed: 0, total: 1893, failing: [], failing_more: 0, state: "passed", at_ms: NOW },
], NOW);

let picksData: unknown = picksRaw0;
(window as unknown as { __pdInvoke: (c: string, a: Record<string, unknown>) => Promise<unknown> }).__pdInvoke = async (cmd, args) => {
  if (cmd === "load_dashboard_digest") return { events: [], continues_from: null };
  if (cmd.startsWith("list_")) return [];
  if (cmd === "picks_review") {
    const d = picksData as typeof picksRaw0;
    picksData = { ...d, picks: d.picks.map((p) => (p.id === args["id"] ? { ...p, status: args["action"] === "agree" ? "agreed" : "overruled", instead: args["instead"] } : p)) };
    return picksData;
  }
  return {};
};

const messages = [...renderer.messages, ...subRows] as never[];
const dash: DashboardState = deriveDashboard({
  messages, plans: renderer.dashPlans, subs, now: NOW, sessionId: null, mainChat: true,
  picks: normalisePicks(picksRaw0), testProgress: { runs: testRuns },
  subFeatures: new Map([["s1", "Three swipe pages"], ["s2", "Phone header"], ["s3", "Phone header"], ["s4", "Chat head stack"], ["s5", "Phone daemon reads"], ["s6", "Phone daemon reads"]]),
} as never);
// The board has no daemon: no row is dismissed and the Context fold has nothing earlier to read.
setFeedApi({
  load: async () => ({ dismissed: {}, restored: {} }),
  mark: async () => ({ dismissed: {}, restored: {} }),
  context: async () => ({ started_by: null, earlier: [], has_more: false }),
});

const zone = (id: string): DrawnZone | undefined => [...dash.left, ...dash.right].find((z) => z.id === id);
const feedRows = (zone("feed")?.state as { live: { kind: string }[] } | undefined)?.live ?? [];
const openQuestions = (zone("plan")?.state as { questions: unknown[] } | undefined)?.questions.length ?? 0;
const toReview = picksRaw0.picks.length;
/** The Needs you tab's number: only what waits on Joe. Answers and reports are not counted. */
const waitsOnJoe = feedRows.filter((r) => r.kind === "blocker" || r.kind === "do_this").length + openQuestions + toReview;
const subCounts = countSubs(subs)!;

// ---- The latest-message card ----------------------------------------------------------------------

const stripMsgs = dash.strip?.messages ?? [];
const clock = (m: unknown): string => new Date(rowMs(m as never)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
type StripVariant = "corner" | "line";

/** Animates a height change of `el` around `change()`, so an expand never snaps. */
function animateHeight(el: HTMLElement, change: () => void): void {
  const h0 = el.offsetHeight;
  change();
  const h1 = el.offsetHeight;
  if (h0 === h1) return;
  el.style.height = `${h0}px`;
  el.style.overflow = "hidden";
  void el.offsetHeight;
  el.style.transition = "height .22s cubic-bezier(0.22, 1, 0.36, 1)";
  el.style.height = `${h1}px`;
  const end = (): void => { el.style.height = ""; el.style.overflow = ""; el.style.transition = ""; el.removeEventListener("transitionend", end); };
  el.addEventListener("transitionend", end);
  window.setTimeout(end, 400);
}

/** No "You" label, no time at rest; a tap on the text opens it (time plus full text), and the icon
 *  alone (no count) lists the earlier messages. */
function stripCard(variant: StripVariant): HTMLElement {
  let idx = stripMsgs.length - 1;
  const box = document.createElement("div");
  box.className = `cdash-strip pd-s pd-s--${variant}`;
  box.innerHTML = `<div class="pd-s-row">`
    + `<div class="cdash-strip-msg pd-sm" role="button" tabindex="0" aria-expanded="false" title="Tap to show it all"><em class="pd-sm-time"></em><div class="pd-sm-t"></div></div>`
    + `<button type="button" class="pd-hist" aria-label="Earlier messages" aria-expanded="false"><i class="ph ph-clock-counter-clockwise"></i></button></div>`
    + `<div class="cdash-pop pd-pop-earlier" role="listbox" hidden>${stripMsgs.map((x, i) => `<button type="button" class="cdash-pop-row" data-i="${i}"><span class="cdash-pop-t">${plainUserText(x).replace(/</g, "&lt;")}</span><em>${clock(x)}</em></button>`).reverse().join("")}</div>`;
  const draw = (): void => {
    const m = stripMsgs[idx]!;
    box.querySelector<HTMLElement>(".pd-sm-t")!.textContent = plainUserText(m);
    box.querySelector<HTMLElement>(".pd-sm-time")!.textContent = clock(m);
  };
  draw();
  const msg = box.querySelector<HTMLElement>(".pd-sm")!;
  const hist = box.querySelector<HTMLElement>(".pd-hist")!;
  const pop = box.querySelector<HTMLElement>(".pd-pop-earlier")!;
  const toggle = (): void => animateHeight(msg, () => msg.setAttribute("aria-expanded", String(msg.classList.toggle("open"))));
  msg.addEventListener("click", toggle);
  msg.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
  hist.addEventListener("click", (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    hist.setAttribute("aria-expanded", String(!pop.hidden));
  });
  pop.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
    if (!row) return;
    idx = Number(row.dataset.i);
    draw();
    pop.hidden = true;
    hist.setAttribute("aria-expanded", "false");
  });
  return box;
}

// ---- Pieces of one phone --------------------------------------------------------------------------

function messagesView(): HTMLElement {
  const el = document.createElement("div");
  el.className = "session-messages pd-messages";
  el.innerHTML = renderer.messages.map((m) => cardHtml(m as never)).join("");
  return el;
}

const composer = `<div class="pd-composer"><button type="button" aria-label="Add"><i class="ph ph-plus"></i></button><span>Message Conductor</span><button type="button" aria-label="Send"><i class="ph ph-paper-plane-tilt"></i></button></div>`;

class Phone {
  readonly el = document.createElement("div");
  private readonly dashEl = document.createElement("div");
  private pages!: HTMLElement;
  private readonly ui = initialUi();
  private readonly feed: FeedCard;
  private readonly features: FeaturesCard;
  private readonly picks: PicksCard;
  private readonly tests: TestProgressCard;
  private strip: StripVariant = "corner";

  /** `page` is where the phone opens: 0 Chat, 1 Needs you, 2 Progress. */
  constructor(private readonly page: number) {
    this.feed = new FeedCard({
      sessionId: () => null, task: () => "", previews: () => [], openSub: () => {}, schedule: () => {}, decorate: () => {},
      mountPreviews: () => {}, reply: () => {}, legacy: () => ({ keys: [], done: () => {} }),
    });
    this.features = new FeaturesCard({
      cwd: () => null, instance: () => undefined, previews: () => [], openChat: () => {}, answer: () => {}, correct: () => {}, openHistory: () => {},
    });
    this.picks = new PicksCard({ sessionId: () => "main", schedule: () => this.drawPicks(), send: async () => true });
    this.tests = new TestProgressCard({ sessionId: () => "main", schedule: () => {} });
    this.frame();
  }

  private frame(): void {
    this.el.className = "pd-phone";
    this.el.innerHTML = `<div class="pd-statusbar"><span>9:41</span><span class="pd-sb-r"><i class="ph ph-cell-signal-full"></i><i class="ph ph-wifi-high"></i><i class="ph ph-battery-full"></i></span></div><div class="pd-screen"></div>`;
    const screen = this.el.querySelector<HTMLElement>(".pd-screen")!;
    const body = document.createElement("div");
    body.className = "pd-body";
    this.dashEl.className = "cdash pd-dash";
    body.append(this.dashEl);
    screen.append(header(), body, heads());
    this.dashEl.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-pd],[data-act]");
      if (!t) return;
      if (t.dataset.pd === "tab") { this.pages.scrollTo({ left: Number(t.dataset.page) * this.pages.clientWidth, behavior: "smooth" }); return; }
      if (t.dataset.act) this.features.act(t.dataset.act, t);
    });
    this.build();
  }

  private ctx(): ZoneCtx {
    return { ui: this.ui, busy: false, idleAt: ago(12), subs: countSubs(subs) };
  }

  private build(): void {
    const tab = (i: number, label: string, n: number) =>
      `<button type="button" role="tab" class="pd-tab" data-pd="tab" data-page="${i}">${label}${n > 0 ? `<span class="pd-tab-n">${n}</span>` : ""}</button>`;
    const col = (zs: DrawnZone[], cls: string) => `<div class="cdash-col ${cls}">${zs.map((z) => `<div class="pd-z" data-zone="${z.id}">${renderZone(z.id as never, z.state as never, this.ctx())}</div>`).join("")}</div>`;
    this.dashEl.innerHTML = `<nav class="pd-tabs" role="tablist">${tab(0, "Chat", 0)}${tab(1, "Needs you", waitsOnJoe)}${tab(2, "Progress", subCounts.working)}<span class="pd-ind"></span></nav>`
      + `<div class="pd-pages">`
      + `<div class="pd-page pd-chat" role="tabpanel">${composer}</div>`
      + `<div class="pd-page" role="tabpanel"><div class="pd-strip-slot"></div><div class="cdash-body">${col(dash.left, "cdash-left")}</div></div>`
      + `<div class="pd-page" role="tabpanel"><div class="pd-strip-slot"></div><div class="cdash-body">${col(dash.right, "cdash-right")}</div></div></div>`;
    this.pages = this.dashEl.querySelector<HTMLElement>(".pd-pages")!;
    this.pages.addEventListener("scroll", () => this.syncTabs(), { passive: true });
    this.dashEl.querySelector(".pd-chat")!.prepend(messagesView());
    this.setStrip(this.strip);
  }

  setStrip(v: StripVariant): void {
    this.strip = v;
    this.dashEl.querySelectorAll(".pd-strip-slot").forEach((s) => s.replaceChildren(stripCard(v)));
  }

  /** The cards that own their DOM are filled once the phone is in the document, so they measure. */
  mount(): void {
    const host = (sel: string) => this.dashEl.querySelector<HTMLElement>(sel);
    const feedZone = zone("feed");
    const fd = host(".fd-host");
    if (fd && feedZone) this.feed.update(fd, feedZone.state as never);
    const plan = host(".cdash-plan");
    const planZone = zone("plan");
    if (plan && planZone) this.features.update(plan, (planZone.state as { features: never }).features);
    this.drawPicks();
    const tp = host(".tp-host");
    const testsZone = zone("tests");
    if (tp && testsZone) this.tests.update(tp, testsZone.state as never);
    fillShortAgo(this.dashEl);
    this.pages.scrollLeft = this.page * this.pages.clientWidth;
    this.syncTabs();
  }

  private drawPicks(): void {
    const host = this.dashEl.querySelector<HTMLElement>(".pk-host");
    const state = derivePicks(this.picks.sideData() ?? normalisePicks(picksData));
    if (host && state) this.picks.update(host, state);
  }

  private syncTabs(): void {
    const p = this.pages.scrollLeft / Math.max(1, this.pages.clientWidth);
    this.dashEl.querySelector<HTMLElement>(".pd-ind")!.style.setProperty("--p", String(Math.min(2, Math.max(0, p))));
    const idx = Math.round(p);
    this.dashEl.querySelectorAll<HTMLElement>(".pd-tab").forEach((t, i) => {
      t.classList.toggle("on", i === idx);
      t.setAttribute("aria-selected", String(i === idx));
    });
  }
}

// ---- Header H3 and head stack B -------------------------------------------------------------------

const monogram = `<span class="session-header-project-face"><span class="proj-face is-monogram">CO</span></span>`;

function header(): HTMLElement {
  const el = document.createElement("header");
  el.className = "pd-hdr";
  el.innerHTML = `<div class="pd-hrow"><b class="pd-name">Conductor</b><button type="button" class="icon-btn pd-menu" aria-label="More" aria-haspopup="menu" aria-expanded="false"><i class="ph ph-dots-three-vertical"></i></button></div>`
    + `<div class="pd-pop" role="menu" hidden>`
    + `<button type="button" role="menuitem"><i class="ph ph-brain"></i>Model and effort<em>sonnet, high</em></button>`
    + `<button type="button" role="menuitem"><i class="ph ph-gauge"></i>Account and usage</button>`
    + `<button type="button" role="menuitem"><i class="ph ph-push-pin"></i>Pin chat</button>`
    + `<button type="button" role="menuitem"><i class="ph ph-clock-counter-clockwise"></i>History</button></div>`;
  const menu = el.querySelector<HTMLElement>(".pd-menu")!;
  const pop = el.querySelector<HTMLElement>(".pd-pop")!;
  menu.addEventListener("click", (e) => { e.stopPropagation(); pop.hidden = !pop.hidden; menu.setAttribute("aria-expanded", String(!pop.hidden)); });
  pop.addEventListener("click", () => { pop.hidden = true; menu.setAttribute("aria-expanded", "false"); });
  return el;
}

/** Treatment B: only the active head, in the header's 68px gutter; a tap fans the others over the page. */
function heads(): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "pd-heads";
  const others = [["RO", "#6d5bd0"], ["TM", "#2f8f83"], ["WM", "#b8704a"]];
  wrap.innerHTML = `<button type="button" class="pd-head is-active" aria-label="Conductor, other chats" aria-expanded="false">${ringHtml({ kind: "solid", tone: "attention", pulse: true })}${monogram}</button>`
    + others.map(([t, c], i) => `<span class="pd-head is-dim" style="--i:${i};--c:${c}"><span class="pd-dim-face">${t}</span></span>`).join("");
  const a = wrap.querySelector<HTMLElement>(".is-active")!;
  a.addEventListener("click", () => a.setAttribute("aria-expanded", String(wrap.classList.toggle("is-open"))));
  return wrap;
}

// ---- Board shell ----------------------------------------------------------------------------------

const style = document.createElement("style");
// Appended after the bundled app css so the equal-specificity board rules win; every rule is scoped.
style.textContent = `
html,body.pd-board{visibility:visible!important;display:block!important;height:auto!important;overflow:auto!important;user-select:text!important;background:var(--color-background)!important;padding:0!important}
html body.pd-board #pd-root{max-width:1320px;margin:0 auto;padding:18px 20px 40px}
.pd-top{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.pd-top h1{font-size:19px;font-weight:600;margin:0}
.pd-badge{font-size:10px;letter-spacing:.06em;color:var(--color-text-muted);border:1px solid var(--color-border);border-radius:4px;padding:0 5px}
.pd-ctl{display:flex;align-items:center;gap:8px;margin-left:auto;font-size:13px;color:var(--color-text-muted)}
.pd-sub{color:var(--color-text-muted);font-size:13px;margin:6px 0 0;max-width:880px;line-height:1.5}
.pd-h2{font-size:16px;font-weight:600;margin:34px 0 0}
.pd-grid{display:flex;flex-wrap:wrap;gap:28px;align-items:flex-start;margin-top:14px}
.pd-sec{width:390px}
.pd-sec h3{font-size:14px;font-weight:600;margin:0 0 4px}
.pd-pitch{font-size:12.5px;color:var(--color-text-muted);margin:0 0 10px;line-height:1.45;min-height:36px}
.pd-moved{border-collapse:collapse;margin-top:12px;font-size:13px}
.pd-moved th,.pd-moved td{border:1px solid var(--color-border);padding:6px 12px;text-align:left}
.pd-moved th{color:var(--color-text-muted);font-weight:500}

.pd-phone{box-sizing:border-box;width:390px;height:780px;display:flex;flex-direction:column;border:1px solid var(--color-border);border-radius:26px;overflow:hidden;background:var(--color-background);position:relative}
html body.pd-solo #pd-root{max-width:none;margin:0;padding:0}
html body.pd-solo .pd-phone{width:100vw;height:100vh;border:0;border-radius:0}
html body.pd-solo .pd-slot{position:relative;flex:none;display:block;margin:0;padding:0;border:0;min-height:0;background:var(--color-background)}
.pd-statusbar{flex:none;height:28px;display:flex;align-items:center;justify-content:space-between;padding:0 18px;font-size:11.5px;font-weight:600;color:var(--color-text-muted);background:var(--color-surface-alt)}
.pd-sb-r{display:inline-flex;gap:5px;font-size:13px}
.pd-screen{flex:1;min-height:0;display:flex;flex-direction:column;position:relative}
.pd-body{flex:1;min-height:0;display:flex;flex-direction:column;position:relative}
.pd-body > .pd-dash{flex:1 1 auto;min-height:0}

.pd-hdr{position:relative;flex:none;background:var(--color-surface-alt);border-bottom:1px solid var(--color-border);z-index:5}
.pd-hrow{display:flex;align-items:center;gap:6px;padding:6px 2px 6px 68px;min-height:56px}
.pd-hdr .icon-btn{width:44px;height:44px;flex:none}
.pd-name{flex:1;min-width:0;font-size:1rem;font-weight:600;color:var(--color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pd-hdr .icon-btn:focus-visible,.pd-tab:focus-visible,.pd-head:focus-visible,.pd-hist:focus-visible,.pd-sm:focus-visible{outline:2px solid var(--color-primary);outline-offset:1px}
.pd-pop{position:absolute;right:6px;top:calc(100% - 4px);min-width:228px;padding:5px;border:1px solid var(--color-border);border-radius:12px;background:var(--color-surface);box-shadow:0 10px 28px rgba(0,0,0,.4);z-index:20;transform-origin:top right;transition:opacity .15s ease,transform .15s ease,visibility 0s}
.pd-pop[hidden]{display:block!important;opacity:0;visibility:hidden;transform:scale(.95);pointer-events:none;transition:opacity .15s ease,transform .15s ease,visibility 0s .15s}
.pd-pop button{display:flex;align-items:center;gap:9px;width:100%;height:44px;padding:0 10px;border:0;border-radius:8px;background:none;color:var(--color-text);font:inherit;font-size:13.5px;text-align:left;cursor:pointer}
.pd-pop button:active{background:var(--color-surface-alt)}
.pd-pop em{margin-left:auto;font-style:normal;font-size:11.5px;color:var(--color-text-muted)}

.pd-heads{position:absolute;left:0;top:0;bottom:0;width:0;z-index:40;pointer-events:none}
.pd-head{position:absolute;left:8px;width:44px;height:44px;display:grid;place-items:center;border:0;padding:0;border-radius:50%;background:none}
.pd-head.is-active{top:6px;pointer-events:auto;cursor:pointer}
.pd-head .avatar-ring{position:absolute;inset:-2px;width:calc(100% + 4px);height:calc(100% + 4px)}
.pd-head .session-header-project-face{width:38px;height:38px;display:grid;place-items:center}
.pd-head .proj-face{display:grid;place-items:center;width:100%;height:100%}
.pd-head.is-dim{top:calc(6px + (var(--i) + 1) * 52px);background:var(--c);box-shadow:0 4px 12px rgba(0,0,0,.45);opacity:0;transform:translateY(-10px) scale(.92);transition:opacity .2s cubic-bezier(.22,1,.36,1),transform .2s cubic-bezier(.22,1,.36,1);transition-delay:calc(var(--i) * 40ms)}
.pd-dim-face{font-size:.85rem;font-weight:700;color:#fff}
.pd-heads.is-open .pd-head.is-dim{opacity:1;transform:none;pointer-events:auto}

.pd-dash .pd-tabs{position:relative;flex:none;display:grid;grid-template-columns:repeat(3,1fr);border-bottom:1px solid var(--color-border);background:var(--color-surface-alt)}
.pd-tab{display:flex;align-items:center;justify-content:center;gap:7px;height:44px;border:0;background:none;color:var(--color-text-muted);font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:color .15s ease,background .15s ease}
.pd-tab.on{color:var(--color-text)}
.pd-tab:active{background:var(--color-surface)}
.pd-tab-n{min-width:18px;height:18px;padding:0 5px;display:inline-grid;place-items:center;border-radius:9px;background:var(--color-surface);font-size:11px;font-variant-numeric:tabular-nums}
.pd-tab.on .pd-tab-n{background:color-mix(in srgb,var(--color-primary) 28%,var(--color-surface))}
.pd-ind{position:absolute;left:0;bottom:-1px;width:33.3333%;height:2px;background:var(--color-primary);--p:1;transform:translateX(calc(var(--p) * 100%))}
.pd-dash .pd-pages{flex:1;min-height:0;display:flex;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;overscroll-behavior-x:contain;scrollbar-width:none}
.pd-dash .pd-pages::-webkit-scrollbar{display:none}
.pd-dash .pd-page{flex:0 0 100%;min-width:0;scroll-snap-align:start;scroll-snap-stop:always;display:flex;flex-direction:column}
.pd-dash .pd-page .cdash-body{flex:1;min-height:0;min-width:0}
.pd-dash .pd-chat{overflow:hidden}
.pd-dash .pd-chat .session-messages{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:12px}
.pd-composer{flex:none;display:flex;align-items:center;gap:8px;margin:8px 10px 12px;padding:0 4px;height:48px;border:1px solid var(--color-border);border-radius:24px;background:var(--color-surface)}
.pd-composer span{flex:1;font-size:13.5px;color:var(--color-text-muted)}
.pd-composer button{width:40px;height:40px;display:grid;place-items:center;border:0;border-radius:50%;background:none;color:var(--color-text-muted);font-size:18px}

.pd-s{padding:8px 12px}
.pd-s-row{position:relative;display:flex;align-items:flex-start;gap:6px}
.pd-sm{position:relative;flex:1;min-width:0;padding:7px 11px;border-radius:12px;font-size:13px;line-height:1.4;cursor:pointer}
.pd-sm-time{display:none;font-style:normal;font-size:11px;color:var(--color-text-muted);margin-bottom:2px}
.pd-sm.open .pd-sm-time{display:block}
.pd-sm-t{display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden}
.pd-s--line .pd-sm-t{-webkit-line-clamp:1}
.pd-s--corner .pd-sm-t{-webkit-line-clamp:2}
.pd-sm.open .pd-sm-t{display:block;-webkit-line-clamp:unset}
.pd-hist{position:relative;flex:none;width:34px;height:34px;display:grid;place-items:center;border:0;border-radius:50%;background:var(--color-surface);color:var(--color-text-muted);font-size:17px;cursor:pointer;transition:background .15s ease,color .15s ease,transform .12s ease}
.pd-hist::after{content:"";position:absolute;inset:-5px}
.pd-hist:active{transform:scale(.97)}
.pd-hist[aria-expanded="true"]{color:var(--color-text);background:var(--color-surface-alt)}
.pd-s--corner{padding-top:14px;padding-right:16px}
.pd-s--corner .pd-hist{position:absolute;top:-8px;right:-6px;width:30px;height:30px;font-size:15px;border:2px solid var(--color-background);z-index:2}
.pd-s--corner .pd-sm{padding-right:30px}
.pd-s .pd-pop-earlier{top:calc(100% - 4px);right:12px}
@media (prefers-reduced-motion:reduce){.pd-head.is-dim,.pd-pop{transition-duration:.01ms}}
`;
document.head.appendChild(style);

function section(title: string, pitch: string, phone: Phone): HTMLElement {
  const el = document.createElement("section");
  el.className = "pd-sec";
  el.innerHTML = `<h3>${title}</h3><p class="pd-pitch">${pitch}</p>`;
  el.append(phone.el);
  return el;
}

/** `?solo=card|bar|chat` draws one phone filling the viewport, so a 390px window gets the real
 *  media queries and the app's own question card (one per document, so it cannot sit in the board).
 *  card: the question open, full screen. Closed without an answer it is a bar at the bottom of every
 *  page (bar, on Needs you), and on the Chat page (chat) that bar sits above the message box. */
function mountSolo(mode: string): void {
  document.body.classList.add("pd-solo");
  const phone = new Phone(mode === "chat" ? 0 : 1);
  document.getElementById("pd-root")!.replaceChildren(phone.el);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    phone.mount();
    // The open card is a full-screen page; the board's head would float over it.
    if (mode === "card") phone.el.querySelector(".pd-heads")!.remove();
    const slot = document.createElement("div");
    slot.className = "session-composer pd-slot";
    const composerEl = phone.el.querySelector(".pd-composer")!;
    if (mode === "chat") { composerEl.before(slot); slot.append(composerEl); }
    else phone.el.querySelector(".pd-body")!.append(slot);
    renderQuestionUI({
      questions: [{ question: QUESTION, domain: "ux", options: [
        { label: "Stay where I am", description: "The new row waits on Needs you." },
        { label: "Swipe back", description: "The page moves on its own." },
      ] }],
      submitLabel: "Submit", submitIcon: "ph-paper-plane-tilt", cancelLabel: "Skip",
      startMinimized: mode !== "card", onSubmit: () => {}, onCancel: () => {},
    });
  }));
}

function mount(): void {
  const solo = new URLSearchParams(location.search).get("solo");
  if (solo) return mountSolo(solo);
  const root = document.getElementById("pd-root")!;
  root.innerHTML = `
  <div class="pd-top"><h1>Phone dashboard, round 3: approved</h1><span class="pd-badge">PREVIEW ONLY</span>
    <label class="pd-ctl">Latest-message card (a setting)<select data-pd-strip><option value="corner">Two lines (default)</option><option value="line">One line</option></select></label></div>
  <p class="pd-sub">Three swipe pages, the one-row header with counts on the tabs, the chat head stack that collapses to one head, and the cards a main chat has today. A question from Claude opens full screen; closed without an answer it is a bar at the bottom of every page. Tap, scroll and swipe inside each phone.</p>
  <h2 class="pd-h2">The three pages</h2>
  <div class="pd-grid" data-slot="pages"></div>
  <table class="pd-moved"><tr><th>When you approved it</th><th>Now</th><th>Page</th></tr>
    <tr><td>Answers, Result, Waiting</td><td>One Feed</td><td>Needs you</td></tr>
    <tr><td>(not there yet)</td><td>Autopilot picks</td><td>Needs you</td></tr>
    <tr><td>Subchats, Plan, Done</td><td>One Plan card, a line per feature, Doing and Done</td><td>Progress</td></tr>
    <tr><td>(not there yet)</td><td>Tests, while a run reports</td><td>Progress</td></tr>
    <tr><td>Attachments</td><td>Not drawn on a main chat any more</td><td>none</td></tr></table>`;
  const phones: Phone[] = [];
  const put = (title: string, pitch: string, page: number) => {
    const p = new Phone(page);
    phones.push(p);
    root.querySelector('[data-slot="pages"]')!.append(section(title, pitch, p));
  };
  put("Chat", "The real messages and the message box.", 0);
  put("Needs you (opens here)", "The Feed, then the choices Claude made without you.", 1);
  put("Progress", "A line per feature (tap one for its chats), then the test runs.", 2);
  root.querySelector<HTMLSelectElement>("[data-pd-strip]")!.addEventListener("change", (e) => {
    const v = (e.target as HTMLSelectElement).value as StripVariant;
    phones.forEach((p) => p.setStrip(v));
  });
  // Each phone fills its own cards and opens on its page once it is laid out.
  requestAnimationFrame(() => requestAnimationFrame(() => phones.forEach((p) => p.mount())));
}

mount();
