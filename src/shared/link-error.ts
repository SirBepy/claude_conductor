/** The request never got an answer (network error or silence timeout), as
 *  opposed to the PC answering with an error. Only the phone's transport throws
 *  it. Its own module so the send lane can tell it apart without importing the
 *  transport, which imports the lane. */
export class LinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkError";
  }
}

export function isLinkError(err: unknown): boolean {
  return err instanceof LinkError;
}
