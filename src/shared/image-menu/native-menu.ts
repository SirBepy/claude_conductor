// The webview's own right-click menu (Back, Refresh, Save as, Print) is never wanted in the app.
// It stays only where it does real work: text fields and selected text, for copy and paste. The
// phone page runs in a real browser, where long-press belongs to the browser.

import { isRemote } from "../transport";

const EDITABLE = 'textarea, [contenteditable]:not([contenteditable="false"]), '
  + 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]):not([type="color"]):not([type="file"])';

/** Whether the click is on the selection itself. Judged by the highlighted boxes, so a click on
 *  empty space in a big container that merely holds the selection does not count. */
function onSelectedText(t: Element, x: number, y: number): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.toString().trim() === "") return false;
  const range = sel.getRangeAt(0);
  // No layout (jsdom) means no boxes to hit: fall back to the node itself.
  if (!range.getClientRects) return range.intersectsNode(t);
  return Array.from(range.getClientRects()).some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
}

export function suppressNativeMenu(e: MouseEvent): void {
  if (e.defaultPrevented || isRemote()) return;
  const node = e.target as Node | null;
  const t = node instanceof Element ? node : node?.parentElement;
  if (t && (t.closest(EDITABLE) || onSelectedText(t, e.clientX, e.clientY))) return;
  e.preventDefault();
}

/** On `window`, bubbling: it runs after every surface's own handler, several of which read
 *  `defaultPrevented` to mean another menu already opened. */
export function installNativeMenuBlock(): void {
  window.addEventListener("contextmenu", suppressNativeMenu);
}
