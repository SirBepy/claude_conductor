// Which keystrokes a prompt card may act on. Cards listen on `document` (their
// shortcuts work with nothing focused), so every such listener asks this first.

import { isFormControlElement } from "../../../shared/text-entry";

/** True when the key belongs to something outside the card: a text box or other
 *  control that has focus elsewhere, or a handler there that already took it. */
export function isKeyForElsewhere(e: KeyboardEvent, host: HTMLElement): boolean {
  const target = e.target;
  if (target instanceof Node && host.contains(target)) return false;
  return e.defaultPrevented || isFormControlElement(target);
}
