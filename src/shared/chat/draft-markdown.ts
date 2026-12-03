// Serializes the draft editor's contenteditable DOM back to markdown (todo 666).
// The store keeps markdown so a later diff against Claude's version is exact.
// Narrow by design: only the marks the toolbar and a cleaned paste can produce;
// anything else degrades to its text content rather than leaking raw HTML.

const BLOCK_TAGS = new Set(["P", "DIV", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "H1", "H2", "H3"]);

/** Backslash-escapes only the characters that would otherwise become markup.
 *  An underscore between letters never does, and escaping it would put
 *  backslashes into a pasted `:emoji_name:`. */
function escapeText(text: string): string {
  return text.replace(/[\\`*[\]]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&");
}

/** Trailing spaces around a mark push the delimiter outside it, since `** x**`
 *  is not emphasis in any renderer. Each line is marked on its own, so a mark
 *  spanning a blank line still closes. */
function wrapMark(inner: string, mark: string): string {
  return inner
    .split("\n")
    .map((line) => {
      const m = /^(\s*)(.*?)(\s*)$/.exec(line);
      return m?.[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : line;
    })
    .join("\n");
}

function inlineOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const raw = node.textContent ?? "";
    // The renderer writes `<br>\n`; keeping both would turn a line break into a blank line.
    const afterBreak = node.previousSibling?.nodeName === "BR";
    return escapeText(afterBreak ? raw.replace(/^\n/, "") : raw);
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as HTMLElement;
  const kids = () => Array.from(el.childNodes).map(inlineOf).join("");
  switch (el.tagName) {
    case "BR": return "\n";
    case "STRONG": case "B": return wrapMark(kids(), "**");
    case "EM": case "I": return wrapMark(kids(), "_");
    case "S": case "STRIKE": case "DEL": return wrapMark(kids(), "~~");
    // Inside code the escapes are wrong, so read the raw text instead.
    case "CODE": return el.textContent ? `\`${el.textContent}\`` : "";
    case "A": {
      const href = el.getAttribute("href") ?? "";
      const text = kids();
      return href ? `[${text}](${href})` : text;
    }
    default: return kids();
  }
}

function isBlockNode(node: Node): boolean {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as HTMLElement;
  return BLOCK_TAGS.has(el.tagName) || Array.from(el.children).some(isBlockNode);
}

/** A container's children: each block on its own, and each run of inline nodes
 *  between them (what a paste or a typed line leaves unwrapped) as one block. */
function containerBlocks(node: Node, out: string[], listPrefix: string | null): void {
  let run: Node[] = [];
  const flush = (): void => {
    const text = run.map(inlineOf).join("").trim();
    if (text) out.push(text);
    run = [];
  };
  for (const child of Array.from(node.childNodes)) {
    if (!isBlockNode(child)) {
      run.push(child);
      continue;
    }
    flush();
    blocksOf(child, out, listPrefix);
  }
  flush();
}

function blocksOf(node: Node, out: string[], listPrefix: string | null): void {
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as HTMLElement;

  if (el.tagName === "PRE") {
    const code = el.textContent ?? "";
    out.push(`\`\`\`\n${code.replace(/\n+$/, "")}\n\`\`\``);
    return;
  }
  if (el.tagName === "UL" || el.tagName === "OL") {
    const ordered = el.tagName === "OL";
    let n = 1;
    for (const li of Array.from(el.children)) {
      if (li.tagName !== "LI") continue;
      blocksOf(li, out, ordered ? `${n++}. ` : "- ");
    }
    return;
  }
  if (el.tagName === "LI") {
    // A nested list inside the item becomes its own indented block, so pull it
    // out before the item's own inline content is read.
    const nested = Array.from(el.children).filter((c) => c.tagName === "UL" || c.tagName === "OL");
    const own = Array.from(el.childNodes)
      .filter((c) => !nested.includes(c as Element))
      .map(inlineOf)
      .join("")
      .trim();
    const prefix = listPrefix ?? "- ";
    // Continuation lines and nested lists sit under the item's text, which is
    // three columns in on a numbered list.
    const indent = " ".repeat(prefix.length);
    if (own) out.push(`${prefix}${own.replace(/\n/g, `\n${indent}`)}`);
    for (const list of nested) {
      const inner: string[] = [];
      blocksOf(list, inner, null);
      for (const line of inner) out.push(`${indent}${line}`);
    }
    return;
  }
  if (el.tagName === "BLOCKQUOTE") {
    const inner: string[] = [];
    containerBlocks(el, inner, null);
    // One block for the whole quote: a quote's paragraphs (a speaker line, then
    // the words) pushed as separate `> ` blocks would come back as separate quotes.
    const body = joinBlocks(inner);
    if (body) out.push(body.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"));
    return;
  }
  if (/^H[1-3]$/.test(el.tagName)) {
    out.push(`${"#".repeat(Number(el.tagName[1]))} ${inlineOf(el).trim()}`);
    return;
  }

  if (Array.from(el.children).some(isBlockNode)) {
    containerBlocks(el, out, listPrefix);
    return;
  }
  const text = inlineOf(el).trim();
  if (text) out.push(text);
}

/** The editor DOM as markdown. Blank between blocks, single newline inside a
 *  list so consecutive items stay one list. */
export function htmlToMarkdown(root: HTMLElement): string {
  const blocks: string[] = [];
  containerBlocks(root, blocks, null);
  return joinBlocks(blocks).trim();
}

function joinBlocks(blocks: string[]): string {
  let out = "";
  blocks.forEach((block, i) => {
    if (i === 0) {
      out = block;
      return;
    }
    const prev = blocks[i - 1]!;
    const bothList = isListLine(prev) && isListLine(block);
    out += bothList ? `\n${block}` : `\n\n${block}`;
  });
  return out;
}

function isListLine(line: string): boolean {
  return /^\s*(-\s|\d+\.\s|>\s*(-\s|\d+\.\s))/.test(line);
}
