// @vitest-environment jsdom
//
// A rich paste into a draft (Slack first) keeps its structure and none of its
// looks, and has to read the same after save, reopen and Copy.

import { describe, it, expect, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: (...a) => invokeMock(...a) }));

const { sanitizePastedHtml } = await import("../src/shared/chat/draft-paste.ts");
const { htmlToMarkdown } = await import("../src/shared/chat/draft-markdown.ts");
const { renderMarkdown } = await import("../src/shared/chat/chat-transforms.ts");

const INK = 'style="color: rgb(29, 28, 29); font-family: Slack-Lato; background-color: rgb(248, 248, 248);"';
const emoji = (name) =>
  `<img src="https://emoji.slack-edge.com/x.gif" aria-label="${name}" alt=":${name}:" data-stringify-type="emoji" data-stringify-emoji=":${name}:" ${INK}>`;
const BREAK = '<span aria-label="&nbsp;" class="c-mrkdwn__br" data-stringify-type="paragraph-break"></span>';

const SLACK =
  `<meta charset="utf-8"><div class="p-rich_text_block" ${INK}>` +
  `<div class="p-rich_text_section">${emoji("birthday_party_parrot")} The release is out!${BREAK}All three updated!${BREAK}<b data-stringify-type="bold">App</b></div>` +
  `<ul data-stringify-type="unordered-list" data-indent="0"><li ${INK}>Claim link signup</li><li>Amplitude changes</li></ul>` +
  `<div class="p-rich_text_section"><b>Admin</b> <i>(most important)</i></div>` +
  `<ol data-indent="0"><li>Attach billers</li></ol><ol data-indent="1"><li>Test card</li></ol>` +
  `<div class="p-rich_text_section">Updated Flutter<br><i>Keep them current.<br>Fewer bugs.</i> <a href="https://flutter.dev" ${INK}>notes</a></div></div>`;

const SLACK_MD = [
  ":birthday_party_parrot: The release is out!",
  "",
  "All three updated!",
  "",
  "**App**",
  "",
  "- Claim link signup",
  "- Amplitude changes",
  "",
  "**Admin** _(most important)_",
  "",
  "1. Attach billers",
  "   1. Test card",
  "",
  "Updated Flutter",
  "_Keep them current._",
  "_Fewer bugs._ [notes](https://flutter.dev)",
].join("\n");

function element(html) {
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}

describe("sanitizePastedHtml", () => {
  it("keeps no pasted styling, class or image, and loads nothing", () => {
    const clean = sanitizePastedHtml(SLACK);
    expect(clean).not.toMatch(/style=|class=|<img|<span|<div|data-|src=/);
    expect(element(clean).querySelectorAll("li").length).toBe(4);
  });

  it("turns Slack's markup into the draft's own markdown, emoji as its name", () => {
    expect(htmlToMarkdown(element(sanitizePastedHtml(SLACK)))).toBe(SLACK_MD);
  });

  it("drops scripts, handlers, frames and unsafe link addresses", () => {
    const clean = sanitizePastedHtml(
      '<p onclick="x()">a <a href="javascript:alert(1)">b</a><script>alert(1)</script>' +
        '<img src="x" onerror="alert(1)"><iframe src="https://e.vil"></iframe><style>p{}</style></p>',
    );
    expect(clean).toBe("a b");
  });

  it("writes a unicode emoji picture as the character", () => {
    expect(sanitizePastedHtml('<p>done <img src="https://x/1f525.png" alt="🔥"></p>')).toBe("done 🔥");
  });

  it("reads marks from inline styles and ignores a bold tag styled as normal", () => {
    const clean = sanitizePastedHtml(
      '<b style="font-weight:normal"><p><span style="font-weight:700">Head</span> and ' +
        '<span style="font-style:italic">slant</span></p></b>',
    );
    expect(clean).toBe("<strong>Head</strong> and <em>slant</em>");
  });

  it("merges touching and nested bold runs, which markdown cannot write apart", () => {
    const clean = sanitizePastedHtml('<p><b>one</b><b> <strong>two</strong></b></p>');
    expect(htmlToMarkdown(element(clean))).toBe("**one two**");
  });

  it("keeps code blocks, quotes and pre-wrapped line breaks", () => {
    const clean = sanitizePastedHtml(
      '<div style="white-space: pre-wrap">first\nsecond</div><pre>a_b<br>c</pre><blockquote>said</blockquote>',
    );
    expect(htmlToMarkdown(element(clean))).toBe("first\nsecond\n\n```\na_b\nc\n```\n\n> said");
  });

  it.each([
    ['<p><a href="mailto:a@b.com?subject=Hi there">mail</a></p>', "[mail](mailto:a@b.com?subject=Hi%20there)"],
    ['<p><a href="https://x.dev/a)b">x</a></p>', "[x](https://x.dev/a%29b)"],
    ['<p><a href="https://x.dev/Foo_(bar)">x</a></p>', "[x](https://x.dev/Foo_(bar))"],
    ["<p><code>a`b</code></p>", "``a`b``"],
    ["<ul><li>run:<pre>a\n\nb</pre></li></ul>", "- run:\n\n  ```\n  a\n\n  b\n  ```"],
    ["<ul><li><blockquote>said</blockquote></li></ul>", "- > said"],
  ])("writes %s as markdown that reopens the same", (html, markdown) => {
    expect(htmlToMarkdown(element(sanitizePastedHtml(html)))).toBe(markdown);
    expect(htmlToMarkdown(element(renderMarkdown(markdown, true)))).toBe(markdown);
  });

  it("treats source indentation as a space", () => {
    expect(sanitizePastedHtml("<p>one\n    two</p>")).toBe("one two");
  });
});

describe("a pasted draft reopened", () => {
  it("renders back to the same markdown, line breaks included", () => {
    expect(htmlToMarkdown(element(renderMarkdown(SLACK_MD, true)))).toBe(SLACK_MD);
  });
});

describe("DraftsEditor paste", () => {
  async function mountEditor(body) {
    const { DraftsEditor } = await import("../src/views/sessions/drafts-editor.ts");
    document.body.innerHTML = "";
    invokeMock.mockClear();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const draft = {
      id: "d1",
      topic: "Release",
      variants: [{ recipient: "Bruno", handle_n: 1, current: 1, versions: [{ n: 1, body, author: "ai", note: "" }] }],
      state: "needs-you",
      origin_session_id: "origin",
    };
    const editor = new DraftsEditor(root, draft, { sessionId: "here", onBack() {}, onChanged() {} });
    return { root, editor };
  }

  function paste(target, data) {
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    ev.clipboardData = { getData: (type) => data[type] ?? "" };
    target.dispatchEvent(ev);
    return ev;
  }

  it("inserts the cleaned form of rich clipboard content and saves it", async () => {
    const { root, editor } = await mountEditor("old");
    const body = root.querySelector(".dr-body");
    const range = document.createRange();
    range.selectNodeContents(body);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);

    const ev = paste(body, { "text/html": SLACK, "text/plain": "plain" });
    expect(ev.defaultPrevented).toBe(true);
    expect(body.innerHTML).not.toMatch(/style=|<img/);
    editor.flush();
    expect(invokeMock).toHaveBeenCalledWith("set_draft_body", expect.objectContaining({ body: SLACK_MD }));
  });

  it("leaves a plain-text paste to the browser", async () => {
    const { root } = await mountEditor("old");
    expect(paste(root.querySelector(".dr-body"), { "text/plain": "plain" }).defaultPrevented).toBe(false);
  });

  it("saves nothing for a draft that was only opened, however its markdown is spelled", async () => {
    const { editor } = await mountEditor("*soft*\nsecond line\n\n* one\n* two");
    editor.flush();
    expect(invokeMock).not.toHaveBeenCalledWith("set_draft_body", expect.anything());
  });
});
