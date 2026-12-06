// @vitest-environment jsdom

// The phone header's model and effort words open their sliders (desktop uses the
// statusline chip, model-effort-chip.test.mjs). The statusbar re-emits its config on EVERY render, so the spans must
// be text-swapped, never rebuilt - a replaced node silently detaches the
// slider popover anchored to it. Both values are words, no battery glyphs.

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { SessionHeader } from "../src/views/sessions/session-header.ts";

let header;

beforeEach(() => {
  document.body.innerHTML = "";
  header = new SessionHeader({ title: "Alpha chat", meta: "alpha" });
  document.body.appendChild(header.el);
});

const modelEl = () => header.el.querySelector(".meta-cfg-model");
const effortEl = () => header.el.querySelector(".meta-cfg-effort");
const shortEffort = () => effortEl().querySelector(".meta-cfg-effort-short");

describe("session header config", () => {
  it("prints the model name, the effort word and its short form", () => {
    header.setConfig("claude-opus-5", "high");
    expect(modelEl().querySelector(".meta-cfg-model-text").textContent).toBe("Opus 5");
    expect(modelEl().querySelector(".meta-cfg-model-battery")).toBeNull();
    expect(effortEl().querySelector(".meta-cfg-effort-full").textContent).toBe("high");
    expect(shortEffort().textContent).toBe("high");
    expect(effortEl().dataset.effort).toBe("high");
  });

  it("keeps an Endpoint account's model id verbatim", () => {
    header.setConfig("k3.1-pro", "medium");
    expect(modelEl().querySelector(".meta-cfg-model-text").textContent).toBe("k3.1-pro");
  });

  it("the phone effort word is 3-4 letters", () => {
    const rows = [["claude-haiku-5", "low", "low"], ["claude-sonnet-5", "medium", "mid"],
      ["claude-opus-5", "xhigh", "xhi"], ["claude-fable-5", "max", "max"]];
    for (const [m, e, word] of rows) {
      header.setConfig(m, e);
      expect(shortEffort().textContent).toBe(word);
    }
  });

  it("keeps the same nodes across repeated setConfig calls", () => {
    header.setConfig("claude-opus-5", "high");
    const model = modelEl();
    const effort = effortEl();
    const short = shortEffort();
    header.setConfig("claude-sonnet-5", "max");
    expect(modelEl()).toBe(model);
    expect(effortEl()).toBe(effort);
    expect(shortEffort()).toBe(short);
    expect(model.textContent).toContain("Sonnet 5");
    expect(effort.dataset.effort).toBe("max");
  });

  it("routes a click on either to onConfigClick with that element as anchor", () => {
    header.setConfig("claude-opus-5", "high");
    const seen = [];
    header.onConfigClick = (which, anchor) => seen.push([which, anchor]);

    modelEl().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    shortEffort().dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(seen).toEqual([["model", modelEl()], ["effort", effortEl()]]);
  });

  it("drops the effort affordance when the session is read-only", () => {
    header.setConfig("claude-opus-5", "high", false);
    let fired = 0;
    header.onConfigClick = () => { fired += 1; };

    effortEl().dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(effortEl().classList.contains("meta-cfg-btn")).toBe(false);
    expect(effortEl().hasAttribute("tabindex")).toBe(false);
    expect(fired).toBe(0);
    // Locked, it still names the level on hover.
    expect(effortEl().title).toBe("Effort high");
    // The model half stays clickable - only effort is locked on an external session.
    expect(modelEl().classList.contains("meta-cfg-btn")).toBe(true);
  });

  it("names the model in its tooltip", () => {
    header.setConfig("claude-opus-5", "high");
    expect(modelEl().title).toBe("Opus 5: change model");
  });

  it("an unranked model family shows its exact id", () => {
    header.setConfig("claude-mystery-9", "high");
    expect(modelEl().hidden).toBe(false);
    expect(modelEl().querySelector(".meta-cfg-model-text").textContent).toBe("claude-mystery-9");
  });

  it("hides a half that has no value", () => {
    header.setConfig(null, "high");
    expect(modelEl().hidden).toBe(true);
    expect(modelEl().classList.contains("meta-cfg-btn")).toBe(false);
    header.setConfig("claude-opus-5", "");
    expect(effortEl().hidden).toBe(true);
  });
});

// One line on desktop; the phone keeps its two. The sub count is the way into the sub list wherever
// the dashboard (which lists the subs itself) is not drawn.
describe("session header desktop layout", () => {
  const css = readFileSync("src/views/sessions/session-header.css", "utf8");
  const desktop = css.slice(css.indexOf("@media (min-width: 769px)"));

  it("lays title and project on one row and drops model, effort and the trail", () => {
    expect(desktop).toMatch(/\.session-header \.session-header-text \{\s*flex-direction: row;/);
    // Only while the dashboard is drawn: in Messages view the count is the way into the sub list.
    expect(desktop).toMatch(/\[data-chat-view="dashboard"\] \.session-header \.session-header-trail:not\(:empty\) \{ display: none; \}/);
    expect(desktop).not.toMatch(/\n\s*\.session-header \.session-header-trail/);
    // The statusline's model and effort chip is desktop's control.
    expect(desktop).toMatch(/\.session-header \.meta-cfg \{ display: none; \}/);
  });
});

// Code mode is reached from the panel strip, FAB or phone sheet, so the header carries
// no `</>` button on any screen size.
describe("session header Code mode button", () => {
  it("is gone from the header", () => {
    expect(header.el.querySelector(".code-mode-btn")).toBeNull();
    expect(header.onCodeModeClick).toBeUndefined();
  });
});

// The short effort word is uncoloured on the phone: the word already names the
// level (Joe, 2026-10-23).
describe("session header effort colour", () => {
  it("does not colour the effort word by level", () => {
    const css = readFileSync("src/views/sessions/session-header.css", "utf8");
    expect(css).not.toMatch(/meta-cfg-effort\[data-effort/);
  });
});
