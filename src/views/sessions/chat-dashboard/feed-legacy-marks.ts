// The keys Joe removed from the old Waiting on you and Result cards, kept in localStorage per chat
// under `cc.dashWaitingDismissed` before the Feed kept its marks in the daemon (`feed_mark`). Each
// chat's keys go up once and are then deleted (docs/chat-dashboard-feed-spec.md section 8); nothing
// here is written any more.

const KEY = "cc.dashWaitingDismissed";
/** Chats whose keys already went up, from the build that kept the old store after the upload. */
const UPLOADED_KEY = "cc.dashFeedUploaded";
const MAX_CHATS = 100;

type Store = Record<string, { at: number; keys: string[] }>;

function read(): Store {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Store) : {};
  } catch {
    return {};
  }
}

function uploaded(): string[] {
  try {
    const done = JSON.parse(localStorage.getItem(UPLOADED_KEY) ?? "[]") as unknown;
    return Array.isArray(done) ? (done as string[]) : [];
  } catch {
    return [];
  }
}

/** Removes the chat's entry; a blocked or full storage just leaves it for the next load. */
function forget(sessionId: string): void {
  const all = read();
  if (!(sessionId in all)) return;
  delete all[sessionId];
  try {
    if (Object.keys(all).length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* blocked storage: the entry stays and is dropped on a later load */
  }
}

/** The keys (dashboard-model.ts waitingKey) still to go up for this chat. A chat whose keys went up
 *  under the earlier build (its row is in `cc.dashFeedUploaded`) uploads nothing: Joe may have
 *  brought a row back with the eye since, and sending the old key again would dismiss it. */
export function feedPending(sessionId: string | null | undefined): string[] {
  if (!sessionId) return [];
  if (uploaded().includes(sessionId)) {
    forget(sessionId);
    return [];
  }
  const keys = read()[sessionId]?.keys;
  return Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : [];
}

/** The chat's keys reached the daemon: delete them here. */
export function markFeedUploaded(sessionId: string): void {
  forget(sessionId);
  try {
    const list = uploaded();
    if (!list.includes(sessionId)) localStorage.setItem(UPLOADED_KEY, JSON.stringify([...list, sessionId].slice(-MAX_CHATS)));
  } catch {
    /* blocked storage: the chat has no entry left to upload anyway */
  }
}
