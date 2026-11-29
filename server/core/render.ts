import { fillTemplate, noticeCard } from "../../shared/card-kit.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

export { noticeCard };

function card(content: string) {
  return { schema: "2.0", config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content }] } };
}

function cardWithElements(elements: object[]) {
  return { schema: "2.0", config: { update_multi: true }, body: { elements } };
}

export const REPLY_DECORATION_HEADROOM_BYTES = 512;

export type ReplyRenderTexts = {
  replyCodeFoldLang: string;
  replyCodeFoldPlain: string;
  replyPageLabel?: string;
};

export type ReplyRenderOptions = {
  maxBytes?: number;
  foldCode?: boolean;
  texts?: ReplyRenderTexts;
};

export type DecorateReplyOptions = {
  maxBytes?: number;
  texts?: ReplyRenderTexts;
  firstCardFooter?: string;
  paginate?: boolean;
};

const CODE_FOLD_MIN_LINES = 25;
const LANGUAGE_LABELS: Record<string, string> = {
  py: "Python",
  python: "Python",
  js: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  jsx: "JSX",
  json: "JSON",
  jsonc: "JSON",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  less: "LESS",
  sql: "SQL",
  sh: "Shell",
  shell: "Shell",
  zsh: "Shell",
  bash: "Bash",
  powershell: "PowerShell",
  ps1: "PowerShell",
  yml: "YAML",
  yaml: "YAML",
  xml: "XML",
  md: "Markdown",
  markdown: "Markdown",
  go: "Go",
  golang: "Go",
  rs: "Rust",
  rust: "Rust",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  swift: "Swift",
  rb: "Ruby",
  ruby: "Ruby",
  php: "PHP",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  cxx: "C++",
  cs: "C#",
  csharp: "C#",
  dockerfile: "Dockerfile",
  docker: "Dockerfile",
  diff: "Diff",
  toml: "TOML",
  ini: "INI",
  graphql: "GraphQL",
  lua: "Lua",
  r: "R",
  vue: "Vue",
};

const encoder = new TextEncoder();
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const overhead = encoder.encode(JSON.stringify(card(""))).length;
const noticeOverhead = encoder.encode(JSON.stringify(noticeCard("", "warn"))).length;

// JSON string contents are additive at code point boundaries (excluding the two quotes).
function bytes(text: string): number {
  return encoder.encode(JSON.stringify(text)).length - 2;
}

function cardByteLength(elements: object[]): number {
  return encoder.encode(JSON.stringify(cardWithElements(elements))).length;
}

const SUMMARY_MAX_CHARS = 60;

function isTableSeparatorLine(line: string): boolean {
  return /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/.test(line) ||
    /^ {0,3}\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/.test(line);
}

function isPipeTableLine(line: string): boolean {
  return /^ {0,3}\|.*\|[ \t]*$/.test(line);
}

/** Strips Markdown links/images (`[label](url)` / `![alt](url)`), supporting balanced parentheses inside URLs. */
function stripMarkdownLinks(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const isImage = text[i] === "!" && text[i + 1] === "[";
    if (!isImage && text[i] !== "[") {
      out += text[i++];
      continue;
    }
    const labelStart = isImage ? i + 2 : i + 1;
    let j = labelStart;
    let bracketDepth = 1;
    while (j < text.length && bracketDepth > 0) {
      if (text[j] === "\\" && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (text[j] === "[") bracketDepth++;
      else if (text[j] === "]") bracketDepth--;
      j++;
    }
    if (bracketDepth !== 0 || text[j] !== "(") {
      out += text[i++];
      continue;
    }
    const label = text.slice(labelStart, j - 1);
    let k = j + 1;
    let parenDepth = 1;
    while (k < text.length && parenDepth > 0) {
      if (text[k] === "\\" && k + 1 < text.length) {
        k += 2;
        continue;
      }
      if (text[k] === "(") parenDepth++;
      else if (text[k] === ")") parenDepth--;
      k++;
    }
    if (parenDepth !== 0) {
      out += text[i++];
      continue;
    }
    out += stripMarkdownLinks(label);
    i = k;
  }
  return out;
}

function pickSentinel(source: string): [string, string] {
  for (let code = 0xE000; code <= 0xE0F0; code += 2) {
    const open = String.fromCharCode(code);
    const close = String.fromCharCode(code + 1);
    if (!source.includes(open) && !source.includes(close)) return [open, close];
  }
  return ["\uE000", "\uE001"];
}

/**
 * Protects inline code spans using exact-length contiguous backtick-string matching (CommonMark §6.1),
 * preserving inner backticks and internal whitespace verbatim.
 */
function protectInlineCode(
  text: string,
  openMark: string,
  closeMark: string,
): { work: string; tokens: string[] } {
  const tokens: string[] = [];
  let work = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let backslashes = 0;
      for (let b = i - 1; b >= 0 && text[b] === "\\"; b--) backslashes++;
      if (backslashes % 2 === 1) {
        work += text[i++];
        continue;
      }
      let openEnd = i;
      while (openEnd < text.length && text[openEnd] === "`") openEnd++;
      const delimLen = openEnd - i;

      let j = openEnd;
      let closeStart = -1;
      while (j < text.length) {
        if (text[j] === "`") {
          let runEnd = j;
          while (runEnd < text.length && text[runEnd] === "`") runEnd++;
          if (runEnd - j === delimLen) {
            closeStart = j;
            break;
          }
          j = runEnd;
        } else {
          j++;
        }
      }

      if (closeStart !== -1) {
        let inner = text.slice(openEnd, closeStart);
        if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && /[^ ]/.test(inner)) {
          inner = inner.slice(1, -1);
        }
        const idx = tokens.length;
        tokens.push(inner);
        work += `${openMark}${idx}${closeMark}`;
        i = closeStart + delimLen;
        continue;
      }

      work += text.slice(i, openEnd);
      i = openEnd;
      continue;
    }
    work += text[i++];
  }
  return { work, tokens };
}

/** Extracts plain text from the opening non-table paragraph for Feishu card config.summary (max 60 graphemes). */
export function extractReplySummary(text: string): string {
  const paragraphs = text.split(/\r?\n[ \t]*\r?\n+/);
  for (const rawParagraph of paragraphs) {
    const rawLines = rawParagraph.split(/\r?\n/);
    const skip = new Set<number>();
    for (let idx = 0; idx < rawLines.length; idx++) {
      if (isTableSeparatorLine(rawLines[idx])) {
        skip.add(idx);
        if (idx > 0 && rawLines[idx - 1].includes("|")) skip.add(idx - 1);
        for (let next = idx + 1; next < rawLines.length && rawLines[next].includes("|"); next++) {
          skip.add(next);
        }
      }
    }
    const lines = rawLines.filter((line, idx) => {
      if (skip.has(idx)) return false;
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (isPipeTableLine(line) || isTableSeparatorLine(line)) return false;
      if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) return false;
      if (/^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line)) return false;
      return true;
    }).map(line =>
      line
        .replace(/^ {0,3}(?:>[ \t]*)+/, "")
        .replace(/^ {0,3}#{1,6}[ \t]+/, "")
        .replace(/^ {0,3}(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, ""),
    );
    if (!lines.length) continue;

    const joined = lines.join(" ");
    const [openMark, closeMark] = pickSentinel(joined);
    // Protect inline code spans verbatim before stripping Markdown markers or collapsing whitespace.
    const protectedSpan = protectInlineCode(joined, openMark, closeMark);
    let work = protectedSpan.work;
    const codeTokens = protectedSpan.tokens;

    work = stripMarkdownLinks(work);
    work = work.replace(/(\*\*\*|___)([\s\S]*?)\1/g, "$2");
    work = work.replace(/(\*\*|__)([\s\S]*?)\1/g, "$2");
    work = work.replace(/~~([\s\S]*?)~~/g, "$1");
    work = work.replace(/\*([^*\n]+)\*/g, "$1");
    work = work.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
    work = work.replace(/<\/?(?:font|text_tag|at|br)\b[^>]*>/gi, "");
    work = work.replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1");

    // Collapse runs of whitespace only outside inline code spans, then restore code literals via function replacer.
    work = work.replace(/\s+/g, " ").trim();
    for (let idx = 0; idx < codeTokens.length; idx++) {
      const literal = codeTokens[idx];
      work = work.replaceAll(`${openMark}${idx}${closeMark}`, () => literal);
    }

    if (!work.trim()) continue;
    const units = [...graphemes.segment(work)].map(s => s.segment);
    if (units.length <= SUMMARY_MAX_CHARS) return work;
    return units.slice(0, SUMMARY_MAX_CHARS - 1).join("") + "\u2026";
  }
  return "";
}

export function formatReplyFileName(isoNow: string, template: string, timeZone?: string): string {
  const date = new Date(isoNow);
  const hhmm = Number.isNaN(date.getTime())
    ? "0000"
    : new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date).replace(":", "");
  return fillTemplate(template, { time: hhmm });
}

function formatCodeLanguage(rawInfo: string): string | null {
  const token = rawInfo.trim().split(/\s+/)[0] ?? "";
  if (!token) return null;
  const lower = token.toLowerCase();
  if (Object.hasOwn(LANGUAGE_LABELS, lower)) return LANGUAGE_LABELS[lower];
  const clean = token.replace(/[^A-Za-z0-9+#-]/g, "").slice(0, 20);
  return clean || null;
}

function codePanelTitle(lang: string | null, lines: number, texts: ReplyRenderTexts): string {
  const template = lang ? texts.replyCodeFoldLang : texts.replyCodeFoldPlain;
  const lineText = String(lines);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < template.length) {
    const langIdx = lang !== null ? template.indexOf("{{lang}}", cursor) : -1;
    const linesIdx = template.indexOf("{{lines}}", cursor);
    const nextLang = langIdx !== -1 && (linesIdx === -1 || langIdx < linesIdx);
    const nextIdx = nextLang ? langIdx : linesIdx;
    if (nextIdx === -1) {
      parts.push(template.slice(cursor));
      break;
    }
    parts.push(template.slice(cursor, nextIdx));
    if (nextLang) {
      parts.push(lang!);
      cursor = nextIdx + "{{lang}}".length;
    } else {
      parts.push(lineText);
      cursor = nextIdx + "{{lines}}".length;
    }
  }
  return parts.join("");
}

function codePanel(codeBlock: string, lang: string | null, lines: number, texts: ReplyRenderTexts) {
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: {
        tag: "markdown",
        text_size: "notation",
        content: `<font color='blue'>${codePanelTitle(lang, lines, texts)}</font>`,
      },
      vertical_align: "center",
      icon: {
        tag: "standard_icon",
        token: "down-small-ccm_outlined",
        color: "blue",
        size: "16px 16px",
      },
      icon_position: "follow_text",
      icon_expanded_angle: -180,
    },
    vertical_spacing: "4px",
    padding: "0px 0px 0px 0px",
    elements: [
      {
        tag: "markdown",
        content: codeBlock,
      },
    ],
  };
}

type Segment =
  | { kind: "text"; content: string }
  | { kind: "code"; raw: string; lang: string | null; lines: number };

function splitCodeSegments(
  text: string,
  syntheticOpen = false,
  syntheticClose = false,
): { segments: Segment[]; hasFoldable: boolean } {
  const segments: Segment[] = [];
  let hasFoldable = false;
  let plainStart = 0;
  let offset = 0;
  let open: { char: string; length: number; start: number; rawInfo: string; bodyLines: number } | null = null;

  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0];
    const lineStart = offset;
    offset += line.length;
    const body = line.replace(/\r?\n$/, "");
    if (!open) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
      if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
        open = { char: marker[1][0], length: marker[1].length, start: lineStart, rawInfo: marker[2], bodyLines: 0 };
      }
      continue;
    }
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(body);
    if (closing && closing[1][0] === open.char && closing[1].length >= open.length) {
      const splitAcrossPages =
        (syntheticOpen && open.start === 0) ||
        (syntheticClose && offset === text.length);
      if (!splitAcrossPages && open.bodyLines > CODE_FOLD_MIN_LINES) {
        if (open.start > plainStart) {
          segments.push({ kind: "text", content: text.slice(plainStart, open.start) });
        }
        segments.push({
          kind: "code",
          raw: text.slice(open.start, offset).replace(/\r?\n$/, ""),
          lang: formatCodeLanguage(open.rawInfo),
          lines: open.bodyLines,
        });
        hasFoldable = true;
        plainStart = offset;
      }
      open = null;
      continue;
    }
    open.bodyLines++;
  }

  if (plainStart < text.length) {
    segments.push({ kind: "text", content: text.slice(plainStart) });
  }
  return { segments, hasFoldable };
}

type Fence = { opener: string; marker: string; openBytes: number; closeBytes: number };
type Cut = { offset: number; bytes: number; fence: Fence | null; priority: number };

function cutPoints(text: string, budget: number): Cut[] {
  const cuts: Cut[] = [{ offset: 0, bytes: 0, fence: null, priority: 0 }];
  let fence: Fence | null = null;
  let offset = 0;
  let total = 0;
  function append(token: string, priority: number) {
    offset += token.length;
    total += bytes(token);
    cuts.push({ offset, bytes: total, fence, priority });
  }
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0];
    const body = line.replace(/\r?\n$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    if (marker && !fence && bytes(line) <= budget / 2 && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      const opener = body + "\n";
      const openBytes = bytes(opener);
      const closeBytes = bytes(marker[1]);
      // A serialized scalar takes at most six bytes, plus two for an escaped newline.
      if (openBytes + closeBytes + 8 <= budget) {
        fence = { opener, marker: marker[1], openBytes, closeBytes };
        append(line, 0);
        continue;
      }
    }
    const closes = marker && fence && marker[1].startsWith(fence.marker) && !marker[2].trim();
    if (closes && fence && bytes(line) + fence.openBytes <= budget) {
      fence = null;
      append(line, 1);
      continue;
    }
    // Even a closing marker may have an arbitrarily long run or trailing spaces.
    for (const { segment } of graphemes.segment(line)) append(segment, 0);
    if (closes) {
      fence = null;
      cuts[cuts.length - 1].fence = null;
    }
    cuts[cuts.length - 1].priority = body.trim() ? 1 : 2;
  }
  return cuts;
}

type PlainPage = {
  content: string;
  syntheticOpen: boolean;
  syntheticClose: boolean;
};

function splitPlainPages(text: string, maxBytes: number): PlainPage[] {
  const budget = maxBytes - overhead;
  if (bytes(text) <= budget) return [{ content: text, syntheticOpen: false, syntheticClose: false }];
  if (!(budget > 0)) throw new RangeError("Card budget is too small");

  const cuts = cutPoints(text, budget);
  const pages: PlainPage[] = [];
  let start = 0;
  while (start < cuts.length - 1) {
    const first = cuts[start];
    let end = start;
    let bestPriority = -1;
    for (let i = start + 1; i < cuts.length; i++) {
      const cut = cuts[i];
      const used = cut.bytes - first.bytes + (first.fence?.openBytes ?? 0);
      if (used > budget) break;
      if (i === cuts.length - 1) {
        end = i;
        break;
      }
      const separatorBytes = text[cut.offset - 1] === "\n" ? 0 : 2;
      const size = used + (cut.fence ? separatorBytes + cut.fence.closeBytes : 0);
      const priority = cut.priority === 2 && size < budget * 0.7 ? 1 : cut.priority;
      if (size <= budget && priority >= bestPriority) {
        end = i;
        bestPriority = priority;
      }
    }
    if (end === start) throw new RangeError("Card budget cannot fit the next character and its fences");
    const last = cuts[end];
    const syntheticOpen = first.fence !== null;
    const syntheticClose = end < cuts.length - 1 && last.fence !== null;
    let content = (first.fence?.opener ?? "") + text.slice(first.offset, last.offset);
    if (syntheticClose && last.fence) {
      content += (content.endsWith("\n") ? "" : "\n") + last.fence.marker;
    }
    pages.push({ content, syntheticOpen, syntheticClose });
    start = end;
  }
  return pages;
}

function renderFoldedPage(page: PlainPage, maxBytes: number, texts: ReplyRenderTexts): object {
  const { segments, hasFoldable } = splitCodeSegments(page.content, page.syntheticOpen, page.syntheticClose);
  if (!hasFoldable) return card(page.content);
  const elements: object[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === "code") {
      elements.push(codePanel(seg.raw, seg.lang, seg.lines, texts));
      continue;
    }
    let content = seg.content;
    if (i > 0 && segments[i - 1].kind === "code") content = content.replace(/^(?:\r?\n)+/, "");
    if (i + 1 < segments.length && segments[i + 1].kind === "code") content = content.replace(/(?:\r?\n)+$/, "");
    if (content) elements.push({ tag: "markdown", content });
  }
  if (elements.length === 0 || cardByteLength(elements) > maxBytes) {
    return card(page.content);
  }
  return cardWithElements(elements);
}

export function renderReply(text: string, opts?: ReplyRenderOptions): object[] {
  const maxBytes = opts?.maxBytes ?? 18000;
  const pages = splitPlainPages(text, maxBytes);
  if (opts?.foldCode === false) return pages.map(page => card(page.content));
  const texts = opts?.texts ?? zhCN;
  return pages.map(page => renderFoldedPage(page, maxBytes, texts));
}

export function cardHasCollapsiblePanel(replyCard: object): boolean {
  const body = (replyCard as { body?: { elements?: Array<{ tag?: unknown }> } }).body;
  return Array.isArray(body?.elements) && body.elements.some(el => el?.tag === "collapsible_panel");
}

/**
 * 发正式回复用的卡片。出错类回复（outcome 为 error）改用带提醒图标的提示卡；
 * 只在一张卡放得下时换样式，保证和 renderReply 的张数一致（回复按张数记已发进度）。
 */
export function replyCards(
  text: string,
  outcome: "reply" | "interrupted" | "error" | undefined,
  opts?: ReplyRenderOptions,
): object[] {
  const cards = renderReply(text, opts);
  // 提示卡比回复卡多一个图标：按提示卡自己的开销算，放得下才换；放不下就照常发回复卡（张数仍是 1）。
  const fitsNotice = bytes(text) <= (opts?.maxBytes ?? 18000) - noticeOverhead;
  return outcome === "error" && cards.length === 1 && fitsNotice ? [noticeCard(text, "warn")] : cards;
}

type MutableCard = {
  schema?: string;
  config?: Record<string, unknown>;
  body?: { elements?: Array<Record<string, unknown>> };
};

function cardSourceText(replyCard: object): string {
  const body = (replyCard as MutableCard).body;
  if (!Array.isArray(body?.elements)) return "";
  const parts: string[] = [];
  for (const el of body.elements) {
    if (el?.tag === "markdown" && typeof el.content === "string") {
      parts.push(el.content);
    } else if (el?.tag === "collapsible_panel" && Array.isArray(el.elements)) {
      for (const inner of el.elements as Array<{ content?: unknown }>) {
        if (typeof inner?.content === "string") parts.push(inner.content);
      }
    }
  }
  return parts.join("\n\n");
}

function jsonByteLength(value: object): number {
  return encoder.encode(JSON.stringify(value)).length;
}

export function decorateReplyCard(
  baseCard: object,
  opts: {
    pageIndex: number;
    totalPages: number;
    maxBytes?: number;
    texts?: ReplyRenderTexts;
    footer?: string;
    paginate?: boolean;
  },
): object {
  const maxBytes = opts.maxBytes ?? 18000;
  const limit = maxBytes + REPLY_DECORATION_HEADROOM_BYTES;
  const texts = opts.texts ?? zhCN;
  const wantLabel = (opts.paginate ?? true) && opts.totalPages >= 2;
  const labelText = wantLabel
    ? `<font color='grey'>${fillTemplate(texts.replyPageLabel ?? zhCN.replyPageLabel, { index: opts.pageIndex + 1, total: opts.totalPages })}</font>`
    : "";
  const fullSummary = extractReplySummary(cardSourceText(baseCard));
  const footer = opts.footer;

  const assemble = (includeLabel: boolean, summary: string, includeFooter: boolean): object => {
    const cloned = structuredClone(baseCard) as MutableCard;
    const elements = Array.isArray(cloned.body?.elements) ? cloned.body!.elements : [];
    if (includeLabel && labelText) {
      const first = elements[0];
      if (first?.tag === "markdown" && typeof first.content === "string") {
        first.content = `${labelText}\n${first.content}`;
      } else {
        elements.unshift({ tag: "markdown", content: labelText });
      }
    }
    if (includeFooter && footer) {
      const last = elements[elements.length - 1];
      if (last?.tag === "markdown" && typeof last.content === "string") {
        last.content = `${last.content}\n\n${footer}`;
      } else {
        elements.push({ tag: "markdown", content: footer });
      }
    }
    if (summary) {
      cloned.config = { ...(cloned.config ?? {}), summary: { content: summary } };
    }
    return cloned;
  };

  const withAll = assemble(wantLabel, fullSummary, Boolean(footer));
  if (jsonByteLength(withAll) <= limit) return withAll;

  if (fullSummary) {
    const units = [...graphemes.segment(fullSummary)].map(s => s.segment);
    let lo = 1;
    let hi = units.length - 1;
    let best: object | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = assemble(wantLabel, units.slice(0, mid).join("") + "\u2026", Boolean(footer));
      if (jsonByteLength(candidate) <= limit) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) return best;
  }

  const noSummary = assemble(wantLabel, "", Boolean(footer));
  if (jsonByteLength(noSummary) <= limit) return noSummary;

  const noLabel = assemble(false, "", Boolean(footer));
  if (jsonByteLength(noLabel) <= limit) return noLabel;

  return structuredClone(baseCard);
}

export function decorateReplyCards(cards: readonly object[], opts?: DecorateReplyOptions): object[] {
  const totalPages = cards.length;
  return cards.map((baseCard, pageIndex) =>
    decorateReplyCard(baseCard, {
      pageIndex,
      totalPages,
      maxBytes: opts?.maxBytes,
      texts: opts?.texts,
      footer: pageIndex === 0 ? opts?.firstCardFooter : undefined,
      paginate: opts?.paginate,
    }),
  );
}
