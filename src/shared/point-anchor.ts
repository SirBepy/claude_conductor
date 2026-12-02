let point: HTMLElement | null = null;

/** A zero-size element at a click, for a menu to anchor on. */
export function pointAt(x: number, y: number): HTMLElement {
  if (!point?.isConnected) {
    point = document.createElement("div");
    point.style.cssText = "position:fixed;width:0;height:0;pointer-events:none";
    document.body.appendChild(point);
  }
  point.style.left = `${x}px`;
  point.style.top = `${y}px`;
  return point;
}
