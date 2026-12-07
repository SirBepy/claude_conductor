import { afterPaint } from "./after-paint";
import "./toast.css";

interface ToastOptions {
  onClick?: () => void;
  ttlMs?: number;
}

// Matches toast.css's leave transition; the fallback for a window that gets no transitionend.
const LEAVE_MS = 200;

/** Fades the toast out, then removes it and slides the ones below into the gap. */
function dismiss(toast: HTMLElement): void {
  if (toast.classList.contains("leaving")) return;
  toast.classList.add("leaving");
  const remove = () => {
    if (!toast.parentElement) return;
    const below: Array<[HTMLElement, number]> = [];
    for (let el = toast.nextElementSibling; el; el = el.nextElementSibling) {
      below.push([el as HTMLElement, el.getBoundingClientRect().top]);
    }
    toast.remove();
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    for (const [el, was] of below) {
      const moved = was - el.getBoundingClientRect().top;
      if (moved) {
        el.animate?.([{ translate: `0 ${moved}px` }, { translate: "0 0" }], {
          duration: LEAVE_MS,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        });
      }
    }
  };
  toast.addEventListener("transitionend", (e) => {
    // Only the fade: a hover tint still running must not cut the exit short.
    if (e.target === toast && e.propertyName === "opacity") remove();
  });
  setTimeout(remove, LEAVE_MS + 100);
}

/** Build, show, and auto-dismiss one toast in `#toastStack` (static host in
 * index.html, so every window that loads it - main, chats, schedule, detached
 * sessions - gets one). Every toast carries a close button, which never runs
 * `onClick`. No-op if the stack host isn't in the DOM. */
export function showToast(text: string, opts?: ToastOptions): void {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  // A clickable toast's text is a real button, so the keyboard reaches the action.
  const msg = document.createElement(opts?.onClick ? "button" : "span");
  msg.className = "toast-msg";
  msg.textContent = text;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Dismiss");
  close.innerHTML = `<i class="ph ph-x" aria-hidden="true"></i>`;
  close.addEventListener("click", (e) => {
    e.stopPropagation();
    dismiss(toast);
  });
  if (opts?.onClick) {
    (msg as HTMLButtonElement).type = "button";
    toast.classList.add("toast--action");
    toast.onclick = opts.onClick;
  }
  toast.append(msg, close);
  stack.appendChild(toast);
  afterPaint(() => toast.classList.add("show"));
  setTimeout(() => dismiss(toast), opts?.ttlMs ?? 5000);
}
