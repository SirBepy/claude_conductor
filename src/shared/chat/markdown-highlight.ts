// Post-processing for already-rendered markdown HTML: slash-mention /
// keyword highlighting, table copy-buttons, and inline-code URL
// linkification. Split out of chat-transforms.ts (ai_todo 320) - this half
// has no shared state with the chip/message-rendering half; it only needs
// the slash registry + escapeHtml, both imported below.
import { backlogSwitch } from "../backlog-switch";
import type MarkdownIt from "markdown-it";
import { escapeHtml } from "../escape-html";
import { lookupSlash, skillDetailTarget, slashKindClass } from "./slash-registry";

const TABLE_RE = /<table[\s\S]*?<\/table>/gi;
const CELL_OPEN_RE = /<(td|th)(\s[^>]*)?>/gi;
const CELL_COPY_BTN = '<button class="copy-btn cell-copy-btn" aria-label="Copy cell"><i class="ph ph-copy"></i></button>';

export function wrapTables(html: string): string {
  return html.replace(TABLE_RE, (t) => {
    const withBtns = t.replace(CELL_OPEN_RE, (m) => `${m}${CELL_COPY_BTN}`);
    return `<div class="table-wrap"><button class="icon-btn-sq table-fs-btn" aria-label="Fullscreen table"><i class="ph ph-arrows-out"></i></button>${withBtns}</div>`;
  });
}

// markdown-it linkifies bare URLs in normal text, but a URL the model wraps in
// `inline code` renders as a non-clickable <code> span. When an inline-code
// span IS a single whole URL, wrap its contents in an anchor so it's clickable
// too — the global interceptor (shared/external-links.ts) opens it externally.
// Only whole-span URLs are linked, so a snippet like `curl https://x && y`
// stays untouched and copyable. Fenced blocks render as <pre><code> (or
// <code class="...">) and are excluded by the lookbehind / no-attribute match.
const INLINE_CODE_URL_RE = /(?<!<pre>)<code>([^<]+)<\/code>/g;

export function linkifyInlineCodeUrls(html: string, inst: MarkdownIt): string {
  return html.replace(INLINE_CODE_URL_RE, (full: string, inner: string) => {
    // `inner` is already HTML-escaped; match on the real text so the href is
    // escaped once (an `&` in a query string must not become `&amp;amp;`).
    const raw = decodeEntities(inner);
    const matches = inst.linkify.match(raw);
    if (!matches || matches.length !== 1) return full;
    const m = matches[0]!;
    if (m.index !== 0 || m.lastIndex !== raw.length) return full;
    return `<code><a href="${escapeHtml(m.url)}">${inner}</a></code>`;
  });
}

// A link whose visible text IS a long URL (a bare URL markdown-it linkified, or
// one a model put in backticks) is shown shortened in the middle: a 400-char
// OAuth URL otherwise runs past any card edge. The href stays the full URL, so a
// click opens exactly the same page. The elided middle stays in the DOM as
// visually-hidden text (`.url-mid`), so selecting and copying the link still
// yields the full URL and a screen reader reads all of it; the ellipsis is a
// pseudo-element on `.url-head`, which a copy never includes. A link with custom
// label text never matches `sameUrl`, so it is never shortened.
const URL_LABEL_MAX = 60;
const URL_HEAD_LEN = 40;
const URL_TAIL_LEN = 12;
const ANCHOR_TEXT_RE = /<a href="([^"]*)"([^>]*)>([^<]*)<\/a>/g;

// markdown-it escapes exactly these five in text and attribute values.
function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, n: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[n]!);
}

function bareUrl(s: string): string {
  let out = s.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  try { out = decodeURIComponent(out); } catch { /* malformed escape: compare as written */ }
  return out;
}

function sameUrl(label: string, href: string): boolean {
  return /^(https?:\/\/|www\.)\S+$/i.test(label) && bareUrl(label) === bareUrl(href);
}

export function shortenLongUrlLinks(html: string): string {
  return html.replace(ANCHOR_TEXT_RE, (full: string, hrefEsc: string, attrs: string, labelEsc: string) => {
    const label = decodeEntities(labelEsc);
    if (label.length <= URL_LABEL_MAX || !sameUrl(label, decodeEntities(hrefEsc))) return full;
    const head = escapeHtml(label.slice(0, URL_HEAD_LEN));
    const mid = escapeHtml(label.slice(URL_HEAD_LEN, label.length - URL_TAIL_LEN));
    const tail = escapeHtml(label.slice(label.length - URL_TAIL_LEN));
    const title = /\stitle=/.test(attrs) ? "" : ` title="${escapeHtml(label)}"`;
    return `<a href="${hrefEsc}"${attrs}${title}><span class="url-head">${head}</span><span class="url-mid">${mid}</span><span class="url-tail">${tail}</span></a>`;
  });
}

// Commit-sha candidates, confirmed against the repo later by commit-refs.ts.
// Lowercase hex, 7-40 chars, standing alone: not part of a longer word, a
// path, a uuid segment (`-`), a colour (`#`), a `sha256:` digest or a url.
// A sentence-ending `.` is allowed; `.x` (a filename extension) is not.
const SHA_WORD_RE = /(?<![\w#\-/.:@&])([0-9a-f]{7,40})(?![\w\-/@]|\.\w)/g;

// Protected spans whose text must never be rewritten: fenced code and links.
// Inline <code> IS scanned, since `8a180b5` in backticks is the common case.
const PROTECTED_RE = /(<(pre|a)(?:\s[^>]*)?>[\s\S]*?<\/\2>)/gi;

// Runs `replace` over the text between tags, outside the protected spans.
function mapUnprotectedText(html: string, replace: (text: string) => string): string {
  return html
    .split(PROTECTED_RE)
    .map((part, i) => {
      // split() with two capture groups yields [text, whole, tagName, text, ...].
      if (i % 3 !== 0) return i % 3 === 1 ? part : "";
      return part
        .split(/(<[^>]*>)/)
        .map((seg) => (seg.startsWith("<") ? seg : replace(seg)))
        .join("");
    })
    .join("");
}

export function markCommitCandidates(html: string): string {
  return mapUnprotectedText(html, (t) => t.replace(SHA_WORD_RE, '<span class="commit-ref" data-sha="$1">$1</span>'));
}

// Todo ids as the todo system writes them: a device label (`pc`, `mac2`), a
// dash, the number zero-padded to 4 digits. Requiring the 4 digits keeps
// `utf-8`, `gpt-4` and `x-12` plain. Not part of a longer word, a path
// (`.claude/todos/pc-0007-slug.md` is left to the file-ref pass), a slug
// (`pc-0007-slug`) or a filename (`pc-0007.md`); a sentence-ending `.` is fine.
// Whether the id exists is only known when the Backlog panel opens it.
const TODO_ID_RE = /(?<![\w#\-/\\.:@&])([a-z]+[0-9]*-[0-9]{4,})(?![\w\-/\\@]|\.\w)/g;

export function markTodoRefs(html: string): string {
  // An id only reads as a link while there is a panel to open it in.
  if (!backlogSwitch.shown) return html;
  return mapUnprotectedText(html, (t) => t.replace(TODO_ID_RE, '<span class="todo-ref" data-todo-id="$1">$1</span>'));
}

// @file-path token for the composer backdrop, unconditional (no registry
// gate). Combined with the slash pattern in one regex.replace so the @
// branch can't re-scan HTML the slash branch already emitted in the same
// pass (see highlightComposerInput).
const COMPOSER_TOKEN_RE = /(^|[\s(>])(?:\/([a-zA-Z][\w-]*(?::[a-zA-Z][\w-]*)?)\b|@([\w./\\-]+))/g;

const ULTRATHINK_RE = /\b(ultrathink)\b/gi;

// Slash-mention and #rgb/#rrggbb/#rrggbbaa colour literals, combined in one
// regex.replace so the colour branch can't rescan HTML the slash branch
// already emitted in the same pass. Colour swatches wrap the literal (kept
// selectable/copyable) rather than replacing it; sent-message only, since
// the composer backdrop's glyph-alignment constraint rules it out there.
// The lookahead drops an all-digit 3-char run, so this repo's own `#200`
// todo-id convention doesn't render a swatch. 6/8-digit runs are unambiguous.
const SLASH_OR_COLOUR_RE =
  /(^|[\s(>])\/([a-zA-Z][\w-]*(?::[a-zA-Z][\w-]*)?)\b|#(?![0-9]{3}\b)([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;

export function highlightKeywords(html: string): string {
  const parts = html.split(/(<(?:code|pre|a)(?:\s[^>]*)?>[\s\S]*?<\/(?:code|pre|a)>)/gi);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) continue;
    const part = parts[i];
    if (!part) continue;
    parts[i] = part.replace(ULTRATHINK_RE, '<span class="rainbow-keyword">$1</span>');
  }
  return parts.join("");
}

export function highlightSlashMentions(html: string): string {
  // Skip content inside <code>, <pre>, <a>. Split on these tags and only
  // transform the chunks that are outside.
  const parts = html.split(/(<(?:code|pre|a)(?:\s[^>]*)?>[\s\S]*?<\/(?:code|pre|a)>)/gi);
  for (let i = 0; i < parts.length; i++) {
    // Even indices are outside the protected tags; odd indices are matches.
    if (i % 2 === 1) continue;
    const part = parts[i];
    if (!part) continue;
    parts[i] = part.replace(
      SLASH_OR_COLOUR_RE,
      (_full: string, pre: string | undefined, raw: string | undefined, hex: string | undefined) => {
        if (hex !== undefined) {
          const swatch = `#${hex}`;
          return `<span class="colour-swatch" style="--swatch:${swatch}">${swatch}</span>`;
        }
        const hit = lookupSlash(raw!);
        if (!hit) return `${pre}/${raw}`;
        const cls = `slash-mention slash-${slashKindClass(hit.source)}`;
        const target = skillDetailTarget(hit.name, hit.source);
        const targetAttr = target ? ` data-skill-target="${escapeHtml(target)}"` : "";
        return `${pre}<span class="${cls}" data-slash="${escapeHtml(raw!)}"${targetAttr}>/${escapeHtml(raw!)}</span>`;
      },
    );
  }
  return parts.join("");
}

/**
 * Highlight known `/slash` tokens in RAW composer text (not markdown) for the
 * composer's highlight backdrop. Escapes HTML and wraps registered commands in
 * a COLOR-ONLY span; unknown names stay plain. The span must not change font,
 * padding, or border - the backdrop sits glyph-for-glyph behind a transparent
 * textarea, so any box change would knock the text out of alignment.
 */
export function highlightComposerInput(text: string): string {
  const escaped = escapeHtml(text);
  const withSpans = escaped.replace(
    COMPOSER_TOKEN_RE,
    (_match, pre: string, slashName?: string, atPath?: string) => {
      if (slashName !== undefined) {
        const hit = lookupSlash(slashName);
        if (!hit) return `${pre}/${slashName}`;
        return `${pre}<span class="cm-slash cm-slash-${slashKindClass(hit.source)}">/${slashName}</span>`;
      }
      return `${pre}<span class="cm-at-path">@${atPath}</span>`;
    },
  );
  // pre-wrap drops a trailing newline; pad it so the backdrop height (and thus
  // scroll position) tracks the textarea exactly.
  const padded = withSpans.endsWith("\n") ? withSpans + " " : withSpans;
  return highlightKeywords(padded);
}
