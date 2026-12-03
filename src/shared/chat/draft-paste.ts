// Rich paste into a draft. Clipboard HTML is untrusted and carries the source
// app's colours and fonts, so none of its markup is kept: it is parsed in an
// inert DOMParser document (which runs and loads nothing) and rebuilt from the
// few tags the draft store can hold, with a link's web or mail address as the
// only attribute.

/** "line" ends the current line, "para" ends the paragraph. */
type Piece = Node | "line" | "para";

const DROP_TAGS = new Set([
  "SCRIPT", "STYLE", "TITLE", "HEAD", "META", "LINK", "NOSCRIPT", "TEMPLATE",
  "IFRAME", "OBJECT", "EMBED", "SVG", "SELECT", "TEXTAREA",
]);
/** Containers that start a new line but leave no blank one. */
const LINE_TAGS = new Set([
  "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FORM",
  "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "FIGURE", "FIGCAPTION", "DL", "DT", "DD", "CENTER",
]);
const BLOCK_OUT = new Set(["P", "UL", "OL", "BLOCKQUOTE", "PRE", "H1", "H2", "H3"]);
const SAFE_LINK = /^(https?:\/\/|mailto:)/i;
const DEPTH = "data-depth";

const isElement = (n: Node): n is HTMLElement => n.nodeType === 1;
const isBr = (n: Node | null): boolean => !!n && isElement(n) && n.tagName === "BR";
const isBlock = (n: Node): boolean => isElement(n) && BLOCK_OUT.has(n.tagName);
const isList = (n: Node | null | undefined): n is HTMLElement =>
  !!n && isElement(n) && (n.tagName === "UL" || n.tagName === "OL");

function textOf(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (!isElement(node)) return "";
  if (node.tagName === "BR") return "\n";
  if (DROP_TAGS.has(node.tagName.toUpperCase())) return "";
  if (node.tagName === "IMG") return imageText(node);
  return Array.from(node.childNodes).map(textOf).join("");
}

/** An emoji pasted as a picture reads as its character or `:name:`. */
function imageText(img: HTMLElement): string {
  return img.getAttribute("data-stringify-emoji") || img.getAttribute("alt") || "";
}

function walkChildren(el: Node, doc: Document, pre: boolean): Piece[] {
  return Array.from(el.childNodes).flatMap((c) => walk(c, doc, pre));
}

function walk(node: Node, doc: Document, pre: boolean): Piece[] {
  if (node.nodeType === 3) {
    const raw = node.textContent ?? "";
    // Source indentation is not text, unless the source drew it (`pre-wrap`).
    if (!pre) return [doc.createTextNode(raw.replace(/[ \t\r\n\f]+/g, " "))];
    return raw.split(/\r?\n/).flatMap((line, i) => {
      const out: Piece[] = i ? [doc.createElement("br")] : [];
      if (line) out.push(doc.createTextNode(line));
      return out;
    });
  }
  if (!isElement(node)) return [];
  const tag = node.tagName.toUpperCase();
  if (DROP_TAGS.has(tag) || node.style?.display === "none") return [];
  // Slack draws its blank line as an empty element.
  if (node.getAttribute("data-stringify-type") === "paragraph-break") return ["para"];
  if (tag === "BR") return [doc.createElement("br")];
  if (tag === "IMG") {
    const text = imageText(node);
    return text ? [doc.createTextNode(text)] : [];
  }
  if (tag === "PRE") {
    const code = doc.createElement("code");
    code.textContent = textOf(node).replace(/\n+$/, "");
    const block = doc.createElement("pre");
    block.append(code);
    return code.textContent ? [block] : [];
  }
  if (tag === "UL" || tag === "OL") return [listOf(node, doc, pre)];
  if (tag === "LI") {
    const list = doc.createElement("ul");
    list.append(itemOf(node, doc, pre));
    return [list];
  }
  if (tag === "CODE" || tag === "TT" || tag === "KBD" || tag === "SAMP") {
    const code = doc.createElement("code");
    code.textContent = textOf(node);
    return code.textContent ? [code] : [];
  }

  const space = node.style?.whiteSpace ?? "";
  const keeps = space ? /^(pre|break-spaces)/.test(space) : pre;
  const kids = marked(node, tag, doc, walkChildren(node, doc, keeps));

  if (tag === "BLOCKQUOTE") {
    const quote = doc.createElement("blockquote");
    quote.append(...assemble(kids, doc));
    return quote.firstChild ? [quote] : [];
  }
  if (/^H[1-6]$/.test(tag)) {
    const heading = doc.createElement(`h${Math.min(Number(tag[1]), 3)}`);
    heading.append(...flatten(kids, doc));
    return heading.firstChild ? [heading] : [];
  }
  if (tag === "P") return ["para", ...kids, "para"];
  if (LINE_TAGS.has(tag)) return ["line", ...kids, "line"];
  if (tag === "TD" || tag === "TH") return [...kids, doc.createTextNode(" ")];
  return kids;
}

/** The marks an element carries, by tag or by its own inline style (Google Docs
 *  and many web apps bold with a styled span, and un-bold with a `<b>`). */
function marked(el: HTMLElement, tag: string, doc: Document, kids: Piece[]): Piece[] {
  let out = kids;
  const weight = el.style?.fontWeight ?? "";
  const heavy = weight === "bold" || weight === "bolder" || Number(weight) >= 600;
  const light = weight !== "" && !heavy;
  if (heavy || ((tag === "B" || tag === "STRONG") && !light)) out = wrap(out, () => doc.createElement("strong"));
  const slant = el.style?.fontStyle ?? "";
  if (slant === "italic" || ((tag === "I" || tag === "EM") && slant !== "normal")) {
    out = wrap(out, () => doc.createElement("em"));
  }
  const line = `${el.style?.textDecorationLine ?? ""} ${el.style?.textDecoration ?? ""}`;
  if (tag === "S" || tag === "STRIKE" || tag === "DEL" || line.includes("line-through")) {
    out = wrap(out, () => doc.createElement("s"));
  }
  const href = tag === "A" ? (el.getAttribute("href") ?? "").trim() : "";
  if (SAFE_LINK.test(href)) {
    out = wrap(out, () => {
      const a = doc.createElement("a");
      a.setAttribute("href", href);
      return a;
    });
  }
  return out;
}

/** Wraps each unbroken inline run, so a mark around blocks never swallows them. */
function wrap(pieces: Piece[], make: () => HTMLElement): Piece[] {
  const out: Piece[] = [];
  let run: Node[] = [];
  const flush = (): void => {
    if (run.some((n) => (n.textContent ?? "").trim())) {
      const el = make();
      el.append(...run);
      // The same mark inside itself serializes as `****`.
      for (const same of Array.from(el.querySelectorAll(el.tagName))) same.replaceWith(...Array.from(same.childNodes));
      out.push(el);
    } else out.push(...run);
    run = [];
  };
  for (const piece of pieces) {
    if (typeof piece === "string" || isBlock(piece)) {
      flush();
      out.push(piece);
    } else run.push(piece);
  }
  flush();
  return out;
}

function itemOf(li: Node, doc: Document, pre: boolean): HTMLElement {
  const item = doc.createElement("li");
  item.append(...flatten(walkChildren(li, doc, pre), doc));
  return item;
}

function listOf(el: HTMLElement, doc: Document, pre: boolean): HTMLElement {
  const list = doc.createElement(el.tagName.toLowerCase());
  // Slack writes a nested list as a sibling that only says how deep it is.
  const depth = Number(el.getAttribute("data-indent") ?? 0);
  if (depth > 0) list.setAttribute(DEPTH, String(depth));
  for (const child of Array.from(el.childNodes)) {
    if (!isElement(child)) continue;
    if (child.tagName === "UL" || child.tagName === "OL") {
      const host = list.lastElementChild ?? list.appendChild(doc.createElement("li"));
      host.append(listOf(child, doc, pre));
      continue;
    }
    const item = itemOf(child, doc, pre);
    if (item.firstChild) list.append(item);
  }
  return list;
}

/** Strips the blank text and line breaks at either end of a line container. */
function trimEnds(nodes: Node[]): Node[] {
  const blank = (n: Node): boolean => isBr(n) || (n.nodeType === 3 && !(n.textContent ?? "").trim());
  let from = 0;
  let to = nodes.length;
  while (from < to && blank(nodes[from]!)) from++;
  while (to > from && blank(nodes[to - 1]!)) to--;
  return nodes.slice(from, to);
}

/** The inside of a list item or heading: one block, so breaks become `<br>`. */
function flatten(pieces: Piece[], doc: Document): Node[] {
  const out: Node[] = [];
  let pending = false;
  for (const piece of pieces) {
    if (typeof piece === "string") {
      pending = out.length > 0;
      continue;
    }
    if (pending && piece.nodeType === 3 && !(piece.textContent ?? "").trim()) continue;
    if (pending && !isBlock(piece) && !isBr(piece) && !isBr(out[out.length - 1]!)) out.push(doc.createElement("br"));
    pending = false;
    out.push(piece);
  }
  return trimEnds(out);
}

/** Groups inline runs into paragraphs; a blank line (two breaks) splits one. */
function assemble(pieces: Piece[], doc: Document): Node[] {
  const blocks: Node[] = [];
  let run: Node[] = [];
  let pending = false;
  const flush = (): void => {
    const kept = trimEnds(run);
    if (kept.length) {
      const p = doc.createElement("p");
      p.append(...kept);
      blocks.push(p);
    }
    run = [];
    pending = false;
  };
  for (const piece of pieces) {
    if (piece === "para") flush();
    else if (piece === "line") pending = run.length > 0;
    else if (isBlock(piece)) {
      flush();
      pushBlock(blocks, piece as HTMLElement);
    } else if (isBr(piece)) {
      if (pending || isBr(run[run.length - 1] ?? null)) flush();
      else if (run.length) run.push(piece);
    } else {
      if ((pending || !run.length) && !(piece.textContent ?? "").trim()) continue;
      if (pending && !isBr(run[run.length - 1]!)) run.push(doc.createElement("br"));
      pending = false;
      run.push(piece);
    }
  }
  flush();
  return blocks;
}

function pushBlock(blocks: Node[], block: HTMLElement): void {
  const depth = Number(block.getAttribute(DEPTH) ?? 0);
  block.removeAttribute(DEPTH);
  const above = blocks[blocks.length - 1];
  if (isList(block) && depth > 0 && isList(above)) {
    let host: HTMLElement = above;
    for (let i = 1; i < depth; i++) {
      const deeper: Element | null | undefined = host.lastElementChild?.lastElementChild;
      if (!deeper || !isList(deeper)) break;
      host = deeper;
    }
    host.lastElementChild?.append(block);
    return;
  }
  if (!isList(block) || block.firstChild) blocks.push(block);
}

/** `**a****b**` is not two bold words, so touching marks become one. */
function mergeTouchingMarks(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll("strong, em, s")).reverse()) {
    const next = el.nextSibling;
    if (!next || !isElement(next) || next.tagName !== el.tagName) continue;
    el.append(...Array.from(next.childNodes));
    next.remove();
  }
}

/** Clipboard HTML as the clean markup a draft holds. A single paragraph comes
 *  back unwrapped, so pasting a phrase stays on the caret's line. */
export function sanitizePastedHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const box = doc.createElement("div");
  box.append(...assemble(walkChildren(doc.body, doc, false), doc));
  mergeTouchingMarks(box);
  const only = box.childNodes.length === 1 ? (box.firstChild as HTMLElement) : null;
  return only?.tagName === "P" ? only.innerHTML : box.innerHTML;
}

/** Handles a paste into an editable body. Plain-text pastes are left to the
 *  browser; anything carrying HTML is replaced by its cleaned form. */
export function pasteIntoDraft(ev: ClipboardEvent, body: HTMLElement): void {
  const html = ev.clipboardData?.getData("text/html");
  if (!html) return;
  ev.preventDefault();
  const clean = sanitizePastedHtml(html);
  const plain = ev.clipboardData?.getData("text/plain") ?? "";
  if (!clean && !plain) return;
  // execCommand keeps the paste on the undo stack and fires `input` itself.
  const done = clean
    ? document.execCommand?.("insertHTML", false, clean)
    : document.execCommand?.("insertText", false, plain);
  if (done) return;
  const sel = window.getSelection();
  let range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
  if (!range || !body.contains(range.commonAncestorContainer)) {
    range = document.createRange();
    range.selectNodeContents(body);
    range.collapse(false);
  }
  range.deleteContents();
  const holder = document.createElement("template");
  if (clean) holder.innerHTML = clean;
  else holder.content.append(plain);
  range.insertNode(holder.content);
  range.collapse(false);
  body.dispatchEvent(new Event("input", { bubbles: true }));
}
