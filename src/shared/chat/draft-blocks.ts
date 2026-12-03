// What a message box's draft turns into on send, and back. Every box builds its blocks here, so a
// file attached anywhere reaches Claude in the same shape.
import type { ContentBlock } from "../../types/ipc.generated";
import { imageMimeFromPath } from "../image-mime";
import type { Attachment, PastedBlock } from "./composer-attachments";

/** Typed text, then pasted-text sentinels (the chat renderer collapses them into a chip, so the
 *  wall of text never shows in the message), then one <file:…> mention per attachment. */
export function draftBlocks(
  text: string,
  attachments: readonly Attachment[],
  pastedBlocks: readonly PastedBlock[],
  voiceUsed: boolean,
): ContentBlock[] {
  let fullText = text;
  for (const b of pastedBlocks) {
    const nonce = Math.random().toString(36).slice(2, 10);
    const wrapped = `<pasted-log id="${nonce}" name="${b.name}">\n${b.text}\n</pasted-log:${nonce}>`;
    fullText += (fullText ? "\n\n" : "") + wrapped;
  }
  // Mark voice-dictated messages so the model reads them charitably (homophones,
  // transcription noise); the renderer collapses this into a mic chip.
  if (voiceUsed) fullText += (fullText ? "\n" : "") + "<voice-input/>";
  const blocks: ContentBlock[] = [];
  if (fullText) blocks.push({ type: "text", text: fullText });
  for (const a of attachments) {
    blocks.push({
      type: "text",
      text: a.path ? `<file:${a.path}::${a.filename}>` : "[attachment dropped - paste_attachment IPC not available]",
    });
  }
  return blocks;
}

/** A sent message taken apart into the draft it came from, for a box that offers it again.
 *  The attachments carry their path only; `ComposerAttachments.reopen` reads the bytes. */
export function parseDraft(message: string): { text: string; attachments: Attachment[]; pastedBlocks: PastedBlock[] } {
  const attachments: Attachment[] = [];
  const pastedBlocks: PastedBlock[] = [];
  const text = message
    // Pasted text first: it may itself quote a file mention.
    .replace(/<pasted-log id="(\w+)" name="([^"]*)">\n?([\s\S]*?)\n?<\/pasted-log:\1>/g, (_, _id: string, name: string, body: string) => {
      pastedBlocks.push({ name, text: body });
      return "";
    })
    .replace(/<file:(.+?)(?:::(.+?))?>/g, (_, path: string, name?: string) => {
      const filename = name ?? path.split(/[\\/]/).pop() ?? path;
      attachments.push({ mime: imageMimeFromPath(path) ?? "application/octet-stream", data: "", path, filename });
      return "";
    })
    .replace(/<voice-input\/>/g, "")
    .trim();
  return { text, attachments, pastedBlocks };
}
