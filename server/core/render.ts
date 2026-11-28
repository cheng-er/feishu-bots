import { noticeCard } from "../../shared/card-kit.ts";

export { noticeCard };

function card(content: string) {
  return { schema: "2.0", config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content }] } };
}

const encoder = new TextEncoder();
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const overhead = encoder.encode(JSON.stringify(card(""))).length;
const noticeOverhead = encoder.encode(JSON.stringify(noticeCard("", "warn"))).length;

// JSON string contents are additive at code point boundaries (excluding the two quotes).
function bytes(text: string): number {
  return encoder.encode(JSON.stringify(text)).length - 2;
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

export function renderReply(text: string, opts?: { maxBytes?: number }): object[] {
  const budget = (opts?.maxBytes ?? 18000) - overhead;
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

/**
 * 发正式回复用的卡片。出错类回复（outcome 为 error）改用带提醒图标的提示卡；
 * 只在一张卡放得下时换样式，保证和 renderReply 的张数一致（回复按张数记已发进度）。
 */
export function replyCards(text: string, outcome: "reply" | "interrupted" | "error" | undefined, opts?: { maxBytes?: number }): object[] {
  const cards = renderReply(text, opts);
  // 提示卡比回复卡多一个图标：按提示卡自己的开销算，放得下才换；放不下就照常发回复卡（张数仍是 1）。
  const fitsNotice = bytes(text) <= (opts?.maxBytes ?? 18000) - noticeOverhead;
  return outcome === "error" && cards.length === 1 && fitsNotice ? [noticeCard(text, "warn")] : cards;
}
