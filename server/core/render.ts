function card(content: string) {
  return { schema: "2.0", config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content }] } };
}

const encoder = new TextEncoder();
const overhead = encoder.encode(JSON.stringify(card(""))).length;

// JSON string contents are additive at code point boundaries (excluding the two quotes).
function bytes(text: string): number {
  return encoder.encode(JSON.stringify(text)).length - 2;
}

type Fence = { opener: string; marker: string; openBytes: number; closeBytes: number };
type Cut = { offset: number; bytes: number; fence: Fence | null; priority: number };

function cutPoints(text: string): Cut[] {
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
    if (marker && !fence && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      const opener = body + "\n";
      fence = { opener, marker: marker[1], openBytes: bytes(opener), closeBytes: bytes(marker[1]) };
      append(line, 0);
    } else if (marker && fence && marker[1].startsWith(fence.marker) && !marker[2].trim()) {
      fence = null;
      append(line, 1);
    } else {
      for (const char of line) append(char, 0);
      cuts[cuts.length - 1].priority = body.trim() ? 1 : 2;
    }
  }
  return cuts;
}

export function renderReply(text: string, opts?: { maxBytes?: number }): object[] {
  const budget = (opts?.maxBytes ?? 18000) - overhead;
  if (bytes(text) <= budget) return [card(text)];
  if (!(budget > 0)) throw new RangeError("Card budget is too small");

  const cuts = cutPoints(text);
  const cards = [];
  let start = 0;
  while (start < cuts.length - 1) {
    const first = cuts[start];
    let end = start;
    // Prefer the last paragraph break, then a line break, then a code point.
    for (let i = start + 1; i < cuts.length; i++) {
      const cut = cuts[i];
      const used = cut.bytes - first.bytes + (first.fence?.openBytes ?? 0);
      if (used > budget) break;
      if (i === cuts.length - 1) {
        end = i;
        break;
      }
      // Keep the synthetic newline separate from any newline in the source.
      const padding = cut.fence ? 2 + cut.fence.closeBytes : 0;
      if (used + padding <= budget && (end === start || cut.priority >= cuts[end].priority)) end = i;
    }
    if (end === start) throw new RangeError("Card budget cannot fit the next character and its fences");
    const last = cuts[end];
    let content = (first.fence?.opener ?? "") + text.slice(first.offset, last.offset);
    if (end < cuts.length - 1 && last.fence) {
      content += "\n" + last.fence.marker;
    }
    cards.push(card(content));
    start = end;
  }
  return cards;
}
