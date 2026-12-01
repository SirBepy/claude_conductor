// @vitest-environment jsdom
// asserts: src/shared/chat/composer-stray-input.ts

// Joe, 2026-12-01: with a question card open, clicking the blank area above the
// composer and typing must write the chat's next message, not the card's answer.
// The relay sends a stray keystroke to the composer whenever the composer can
// take focus, and to the card's own field only when the card hides the composer
// (the phone's fullscreen question page).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ComposerStrayInput } from "../src/shared/chat/composer-stray-input.ts";

let relay;
let composer;
let cardField;

function mount({ composerHidden }) {
  document.body.innerHTML = `
    <div class="session-pane">
      <div id="blank-area" tabindex="-1">transcript</div>
      <div class="session-composer">
        <textarea id="composer" class="composer-textarea"></textarea>
      </div>
      <div id="prompt-card-host">
        <div class="prompt-card"><textarea class="prompt-q__other-input"></textarea></div>
      </div>
    </div>`;
  composer = document.getElementById("composer");
  cardField = document.querySelector(".prompt-q__other-input");
  if (composerHidden) document.querySelector(".session-composer").style.visibility = "hidden";
  relay = new ComposerStrayInput({ getTextarea: () => composer, isDisabled: () => false, handlePaste: () => {} });
  relay.mount();
  // A click on the blank area leaves focus on no editable element.
  document.getElementById("blank-area").focus();
}

function press(key) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  // Like a real keypress: it goes to whatever holds focus now.
  document.activeElement.dispatchEvent(e);
  return e;
}

afterEach(() => {
  relay?.destroy();
  document.body.innerHTML = "";
});

describe("stray input with a question card open", () => {
  beforeEach(() => {});

  it("types into the composer when it is usable, leaving the card's answer box alone", () => {
    mount({ composerHidden: false });
    // Only the first key is relayed: it focuses the composer, so the rest type natively.
    const e = press("h");
    expect(e.defaultPrevented).toBe(true);
    expect(composer.value).toBe("h");
    expect(cardField.value).toBe("");
    expect(document.activeElement).toBe(composer);
  });

  it("keeps an existing draft and appends at the caret end", () => {
    mount({ composerHidden: false });
    composer.value = "draft";
    press("!");
    expect(composer.value).toBe("draft!");
  });

  it("still routes to the card's field when the card hides the composer", () => {
    mount({ composerHidden: true });
    press("a");
    expect(cardField.value).toBe("a");
    expect(composer.value).toBe("");
  });
});
