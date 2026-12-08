// Browser view-harness (iterate-it P6, 2026-07-12).
//
// Runs ONE view of the SPA in a plain Playwright/Chromium browser against a
// mocked backend - NO Tauri process, NO daemon, NO cargo build. This never
// touches Joe's live app/daemon, so testing a view can't bounce a chat he's
// actively using (the whole reason this exists).
//
// Mechanism: the frontend funnels every backend request through
// `getTransport()` (src/shared/transport.ts), which picks TauriTransport iff
// `window.__TAURI__` is present. We install a FAKE `window.__TAURI__` via
// `page.addInitScript` (runs pre-navigation, before main.ts's first invoke),
// so:
//   - TauriTransport consumes our fake `core.invoke` / `event.listen` as-is
//     (zero production-code changes), and
//   - `isTauri()` -> true / `isRemote()` -> false, so boot mounts the real
//     DESKTOP view instead of the phone pairing-token gate.
//
// `mockInvoke` is keyed by command name and returns a Promise (call sites chain
// `.catch()` directly on it). An UNMOCKED command REJECTS loudly - a gap shows
// up as a red test, never a false-green pass. That throw is what surfaces a
// missing boot-seed command, so keep it.
//
// Events: `installMockTauri`'s event.listen registers callbacks; `fireEvent`
// (below) is the drive side, for specs that push a backend event sequence.

import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import type { Instance } from "../../src/types/ipc.generated";
import { shotDir } from "./shot-dir";

export type Entry = "index" | "overlay";

/** Command -> canned response. Values are JSON-serialized into the browser, so
 *  they must be plain data (no functions). Merge a view's own commands on top
 *  of the boot seed via {@link mountView}'s `invoke` option. */
export type InvokeMap = Record<string, unknown>;

// Same env var and default as playwright.config.ts: the vite it starts takes
// VIEW_HARNESS_PORT, so a hardcoded origin here would goto a port nothing serves.
const HARNESS_ORIGIN = `http://localhost:${Number(process.env.VIEW_HARNESS_PORT) || 4420}`;

// Minimum command seeds for each entry's boot sequence to COMPLETE without an
// unmocked-command rejection. Verified against src/shared/boot.ts (index) and
// src/overlay-main.ts (overlay) on 2026-07-12. Re-verify when boot changes -
// this list drifts by design; the loud reject is the tripwire.
const BOOT_SEED: Record<Entry, InvokeMap> = {
  index: {
    frontend_ready: null,
    // getUsageHistory() -> get_history; [] keeps runDeadPathCheck an early-return.
    get_history: [],
    get_token_history: [],
    get_active_sessions: [],
    // A settings object (not null) so applyAppearance runs; coerceSettings
    // fills the rest.
    get_settings: { theme: "void" },
    fetch_available_models: [],
    // registered:true => the hook-consent modal never pops.
    get_hook_registration_state: { registered: true, declined: false, port: 0 },
    // null => the legacy-obsidian import banner is skipped.
    import_legacy_obsidian_config: null,
    // Boot writes settings once, for the one-time statusline rows migration.
    save_settings: null,
  },
  overlay: {
    frontend_ready: null,
    get_settings: { theme: "void" },
  },
};

/**
 * Installed into the page BEFORE any app script runs. Standalone (no outer
 * scope) so Playwright can serialize it. `seed` carries the merged InvokeMap.
 */
function installMockTauri(seed: { invokeMap: InvokeMap }): void {
  const invokeMap = seed.invokeMap;
  const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();

  const w = window as unknown as Record<string, unknown>;
  w.__ccInvokeCalls = [];
  w.__ccListeners = listeners;

  (window as { __TAURI__?: unknown }).__TAURI__ = {
    core: {
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        (w.__ccInvokeCalls as unknown[]).push({ cmd, args });
        if (Object.prototype.hasOwnProperty.call(invokeMap, cmd)) {
          return Promise.resolve(invokeMap[cmd]);
        }
        return Promise.reject(
          new Error(`[view-harness] unmocked command: ${cmd}`),
        );
      },
    },
    event: {
      listen: (event: string, cb: (e: { payload: unknown }) => void) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(cb);
        return Promise.resolve(() => set!.delete(cb));
      },
    },
  };

  // Belt-and-suspenders: if a future refactor moves the boot gate off
  // `window.__TAURI__` onto a token check, this keeps the pairing gate away.
  try {
    localStorage.setItem("rc_token", "test-token");
  } catch {
    /* storage disabled - fake __TAURI__ alone still passes the current gate */
  }
}

export interface MountOptions {
  /** Route hash to open (e.g. "dashboard", "schedule"). Omit for the default. */
  view?: string;
  /** Which HTML entry to load. Default "index" (main.ts + full router). */
  entry?: Entry;
  /** View-specific command responses, merged over the boot seed. */
  invoke?: InvokeMap;
  /** Which chat view an opened chat draws (Settings > Chat defaults). Default
   *  "messages": the app itself defaults to the dashboard, but every spec written
   *  before it drives the transcript, so a spec opts into the dashboard by name.
   *  A spec whose own `get_settings` already sets `chatView` keeps it. */
  chatView?: "dashboard" | "messages";
}

/** Stamps the chat view onto the mocked settings, unless they already carry one. */
function withChatView(map: InvokeMap, view: "dashboard" | "messages"): InvokeMap {
  const s = map.get_settings;
  if (!s || typeof s !== "object" || Array.isArray(s) || "chatView" in s) return map;
  return { ...map, get_settings: { ...(s as Record<string, unknown>), chatView: view } };
}

/**
 * Install the mock backend and navigate to the view. After this resolves the
 * SPA has booted against the mock; assert on the rendered DOM as usual.
 */
export async function mountView(page: Page, opts: MountOptions = {}): Promise<void> {
  const entry: Entry = opts.entry ?? "index";
  const invokeMap: InvokeMap = withChatView({ ...BOOT_SEED[entry], ...(opts.invoke ?? {}) }, opts.chatView ?? "messages");

  await page.addInitScript(installMockTauri, { invokeMap });

  const hash = opts.view ? `#${opts.view}` : "";
  await page.goto(`${HARNESS_ORIGIN}/${entry}.html${hash}`);
}

/**
 * Mounts a view with NO `window.__TAURI__` global, so `isTauri()` is false and
 * `isRemote()` is true - the phone (HttpTransport) code path, for specs that
 * assert phone-only rendering (e.g. the sidebar's visible machine label).
 *
 * Unlike {@link mountView}'s page-injected `__TAURI__.core.invoke` mock,
 * HttpTransport talks to real `fetch()`/`WebSocket` - this routes those at the
 * network level (Playwright `page.route`/`routeWebSocket`) so the real
 * `Response`/body-reader code in http-transport.ts runs unmodified. The daemon
 * RPC method name is the same string as the Tauri command name for every
 * command this harness needs (verified against http-transport.ts's `case`
 * table), so the same `InvokeMap` shape as {@link mountView} works unchanged.
 */
export async function mountViewPhone(page: Page, opts: MountOptions = {}): Promise<void> {
  const entry: Entry = opts.entry ?? "index";
  const invokeMap: InvokeMap = { ...BOOT_SEED[entry], ...(opts.invoke ?? {}) };

  await page.route("**/api/rpc", async (route) => {
    const body = route.request().postDataJSON() as { method: string };
    if (Object.prototype.hasOwnProperty.call(invokeMap, body.method)) {
      await route.fulfill({ json: invokeMap[body.method] ?? null });
    } else {
      await route.fulfill({
        status: 404,
        json: { message: `[view-harness] unmocked rpc: ${body.method}` },
      });
    }
  });
  // The global live-state WS (list_instances arrives via the /api/rpc route
  // above instead): close it immediately so the app's backoff reconnect runs
  // harmlessly in the background rather than hanging on a real connection
  // this static harness server never answers.
  await page.routeWebSocket(/\/api\/global\/stream/, (ws) => { ws.close(); });

  // ensureRemoteToken() (main.ts) halts boot behind a pairing-token form
  // unless a token is already stored - this is the phone-mode equivalent of
  // installMockTauri's belt-and-suspenders rc_token write.
  await page.addInitScript(() => {
    try { localStorage.setItem("rc_token", "view-harness-phone-token"); } catch { /* ignore */ }
  });

  const hash = opts.view ? `#${opts.view}` : "";
  await page.goto(`${HARNESS_ORIGIN}/${entry}.html${hash}`);
}

/** Delays the named invoke commands by `delayMs`, then reloads, so a spec can
 *  force a boot-warmed cache's cold-cache path to render (the
 *  `.modal-card-loading` shell) instead of racing past it before the real
 *  response ever resolves. Call AFTER {@link mountView} (whose own
 *  `addInitScript` installs `window.__TAURI__`): this wraps `core.invoke` on
 *  the reload that follows, once that mock already exists to wrap. */
export async function delayInvokes(page: Page, cmds: string[], delayMs: number): Promise<void> {
  await page.addInitScript(({ cmds, delayMs }) => {
    const w = window as unknown as {
      __TAURI__?: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
    };
    const tauri = w.__TAURI__;
    if (!tauri) return;
    const orig = tauri.core.invoke;
    tauri.core.invoke = (cmd: string, args?: Record<string, unknown>) =>
      cmds.includes(cmd)
        ? new Promise((resolve) => setTimeout(() => resolve(orig(cmd, args)), delayMs))
        : orig(cmd, args);
  }, { cmds, delayMs });
  await page.reload();
}

/** Makes the Feed's mark commands stateful: `answers_state` reads, `feed_mark` and `feed_recap_keep`
 *  write one dismissed/restored map and the recap cards, the way the daemon keeps them per chat, so a dismiss sticks
 *  across the card's re-derive instead of being overwritten by a fixed mock reply.
 *  `feed_context` answers with `context` (default: nothing earlier) and `feed_recap`
 *  with `recap` (default: every row it was given, under "already dealt with"; an item's
 *  key "*" stands for every row). Call AFTER
 *  {@link mountView} and BEFORE the spec opens the chat, since the Feed reads its marks
 *  the first time it draws. */
export async function installFeedMarks(
  page: Page,
  opts: { dismissed?: Record<string, number>; context?: unknown; recap?: unknown } = {},
): Promise<void> {
  await page.evaluate((o) => {
    const w = window as unknown as {
      __TAURI__: { core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
    };
    const core = w.__TAURI__.core;
    const orig = core.invoke;
    const marks = { dismissed: { ...(o.dismissed ?? {}) } as Record<string, number>, restored: {} as Record<string, number> };
    type Card = { key: string; settled: boolean };
    let recaps: Card[] = [];
    const snapshot = () => ({ read: {}, threads: {}, questions: [], dismissed: { ...marks.dismissed }, restored: { ...marks.restored }, recaps: [...recaps] });
    const file = (keys: string[], state: string) => {
      const to = state === "restored" ? marks.restored : marks.dismissed;
      const from = state === "restored" ? marks.dismissed : marks.restored;
      for (const k of keys) { to[k] = Date.now(); delete from[k]; }
    };
    const calls = (window as unknown as { __ccInvokeCalls: unknown[] }).__ccInvokeCalls;
    core.invoke = (cmd, args) => {
      if (["answers_state", "feed_mark", "feed_context", "feed_recap", "feed_recap_keep"].includes(cmd)) calls.push({ cmd, args });
      if (cmd === "feed_recap") {
        const keys = ((args?.rows as { key: string }[] | undefined) ?? []).map((r) => r.key);
        type Items = { keys: string[] }[];
        const wanted = (o.recap ?? { read: [], settled: [{ title: "Nothing left open", line: "You saw these.", urgent: false, keys: ["*"] }] }) as { read: Items; settled: Items };
        const named = (items: Items) => items.map((it) => ({ ...it, keys: it.keys.flatMap((k) => (k === "*" ? keys : [k])) }));
        return Promise.resolve({ read: named(wanted.read), settled: named(wanted.settled) });
      }
      if (cmd === "feed_recap_keep") {
        const cards = args?.cards as Card[];
        const keys = args?.keys as string[];
        recaps = recaps.filter((c) => !cards.some((n) => n.key === c.key));
        if (args?.undo) {
          for (const c of cards) { delete marks.dismissed[c.key]; delete marks.restored[c.key]; }
          file(keys, "restored");
        } else {
          recaps.push(...cards);
          file([...keys, ...cards.filter((c) => c.settled).map((c) => c.key)], "dismissed");
        }
        return Promise.resolve(snapshot());
      }
      if (cmd === "answers_state") return Promise.resolve(snapshot());
      if (cmd === "feed_mark") {
        file((args?.keys as string[] | undefined) ?? [], args?.state as string);
        return Promise.resolve(snapshot());
      }
      if (cmd === "feed_context") return Promise.resolve(o.context ?? { started_by: null, earlier: [], has_more: false });
      return orig(cmd, args);
    };
  }, opts);
}

/** Resolves once nothing in `target` is still animating, so a box measured next is the resting
 *  one: an entrance that scales or slides moves two boxes read one after the other. Endless
 *  animations (spinners, pulses) are not waited on. */
export async function animationsDone(target: Locator): Promise<void> {
  await target.evaluate((el) => Promise.all(el.getAnimations({ subtree: true })
    .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
    // A class taken off mid-way cancels its animation, which rejects `finished`.
    .map((a) => a.finished.catch(() => undefined))));
}

/** Read the commands the page has invoked so far (for call-shape asserts). */
export async function invokeCalls(page: Page): Promise<Array<{ cmd: string; args?: unknown }>> {
  return page.evaluate(
    () => (window as unknown as { __ccInvokeCalls: Array<{ cmd: string; args?: unknown }> }).__ccInvokeCalls,
  );
}

// Shared sidebar-list fixture (todo 720): was pasted into 16 specs as a local
// `BASE_INVOKE` + `instance()` + `mountSessions()` trio, so one new `Instance`
// field meant editing every copy or leaving most on a stale shape.

/** Commands the sessions view's boot + a mounted session pane need. A superset
 *  of what any one spec calls - unused keys in an InvokeMap are inert, never
 *  invoked, so this is safe to share even for specs that only need a subset. */
export const SESSIONS_BASE_INVOKE: InvokeMap = {
  get_accounts_setup_prompt_state: { shouldShow: false },
  get_usage_map: {},
  get_skill_usage_week: { entries: [], total_sessions: 0 },
  poll_now: null,
  list_projects: [],
  // A close reads both before it can tell a put-away from a close (close-chat.ts).
  list_subchats_on: [],
  resolve_whitelist_characters: [],
  probe_models_availability: [],
  list_accounts: [],
  list_scheduled_messages: [],
  list_session_characters: {},
  watch_session_transcript: null,
  unwatch_session_transcript: null,
  session_live_cwd: null,
  get_git_info: null,
  get_session_counts: null,
  get_context_status: null,
  get_session_drain: null,
  list_pending_prompts: [],
  get_chat_config: null,
  add_step_comment: { ok: true },
  // The daemon's viewed marks (chat-seen.ts): no mark answered, so a view keeps its local time.
  chat_seen_mark: { viewed_at: 0 },
  chat_seen_list: {},
};

const SESSION_DEFAULTS: Instance = {
  session_id: "s1", pid: 100, cwd: "C:/Projects/alpha",
  project_id: "p1", kind: "interactive", is_remote: false,
  started_at: "2026-08-01T10:00:00Z", transcript_path: null,
  name: "Alpha chat", ended_at: null, end_reason: null,
  busy: false, model: "claude-opus-5", effort: "high", awaiting: "done",
  autopilot: false, jarvis: false, worker_of: null, closing: false,
  account_id: null, rate_limited_resets_at: null, rate_limited_type: null,
  frozen: false, auto_frozen: false, held_count: 0, local_task_running: false,
  successor_of: null, subchat_of: null, subchat_finished: false, subchat_moving: false, turning_main: null, pinned_to_sidebar: false, machine: null, progress: { plan: null, state_since: null },
};

/** Typed against the real `Instance` (src/types/ipc.generated.ts), so a field
 *  added/renamed there fails typecheck here instead of silently rotting every
 *  spec's copy-pasted fixture - the main point of todo 720. */
export function sessionInstance(over: Partial<Instance> = {}): Instance {
  return { ...SESSION_DEFAULTS, ...over };
}

/** Mounts the sessions view with a given row set (Portrait rows - the only
 *  style, todo 604). */
export async function mountSessionsList(
  page: Page,
  sessions: Instance[],
  extra: InvokeMap = {},
): Promise<void> {
  await mountView(page, {
    view: "sessions",
    invoke: { ...SESSIONS_BASE_INVOKE, list_instances: sessions, get_active_sessions: sessions, ...extra },
  });
  // Unscoped `li`, not `li[data-session-id]`: a session inside the (default-
  // collapsed) Closing segment renders no visible session row at all, only
  // the group-header `li` - see close-teardown's torn-down-session case.
  await page.locator("#sessions-list li").first().waitFor();
}

export interface SessionsLayoutOptions {
  /** Add the `.view-header` band (back button, title, dial host, kebab). */
  header?: boolean;
  /** Open Preview's window instead of leaving it closed. */
  openPanel?: boolean;
  /** Accepted for older callers; the FAB always mounts now, since Preview
   *  lives in its windows. */
  fab?: boolean;
}

/** Rebuilds `.sessions-layout` from template.ts markup and mounts the chat
 *  pane's FAB, whose windows host Preview: the sessions view is not the
 *  default route and booting it needs a long tail of mocks. The stylesheet is
 *  global, so the real cascade applies. Call {@link mountView} (with
 *  `list_previews` mocked) first. Exposes `window.__fab` and
 *  `window.__preview` for specs that drive them directly. */
export async function mountSessionsLayout(page: Page, opts: SessionsLayoutOptions = {}): Promise<void> {
  const cfg = {
    header: opts.header ?? false,
    openPanel: opts.openPanel ?? false,
  };
  await page.evaluate(async (o) => {
    const pv = await import("/views/sessions/preview-panel.ts");
    const { mountFabDial } = await import("/views/sessions/fab-dial.ts");

    const view = document.createElement("div");
    view.className = "view view-sessions";
    if (o.header) view.setAttribute("data-mobile-pane", "chat");
    view.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column;z-index:9999";
    const header = o.header
      ? `<div class="view-header">
        <h2>Chats</h2>
        <span id="usage-dial-host"></span>
        <button class="icon-btn more-btn" id="viewMoreBtn"><i class="ph ph-dots-three-vertical"></i></button>
      </div>`
      : "";
    view.innerHTML = `${header}
      <div class="view-body sessions-layout" style="flex:1">
        <main class="session-pane" id="session-pane"></main>
      </div>`;
    document.body.appendChild(view);

    const fab = mountFabDial(view.querySelector<HTMLElement>("#session-pane")!, {
      onCode: () => {},
      mountPreview: pv.mountPreviewTab,
    });
    fab.setSessionScope("sess-1", "/proj");
    const controller = fab.previewController();
    if (o.openPanel) controller.open();
    const w = window as unknown as Record<string, unknown>;
    w.__fab = fab;
    w.__preview = controller;
  }, cfg);
}

/** Write a PNG of a mounted view (or one element) to
 *  `.for_bepy/screenshots/<session-id>/<label>.png`, so showing Joe a visual
 *  change needs no throwaway spec. Returns and logs the path. */
export async function capture(
  target: Page | Locator,
  label: string,
  opts: { fullPage?: boolean } = {},
): Promise<string> {
  const dir = shotDir();
  const file = path.join(dir, `${label.replace(/[^a-z0-9._-]+/gi, "-")}.png`);
  if ("setViewportSize" in target) {
    await target.screenshot({ path: file, fullPage: opts.fullPage ?? false });
  } else {
    await target.screenshot({ path: file });
  }
  console.log(`[capture] ${file}`);
  return file;
}

// The session pane slides in over --motion-base; geometry sampled mid-slide is
// offset by the remaining translateX, so wait for the transform to settle
// ("none", or an identity matrix with zero translation).
export async function waitForPaneSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const pane = document.querySelector(".session-pane");
    if (!pane) return false;
    const t = getComputedStyle(pane).transform;
    return t === "none" || new DOMMatrix(t).m41 === 0;
  });
}

// .oc-reset-pop fades/scales in over a 200ms CSS transition (overlay.css) - a
// box read mid-transition gives a smaller, timing-dependent width, which is
// the real cause of the reset-popup containment flake under parallel workers.
// Poll via rAF until the width holds steady for 3 frames (transition settled).
export async function waitForStableBox(page: Page, selector: string): Promise<void> {
  await page.evaluate((sel) => {
    return new Promise<void>((resolve) => {
      const el = document.querySelector(sel) as HTMLElement;
      let last = el.getBoundingClientRect().width;
      let stableFrames = 0;
      function check() {
        const cur = el.getBoundingClientRect().width;
        if (Math.abs(cur - last) < 0.01) {
          stableFrames++;
          if (stableFrames >= 3) return resolve();
        } else {
          stableFrames = 0;
        }
        last = cur;
        requestAnimationFrame(check);
      }
      requestAnimationFrame(check);
    });
  }, selector);
}

export interface Box { x: number; y: number; right: number; bottom: number }

export function boxesOverlap(a: Box, b: Box): boolean {
  return !(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y);
}

/** Asserts two locators' boxes do not overlap, converting Playwright's
 *  x/y/width/height boundingBox into the right/bottom shape {@link boxesOverlap} takes. */
export async function expectSeparated(a: Locator, b: Locator): Promise<void> {
  const boxA = await a.boundingBox();
  const boxB = await b.boundingBox();
  expect(boxA, "first locator has no layout box").not.toBeNull();
  expect(boxB, "second locator has no layout box").not.toBeNull();
  const toBox = (r: { x: number; y: number; width: number; height: number }): Box =>
    ({ x: r.x, y: r.y, right: r.x + r.width, bottom: r.y + r.height });
  expect(
    boxesOverlap(toBox(boxA!), toBox(boxB!)),
    `${JSON.stringify(boxA)} overlaps ${JSON.stringify(boxB)}`,
  ).toBe(false);
}

/** `image` is optional: omit it for a plain text turn. */
export function userMsg(text: string, image?: string): unknown {
  const content: unknown[] = [{ type: "text", text }];
  if (image) content.push({ type: "image", mime: "image/png", data: image });
  return { type: "user_message", content, timestamp: 0, remote_echo: false, is_meta: false, author_session_id: null };
}

export function assistantMsg(text: string): unknown {
  return { type: "assistant_message", content: [{ type: "text", text }], streaming: false, timestamp: 0 };
}

/** Opens the command palette with Ctrl+Shift+P (the desktop has no three-dots
 *  button) and types `label` into its search box. */
export async function openPaletteFor(page: Page, label: string): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.locator(".cp-overlay .cp-input").fill(label);
}

/** The palette row titled exactly `label`, runnable or not. */
export const paletteRow = (page: Page, label: string): Locator =>
  page.locator(".cp-overlay .cp-row").filter({ has: page.locator(".cp-title", { hasText: new RegExp(`^${label}$`) }) });

/** Runs the palette command titled `label` from the header button, as a click. */
export async function runPaletteCommand(page: Page, label: string): Promise<void> {
  await openPaletteFor(page, label);
  await paletteRow(page, label).click();
}

/** Invokes every callback registered via mocked `event.listen(name, cb)` for
 *  `name` (e.g. `chat:${sessionId}`), once per payload, in order. */
export async function fireEvent(page: Page, name: string, payloads: unknown[]): Promise<void> {
  for (const payload of payloads) {
    await page.evaluate(
      ({ name, payload }) => {
        const w = window as unknown as {
          __ccListeners: Map<string, Set<(e: { payload: unknown }) => void>>;
        };
        w.__ccListeners.get(name)?.forEach((cb) => cb({ payload }));
      },
      { name, payload },
    );
  }
}
