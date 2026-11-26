import assert from "node:assert/strict";
import test from "node:test";
import { errorKey } from "../../client/model.ts";
import { messages } from "../../server/i18n.ts";
import * as rpc from "../../shared/contracts.ts";
import { errorCodes } from "../../shared/errors.ts";
import { PluginStateSchema } from "../../shared/state.ts";

const template = {
  id: "news.daily",
  appId: "cli_Test123",
  binding: { agentId: "agent-test", chatId: "chat-test", boundAt: "2026-11-24T00:00:00.000Z" },
  title: "资讯早报",
  sections: [
    { key: "headlines", label: "要闻", maxItems: 2 },
    { key: "follow-up", label: "关注点", maxItems: 1 },
  ],
};
const input = {
  cardId: "news.daily",
  requestId: "12345678-9abc-4def-8abc-123456789abc",
  sections: [
    { key: "headlines", items: ["合成新闻", "测试条目"] },
    { key: "follow-up", items: ["待核对"] },
  ],
};

test("F7s-01 legacy state and the public RPC list keep their existing shape", () => {
  const legacy = {
    version: 1,
    bindings: [{ ...template.binding, ownerOpenId: "legacy-owner" }],
    seen: ["legacy-event"],
    jobs: [],
  };
  assert.deepEqual(PluginStateSchema.parse(legacy), {
    ...legacy, pairings: [], pairLocks: [], approvals: [],
    f6AppId: null, verifiedFeishuIdentity: null, feishuIdentityChallenge: null, groupCreations: [],
  });
  assert.equal(PluginStateSchema.safeParse({ ...legacy, cards: [template] }).success, false);
  const names = Object.values(rpc)
    .filter(value => "name" in value && "input" in value && "output" in value)
    .map(value => value.name)
    .sort();
  assert.deepEqual(names, [
    "agents.list", "bindings.list", "bindings.remove", "bots.disable", "bots.list", "connection.restart",
    "credentials.clear", "credentials.get", "credentials.save", "credentials.test",
    "f6.abandon", "f6.create", "f6.get", "f6.identity.start", "f6.retry",
    "pairing.cancel", "pairing.create", "status",
  ]);
});

test("F7s-02a registry rejects extra fields, other versions, duplicates and more than 32 cards", async () => {
  const { CardTemplateRegistryV1Schema: schema, F7_REGISTRY_MAX_BYTES, F7_CARD_MAX_BYTES } =
    await import("../../shared/f7-cards.ts");
  assert.equal(F7_REGISTRY_MAX_BYTES, 65536);
  assert.equal(F7_CARD_MAX_BYTES, 12288);
  const empty = { version: 1, cards: [] };
  assert.deepEqual(schema.parse(empty), empty);
  const cards = Array.from({ length: 32 }, (_, n) => ({ ...template, id: "news.card-" + n }));
  assert.deepEqual(schema.parse({ version: 1, cards }), { version: 1, cards });
  for (const invalid of [
    { version: 2, cards },
    { version: "1", cards },
    { version: 1, cards, include: "other.json" },
    { version: 1, cards: [...cards, { ...template, id: "news.extra" }] },
    { version: 1, cards: [template, { ...template, appId: "cli_Other" }] },
  ]) {
    assert.equal(schema.safeParse(invalid).success, false, JSON.stringify(invalid).slice(0, 140));
  }
});

test("F7s-02b declarations enforce strict nested shapes, unique keys and section bounds", async () => {
  const { CardTemplateV1Schema: schema } = await import("../../shared/f7-cards.ts");
  const section = { key: "s", label: "栏", maxItems: 1 };
  const five = Array.from({ length: 5 }, (_, n) => ({ ...section, key: "s" + n, maxItems: 5 }));
  for (const sections of [[section], five]) {
    const accepted = { ...template, sections };
    assert.deepEqual(schema.parse(accepted), accepted);
  }
  for (const invalid of [
    { ...template, path: "other.json" },
    { ...template, binding: { ...template.binding, ownerOpenId: "owner" } },
    { ...template, sections: [{ ...section, action: "callback" }] },
    { ...template, sections: [] },
    { ...template, sections: [...five, section] },
    { ...template, sections: [section, { ...section, label: "重复" }] },
    ...[0, 6, 1.5, "2"].map(maxItems => ({ ...template, sections: [{ ...section, maxItems }] })),
  ]) {
    assert.equal(schema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("F7s-03 title, label and item limits count Unicode code points and reject blank or control text", async () => {
  const { CardTemplateV1Schema, F7SendInputSchema } = await import("../../shared/f7-cards.ts");
  const withTitle = (title: string) => ({ ...template, title });
  const withLabel = (label: string) => ({ ...template, sections: [{ key: "s", label, maxItems: 1 }] });
  const withItem = (item: string) => ({ ...input, sections: [{ key: "headlines", items: [item] }] });
  for (const [schema, fixture, limit] of [
    [CardTemplateV1Schema, withTitle, 60],
    [CardTemplateV1Schema, withLabel, 40],
    [F7SendInputSchema, withItem, 500],
  ] as const) {
    for (const value of ["飞", "𠮷", "飞" + "𠮷".repeat(limit - 1)]) {
      assert.deepEqual(schema.parse(fixture(value)), fixture(value));
    }
    for (const value of [
      "飞" + "𠮷".repeat(limit), "", " \u3000", "飞\u0000", "飞\u001f",
      "飞\n", "飞\r", "飞\u007f", "飞\u0085", "飞\u009f", "飞\u2028", "飞\u2029",
    ]) {
      assert.equal(schema.safeParse(fixture(value)).success, false, JSON.stringify(value));
    }
  }
});

test("F7s-04 naming, app ID, binding fields and UUID v4 follow the declared formats", async () => {
  const { CardTemplateV1Schema, F7SendInputSchema } = await import("../../shared/f7-cards.ts");
  for (const field of ["agentId", "chatId", "boundAt"] as const) {
    const limit = field === "boundAt" ? 40 : 128;
    const boundary = { ...template, binding: { ...template.binding, [field]: "v".repeat(limit) } };
    assert.deepEqual(CardTemplateV1Schema.parse(boundary), boundary);
    for (const value of ["", "v".repeat(limit + 1), undefined]) {
      assert.equal(CardTemplateV1Schema.safeParse({
        ...template, binding: { ...template.binding, [field]: value },
      }).success, false, field);
    }
  }
  const key = "a" + "0-".repeat(11) + "9";
  const longest = {
    ...template, id: key + "." + key, appId: "cli_" + "X9".repeat(30),
    sections: [{ key, label: "测试", maxItems: 1 }],
  };
  assert.deepEqual(CardTemplateV1Schema.parse(longest), longest);
  const shortest = { ...template, id: "x.y", appId: "cli_A" };
  assert.deepEqual(CardTemplateV1Schema.parse(shortest), shortest);
  for (const appId of ["cli_", "other_test", "cli_a-b", "cli_" + "A".repeat(61)]) {
    assert.equal(CardTemplateV1Schema.safeParse({ ...template, appId }).success, false, appId);
  }
  for (const id of ["News.daily", "9news.daily", "news", "news.sub.daily", "news_day.daily", key + "9.daily"]) {
    assert.equal(CardTemplateV1Schema.safeParse({ ...template, id }).success, false, id);
    assert.equal(F7SendInputSchema.safeParse({ ...input, cardId: id }).success, false, id);
  }
  for (const invalidKey of ["A", "-a", "9a", "a_b", "a.b", key + "9"]) {
    assert.equal(CardTemplateV1Schema.safeParse({
      ...template, sections: [{ key: invalidKey, label: "测试", maxItems: 1 }],
    }).success, false, invalidKey);
    assert.equal(F7SendInputSchema.safeParse({
      ...input, sections: [{ key: invalidKey, items: ["合成条目"] }],
    }).success, false, invalidKey);
  }
  assert.deepEqual(F7SendInputSchema.parse(input), input);
  for (const requestId of [
    "12345678-9ABC-4DEF-8ABC-123456789ABC", "12345678-9abc-5def-8abc-123456789abc",
    "12345678-9abc-4def-7abc-123456789abc", "123456789abc4def8abc123456789abc",
    "{12345678-9abc-4def-8abc-123456789abc}", input.requestId + "\n",
  ]) {
    assert.equal(F7SendInputSchema.safeParse({ ...input, requestId }).success, false, requestId);
  }
});

test("F7s-05a tool input rejects routing and unknown fields or non-text items", async () => {
  const { F7SendInputSchema: schema } = await import("../../shared/f7-cards.ts");
  assert.deepEqual(schema.parse(input), input);
  const full = Array.from({ length: 5 }, (_, n) => ({ key: "s" + n, items: Array(5).fill("甲") }));
  assert.deepEqual(schema.parse({ ...input, sections: full }), { ...input, sections: full });
  for (const field of ["chatId", "agentId", "appId", "path", "value", "objectPath", "extra"]) {
    assert.equal(schema.safeParse({ ...input, [field]: "extra" }).success, false, field);
    const sections = [{ key: "headlines", items: ["甲"], [field]: "extra" }];
    assert.equal(schema.safeParse({ ...input, sections }).success, false, field);
  }
  for (const sections of [
    [], [...full, { key: "extra", items: ["甲"] }],
    [{ key: "headlines", items: [] }], [{ key: "headlines", items: Array(6).fill("甲") }],
    [{ key: "headlines", items: [{ value: "callback" }] }],
  ]) {
    assert.equal(schema.safeParse({ ...input, sections }).success, false, JSON.stringify(sections));
  }
});

test("F7s-05b serialized input accepts exactly 16384 UTF-8 bytes and rejects 16385", async () => {
  const { F7SendInputSchema: schema } = await import("../../shared/f7-cards.ts");
  const boundary = (lastItem: string) => ({
    ...input,
    sections: [
      { key: "headlines", items: Array(5).fill("😀".repeat(500)) },
      { key: "follow-up", items: [...Array(3).fill("😀".repeat(500)), lastItem] },
    ],
  });
  const lastItem = "a".repeat(201) + 'é中"\\';
  const accepted = boundary(lastItem);
  const rejected = boundary(lastItem + "a");
  assert.equal(Buffer.byteLength(JSON.stringify(accepted), "utf8"), 16384);
  assert.equal(Buffer.byteLength(JSON.stringify(rejected), "utf8"), 16385);
  assert.deepEqual(schema.parse(accepted), accepted);
  assert.equal(schema.safeParse(rejected).success, false);
});

test("F7s-05c template coverage is exact and respects each declared item limit", async () => {
  const { validateSendAgainstTemplate } = await import("../../shared/f7-cards.ts");
  const [headlines, followUp] = input.sections;
  const reverse = { ...input, sections: [followUp, headlines] };
  assert.deepEqual(validateSendAgainstTemplate(template, input), { ok: true });
  assert.deepEqual(validateSendAgainstTemplate(template, reverse), { ok: true });
  assert.deepEqual(reverse.sections, [followUp, headlines]);
  for (const sections of [
    [headlines],
    [headlines, followUp, { key: "extra", items: ["额外"] }],
    [headlines, { key: "extra", items: ["替换"] }],
    [headlines, { key: "headlines", items: ["重复"] }],
    [{ key: "headlines", items: ["甲", "乙", "丙"] }, followUp],
    [headlines, { key: "follow-up", items: ["甲", "乙"] }],
    [{ key: "headlines", items: [] }, followUp],
  ]) {
    assert.deepEqual(validateSendAgainstTemplate(template, { ...input, sections }),
      { ok: false, code: "F7_INVALID_DATA" });
  }
});

test("F7s-05e send input rejects duplicate section keys and a card ID that differs from the template", async () => {
  const { F7SendInputSchema: schema, validateSendAgainstTemplate } = await import("../../shared/f7-cards.ts");
  const [headlines] = input.sections;
  assert.equal(schema.safeParse({ ...input, sections: [headlines, { key: headlines.key, items: ["重复"] }] }).success, false);
  assert.deepEqual(validateSendAgainstTemplate(template, { ...input, cardId: "other.card" }),
    { ok: false, code: "F7_INVALID_DATA" });
});

test("F7s-05d tool output only accepts its declared result shape, codes and retry times", async () => {
  const { F7SendOutputSchema: schema } = await import("../../shared/f7-cards.ts");
  assert.deepEqual(schema.parse({ ok: true }), { ok: true });
  for (const code of [
    "F7_INVALID_DATA", "F7_CARD_UNAVAILABLE", "F7_GROUP_UNVERIFIED", "F7_REQUEST_CONFLICT", "F7_BUSY",
    "FEISHU_RATE_LIMIT", "FEISHU_REJECTED", "FEISHU_UNAVAILABLE", "NOT_CONFIGURED",
    "SEND_UNCERTAIN", "STOPPED", "INTERNAL",
  ]) {
    const failure = { ok: false, code, retryAfterMs: null };
    assert.deepEqual(schema.parse(failure), failure);
  }
  const limit = { ok: false, code: "FEISHU_RATE_LIMIT" };
  for (const retryAfterMs of [0, 10000]) {
    const failure = { ...limit, retryAfterMs };
    assert.deepEqual(schema.parse(failure), failure);
  }
  for (const invalid of [
    { ok: true, retryAfterMs: null }, { ok: true, chatId: "chat-test" },
    { ok: false, code: "FEISHU_REJECTED", retryAfterMs: 10000 },
    { ok: false, code: "F7_CONFIG_INVALID", retryAfterMs: null },
    { ok: false, code: "FEISHU_AUTH", retryAfterMs: null },
    { ...limit, retryAfterMs: null, debug: "SDK detail" },
    limit, ...[-1, 1.5, Infinity, "10000"].map(retryAfterMs => ({ ...limit, retryAfterMs })),
  ]) {
    assert.equal(schema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("F7s-06 errors and tool messages match the bilingual contract and existing lookup", () => {
  assert.deepEqual(errorCodes.filter(code => code.startsWith("F7_")).sort(), [
    "F7_BUSY", "F7_CARD_UNAVAILABLE", "F7_CONFIG_INVALID", "F7_GROUP_UNVERIFIED",
    "F7_INVALID_DATA", "F7_REQUEST_CONFLICT",
  ]);
  const expected = [
    ["f7Sent", "Custom card sent", "专用卡片已发送"],
    ["errF7_CONFIG_INVALID", "Could not load custom cards. Check cards.v1.json",
      "无法加载专用卡片配置，请检查 cards.v1.json"],
    ["errF7_INVALID_DATA", "The card data does not match its template or exceeds the size limit",
      "专用卡片内容不符合模板或超过大小限制"],
    ["errF7_CARD_UNAVAILABLE", "This card is unavailable. Check access, the app, and the group binding",
      "此专用卡片不可用，请核对授权、应用和群绑定"],
    ["errF7_GROUP_UNVERIFIED", "Could not verify the linked Feishu group. Check the group and app permissions",
      "无法确认绑定会话是飞书群，请核对群和应用权限"],
    ["errF7_REQUEST_CONFLICT", "This request ID was used for different content. Check the earlier delivery",
      "该请求 ID 已用于不同内容，请检查之前的发布结果"],
    ["errF7_BUSY", "A custom card is being sent. Try again later", "有专用卡片正在发送，请稍后重试"],
    ["f7SendUncertain", "Feishu may have received the card. Check the original group before sending again",
      "飞书可能已收到专用卡片，请在原群核对后再发送"],
  ] as const;
  const en = messages("en");
  const zh = messages("zh-CN");
  for (const [key, english, chinese] of expected) {
    assert.equal(en[key], english, key);
    assert.equal(zh[key], chinese, key);
  }
  assert.equal(en[errorKey("SEND_UNCERTAIN")], "Delivery is unconfirmed. Check the chat before resending.");
  assert.equal(zh[errorKey("SEND_UNCERTAIN")], "发送结果未确认，请先查看群聊，再决定是否重发。");
});
