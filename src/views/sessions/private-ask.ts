// The private read-only "ask" chat (a thread that runs the read-only Ask sidecar,
// daemon/methods/answers.rs and ask/) is switched off: Joe found it too complicated and
// a read-only chat is not worth it. The thread surface it opened, the dashboard's Answers
// card, was removed with the Feed (docs/chat-dashboard-feed-spec.md, step 4), so nothing
// listens for a question card's Ask any more. The Ask button and its event stay, behind
// this one flag, for the chat's return as a regular subchat (todo
// pc-1831-bring-back-the-ask-chat-as-a-regular-subchat).

const PRIVATE_ASK_SWITCHED_OFF = true;

/** `window.__ccPrivateAsk = true` turns the private ask chat back on for a spec of
 *  its thread UI. It is never set by the app and never persisted. */
export function privateAskEnabled(): boolean {
  return !PRIVATE_ASK_SWITCHED_OFF || (globalThis as { __ccPrivateAsk?: boolean }).__ccPrivateAsk === true;
}
