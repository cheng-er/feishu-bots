import { fillTemplate, noticeCard } from "../../shared/card-kit.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

export { noticeCard };

function card(content: string, summary?: string) {
  return {
    schema: "2.0",
    config: summary ? { update_multi: true, summary: { content: summary } } : { update_multi: true },
    body: { elements: [{ tag: "markdown", content }] },
  };
}

function cardWithElements(elements: object[], summary?: string) {
  return {
    schema: "2.0",
    config: summary ? { update_multi: true, summary: { content: summary } } : { update_multi: true },
    body: { elements },
  };
}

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

function cardByteLength(elements: object[], summary?: string): number {
  return encoder.encode(JSON.stringify(cardWithElements(elements, summary))).length;
}

const SUMMARY_MAX_CHARS = 60;

/** Extracts plain text from the opening paragraph for Feishu card config.summary (max 60 graphemes). */
export function extractReplySummary(text: string): string {
  const paragraphs = text.split(/\r?\n[ \t]*\r?\n+/);
  for (const rawParagraph of paragraphs) {
    const lines = rawParagraph.split(/\r?\n/).filter(line => {
      const trimmed = line.trim();
      if (!trimmed) return false;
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
    let plain = lines.join(" ");
    plain = plain.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    plain = plain.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    plain = plain.replace(/(`+)([\s\S]*?)\1/g, "$2");
    plain = plain.replace(/(\*\*\*|___)([\s\S]*?)\1/g, "$2");
    plain = plain.replace(/(\*\*|__)([\s\S]*?)\1/g, "$2");
    plain = plain.replace(/~~([\s\S]*?)~~/g, "$1");
    plain = plain.replace(/\*([^*\n]+)\*/g, "$1");
    plain = plain.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
    plain = plain.replace(/<\/?(?:font|text_tag|at|br)\b[^>]*>/gi, "");
    plain = plain.replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1");
    plain = plain.replace(/\s+/g, " ").trim();
    if (!plain) continue;
    const units = [...graphemes.segment(plain)].map(s => s.segment);
    if (units.length <= SUMMARY_MAX_CHARS) return plain;
    return units.slice(0, SUMMARY_MAX_CHARS - 1).join("") + "\u2026";
  }
  return "";
}

function pageLabelPrefix(index: number, total: number, texts: ReplyRenderTexts): string {
  const label = fillTemplate(texts.replyPageLabel ?? zhCN.replyPageLabel, { index, total });
  return `<font color='grey'>${label}</font>\n`;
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

function renderFoldedPage(
  page: PlainPage,
  maxBytes: number,
  texts: ReplyRenderTexts,
  prefix = "",
  summary?: string,
): object {
  const { segments, hasFoldable } = splitCodeSegments(page.content, page.syntheticOpen, page.syntheticClose);
  if (!hasFoldable) return card(prefix + page.content, summary);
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
  if (prefix) {
    const first = elements[0] as { tag?: string; content?: string } | undefined;
    if (first?.tag === "markdown" && typeof first.content === "string") {
      first.content = prefix + first.content;
    } else {
      elements.unshift({ tag: "markdown", content: prefix.trimEnd() });
    }
  }
  if (elements.length === 0 || cardByteLength(elements, summary) > maxBytes) {
    return card(prefix + page.content, summary);
  }
  return cardWithElements(elements, summary);
}

function buildDecoratedCards(
  pages: readonly PlainPage[],
  maxBytes: number,
  foldCode: boolean,
  texts: ReplyRenderTexts,
  includeLabel: boolean,
  includeSummary: boolean,
): { cards: object[]; maxOverflow: number } {
  const total = pages.length;
  const cards: object[] = [];
  let maxOverflow = 0;
  for (let i = 0; i < total; i++) {
    const page = pages[i];
    const prefix = includeLabel && total >= 2 ? pageLabelPrefix(i + 1, total, texts) : "";
    const summary = includeSummary ? extractReplySummary(page.content) || undefined : undefined;
    const rendered = foldCode
      ? renderFoldedPage(page, maxBytes, texts, prefix, summary)
      : card(prefix + page.content, summary);
    const overflow = encoder.encode(JSON.stringify(rendered)).length - maxBytes;
    if (overflow > maxOverflow) maxOverflow = overflow;
    cards.push(rendered);
  }
  return { cards, maxOverflow };
}

export function replyPageCount(text: string, opts?: { maxBytes?: number }): number {
  return splitPlainPages(text, opts?.maxBytes ?? 18000).length;
}

export function renderLongReplyFirstCard(text: string, footer: string, opts?: ReplyRenderOptions): object {
  const maxBytes = opts?.maxBytes ?? 18000;
  const foldCode = opts?.foldCode !== false;
  const texts = opts?.texts ?? zhCN;
  const suffix = "\n\n" + footer;
  const attempt = (pageMaxBytes: number) => {
    const first = splitPlainPages(text, pageMaxBytes)[0];
    const summary = extractReplySummary(first.content) || undefined;
    const withFooter: PlainPage = { ...first, content: first.content + suffix };
    const rendered = foldCode
      ? renderFoldedPage(withFooter, maxBytes, texts, "", summary)
      : card(withFooter.content, summary);
    const overflow = encoder.encode(JSON.stringify(rendered)).length - maxBytes;
    return { rendered, overflow };
  };

  let res = attempt(maxBytes);
  if (res.overflow <= 0) return res.rendered;
  let adjusted = maxBytes - res.overflow;
  for (let step = 0; step < 6 && adjusted > overhead; step++) {
    try {
      res = attempt(adjusted);
    } catch (error) {
      if (error instanceof RangeError) break;
      throw error;
    }
    if (res.overflow <= 0) return res.rendered;
    adjusted -= res.overflow;
  }
  return card(splitPlainPages(text, maxBytes)[0].content + suffix);
}

export function renderReply(text: string, opts?: ReplyRenderOptions): object[] {
  const maxBytes = opts?.maxBytes ?? 18000;
  const foldCode = opts?.foldCode !== false;
  const texts = opts?.texts ?? zhCN;
  const initialPages = splitPlainPages(text, maxBytes);

  const initial = buildDecoratedCards(initialPages, maxBytes, foldCode, texts, true, true);
  if (initial.maxOverflow === 0) return initial.cards;

  let adjustedMaxBytes = maxBytes - initial.maxOverflow;
  for (let step = 0; step < 6 && adjustedMaxBytes > overhead; step++) {
    let repaged: PlainPage[];
    try {
      repaged = splitPlainPages(text, adjustedMaxBytes);
    } catch (error) {
      if (error instanceof RangeError) break;
      throw error;
    }
    const next = buildDecoratedCards(repaged, maxBytes, foldCode, texts, true, true);
    if (next.maxOverflow === 0) return next.cards;
    adjustedMaxBytes -= next.maxOverflow;
  }

  // Budget is too small to fit the fixed label/summary overhead; degrade to exact 22c6b917 output.
  return buildDecoratedCards(initialPages, maxBytes, foldCode, texts, false, false).cards;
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
  const maxBytes = opts?.maxBytes ?? 18000;
  // 提示卡比回复卡多一个图标：按提示卡自己的开销算，放得下才换；放不下就照常发回复卡（张数仍是 1）。
  const fitsNotice = bytes(text) <= maxBytes - noticeOverhead;
  if (outcome === "error" && cards.length === 1 && fitsNotice) {
    const base = noticeCard(text, "warn") as { schema: string; config: Record<string, unknown>; body: object };
    const summary = extractReplySummary(text);
    if (summary) {
      const withSummary = { ...base, config: { ...base.config, summary: { content: summary } } };
      if (encoder.encode(JSON.stringify(withSummary)).length <= maxBytes) return [withSummary];
    }
    return [base];
  }
  return cards;
}
