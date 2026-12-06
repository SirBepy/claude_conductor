/** The PC no longer held the question an answer was for (answered elsewhere, or expired),
 *  so it took nothing. Only the phone's transport throws it, and only to a caller that
 *  asked with `requireOpen`. Its own module so the card can tell it apart without
 *  importing the transport. */
export class PromptClosedError extends Error {
  constructor() {
    super("the question was already closed on the PC");
    this.name = "PromptClosedError";
  }
}

export function isPromptClosedError(err: unknown): boolean {
  return err instanceof PromptClosedError;
}
