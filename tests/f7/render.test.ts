import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CardTemplateRegistryV1Schema, type F7SendInput } from "../../shared/f7-cards.ts";

const binding = { agentId: "agent-news", chatId: "chat-news", boundAt: "2026-11-24T00:00:00.000Z" };
const news = {
  id: "news.daily",
  appId: "cli_Test123",
  binding,
  title: "资讯早报",
  sections: [
    { key: "summary", label: "摘要", maxItems: 1 },
    { key: "headlines", label: "要闻", maxItems: 2 },
    { key: "watch", label: "关注点", maxItems: 1 },
  ],
};
const coding = {
  id: "coding.roadmap",
  appId: "cli_Test123",
  binding: { ...binding, agentId: "agent-coding", chatId: "chat-coding" },
  title: "编码路线图",
  sections: [
    { key: "goal", label: "目标", maxItems: 1 },
    { key: "progress", label: "当前进展", maxItems: 1 },
    { key: "next", label: "接下来", maxItems: 2 },
    { key: "blockers", label: "阻塞", maxItems: 1 },
  ],
};
const requestId = "12345678-9abc-4def-8abc-123456789abc";
const newsInput: F7SendInput = {
  cardId: "news.daily",
  requestId,
  sections: [
    { key: "watch", items: ["下午跟踪"] },
    { key: "headlines", items: ["合成新闻", "第二条 🧪"] },
    { key: "summary", items: ["三项更新"] },
  ],
};
// P022：段标签是灰色小号 plain_text（层次靠字号和颜色），不解析扩展给的任何标记。
const label = (content: string) => ({ tag: "div", text: { tag: "plain_text", content, text_size: "notation", text_color: "grey" } });
const items = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
const expectedNews = {
  ok: true,
  card: {
    schema: "2.0",
    header: { title: { tag: "plain_text", content: "资讯早报" }, template: "wathet" },
    body: {
      elements: [
        label("摘要"), items("• 三项更新"),
        label("要闻"), items("• 合成新闻\n• 第二条 🧪"),
        label("关注点"), items("• 下午跟踪"),
      ],
    },
  },
};
const invalid = { ok: false, code: "F7_INVALID_DATA" };

test("F7a-04a both synthetic declarations parse and render complete cards in template order", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const registry = CardTemplateRegistryV1Schema.parse(JSON.parse(JSON.stringify({ version: 1, cards: [news, coding] })));
  assert.deepEqual(registry, { version: 1, cards: [news, coding] });
  assert.deepEqual(renderExtensionCard(registry.cards[0], newsInput), expectedNews);
  assert.deepEqual(renderExtensionCard(registry.cards[1], {
    cardId: "coding.roadmap",
    requestId,
    sections: [
      { key: "blockers", items: ["等待确认"] },
      { key: "next", items: ["写测试", "核对结果"] },
      { key: "goal", items: ["交付合成示例"] },
      { key: "progress", items: ["完成草稿"] },
    ],
  }), {
    ok: true,
    card: {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "编码路线图" }, template: "wathet" },
      body: { elements: [
        label("目标"), items("• 交付合成示例"),
        label("当前进展"), items("• 完成草稿"),
        label("接下来"), items("• 写测试\n• 核对结果"),
        label("阻塞"), items("• 等待确认"),
      ] },
    },
  });
});

test("F7a-04b rejects unexpected properties on input and declaration objects and arrays", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const [first, ...others] = newsInput.sections;
  for (const input of [
    { ...newsInput, destination: "chat-other" },
    { ...newsInput, sections: [{ ...first, callback: "action" }, ...others] },
    { ...newsInput, sections: Object.assign([...newsInput.sections], { callback: "action" }) },
    { ...newsInput, sections: [{ ...first, items: Object.assign([...first.items], { callback: "action" }) }, ...others] },
  ]) assert.deepEqual(renderExtensionCard(news, input), invalid);
  for (const template of [
    { ...news, binding: { ...news.binding, callback: "action" } },
    { ...news, sections: [{ ...news.sections[0], callback: "action" }, ...news.sections.slice(1)] },
    { ...news, sections: Object.assign([...news.sections], { callback: "action" }) },
  ]) assert.deepEqual(renderExtensionCard(template, newsInput), invalid);
});

test("F7a-05 rejects missing, extra, duplicate and over-limit sections or items and ignores input order", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const [watch, headlines, summary] = newsInput.sections;
  for (const sections of [
    [watch, headlines],
    [watch, headlines, summary, { key: "extra", items: ["unexpected"] }],
    [watch, headlines, { ...summary, key: "extra" }],
    [watch, headlines, watch],
    [{ ...watch, items: [] }, headlines, summary],
    [{ ...watch, items: ["one", "two"] }, headlines, summary],
  ]) {
    assert.deepEqual(renderExtensionCard(news, { ...newsInput, sections }), invalid);
  }
  assert.deepEqual(renderExtensionCard(news, { ...newsInput, cardId: "coding.roadmap" }), invalid);
  assert.deepEqual(renderExtensionCard(news, newsInput), expectedNews);
  assert.deepEqual(renderExtensionCard(news, { ...newsInput, sections: [summary, headlines, watch] }), expectedNews);
});

test("F7a-06a preserves markup as plain text and rejects approval action objects", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const action = { tag: "button", value: { action: "approve" } };
  const template = {
    ...news, title: "<b>标题</b>", sections: [
      { key: "summary", label: "**摘要**", maxItems: 3 },
      { key: "at", label: "<at id=all></at>", maxItems: 1 },
      { key: "font", label: "<font color='red'>红字</font>", maxItems: 1 },
      { key: "link", label: "[伪造](https://evil.test)", maxItems: 1 },
    ],
  };
  const items = ['[open](https://example.test/x)', '<at id="all"></at>', JSON.stringify(action)];
  const rest = [{ key: "at", items: ["a"] }, { key: "font", items: ["b"] }, { key: "link", items: ["c"] }];
  assert.deepEqual(renderExtensionCard(template, {
    ...newsInput, sections: [{ key: "summary", items }, ...rest],
  }), {
    ok: true,
    card: {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "<b>标题</b>" }, template: "wathet" },
      // 标签和条目都是 plain_text：原样显示「**摘要**」、<at>、<font> 和伪造链接，不解析。
      body: { elements: [label("**摘要**"), { tag: "div", text: {
        tag: "plain_text",
        content: '• [open](https://example.test/x)\n• <at id="all"></at>\n• {"tag":"button","value":{"action":"approve"}}',
      } },
      label("<at id=all></at>"), { tag: "div", text: { tag: "plain_text", content: "• a" } },
      label("<font color='red'>红字</font>"), { tag: "div", text: { tag: "plain_text", content: "• b" } },
      label("[伪造](https://evil.test)"), { tag: "div", text: { tag: "plain_text", content: "• c" } }] },
    },
  });
  assert.deepEqual(renderExtensionCard(template, {
    ...newsInput, sections: [{ key: "summary", items: [action as unknown as string] }, ...rest],
  }), invalid);
});

test("F7a-06b accepts a 12288-byte card and rejects the 12289th serialized UTF-8 byte", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const template = {
    ...news, title: "Limit",
    sections: [{ key: "a", label: "A", maxItems: 3 }, { key: "b", label: "B", maxItems: 4 }],
  };
  const longItem = "🧪".repeat(492); // P022：每段多了一个标签元素（带字号、颜色）和标题颜色，条目略缩短，补齐后仍正好卡在 12288 字节边界
  const expectedCard = {
    schema: "2.0",
    header: { title: { tag: "plain_text", content: "Limit" }, template: "wathet" },
    body: { elements: [
      label("A"), { tag: "div", text: { tag: "plain_text", content: '• ' + longItem + '\n• ' + longItem + '\n• ' + longItem } },
      label("B"), { tag: "div", text: { tag: "plain_text", content: '• ' + longItem + '\n• ' + longItem + '\n• ' + longItem + '\n• "' } },
    ] },
  };
  const tail = '"'.padEnd(1 + 12288 - Buffer.byteLength(JSON.stringify(expectedCard)));
  (expectedCard.body.elements[3] as { text: { content: string } }).text.content += tail.slice(1);
  assert.equal(Buffer.byteLength(JSON.stringify(expectedCard)), 12288);
  const bItems = [longItem, longItem, longItem, tail];
  const input = {
    ...newsInput,
    sections: [{ key: "a", items: [longItem, longItem, longItem] }, { key: "b", items: bItems }],
  };
  assert.deepEqual(renderExtensionCard(template, input), { ok: true, card: expectedCard });
  bItems[3] += " ";
  assert.deepEqual(renderExtensionCard(template, input), invalid);
});

test("F7a-07c successful and invalid renders preserve template, payload and state.json", async t => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const root = await mkdtemp(join(tmpdir(), "f7-render-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, "state.json");
  const state = '{"version":1,"bindings":[]}\n';
  await writeFile(statePath, state);
  const templateBefore = structuredClone(news);
  const inputBefore = structuredClone(newsInput);
  assert.deepEqual(renderExtensionCard(news, newsInput), expectedNews);
  assert.deepEqual(renderExtensionCard(news, { ...newsInput, sections: [] }), invalid);
  assert.deepEqual(news, templateBefore);
  assert.deepEqual(newsInput, inputBefore);
  assert.equal(await readFile(statePath, "utf8"), state);
});

test("F7a-06c rejects lone high and low surrogates in tool items and template text", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  for (const invalidText of ["before\uD800", "\uDC00after"]) {
    const [watch, ...others] = newsInput.sections;
    const input = { ...newsInput, sections: [{ ...watch, items: [invalidText] }, ...others] };
    assert.deepEqual(renderExtensionCard(news, input), invalid);
    assert.deepEqual(renderExtensionCard({ ...news, title: invalidText }, newsInput), invalid);
    assert.deepEqual(renderExtensionCard({
      ...news, sections: [{ ...news.sections[0], label: invalidText }, ...news.sections.slice(1)],
    }, newsInput), invalid);
  }
});

test("F7a-06d preserves zero-width and BiDi-only text and valid supplementary characters", async () => {
  const { renderExtensionCard } = await import("../../server/core/extension-card.ts");
  const template = { ...news, title: "\u200B", sections: [{ key: "watch", label: "\u202E", maxItems: 3 }] };
  const input = { ...newsInput, sections: [{ key: "watch", items: ["\u200D", "\u202E", "🧪"] }] };
  assert.deepEqual(renderExtensionCard(template, input), {
    ok: true,
    card: {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "\u200B" }, template: "wathet" },
      body: { elements: [label("\u202E"), items("• \u200D\n• \u202E\n• 🧪")] },
    },
  });
});
