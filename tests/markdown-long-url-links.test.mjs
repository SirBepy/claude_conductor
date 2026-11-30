// @vitest-environment jsdom

// A link whose visible text is a long URL is drawn shortened in the middle
// (head, ellipsis, tail) so it cannot run past a card edge, while the real href
// and the full text (for copy and screen readers) are kept. A link with custom
// label text and a fenced code block are never touched.

import { describe, it, expect, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));

const { renderMarkdown } = await import("../src/shared/chat/chat-transforms.ts");

const LONG =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=418020457401-m6n9038ri31ccm1d09c2ujrlvojtoucs.apps.googleusercontent.com&redirect_uri=http%3A%2F%2Flocalhost%3A8799%2Fchat-spike%2Fcallback&response_type=code&scope=openid+email&code_challenge_method=S256&login_hint=josip.muzic%40cinnamon.agency&access_type=offline&prompt=consent";

function render(markdown) {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(markdown);
  return root;
}

describe("long URL links", () => {
  it("shortens a bare long URL but keeps the real href and the full text", () => {
    expect(LONG.length).toBeGreaterThan(300);
    const a = render(`Open ${LONG} now`).querySelector("a");
    expect(a.getAttribute("href")).toBe(LONG);
    // Copying the link selects its textContent: the elided middle stays in the DOM.
    expect(a.textContent).toBe(LONG);
    expect(a.getAttribute("title")).toBe(LONG);
    const head = a.querySelector(".url-head").textContent;
    const tail = a.querySelector(".url-tail").textContent;
    expect(head.startsWith("https://accounts.google.com/o/oauth2")).toBe(true);
    expect(tail).toBe(LONG.slice(-12));
    expect(head.length + tail.length).toBeLessThan(60);
    expect(head + a.querySelector(".url-mid").textContent + tail).toBe(LONG);
  });

  it("shortens a URL wrapped in backticks (the card's code-style link)", () => {
    const a = render("`" + LONG + "`").querySelector("code a");
    expect(a).not.toBeNull();
    expect(a.getAttribute("href")).toBe(LONG);
    expect(a.querySelector(".url-mid")).not.toBeNull();
    expect(a.textContent).toBe(LONG);
  });

  it("escapes the pieces, so an ampersand in the URL stays one entity", () => {
    const html = renderMarkdown(LONG);
    expect(html).not.toMatch(/&amp(?!;)/);
    expect(html).toContain('href="' + LONG.replace(/&/g, "&amp;"));
  });

  it("leaves a short URL alone", () => {
    const root = render("see https://example.com/a/b for more");
    const a = root.querySelector("a");
    expect(a.querySelector(".url-mid")).toBeNull();
    expect(a.getAttribute("title")).toBeNull();
    expect(a.textContent).toBe("https://example.com/a/b");
  });

  it("never shortens a link with custom label text", () => {
    const label = "Open the very long Google sign in page that the script is listening for right now";
    const a = render(`[${label}](${LONG})`).querySelector("a");
    expect(a.textContent).toBe(label);
    expect(a.getAttribute("href")).toBe(LONG);
    expect(a.querySelector(".url-mid")).toBeNull();
  });

  it("never shortens a link whose label is a different URL than its href", () => {
    const other = "https://example.com/" + "x".repeat(80);
    const a = render(`[${other}](https://evil.example/)`).querySelector("a");
    expect(a.querySelector(".url-mid")).toBeNull();
    expect(a.textContent).toBe(other);
  });

  it("keeps the text of a fenced code block", () => {
    const root = render("```\n" + LONG + "\n```");
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("pre").textContent).toContain(LONG);
  });
});
