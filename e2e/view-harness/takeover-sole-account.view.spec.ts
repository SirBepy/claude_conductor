// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-11-25 (an Endpoint account's provider balance and counted tokens now show in the Change account picker and the overlay): this spec has no Endpoint account, so nothing it asserts changed, and it passes.
// Reviewed 2026-11-23: Endpoint accounts and the Models & providers page do not change what this spec asserts.
// Reviewed 2026-11-16 (chat heads, pc-1769): the sidebar segments are gone, so an external chat is a head in the stack and there is no group to expand.
// Reviewed 2026-11-15: the account picker rows gained a trailing limit status (change-account-modal.ts); picking, key trapping and the sole-account path this spec drives are unchanged, and it passes.
// Reviewed 2026-11-13: openChangeAccountModal still resolves a bare id (autoPickSole unchanged); the subs switch is only in openChangeAccountForChat.
import { test, expect } from "@playwright/test";
// asserts: src/views/sessions/active-session-takeover.ts, src/shared/change-account-modal.ts
import { invokeCalls, mountSessionsList, sessionInstance } from "./harness";

// Todo 959: with ONE account registered, "Take Over" on a manual (external)
// session must skip the "Take over as which account?" picker. That picker
// renders a sole account as an inert chip, so as a gate it had nothing to
// click and Enter did nothing - the takeover could never happen.

const MANUAL = sessionInstance({ session_id: "ext-1", pid: 4242, name: "Terminal chat", kind: "external" });
const SOLE = { id: "acc-1", label: "personal", icon: "user", colour: "#8b5cf6" };

test("Take Over with a single account goes straight to takeover_manual, no account picker", async ({ page }) => {
  await mountSessionsList(page, [MANUAL], {
    list_accounts: [SOLE],
    takeover_manual: null,
    load_history_page: { events: [], oldest_seq: 0, newest_seq: 0, has_more: false },
    list_slash_commands: [],
    get_git_dirty: null,
  });
  await page.locator(`#sessions-list li[data-session-id="ext-1"]`).click();

  await page.locator("#session-pane .takeover-btn").click();
  await page.locator(".app-confirm-ok").click();

  await expect
    .poll(async () => (await invokeCalls(page)).filter((c) => c.cmd === "takeover_manual").map((c) => c.args))
    .toEqual([{ manualPid: 4242, accountId: "acc-1" }]);
  await expect(page.locator(".cam-modal-card")).toHaveCount(0);
});
