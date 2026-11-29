import { noticeCard } from "../../shared/card-kit.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

export { noticeCard };

function card(content: string) {
  return { schema: "2.0", config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content }] } };
}

function cardWithElements(elements: object[]) {
  return { schema: "2.0", config: { update_multi: true }, body: { elements } };
}

export type ReplyRenderTexts = {
  replyCodeFoldLang: string;
  replyCodeFoldPlain: string;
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

function cardByteLength(elements: object[]): number {
  return encoder.encode(JSON.stringify(cardWithElements(elements))).length;
}

function formatCodeLanguage(rawInfo: string): string | null {
  const token = rawInfo.trim().split(/\s+/)[0] ?? "";
  if (!token) return null;
  const known = LANGUAGE_LABELS[token.toLowerCase()];
  if (known) return known;
  const clean = token.replace(/[<>&'"]/g, "").slice(0, 24);
  if (!clean) return null;
  return /^[a-z]/.test(clean) && clean === clean.toLowerCase()
    ? clean[0].toUpperCase() + clean.slice(1)
    : clean;
}

function codePanelTitle(lang: string | null, lines: number, texts: ReplyRenderTexts): string {
  const template = lang ? texts.replyCodeFoldLang : texts.replyCodeFoldPlain;
  return template
    .replace("{{lang}}", lang ?? "")
    .replace("{{lines}}", String(lines));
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

function splitCodeSegments(text: string): { segments: Segment[]; hasFoldable: boolean } {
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
      if (open.bodyLines > CODE_FOLD_MIN_LINES) {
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

function renderPlainReply(text: string, maxBytes: number): object[] {
  const budget = maxBytes - overhead;
  if (bytes(text) <= budget) return [card(text)];
  if (!(budget > 0)) throw new RangeError("Card budget is too small");

  const cuts = cutPoints(text, budget);
  const cards = [];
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
    let content = (first.fence?.opener ?? "") + text.slice(first.offset, last.offset);
    if (end < cuts.length - 1 && last.fence) {
      content += (content.endsWith("\n") ? "" : "\n") + last.fence.marker;
    }
    cards.push(card(content));
    start = end;
  }
  return cards;
}

export function renderReply(text: string, opts?: ReplyRenderOptions): object[] {
  const maxBytes = opts?.maxBytes ?? 18000;
  if (opts?.foldCode === false) return renderPlainReply(text, maxBytes);
  const { segments, hasFoldable } = splitCodeSegments(text);
  if (!hasFoldable) return renderPlainReply(text, maxBytes);

  const texts = opts?.texts ?? zhCN;
  const cards: object[] = [];
  let current: object[] = [];
  const flush = () => {
    if (current.length > 0) {
      cards.push(cardWithElements(current));
      current = [];
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === "code") {
      const panel = codePanel(seg.raw, seg.lang, seg.lines, texts);
      if (cardByteLength([...current, panel]) <= maxBytes) {
        current.push(panel);
      } else if (current.length > 0 && cardByteLength([panel]) <= maxBytes) {
        flush();
        current.push(panel);
      } else {
        // Single code block exceeds card budget -> fall back to plain fenced split (SEND-01).
        flush();
        cards.push(...renderPlainReply(seg.raw, maxBytes));
      }
      continue;
    }

    let content = seg.content;
    if (i > 0 && segments[i - 1].kind === "code") content = content.replace(/^(?:\r?\n)+/, "");
    if (i + 1 < segments.length && segments[i + 1].kind === "code") content = content.replace(/(?:\r?\n)+$/, "");
    if (!content) continue;

    const el = { tag: "markdown", content };
    if (cardByteLength([...current, el]) <= maxBytes) {
      current.push(el);
    } else if (current.length > 0 && cardByteLength([el]) <= maxBytes) {
      flush();
      current.push(el);
    } else {
      flush();
      cards.push(...renderPlainReply(content, maxBytes));
    }
  }
  flush();
  return cards.length > 0 ? cards : [card("")];
}

export function cardHasCollapsiblePanel(replyCard: object): boolean {
  const body = (replyCard as { body?: { elements?: Array<{ tag?: unknown }> } }).body;
  return Array.isArray(body?.elements) && body.elements.some(el => el?.tag === "collapsible_panel");
}

export function flattenCardPanels(replyCard: object): object {
  const body = (replyCard as { body?: { elements?: Array<Record<string, unknown>> } }).body;
  if (!Array.isArray(body?.elements)) return replyCard;
  const parts: string[] = [];
  for (const el of body.elements) {
    if (el?.tag === "markdown" && typeof el.content === "string") {
      parts.push(el.content);
    } else if (el?.tag === "collapsible_panel" && Array.isArray(el.elements)) {
      for (const inner of el.elements as Array<Record<string, unknown>>) {
        if (inner?.tag === "markdown" && typeof inner.content === "string") parts.push(inner.content);
      }
    }
  }
  return card(parts.join("\n\n"));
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
