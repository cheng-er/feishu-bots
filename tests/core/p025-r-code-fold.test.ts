import assert from "node:assert/strict";
import test from "node:test";
import { renderReply, replyCards } from "../../server/core/render.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

type CardLike = {
  schema: string;
  config: { update_multi: boolean };
  body: { elements: Array<Record<string, unknown>> };
};

function makeLines(n: number, prefix = "x = "): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join("\n");
}

function makeCodeBlock(lines: number, lang = "python", fence = "```", bodyPrefix = "line_"): string {
  return `${fence}${lang}\n${makeLines(lines, bodyPrefix)}\n${fence}`;
}

test("P025-R-I01 30-line python block folds whole code into collapsed panel with Chinese title", () => {
  const code = makeCodeBlock(30, "python");
  const cards = renderReply(code, { texts: zhCN } as never) as CardLike[];
  assert.equal(cards.length, 1);
  const elements = cards[0].body.elements;
  assert.equal(elements.length, 1, "whole code block must go into one panel without 8-line preview outside");
  const panel = elements[0];
  assert.equal(panel.tag, "collapsible_panel");
  assert.equal(panel.expanded, false);
  const header = panel.header as Record<string, unknown>;
  assert.deepEqual(header.title, {
    tag: "markdown",
    text_size: "notation",
    content: "<font color='blue'>Python 代码 · 30 行</font>",
  });
  assert.equal(header.vertical_align, "center");
  assert.deepEqual(header.icon, {
    tag: "standard_icon",
    token: "down-small-ccm_outlined",
    color: "blue",
    size: "16px 16px",
  });
  assert.equal(header.icon_position, "follow_text");
  assert.equal(header.icon_expanded_angle, -180);
  assert.equal(panel.vertical_spacing, "4px");
  assert.equal(panel.padding, "0px 0px 0px 0px");
  const inner = panel.elements as Array<{ tag: string; content: string }>;
  assert.equal(inner.length, 1);
  assert.equal(inner[0].tag, "markdown");
  assert.equal(inner[0].content, code);
});

test("P025-R-I02 25-line code block is not folded and stays byte-for-byte identical", () => {
  const code = makeCodeBlock(25, "python");
  const cards = renderReply(code, { texts: zhCN } as never) as CardLike[];
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0], {
    schema: "2.0",
    config: { update_multi: true, summary: { content: "line_1 line_2 line_3 line_4 line_5 line_6 line_7 line_8 lin…" } },
    body: { elements: [{ tag: "markdown", content: code }] },
  });
});

test("P025-R-I03 40-line code block without language uses plain Chinese title", () => {
  const code = makeCodeBlock(40, "");
  const cards = renderReply(code, { texts: zhCN } as never) as CardLike[];
  assert.equal(cards.length, 1);
  assert.equal(cards[0].body.elements.length, 1);
  const panel = cards[0].body.elements[0];
  assert.equal(panel.tag, "collapsible_panel");
  assert.equal(panel.expanded, false);
  const header = panel.header as { title: { content: string } };
  assert.equal(header.title.content, "<font color='blue'>代码 · 40 行</font>");
  const inner = panel.elements as Array<{ tag: string; content: string }>;
  assert.equal(inner[0].content, code);
});

test("P025-R-I04 mixed text, table, long code, text, short code preserves order and folds only long code", () => {
  const intro = "结论如下：\n\n| 模型 | 速度 |\n| --- | --- |\n| Neon | 快 |";
  const longCode = makeCodeBlock(30, "ts");
  const mid = "下面的短示例不用折叠：";
  const shortCode = makeCodeBlock(10, "js");
  const full = `${intro}\n\n${longCode}\n\n${mid}\n\n${shortCode}`;

  const cards = renderReply(full, { texts: zhCN } as never) as CardLike[];
  assert.equal(cards.length, 1);
  const els = cards[0].body.elements;
  assert.equal(els.length, 3);

  assert.equal(els[0].tag, "markdown");
  assert.equal(els[0].content, intro);

  assert.equal(els[1].tag, "collapsible_panel");
  assert.equal(els[1].expanded, false);
  assert.equal((els[1].header as { title: { content: string } }).title.content, "<font color='blue'>TypeScript 代码 · 30 行</font>");
  assert.equal((els[1].elements as Array<{ content: string }>)[0].content, longCode);

  assert.equal(els[2].tag, "markdown");
  assert.equal(els[2].content, `${mid}\n\n${shortCode}`);
});

test("P025-R-I05 tilde fences, inner backtick lines, and unclosed fences do not break markdown", () => {
  // 1) ~~~ fence containing ``` lines inside -> folds intact as 1 panel.
  const innerWithBackticks = [
    "```python",
    "print('nested')",
    "```",
    ...Array.from({ length: 27 }, (_, i) => `row_${i + 1}`),
  ].join("\n");
  const tildeBlock = `~~~markdown\n${innerWithBackticks}\n~~~`;
  const tildeCards = renderReply(tildeBlock, { texts: zhCN } as never) as CardLike[];
  assert.equal(tildeCards.length, 1);
  assert.equal(tildeCards[0].body.elements.length, 1);
  assert.equal(tildeCards[0].body.elements[0].tag, "collapsible_panel");
  assert.equal(
    (tildeCards[0].body.elements[0].header as { title: { content: string } }).title.content,
    "<font color='blue'>Markdown 代码 · 30 行</font>",
  );
  assert.equal((tildeCards[0].body.elements[0].elements as Array<{ content: string }>)[0].content, tildeBlock);

  // 2) 4-backtick fence containing 3-backtick lines inside -> folds intact.
  const fourTickBlock = "````md\n" + innerWithBackticks + "\n````";
  const fourCards = renderReply(fourTickBlock, { texts: zhCN } as never) as CardLike[];
  assert.equal(fourCards.length, 1);
  assert.equal(fourCards[0].body.elements[0].tag, "collapsible_panel");
  assert.equal((fourCards[0].body.elements[0].elements as Array<{ content: string }>)[0].content, fourTickBlock);

  // 3) Unclosed fence with 35 lines -> NOT folded, preserved as plain markdown.
  const unclosed = "```python\n" + makeLines(35, "unclosed_");
  const unclosedCards = renderReply(unclosed, { texts: zhCN } as never) as CardLike[];
  assert.equal(unclosedCards.length, 1);
  assert.deepEqual(unclosedCards[0], {
    schema: "2.0",
    config: { update_multi: true, summary: { content: "unclosed_1 unclosed_2 unclosed_3 unclosed_4 unclosed_5 uncl…" } },
    body: { elements: [{ tag: "markdown", content: unclosed }] },
  });
});

test("P025-R-I06 oversized single code block falls back to plain multi-card fenced split within budget", () => {
  const hugeLines = Array.from({ length: 300 }, (_, i) => `const value_${i} = "${"x".repeat(80)}";`).join("\n");
  const hugeCode = "```ts\n" + hugeLines + "\n```";
  const maxBytes = 18000;
  const cards = renderReply(hugeCode, { maxBytes, texts: zhCN } as never) as CardLike[];
  assert.ok(cards.length >= 2, "oversized code block must split across multiple cards");
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    assert.ok(Buffer.byteLength(JSON.stringify(card)) <= maxBytes, "every card must stay within byte budget");
    assert.equal(card.body.elements.length, 1);
    assert.equal(card.body.elements[0].tag, "markdown", "oversized code must not use collapsible_panel");
    const raw = String(card.body.elements[0].content);
    const prefix = `<font color='grey'>（第 ${i + 1} 张，共 ${cards.length} 张）</font>\n`;
    assert.ok(raw.startsWith(prefix), "multi-card split must carry Z3 pagination label");
    const content = raw.slice(prefix.length);
    assert.ok(content.startsWith("```ts\n"), "split cards must reopen ts fence");
    assert.ok(content.endsWith("\n```"), "split cards must close ts fence");
  }
  // Ensure no panel appears anywhere in the JSON.
  assert.equal(JSON.stringify(cards).includes("collapsible_panel"), false);
});

test("P025-R-I09 notice path calling renderReply(text)[0] stays valid and folds long code", () => {
  const plainCard = renderReply("普通通知内容")[0] as CardLike;
  assert.equal(plainCard.schema, "2.0");
  assert.equal(plainCard.body.elements[0].tag, "markdown");
  assert.equal(plainCard.body.elements[0].content, "普通通知内容");

  const codeNotice = `巡检脚本：\n\n${makeCodeBlock(30, "python")}`;
  const noticeCard = renderReply(codeNotice)[0] as CardLike;
  assert.equal(noticeCard.schema, "2.0");
  assert.ok(Buffer.byteLength(JSON.stringify(noticeCard)) <= 18000);
  assert.equal(noticeCard.body.elements.length, 2);
  assert.equal(noticeCard.body.elements[0].tag, "markdown");
  assert.equal(noticeCard.body.elements[1].tag, "collapsible_panel");
});

test("P025-R-I10 English locale formats code fold titles as '<Lang> code · N lines' and 'Code · N lines'", () => {
  const pyCards = replyCards(makeCodeBlock(120, "python"), "reply", { texts: en } as never) as CardLike[];
  assert.equal(pyCards.length, 1);
  assert.equal(pyCards[0].body.elements[0].tag, "collapsible_panel");
  assert.equal(
    (pyCards[0].body.elements[0].header as { title: { content: string } }).title.content,
    "<font color='blue'>Python code · 120 lines</font>",
  );

  const plainCards = replyCards(makeCodeBlock(40, ""), "reply", { texts: en } as never) as CardLike[];
  assert.equal(plainCards.length, 1);
  assert.equal(plainCards[0].body.elements[0].tag, "collapsible_panel");
  assert.equal(
    (plainCards[0].body.elements[0].header as { title: { content: string } }).title.content,
    "<font color='blue'>Code · 40 lines</font>",
  );
});

test("P025-R-RV01 folded pagination matches legacy d8a0d05 page count and boundaries", () => {
  const cases = [
    // Exact review probe RV-I07 input
    "A".repeat(17400) + "\n\n" + makeCodeBlock(30, "python") + "\n\n" + "Z".repeat(17500) + "UNSENT_TAIL_MARKER",
    // Exact review probe RV-G07 input
    "A".repeat(17200) + "\n\n" + makeCodeBlock(30, "python") + "\n\n" + "Z".repeat(17500) + "TAIL",
    // 3-page input where page 1 folds cleanly inside budget
    ["A".repeat(17850), makeCodeBlock(30, "python"), "B".repeat(16000) + "MID", "Z".repeat(2500) + "TAIL"].join("\n\n"),
    // Oversized code block split across pages
    "```ts\n" + Array.from({ length: 300 }, (_, i) => `const value_${i} = "${"x".repeat(80)}";`).join("\n") + "\n```",
  ];
  for (const text of cases) {
    const plain = renderReply(text, { foldCode: false, texts: zhCN }) as CardLike[];
    const folded = renderReply(text, { foldCode: true, texts: zhCN }) as CardLike[];
    assert.equal(folded.length, plain.length, "folded page count must strictly equal legacy plain page count");
    for (let i = 0; i < folded.length; i++) {
      assert.ok(Buffer.byteLength(JSON.stringify(folded[i])) <= 18000, `page ${i} must stay within 18000 bytes`);
      const plainText = String(plain[i].body.elements[0].content);
      const foldedParts = folded[i].body.elements.map(el =>
        el.tag === "collapsible_panel"
          ? String((el.elements as Array<{ content: string }>)[0].content)
          : String(el.content),
      );
      // Every non-blank line from legacy page i must appear on folded page i (identical text boundary).
      const plainLines = plainText.split(/\r?\n/).filter(l => l.trim().length > 0);
      const foldedLines = foldedParts.join("\n").split(/\r?\n/).filter(l => l.trim().length > 0);
      assert.deepEqual(foldedLines, plainLines, `page ${i} must keep exact legacy text boundary`);
    }
  }
  // Specifically verify the 3-page input folds page 1 while keeping page 0 and page 2 plain.
  const threePage = renderReply(cases[2], { foldCode: true, texts: zhCN }) as CardLike[];
  assert.equal(threePage.length, 3);
  assert.equal(threePage[0].body.elements.some(e => e.tag === "collapsible_panel"), false);
  assert.equal(threePage[1].body.elements.some(e => e.tag === "collapsible_panel"), true);
  assert.equal(threePage[2].body.elements.some(e => e.tag === "collapsible_panel"), false);
});

test("P025-R-RV03 language titles use own-property lookup, sanitize unknown tokens, and insert literally", () => {
  const titleOf = (langInfo: string, texts = zhCN) => {
    const cards = renderReply(makeCodeBlock(26, langInfo), { texts }) as CardLike[];
    const panel = cards[0].body.elements.find(e => e.tag === "collapsible_panel")!;
    return (panel.header as { title: { content: string } }).title.content;
  };

  // Prototype keys must NOT read Object.prototype (no [object Object], no {{lang}}, no function body).
  assert.equal(titleOf("__proto__"), "<font color='blue'>proto 代码 · 26 行</font>");
  assert.equal(titleOf("constructor"), "<font color='blue'>constructor 代码 · 26 行</font>");
  assert.equal(titleOf("toString"), "<font color='blue'>toString 代码 · 26 行</font>");
  assert.equal(titleOf("hasOwnProperty"), "<font color='blue'>hasOwnProperty 代码 · 26 行</font>");

  // Unknown tokens keep only [A-Za-z0-9+#-], max 20 chars, preserving raw casing.
  assert.equal(titleOf("objective-c"), "<font color='blue'>objective-c 代码 · 26 行</font>");
  assert.equal(titleOf("f#"), "<font color='blue'>f# 代码 · 26 行</font>");
  assert.equal(titleOf("foo+2"), "<font color='blue'>foo+2 代码 · 26 行</font>");
  assert.equal(titleOf("a".repeat(30)), `<font color='blue'>${"a".repeat(20)} 代码 · 26 行</font>`);

  // Tokens empty after sanitization fall back to plain title (no language).
  assert.equal(titleOf("___"), "<font color='blue'>代码 · 26 行</font>");
  assert.equal(titleOf("<<<>>>"), "<font color='blue'>代码 · 26 行</font>");
  assert.equal(titleOf("$$$"), "<font color='blue'>代码 · 26 行</font>");
  assert.equal(titleOf("___", en), "<font color='blue'>Code · 26 lines</font>");

  // Literal insertion: special regex replacement patterns or {{lines}} cannot hijack output.
  assert.equal(titleOf("a$&b"), "<font color='blue'>ab 代码 · 26 行</font>");
  assert.equal(titleOf("x{{lines}}y"), "<font color='blue'>xlinesy 代码 · 26 行</font>");
  assert.equal(titleOf("python"), "<font color='blue'>Python 代码 · 26 行</font>");
  assert.equal(titleOf("c++"), "<font color='blue'>C++ 代码 · 26 行</font>");
});
