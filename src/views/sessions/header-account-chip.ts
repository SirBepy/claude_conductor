// The account chip a group main chat's header carries (docs/architecture/project-groups.md,
// step 6). Pure markup so it unit-tests without a DOM; the colours and icon badge are the
// shared account chip's (shared/account-chip.ts), drawn smaller and not clickable: moving a
// chat to another account stays in the statusbar's chip, and while that one is on screen this
// one is hidden (session-header.css).

import { escapeHtml } from "../../shared/escape-html";
import { accountIconBadgeHtml, type AccountChipInfo } from "../../shared/account-chip";
import "../../shared/account-chip.css";

export function headerAccountChipHtml(acc: AccountChipInfo | null): string {
  if (!acc) return "";
  const label = acc.label.trim();
  if (!label) return "";
  const shown = label.charAt(0).toUpperCase() + label.slice(1);
  return (
    `<span class="account-chip header-account-chip" style="--acc:${escapeHtml(acc.colour)}" ` +
      `title="${escapeHtml(`Billed to ${shown}`)}">` +
      `${accountIconBadgeHtml(acc)}<span class="header-account-name">${escapeHtml(shown)}</span>` +
    `</span>`
  );
}
