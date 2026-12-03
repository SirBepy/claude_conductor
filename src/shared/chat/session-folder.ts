// Which folder a chat works in, so "/" and "@" list that project's entries wherever the message
// box sits. The sessions state registers the lookup: importing it here would pull the whole
// sessions view into every box.

/** A fixed folder, or one read at each fetch for a box whose chat changes under it. */
export type ProjectDir = string | null | (() => string | null);

export const readProjectDir = (dir: ProjectDir): string | null => (typeof dir === "function" ? dir() : dir);

let lookup: (sessionId: string) => string | null = () => null;

export function setSessionFolderLookup(next: (sessionId: string) => string | null): void {
  lookup = next;
}

export function sessionFolder(sessionId: string | null): string | null {
  return sessionId ? lookup(sessionId) : null;
}
