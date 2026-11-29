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
    config: { update_multi: true },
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
    config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content: unclosed }] },
  });
});

test("P025-R-I06 oversized single code block falls back to plain multi-card fenced split within budget", () => {
  const hugeLines = Array.from({ length: 300 }, (_, i) => `const value_${i} = "${"x".repeat(80)}";`).join("\n");
  const hugeCode = "```ts\n" + hugeLines + "\n```";
  const maxBytes = 18000;
  const cards = renderReply(hugeCode, { maxBytes, texts: zhCN } as never) as CardLike[];
  assert.ok(cards.length >= 2, "oversized code block must split across multiple cards");
  for (const card of cards) {
    assert.ok(Buffer.byteLength(JSON.stringify(card)) <= maxBytes, "every card must stay within byte budget");
    assert.equal(card.body.elements.length, 1);
    assert.equal(card.body.elements[0].tag, "markdown", "oversized code must not use collapsible_panel");
    const content = String(card.body.elements[0].content);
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
