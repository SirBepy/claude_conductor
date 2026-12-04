// Why a chat cannot become a main chat, for the disabled tooltip of "Turn into
// main chat". The daemon enforces the same rule when the mode is set
// (`daemon/subchats/mod.rs::API_CREDIT_REFUSAL`), which is the real gate: this
// only keeps the menu from offering what the daemon would refuse.

import { getCachedAccount } from "../../shared/accounts-cache";
import { isApiCreditAccount } from "../../shared/account-chip";

export const SUBCHATS_API_CREDIT_REASON =
  "Subchats are not available on an API-credit account, since every sub would spend its credit. Switch this chat to a subscription account first.";

/** The model and effort a main chat runs on: its own model always, its own
 *  effort when already high or better, else high. Twin of `subchats::main_launch`
 *  in the daemon, which applies the same rule when the mode is flipped on a live
 *  chat; a draft applies it itself so its chips show what the first spawn will
 *  actually use. */
export function mainChatLaunch(model: string, effort: string): { model: string; effort: string } {
  return {
    model,
    effort: effort === "high" || effort === "xhigh" || effort === "max" ? effort : "high",
  };
}

/** The reason the mode cannot be turned on for a chat running under
 *  `accountId`, or undefined when it can. An account missing from the cache
 *  (not loaded yet, or a peer's) passes: unknown never blocks, and the daemon
 *  decides on the real flip. */
export function subchatsBlockedReason(accountId: string | null | undefined): string | undefined {
  return isApiCreditAccount(getCachedAccount(accountId ?? null)) ? SUBCHATS_API_CREDIT_REASON : undefined;
}
