// A pushed page runs in its own sandboxed frame, so its right-click never reaches the app. This
// script, injected into the pages the app builds, stops the webview's Back/Refresh/Print menu
// there and asks the app (image-menu.ts) to draw its own menu on a picture. Text fields and
// selected text keep the webview's menu, and so does a web-hosted picture, whose own menu can
// copy it. A touch screen's long-press is left alone. The message carries no file path:
// anything a page says about the disk is untrusted.

export const FRAME_MENU_MESSAGE = "cc-image-menu";

export const FRAME_MENU_SCRIPT = `<script>(function(){
  window.addEventListener("contextmenu", function(e){
    if (e.defaultPrevented) return;
    var t = e.target;
    var el = t && t.nodeType === 1 ? t : t && t.parentElement;
    if (!el) return;
    if (el.closest("input,textarea,[contenteditable]:not([contenteditable=false])")) return;
    // A long-press stays the browser's: it may not focus the frame, and the app would then
    // ignore the message and nothing at all would open.
    if (e.pointerType ? e.pointerType === "touch" : window.matchMedia && window.matchMedia("(pointer: coarse)").matches) return;
    if (el.tagName === "IMG") {
      var src = el.currentSrc || el.src;
      if (!/^data:image\\//i.test(src)) return;
      e.preventDefault();
      parent.postMessage({ type: "${FRAME_MENU_MESSAGE}", src: src, x: e.clientX, y: e.clientY }, "*");
      return;
    }
    var s = window.getSelection && window.getSelection();
    if (s && !s.isCollapsed && String(s).trim() && Array.prototype.some.call(s.getRangeAt(0).getClientRects(), function(r){
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    })) return;
    e.preventDefault();
  });
})();</script>`;
