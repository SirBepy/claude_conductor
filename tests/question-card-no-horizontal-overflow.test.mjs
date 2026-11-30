// @vitest-environment node

// A question card never scrolls sideways, whatever its context holds. jsdom has
// no layout, so this drives real Chromium: the card's real stylesheets plus
// renderMarkdown's real output for a 400-char URL and for a 400-char unbroken
// non-URL run (which the link shortener cannot help with). Skipped when no
// Chromium is installed, like the other browser rigs.

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));

const { renderMarkdown } = await import("../src/shared/chat/chat-transforms.ts");

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const css = (rel) => readFileSync(join(root, rel), "utf8");

const URL_400 =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=418020457401-m6n9038ri31ccm1d09c2ujrlvojtoucs.apps.googleusercontent.com&redirect_uri=http%3A%2F%2Flocalhost%3A8799%2Fchat-spike%2Fcallback&response_type=code&scope=openid+email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fchat.messages.create+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fchat.spaces.create&state=35e5ee12002173a6a9eb22ad9f728d00&code_challenge=GN12Q2s8Ug-vOmhU2MNo-lLFqIxDg_2Yj7nc4bhjIpA&code_challenge_method=S256&login_hint=josip.muzic%40cinnamon.agency&access_type=offline&prompt=consent";
const RUN_400 = "x".repeat(400);

// The same nesting question-ui-templates.ts builds, with the layout CSS it ships.
function cardHtml(context, optionDesc, withOverflowRules) {
  const sheets = [
    "views/sessions/permission-modal-shell.css",
    "views/sessions/permission-modal-question.css",
    "views/sessions/permission-modal-zones.css",
    "views/sessions/permission-modal-track.css",
    "shared/chat/chat-messages-blocks.css",
    ...(withOverflowRules ? ["views/sessions/permission-modal/question-overflow.css"] : []),
  ]
    .map(css)
    .join("\n");
  return `<style>:root{--color-surface:#1c1c28;--color-text:#ddd;--color-border:#333}body{margin:0;width:460px}${sheets}</style>
<div class="prompt-card" id="card"><div class="prompt-card__body" id="body">
<div class="prompt-track-viewport"><div class="prompt-track"><div class="prompt-panel" id="panel">
<div class="prompt-zone prompt-zone--ctx"><div class="prompt-ctx__body"><div class="prompt-ctx__text prompt-q__context">${renderMarkdown(context)}</div></div></div>
<div class="prompt-q"><div class="prompt-q__opts"><label class="prompt-opt"><input type="radio"><span class="prompt-opt__body"><span class="prompt-opt__label">A</span><span class="prompt-opt__desc">${renderMarkdown(optionDesc)}</span></span></label></div></div>
</div></div></div></div></div>`;
}

let browser = null;
let page = null;

beforeAll(async () => {
  try {
    const { chromium } = await import("@playwright/test");
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 500, height: 900 } });
  } catch {
    browser = null;
  }
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

async function overflowOf(html) {
  await page.setContent(html);
  return page.evaluate(() => {
    const over = (id) => {
      const el = document.getElementById(id);
      return el.scrollWidth - el.clientWidth;
    };
    return { panel: over("panel"), body: over("body"), card: over("card") };
  });
}

describe("question card never scrolls sideways", () => {
  for (const [name, text] of [["a 400-char URL in a code span", "`" + URL_400 + "`"], ["a bare 400-char URL", URL_400], ["a 400-char unbroken code run", "`" + RUN_400 + "`"]]) {
    it(`${name}: context and option text stay inside the card`, async (ctx) => {
      if (!page) return ctx.skip();
      const o = await overflowOf(cardHtml("**Context** " + text + " and more words after it", text, true));
      expect(o).toEqual({ panel: 0, body: 0, card: 0 });
    });
  }

  it("without question-overflow.css the unbroken run does overflow (the rule is what holds it)", async (ctx) => {
    if (!page) return ctx.skip();
    const o = await overflowOf(cardHtml("`" + RUN_400 + "`", "ok", false));
    expect(o.panel + o.body).toBeGreaterThan(0);
  });
});
