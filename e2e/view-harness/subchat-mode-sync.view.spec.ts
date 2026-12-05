// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (phone reads for the dashboard: background re-reads and new phone transport rows): nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-02 (merged Plan card): a main chat's finished features are the Plan card's Done tab and an answered question can be corrected; what this spec asserts is unchanged and it passes.
// Reviewed 2026-12-02 (the global stream's resume probe waits while the phone's tunnel says no path works): this spec asserts only the subchat mode sync frames, and it passes.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-25 (the global stream gained the provider-usage-changed event): this spec asserts only the subchat mode sync frames, and it passes.
// Reviewed 2026-11-16 (chat heads, pc-1769): the sidebar rows, group headers and red dots became chat heads; the Main chats group is the head kind "main".
// Reviewed 2026-11-12 (the /close quick-reply chip and the close-failed state are removed from the sessions list, hover card and chat chrome): nothing this spec asserts changed. It passes.
// asserts: src/views/sessions/permission-modal/index.ts, src/views/sessions/permission-modal/gating.ts, src/shared/global-stream.ts
import { test, expect, type Page } from "@playwright/test";
import { fireEvent, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

// First real run: after a respawn, the successor had "Use subchats" in chat-config and
// list_subchats_on named it, yet the sidebar kept it under Input Needed with a model
// battery until a reload, because each window reads the set of mode-on chats once at
// boot. A flip made on the phone or in a second window had the same gap. The daemon
// now nudges every client ("subchats-on-changed") and the window re-reads the set.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 393, height: 852 };
const CWD = "C:/Projects/cv-site";
type Over = Parameters<typeof sessionInstance>[0];
const chat = (id: string, name: string, pid: number, over: Over = {}) =>
  sessionInstance({ session_id: id, name, pid, cwd: CWD, ...over });

/** Mounts with a stand-in daemon whose set of mode-on chats can change after boot. */
async function mount(page: Page, size: { width: number; height: number }, sessions: unknown[], on: string[]): Promise<void> {
  await page.setViewportSize(size);
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: sessions,
      get_active_sessions: sessions,
      list_subchats_on: on,
      get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
      load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
      context_status: { model: "claude-opus-5", window: 1_000_000, occupancy: 340_000, remaining: 660_000, pct_used: 34, pct_left: 66 },
    },
  });
  await page.evaluate(({ rows, set }) => {
    const w = window as unknown as {
      __TAURI__: { core: { invoke: (c: string, a?: unknown) => Promise<unknown> } };
      __rows: unknown[];
      __on: string[];
    };
    w.__rows = rows;
    w.__on = set;
    const orig = w.__TAURI__.core.invoke;
    w.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "list_instances" || cmd === "get_active_sessions") return Promise.resolve(w.__rows);
      if (cmd === "list_subchats_on") return Promise.resolve(w.__on);
      return orig(cmd, args);
    };
  }, { rows: sessions, set: on });
  await page.locator("#sessions-list li.chat-head[data-session-id]").first().waitFor();
  await page.waitForTimeout(250);
}

async function daemonNow(page: Page, rows: unknown[], on: string[]): Promise<void> {
  await page.evaluate(({ r, s }) => {
    const w = window as unknown as { __rows: unknown[]; __on: string[] };
    w.__rows = r;
    w.__on = s;
  }, { r: rows, s: on });
}

const row = (page: Page, id: string) => page.locator(`#sessions-list li[data-session-id="${id}"]`);
/** What a head is: "main" for a Use-subchats chat, "chat" for any other, null when it has no head. */
const headKind = (page: Page, id: string) =>
  page.evaluate((sid) => document.querySelector(`#sessions-list li[data-session-id="${sid}"]`)?.getAttribute("data-head-kind") ?? null, id);

for (const [label, size] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test.describe(`view-harness / the set of mode-on chats follows the daemon (${label})`, () => {
    test("a respawn successor that inherited the mode becomes a main head without a reload", async ({ page }) => {
      const pred = chat("pred", "CV redesign", 101);
      await mount(page, size, [pred], ["pred"]);
      await expect.poll(() => headKind(page, "pred")).toBe("main");

      // The successor appears, asking, with the mode already in the daemon's chat-config.
      const next = chat("next", "CV redesign", 102, { busy: false, awaiting: "question", successor_of: "pred" });
      await daemonNow(page, [next], ["next"]);
      await fireEvent(page, "instances-changed", [null]);
      await expect(row(page, "next")).toHaveCount(1);
      // Nothing told the window the mode set changed: it draws the head as an ordinary chat.
      expect(await headKind(page, "next")).not.toBe("main");

      // The daemon's nudge makes the window re-read the set.
      await fireEvent(page, "subchats-on-changed", [{}]);
      await expect.poll(() => headKind(page, "next")).toBe("main");
    });

    test("a flip made on another surface reaches this window, on and off", async ({ page }) => {
      const a = chat("chat-a", "Chat A", 101);
      const b = chat("chat-b", "Chat B", 102);
      await mount(page, size, [a, b], []);
      expect(await headKind(page, "chat-a")).not.toBe("main");

      await daemonNow(page, [a, b], ["chat-a"]);
      await fireEvent(page, "subchats-on-changed", [{}]);
      await expect.poll(() => headKind(page, "chat-a")).toBe("main");
      expect(await headKind(page, "chat-b")).not.toBe("main");

      await daemonNow(page, [a, b], []);
      await fireEvent(page, "subchats-on-changed", [{}]);
      await expect.poll(() => headKind(page, "chat-a")).not.toBe("main");
    });
  });
}
