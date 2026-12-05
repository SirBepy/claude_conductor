// Pagination / chain-hop half of event-store.ts's session cache (todo 862's
// follow-up note - the delivery half was already split into
// event-store-delivery.ts; this is the other cohesive unit named there),
// same composition shape as EvictionPolicy (ai_todo 196) and DeliveryPolicy
// (todo 862) - see event-store.ts's file header and CacheEntry for the
// shared shape.

import type { ChatEvent, HistoryPage } from "../../types/ipc.generated";
import { invoke } from "../ipc";
import { isRemote } from "../transport";
import { CHAIN_DIVIDER_KIND } from "./chat-classifiers";
import { visibleEventSigs } from "./chat-transcript-sig";
import type { CacheEntry, TailListener } from "./event-store";
import { touchAccess } from "./event-store-eviction";
import { ATTACHMENT_SIG, type DeliveryPolicy } from "./event-store-delivery";
import { loadCachedPage, saveCachedPage } from "./history-page-cache";

// Page size counts AssistantMessage events only, plus every user/tool/turn
// event between them, capped at MAX_PAGE_EVENTS - see read_page in
// src-tauri/src/chat/history_page.rs.
const DESKTOP_PAGE_SIZE = 10;
/** The phone's first page is smaller: a page is 200+ events with their tool rows
 *  and crosses the tunnel as one body, so fewer messages means a first paint in
 *  seconds on a slow link. Older messages come in by scrolling up, as always. */
const PHONE_PAGE_SIZE = 5;
/** Message count of the newest page a chat open (or a background prefetch) asks for. */
export function initialPageSize(): number {
  return isRemote() ? PHONE_PAGE_SIZE : DESKTOP_PAGE_SIZE;
}
const OLDER_PAGE_SIZE = 10;
const MAX_EMPTY_PAGES_SKIPPED = 8;

/** Boundary row marking where a `/respawn` predecessor's transcript ends. */
function chainDividerEvent(predecessorId: string): ChatEvent {
  return { type: "notification", kind: CHAIN_DIVIDER_KIND, body: predecessorId };
}

/** Owns pagination/chain-walk for a session cache, composed the same way
 * EvictionPolicy/DeliveryPolicy are. Injected with an `ensureListener`
 * callback (loadInitial must arm the live listener before/while fetching the
 * page) and a `makeEntry` callback (loadInitial/subscribeTranscriptTail can
 * both be the first touch of a session) rather than owning either itself. */
export class PaginationPolicy {
  constructor(
    private cache: Map<string, CacheEntry>,
    private delivery: DeliveryPolicy,
    private ensureListener: (sessionId: string) => Promise<void>,
    private makeEntry: () => CacheEntry,
  ) {}

  /** The page load running per chat. */
  private loading = new WeakMap<CacheEntry, Promise<ChatEvent[]>>();
  /** The background re-read behind a cache-painted load, per chat. */
  private revalidating = new WeakMap<CacheEntry, Promise<void>>();
  /** Counts the full page reads begun per chat, so a read that one overtook
   *  knows its page is stale. Counted where the read begins, not where it is
   *  asked for: a load queued behind a cached paint begins after its re-read. */
  private loads = new WeakMap<CacheEntry, number>();
  private beforePage: ((sessionId: string) => Promise<unknown> | null) | null = null;

  setBeforePage(fn: (sessionId: string) => Promise<unknown> | null): void {
    this.beforePage = fn;
  }

  private loadCount(entry: CacheEntry): number {
    return this.loads.get(entry) ?? 0;
  }

  /** A page of the newest messages. Not `async`: with nothing to wait for, a
   *  recovery lands as soon as its read does. */
  private readTail(sessionId: string, cwd?: string): Promise<HistoryPage> {
    const args: { sessionId: string; cwd?: string; messageLimit: number } = {
      sessionId,
      messageLimit: initialPageSize(),
    };
    if (cwd) args.cwd = cwd;
    const read = (): Promise<HistoryPage> => invoke<HistoryPage>("load_history_page", args);
    const wait = this.beforePage?.(sessionId);
    return wait ? wait.then(read) : read();
  }

  /**
   * Fetch the last `INITIAL_PAGE_SIZE` messages for `sessionId` and attach
   * the live listener. Idempotent: subsequent calls return the cached array
   * without re-fetching. Returns the live (mutable internal) event array.
   *
   * One load per chat at a time, since two side by side each stack their page on
   * the other's: callers share the running one, a forced re-read waits its turn.
   */
  loadInitial(sessionId: string, cwd?: string, opts?: { force?: boolean }): Promise<ChatEvent[]> {
    const known = this.cache.get(sessionId);
    const next = (): Promise<ChatEvent[]> => this.loadPage(sessionId, cwd, opts);
    // A cache hit reads no page, so it never waits for one.
    if (!opts?.force && known?.initialLoaded && known.pageSessionId !== null) return next();
    const running = known && this.loading.get(known);
    if (running && !opts?.force) return running;
    const run = running ? running.then(next, next) : next();
    const entry = this.cache.get(sessionId)!;
    this.loading.set(entry, run);
    const done = (): void => {
      if (this.loading.get(entry) === run) this.loading.delete(entry);
    };
    void run.then(done, done);
    return run;
  }

  private async loadPage(sessionId: string, cwd?: string, opts?: { force?: boolean }): Promise<ChatEvent[]> {
    let entry = this.cache.get(sessionId);
    // `pageSessionId` is set only by a page that actually arrived. A chat
    // opened before its transcript exists (a /respawn successor is selected
    // the moment it spawns) fails its first fetch; without the retry it would
    // never learn it has older history or a predecessor (todo 1122).
    if (entry?.initialLoaded && !opts?.force && entry.pageSessionId !== null) {
      touchAccess(entry);
      await this.ensureListener(sessionId);
      return entry.events;
    }
    if (!entry) {
      entry = this.makeEntry();
      this.cache.set(sessionId, entry);
    }
    touchAccess(entry);
    await this.ensureListener(sessionId);
    // Phone: paint the persisted page at once and revalidate behind it. Not on
    // `force` - that caller (chat-resync) distrusts the cache by definition.
    // Nor over what a failed first load left held: the saved page repeats those
    // live events, and both would show. Events held before any load are newer.
    const repeats = !!entry.initialLoaded && entry.events.length > 0;
    const cached = !opts?.force && isRemote() && !repeats ? loadCachedPage(sessionId) : null;
    if (cached) {
      entry.events = [...cached.events, ...entry.events];
      entry.oldestSeq = cached.oldestSeq;
      entry.pageSessionId = sessionId;
      entry.pageHasMore = cached.hasMore;
      entry.chainNextId = cached.continuesFrom;
      entry.hasMore = entry.pageHasMore || entry.chainNextId !== null;
      entry.initialLoaded = true;
      const revalidation = this.revalidateCached(sessionId, entry, cwd).finally(() => {
        if (this.revalidating.get(entry) === revalidation) this.revalidating.delete(entry);
      });
      this.revalidating.set(entry, revalidation);
      return entry.events;
    }
    try {
      const wait = this.beforePage?.(sessionId);
      if (wait) await wait;
      const args: { sessionId: string; cwd?: string; messageLimit: number } = {
        sessionId,
        messageLimit: initialPageSize(),
      };
      if (cwd) args.cwd = cwd;
      // Snapshot the live events that exist BEFORE fetching the authoritative
      // JSONL page. Everything already buffered is either covered by the page
      // (claude has written it to the transcript) or a synthetic echo we added
      // optimistically (pushSynthetic) - the page is the source of truth for
      // all of it. Keep only events that streamed in DURING/AFTER the fetch,
      // identified by object identity rather than timestamp.
      //
      // Why not timestamp: the live `-p` stream carries no timestamp and JSONL
      // timestamps are ISO strings the parser leaves as 0, so the old
      // timestamp filter compared garbage - the synthetic user message (real
      // Date.now() ms) always passed and got re-appended on top of its JSONL
      // copy, duplicating + reordering messages on chat reload (ai_todo 65).
      const liveBefore = new Set(entry.events);
      this.loads.set(entry, this.loadCount(entry) + 1);
      const page = await invoke<HistoryPage>("load_history_page", args);
      if (isRemote()) saveCachedPage(sessionId, page);
      const liveAfterPage = entry.events.filter((ev) => !liveBefore.has(ev));
      entry.events = [...page.events, ...liveAfterPage];
      entry.oldestSeq = Number(page.oldest_seq);
      entry.pageSessionId = sessionId;
      entry.pageHasMore = page.has_more;
      entry.chainNextId = page.continues_from ?? null;
      entry.hasMore = entry.pageHasMore || entry.chainNextId !== null;
    } catch {
      /* tolerate absence (no JSONL yet for brand-new sessions) */
    }
    entry.initialLoaded = true;
    return entry.events;
  }

  /**
   * Re-read the authoritative JSONL transcript tail and recover any committed
   * message the live channel never delivered. The daemon->app notifier is lossy
   * (drops frames under backpressure - see project_daemon_notifier_broadcast_lossy),
   * so a turn that completed while this session was backgrounded can be absent
   * from the cache even though the sidebar marked it "done" (that status rides a
   * separate, more reliable channel). loadInitial is deliberately idempotent and
   * will NOT refetch once cached, so without this a reopened session shows the
   * stale cache until a manual refresh. This always hits the page and self-heals.
   *
   * Recovered events are appended in transcript order and pushed through the
   * normal subscriber path so an open renderer paints them. Double-render-safe:
   * only events whose content signature is absent from the cache are recovered.
   * A finalized assistant whose text matches a cached streaming partial counts
   * as already present (the partial covers its finalized form). No-op until
   * initialLoaded unless `opts.force`, which delegates to a full `loadInitial`
   * since there is nothing to diff against before the first load.
   */
  async reconcileLatest(sessionId: string, cwd?: string, opts?: { force?: boolean }): Promise<void> {
    const entry = this.cache.get(sessionId);
    if (!entry || !entry.initialLoaded) {
      if (!opts?.force) return;
      await this.loadInitial(sessionId, cwd, { force: true });
      return;
    }
    touchAccess(entry);
    // Never beside a full load: the load would stack its page on what this read
    // recovered, and the same message would show twice.
    let page: HistoryPage;
    for (;;) {
      const running = this.loading.get(entry) ?? this.revalidating.get(entry);
      if (running) {
        await running.then(() => {}, () => {});
        continue;
      }
      const before = this.loadCount(entry);
      try {
        page = await this.readTail(sessionId, cwd);
      } catch (err) {
        // Shares this path with "no transcript yet", so a brand-new session
        // warns briefly - worth it now the recovery heartbeat depends on it.
        console.warn(`[event-store] reconcileLatest(${sessionId}) failed`, err);
        return;
      }
      if (this.loadCount(entry) === before) break;
    }
    if (isRemote()) saveCachedPage(sessionId, page);
    this.applyTailPage(entry, page);
  }

  /** Background half of a cache-painted loadInitial. A page whose oldest event
   * is already cached continues the cached window, so it only appends what is
   * new, through the same diff as reconcileLatest, and nothing on screen moves.
   * Any other page means more happened than one page holds (sharing a later
   * event like a repeated "ok" would still leave a gap): the cache is replaced
   * and the tail watchers see messages the renderer never painted, which sends
   * it through chat-resync's full rebuild. The cached oldestSeq is kept on the
   * append path: the cached events older than the page start there. */
  private async revalidateCached(sessionId: string, entry: CacheEntry, cwd?: string): Promise<void> {
    const liveBefore = new Set(entry.events);
    const before = this.loadCount(entry);
    let page: HistoryPage;
    try {
      page = await this.readTail(sessionId, cwd);
    } catch {
      return; // Offline: the cached page stays up, the heartbeat retries.
    }
    saveCachedPage(sessionId, page);
    // A forced load that started meanwhile replaces the cache itself.
    if (this.cache.get(sessionId) !== entry || this.loadCount(entry) !== before) return;
    const cachedSigs = new Set<string>();
    for (const ev of liveBefore) {
      const s = this.delivery.sigOf(ev);
      if (s !== null) cachedSigs.add(s);
    }
    const pageSigs = page.events.map((ev) => this.delivery.sigOf(ev)).filter((s): s is string => s !== null);
    if (pageSigs.length === 0 || cachedSigs.has(pageSigs[0]!)) {
      this.applyTailPage(entry, page);
      return;
    }
    const liveAfterPage = entry.events.filter((ev) => !liveBefore.has(ev));
    entry.events = [...page.events, ...liveAfterPage];
    entry.oldestSeq = Number(page.oldest_seq);
    entry.pageSessionId = sessionId;
    entry.pageHasMore = page.has_more;
    entry.chainNextId = page.continues_from ?? null;
    entry.hasMore = entry.pageHasMore || entry.chainNextId !== null;
    const tailSigs = visibleEventSigs(page.events);
    entry.tailWatchers.forEach((fn) => {
      try { fn(tailSigs); } catch { /* ignore */ }
    });
  }

  /** Append the page events the cache lacks and feed the tail watchers. */
  private applyTailPage(entry: CacheEntry, page: HistoryPage): void {
    const have = new Set<string>();
    for (const ev of entry.events) {
      const s = this.delivery.sigOf(ev);
      if (s !== null) {
        have.add(s);
      } else if (ev.type === "assistant_message") {
        // Streaming partial: its accumulated text covers the finalized form, so
        // a matching page final isn't a fresh drop. The last partial carries the
        // full text, which equals the final's sig.
        const t = this.delivery.contentText(ev);
        if (t !== null) have.add(`a:${t}`);
      }
    }
    // Image-only messages all share one sig, so presence in `have` says nothing
    // about a second one: the page's surplus over the cache's count is what is
    // missing (the page's latest ones, since the tail is what a drop loses).
    // Both counts cover the tail window only: the cache also holds older pages
    // whose images the page never shows. The window starts at the page's first
    // event that has its own sig (the earliest cache match, so a repeated sig
    // widens the window back to the old cumulative count rather than narrowing
    // it into a duplicate). Page images before that anchor are assumed cached.
    const isAttachment = (ev: ChatEvent): boolean => this.delivery.sigOf(ev) === ATTACHMENT_SIG;
    const anchorSig = page.events
      .map((ev) => this.delivery.sigOf(ev))
      .find((s): s is string => s !== null && s !== ATTACHMENT_SIG);
    const anchorPage = anchorSig === undefined ? -1 : page.events.findIndex((ev) => this.delivery.sigOf(ev) === anchorSig);
    const anchorCache = anchorSig === undefined ? -1 : entry.events.findIndex((ev) => this.delivery.sigOf(ev) === anchorSig);
    const windowed = anchorPage >= 0 && anchorCache >= 0;
    const cachedAttachments = entry.events.slice(windowed ? anchorCache : 0).filter(isAttachment).length;
    const pageAttachments = page.events.slice(windowed ? anchorPage : 0).filter(isAttachment).length;
    const leadingAttachments = windowed ? page.events.slice(0, anchorPage).filter(isAttachment).length : 0;
    let skipAttachments = leadingAttachments + Math.min(cachedAttachments, pageAttachments);
    const missing = page.events.filter((ev) => {
      const s = this.delivery.sigOf(ev);
      if (s === ATTACHMENT_SIG) return skipAttachments-- <= 0;
      return s !== null && !have.has(s);
    });
    for (const ev of missing) {
      entry.events.push(ev);
      this.delivery.recordSig(entry, ev, "page");
      entry.subscribers.forEach((fn) => {
        try { fn(ev); } catch { /* ignore */ }
      });
    }
    // Fires even when nothing was recovered: the diff above only sees what the
    // CACHE lacks, never what a renderer failed to paint from it.
    const tailSigs = visibleEventSigs(page.events);
    entry.tailWatchers.forEach((fn) => {
      try { fn(tailSigs); } catch { /* ignore */ }
    });
  }

  /** Subscribe to the post-reconcile transcript tail (carries no event). */
  subscribeTranscriptTail(sessionId: string, fn: TailListener): () => void {
    let entry = this.cache.get(sessionId);
    if (!entry) {
      entry = this.makeEntry();
      this.cache.set(sessionId, entry);
    }
    entry.tailWatchers.add(fn);
    return () => { this.cache.get(sessionId)?.tailWatchers.delete(fn); };
  }

  /**
   * Fetch the previous page of older messages and prepend them to the cache.
   * Returns the prepended slice, or null if there is nothing more to load
   * or a load is already in flight.
   *
   * Once this chat's transcript runs out the walk hops to the chat it took over
   * from, injecting a divider and restarting the cursor at that file's EOF.
   */
  async loadOlder(sessionId: string, cwd?: string, emptyPagesSkipped = 0): Promise<ChatEvent[] | null> {
    const entry = this.cache.get(sessionId);
    if (!entry || !entry.initialLoaded) return null;
    touchAccess(entry);
    if (!entry.hasMore || entry.loadingOlder) return null;
    const hop = !entry.pageHasMore;
    const targetId = hop ? entry.chainNextId : entry.pageSessionId;
    if (!targetId) return null;
    if (!hop && entry.oldestSeq == null) return null;
    entry.loadingOlder = true;
    try {
      const args: { sessionId: string; cwd?: string; beforeSeq?: number; messageLimit: number } = {
        sessionId: targetId,
        messageLimit: OLDER_PAGE_SIZE,
      };
      if (!hop) args.beforeSeq = entry.oldestSeq as number;
      if (cwd) args.cwd = cwd;
      const page = await invoke<HistoryPage>("load_history_page", args);
      if (!page.events.length) {
        // A successor's file opens with lines that render nothing (spawn
        // prompt, attachments), so its last page can be empty and still name
        // the predecessor: hop instead of ending the walk. A predecessor that
        // was itself a fresh successor can be empty too, so keep hopping; the
        // cap only guards against a chain that loops back on itself.
        const next = !page.has_more && emptyPagesSkipped < MAX_EMPTY_PAGES_SKIPPED
          ? page.continues_from ?? null
          : null;
        entry.pageHasMore = false;
        entry.chainNextId = next;
        entry.hasMore = next !== null;
        if (next === null) return null;
        entry.loadingOlder = false;
        return await this.loadOlder(sessionId, cwd, emptyPagesSkipped + 1);
      }
      // Tag events from a predecessor's file so "Load full output" fetches
      // from that transcript, not the open chat's (todo 861). Not gated on
      // `hop`: pageSessionId is reassigned unconditionally below, so a
      // second loadOlder post-hop would otherwise look like the open chat.
      if (targetId !== sessionId) {
        for (const ev of page.events) (ev as { originSessionId?: string }).originSessionId = targetId;
      }
      // Divider goes AFTER the older events - the array is oldest-first.
      const incoming = hop ? [...page.events, chainDividerEvent(targetId)] : page.events;
      entry.events = [...incoming, ...entry.events];
      entry.oldestSeq = Number(page.oldest_seq);
      entry.pageSessionId = targetId;
      entry.pageHasMore = page.has_more;
      entry.chainNextId = page.continues_from ?? null;
      entry.hasMore = entry.pageHasMore || entry.chainNextId !== null;
      return incoming;
    } catch {
      return null;
    } finally {
      entry.loadingOlder = false;
    }
  }
}
