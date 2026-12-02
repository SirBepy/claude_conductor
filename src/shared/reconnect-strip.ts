/**
 * Slim status strip at the top of the phone app, shown while the link to the
 * PC is down or a load is taking long enough to look like a hang. Reads
 * connection-state.ts; remote-only, so desktop never mounts it.
 */

import "./reconnect-strip.css";
import { linkNeedsTunnelCheck, linkSnapshot, noteResumed, reportTunnelState, type LinkSnapshot } from "./connection-state";
import { etaLabel } from "./load-dial";
import { note } from "./link-journal";
import { isRemote } from "./transport";
import { readTunnelState } from "./tunnel-state";
import { visibleInterval } from "./visible-interval";

const TICK_MS = 500;

/** How often the tunnel is asked while something looks wrong. */
const TUNNEL_CHECK_MS = 1_000;

/** How often it is asked while all looks well: a detached session leaves the
 *  page's sockets open, so only the tunnel can say so. Under
 *  `TUNNEL_STATE_TTL_MS`, and the question stays on the phone. */
export const TUNNEL_IDLE_CHECK_MS = 2_000;

/** A link that drops and recovers within this window never shows the strip.
 *  Phone signal blips for a second or two all the time, and the strip for
 *  those was more noise than signal (Joe, 2026-10-22). */
export const SHOW_AFTER_MS = 5_000;

/** Surfaces that already paint the same load with the full dial. */
const DIAL_OVERLAYS = ".chat-loading-overlay, .boot-progress";

export interface StripView {
  icon: string;
  text: string;
}

/** What the strip says for a snapshot, or null to hide it. */
export function stripView(snap: LinkSnapshot, dialOnScreen: boolean): StripView | null {
  if (snap.kind === "ok") return null;
  const secs = Math.round(snap.elapsedMs / 1000);
  if (snap.kind === "reconnecting") {
    return { icon: "ph-wifi-slash", text: `Reconnecting to your PC… ${secs}s` };
  }
  if (dialOnScreen) return null;
  // Only a Content-Length makes the percentage measured rather than guessed.
  if (snap.load.phase === "streaming" && snap.load.fraction !== null && snap.load.totalBytes !== null) {
    return { icon: "ph-download-simple", text: `Loading ${Math.round(snap.load.fraction * 100)}% · ${etaLabel(snap.load)}` };
  }
  return { icon: "ph-hourglass-medium", text: `Waiting for your PC… ${secs}s` };
}

/** Why the strip is up, for the journal line: which request it waits on, or
 *  which half of the link is down. The phone's journal is the only record of
 *  a strip Joe saw, and the text alone does not say what raised it. */
export function stripReason(snap: LinkSnapshot): string {
  if (snap.kind === "slow") return `method=${snap.method}`;
  if (snap.kind === "reconnecting") return `cause=${snap.cause}`;
  return "";
}

export function mountReconnectStrip(): () => void {
  if (!isRemote() || typeof document === "undefined") return () => {};

  const el = document.createElement("div");
  el.className = "reconnect-strip";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.hidden = true;
  const icon = document.createElement("i");
  const text = document.createElement("span");
  el.append(icon, text);
  document.body.prepend(el);

  let notOkSince: number | null = null;
  let checking = false;
  let lastCheckAt = 0;
  // The shell's tunnel says how its session stands and whether any path to the
  // PC works; the strip reads that instead of guessing from one failed request.
  // A reading never outlives the trouble it was taken for: with nothing wrong it
  // is dropped, and without a session to speak of it is not taken at all, since
  // a connection that closed while nobody used it is not an outage.
  const checkTunnel = (now: number): void => {
    const troubled = linkNeedsTunnelCheck(now);
    if (!troubled) reportTunnelState(null);
    if (checking || now - lastCheckAt < (troubled ? TUNNEL_CHECK_MS : TUNNEL_IDLE_CHECK_MS)) return;
    checking = true;
    lastCheckAt = now;
    void readTunnelState()
      .then((state) => {
        // A read that failed says nothing new: the last one stands until it ages
        // out, or one slow answer would drop the strip in the middle of a detach.
        if (!state) return;
        const onSession = state.session === "attached" || state.session === "detached";
        reportTunnelState(onSession || linkNeedsTunnelCheck() ? state : null);
      })
      .finally(() => { checking = false; });
  };
  const tick = (): void => {
    const now = Date.now();
    checkTunnel(now);
    const snap = linkSnapshot(now);
    const view = stripView(snap, !!document.querySelector(DIAL_OVERLAYS));
    if (!view) {
      notOkSince = null;
      if (!el.hidden) note("strip_hide");
      el.hidden = true;
      return;
    }
    notOkSince ??= now;
    // A detached session has already sat out its own, longer wait.
    const waited = snap.kind === "reconnecting" && snap.cause === "session";
    if (!waited && el.hidden && now - notOkSince < SHOW_AFTER_MS) return;
    if (el.hidden) note("strip_show", `${view.text} ${stripReason(snap)}`);
    icon.className = `ph ${view.icon}`;
    text.textContent = view.text;
    el.hidden = false;
  };
  const stop = visibleInterval(tick, TICK_MS);
  // Time spent hidden is not link time: restart every clock, and give the
  // grace period back so a return never shows a stale count or an instant strip.
  const onVisibility = (): void => {
    // The tick is stopped while hidden, so a grace count it started just before
    // the stay would survive it: the interval's flush tick (it listens before
    // this handler) would then read the whole stay as link time, show the strip
    // and journal an outage of that length for the frame before this hides it.
    if (document.visibilityState !== "visible") {
      notOkSince = null;
      // A detach read just before the stay would show on the return's first tick.
      reportTunnelState(null);
      return;
    }
    noteResumed(Date.now());
    notOkSince = null;
    if (!el.hidden) note("strip_hide");
    el.hidden = true;
    tick();
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
    el.remove();
  };
}
