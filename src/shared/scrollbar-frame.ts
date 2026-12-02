// The shared scrollbar as markup, for the frame documents the app builds: an
// opaque-origin page reaches none of the app's stylesheets or modules.
//
// Filled by scrollbar-frame-sources.ts rather than imported here: its `?raw`
// imports are Vite-only, and view specs load the frame builders into plain Node.

/** Belongs early in <head>, so a page's own rules still win. */
export let scrollbarHead = "";

export function setScrollbarSources(css: string, reveal: string): void {
  scrollbarHead = `<style>${css}</style><script>${reveal.replace(/^export /m, "")}</script>`;
}
