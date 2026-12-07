// Phone: every open question is held ready, whichever chat is on screen, so opening that
// chat later paints it at once, also after the app was closed (question-store.ts). Its
// pictures are read as soon as it is raised, one at a time, behind a chat open that is in
// flight, and paused while the page is hidden.

import { afterChatOpen } from "../../../shared/chat/history-prefetch";
import { dropPromptImages, loadedLocalImage, localImagePaths, preloadLocalImage, seedLocalImage } from "./option-preview-images";
import { previewFragments, replyAsQuestion } from "./option-previews";
import { extractQuestions } from "./question-state";
import { dropKeptQuestion, keepPicture, keepQuestion, loadKeptQuestions } from "./question-store";
import type { QuestionRequestedPayload } from "./types";

/** Pictures still to read, per prompt, oldest question first. */
const waiting = new Map<string, { sessionId?: string; paths: string[] }>();
let pumping = false;

export function preloadQuestion(payload: QuestionRequestedPayload): void {
  void keepQuestion(payload);
  const reply = replyAsQuestion(payload.reply);
  const paths = localImagePaths(previewFragments([...(reply ? [reply] : []), ...(extractQuestions(payload) ?? [])]));
  if (!paths.length) return;
  waiting.set(payload.id, { sessionId: payload.session_id, paths });
  void pumpQuestionPictures();
}

/** The prompt is dead: nothing more is read for it, and what was read or kept is forgotten. */
export function forgetQuestion(promptId: string): void {
  waiting.delete(promptId);
  dropPromptImages(promptId);
  void dropKeptQuestion(promptId);
}

/** The questions kept from before the app was closed, their pictures already back in
 *  memory, so the first card painted has them. */
export async function restoreKeptQuestions(): Promise<QuestionRequestedPayload[]> {
  const kept = await loadKeptQuestions();
  for (const { payload, pictures } of kept) {
    for (const p of pictures) seedLocalImage(p.path, payload.session_id, payload.id, p.url);
  }
  return kept.map((q) => q.payload);
}

/** Works the queue. A read the link drops stops the pass with the picture still
 *  queued; the next prompt read (remote prompt feed) calls this again. */
export async function pumpQuestionPictures(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      await afterChatOpen();
      if (document.visibilityState === "hidden") return;
      const next = waiting.entries().next().value;
      if (!next) return;
      const [promptId, entry] = next;
      const read = await preloadLocalImage(entry.paths[0]!, entry.sessionId, promptId);
      // The prompt may have died, or been queued afresh, during the read.
      if (waiting.get(promptId) !== entry) continue;
      const path = entry.paths.shift()!;
      if (read) {
        const url = loadedLocalImage(path, entry.sessionId, promptId);
        if (url) void keepPicture(promptId, path, url);
        if (!entry.paths.length) waiting.delete(promptId);
        continue;
      }
      // To the back of both lines, so a picture too big for the link cannot hold the rest up.
      entry.paths.push(path);
      waiting.delete(promptId);
      waiting.set(promptId, entry);
      return;
    }
  } finally {
    pumping = false;
  }
}
