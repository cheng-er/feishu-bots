// P022-B1 返工 1：Neon 验收提出的 3 个 Major、4 个 Minor（impl/P022-review-report.md 第六节）。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { escapeMarkdown } from "../../shared/card-kit.ts";
import { renderExtensionCard } from "../../server/core/extension-card.ts";
import { renderGCard } from "../../server/core/extension-view.ts";
import { newApproval, renderApprovalCard } from "../../server/core/approval.ts";
import * as mgmtCards from "../../server/bots/management-cards.ts";
import { createManagementHandler } from "../../server/bots/management-handler.ts";
import { createManagerMenu } from "../../server/bots/manager-menu.ts";
import { setupUnavailableCard } from "../../server/bots/setup-cards.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { renderReply, replyCards } from "../../server/core/render.ts";
import { zhCN, managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { en } from "../../shared/i18n/en.ts";

type Node = Record<string, any>;
function nodes(card: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(card)) for (const item of card) nodes(item, out);
  else if (card && typeof card === "object") {
    const rec = card as Node;
    if (typeof rec.tag === "string") out.push(rec);
    for (const value of Object.values(rec)) nodes(value, out);
  }
  return out;
}
const markdownOf = (card: unknown) => nodes(card).filter(n => n.tag === "markdown").map(n => String(n.content));
const plainOf = (card: unknown) => nodes(card).filter(n => n.tag === "plain_text").map(n => String(n.content));
const findButtons = (card: unknown) => nodes(card).filter(n => n.tag === "button");
const bytes = (card: unknown) => Buffer.byteLength(JSON.stringify(card));
// 可生效的飞书 markdown 标签或伪装链接：<at …>、<font …>、<a …>、[文字](链接)
const LIVE = /<at[\s>]|<font[\s>]|<a[\s>]|\]\(/;
const INJECTIONS = ["<at id=all></at>", "<at user_id=\"x\"></at>", "<font color='red'>危险</font>", "[伪造](https://evil.test)"];

// ---------- 第 3 条：escapeMarkdown ----------
test("P022-R1-E1 escapeMarkdown：& < > 用数字实体，markdown 特殊字符转义，去首尾空白，换行压成空格", () => {
  assert.equal(escapeMarkdown("a&b<c>d"), "a&#38;b&#60;c&#62;d");
  assert.equal(escapeMarkdown("[x](y) *b* _i_ ~s~ `c` #h \\ !|"),
    "&#91;x&#93;&#40;y&#41; &#42;b&#42; &#95;i&#95; &#126;s&#126; &#96;c&#96; &#35;h &#92; &#33;&#124;");
  assert.equal(escapeMarkdown("  测试bot \t"), "测试bot");
  assert.equal(escapeMarkdown("a\n---\n- b"), "a --- - b");
  for (const payload of INJECTIONS) assert.doesNotMatch(escapeMarkdown(payload), LIVE, payload);
  // 已经是实体的写法也原样显示，不被当实体解析
  assert.equal(escapeMarkdown("&#60;at&#62;"), "&#38;&#35;60;at&#38;&#35;62;");
});

test("P022-R1-E2 escapeMarkdown：空白和空值用调用方给的兜底文字（兜底也转义）；没给兜底时返回空串", () => {
  assert.equal(escapeMarkdown("   ", "未命名"), "未命名");
  assert.equal(escapeMarkdown("", "未命名"), "未命名");
  assert.equal(escapeMarkdown(undefined, "Unnamed"), "Unnamed");
  assert.equal(escapeMarkdown(null, "*x*"), "&#42;x&#42;");
  assert.equal(escapeMarkdown(" \n "), "");
  assert.equal(escapeMarkdown("名字", "未命名"), "名字");
});

// ---------- Major-1：扩展卡段标签恢复纯文本 ----------
const binding = { agentId: "agent-news", chatId: "chat-news", boundAt: "2026-11-24T00:00:00.000Z" };
const sectionLabel = (content: string) => ({ tag: "div", text: { tag: "plain_text", content, text_size: "notation", text_color: "grey" } });

test("P022-R1-M1a 扩展卡段标签是 plain_text：<at>、<font>、伪造链接原样作为文字出现，卡里没有 markdown 元素", () => {
  const sections = INJECTIONS.map((label, i) => ({ key: "s" + i, label, maxItems: 1 }));
  const result = renderExtensionCard({ id: "news.daily", appId: "cli_Test123", binding, title: "资讯早报", sections } as any,
    { cardId: "news.daily", requestId: "12345678-9abc-4def-8abc-123456789abc",
      sections: sections.map(s => ({ key: s.key, items: ["条目"] })) } as any) as any;
  assert.equal(result.ok, true);
  const elements = result.card.body.elements;
  assert.deepEqual(elements.filter((_: unknown, i: number) => i % 2 === 0), INJECTIONS.map(sectionLabel));
  assert.deepEqual(markdownOf(result.card), []);
  for (const payload of INJECTIONS) assert.ok(plainOf(result.card).includes(payload), payload);
});

test("P022-R1-M1b 扩展视图卡段标签同样是 plain_text", () => {
  const template = {
    id: "coding.roadmap", appId: "cli_Test123", binding, title: "编码路线图", instance: { key: "roadmap", view: "overview" },
    eventCreated: false, pin: true,
    views: [{ key: "overview", title: "编码路线图 · 概览", buttons: false,
      sections: INJECTIONS.map((label, i) => ({ key: "s" + i, label, maxItems: 1 })) }],
    commands: [{ alias: "roadmap", view: "overview" }], actions: [],
  };
  const result = renderGCard(template as any, template.views[0] as any,
    INJECTIONS.map((_, i) => ({ key: "s" + i, items: ["条目"] })) as any, null) as any;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.card.body.elements.filter((_: unknown, i: number) => i % 2 === 0), INJECTIONS.map(sectionLabel));
  assert.deepEqual(markdownOf(result.card), []);
});

// ---------- Major-2：审批卡正文 plain_text，标题转义 ----------
let seq = 0;
const rnd = () => (++seq).toString(16).padStart(32, "a");
const job = { id: "job_x", chatId: "oc_x", agentId: "agent_x" } as any;
const evil = INJECTIONS.join(" ");
const requests = {
  tool: { kind: "tool", requestId: "r1", name: "Bash", title: "运行 " + evil, description: "说明 " + evil, detail: null, actions: [], questions: [] },
  plan: { kind: "plan", requestId: "r2", name: "ExitPlanMode", title: null, planText: "1. 计划 " + evil + "\n2. **加粗**", description: null, actions: [], questions: [] },
  question: { kind: "question", requestId: "r3", name: "AskUserQuestion", title: null, description: null,
    questions: [{ header: "目录", question: "放哪 " + evil + "？", options: ["A " + INJECTIONS[0], "B"], multiSelect: false }], actions: [] },
};

for (const [kind, request] of Object.entries(requests)) {
  test(`P022-R1-M2 ${kind} 审批卡：正文是 plain_text，标题转义后加粗，卡里没有可生效的标签或伪装链接`, () => {
    const approval = { ...newApproval(job, request as any, zhCN, "2026-11-28T04:34:00.000Z", rnd), state: "open" as const, messageId: "om_x" };
    for (const state of ["open", "answered", "elsewhere", "dropped"] as const) {
      const card = renderApprovalCard({ ...approval, state, chosen: state === "answered" ? "allow" : null } as any, zhCN) as any;
      const elements = card.body.elements;
      const expectedTitle = kind === "tool"
        ? "**" + escapeMarkdown(approval.title) + "**　<text_tag color='orange'>中风险</text_tag>"
        : "**" + escapeMarkdown(approval.title) + "**";
      assert.deepEqual(elements[0], { tag: "markdown", content: expectedTitle });
      if (kind === "question") {
        assert.equal(approval.body, "");
        if (state === "open") {
          assert.deepEqual(elements[1], { tag: "div", text: { tag: "plain_text", content: zhCN.approvalQuestionHint, text_size: "notation", text_color: "grey" } });
        }
      } else {
        assert.deepEqual(elements[1], { tag: "div", text: { tag: "plain_text", content: approval.body } });
      }
      for (const content of markdownOf(card)) assert.doesNotMatch(content, LIVE, `${kind}/${state}: ${content}`);
    }
  });
}

test("P022-R1-M2b 审批卡标题是空白时显示类别标题，不出现「****」", () => {
  const approval = { ...newApproval(job, requests.tool as any, zhCN, "2026-11-28T04:34:00.000Z", rnd), state: "open" as const, title: "   " };
  const card = renderApprovalCard(approval as any, zhCN) as any;
  assert.equal(card.body.elements[0].content, "**" + zhCN.approvalTitleTool + "**　<text_tag color='orange'>中风险</text_tag>");
});

// ---------- Major-3：列表对畸形 display 兜底 ----------
const row = { appId: "cli_1", name: "Bot", status: "online", model: "m1", cwd: "D:\\Work\\daily", generation: "g1" } as const;
const t = managementZhCN;

test("P022-R1-M3a modelLabel、directoryLabel 遇到 {}、null、缺字段、类型不对时退回 ID 或文件夹名", () => {
  const bad: unknown[] = [{}, null, undefined, { providers: null }, { providers: "x" }, { providers: [null, {}, { label: "P" }, { label: "P", models: "x" }, { label: "P", models: [null, {}] }] },
    { directories: {} }, { directories: { directories: null } }, { directories: { directories: [null, {}, { path: 1 }] } }];
  for (const display of bad) {
    assert.equal(mgmtCards.modelLabel("m1", display as any), "m1", JSON.stringify(display));
    assert.equal(mgmtCards.directoryLabel(row.cwd, t, display as any), "daily", JSON.stringify(display));
    const card = mgmtCards.managementListCard([row], { locale: "zh-CN", display: display as any });
    assert.ok(plainOf(card).includes("m1") && plainOf(card).includes("daily"));
  }
  // 名字缺失的模型、预设：不显示「undefined」，退回 ID / 文件夹名
  assert.equal(mgmtCards.modelLabel("m1", { providers: [{ label: "P", models: [{ id: "m1" }] }] } as any), "m1");
  assert.equal(mgmtCards.directoryLabel(row.cwd, t, { directories: { directories: [{ path: row.cwd }] } } as any), "daily");
});

test("P022-R1-M3b displaySnapshot 5 秒读不到模型目录就放弃（假时钟），列表照常出、模型显示 ID", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = await mkdtemp(join(tmpdir(), "p022-r1-"));
  const store = new BotOperationsStore({ root }); await store.load();
  const wizard = createManagerMenu({ appId: "cli_manager", locale: "zh-CN", store, now: () => 1_000_000,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "v1" }),
    config: () => new Promise(() => {}), catalog: () => new Promise(() => {}),
    send: async () => ({ messageId: "m", chatId: "c" }), update: async () => {}, start: async () => {}, cancel: async () => {},
    randomId: () => "id" } as any);
  t.after(async () => { await wizard.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  let settled: string | undefined;
  const pending = wizard.displaySnapshot().then(() => { settled = "resolved"; }, (error: Error) => { settled = error.message; });
  t.mock.timers.tick(4_999);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, undefined, "5 秒内还在等");
  t.mock.timers.tick(1);
  await pending;
  assert.notEqual(settled, undefined);
  assert.notEqual(settled, "resolved");

  const updates: any[] = [];
  const handler = createManagementHandler({ appId: "manager", locale: "zh-CN", identity: () => ({ appId: "manager", openId: "owner", verifiedAt: "v1" }),
    service: { list: async () => ({ rows: [row] }), prepare: async () => ({ token: "t", inFlightCount: 0 }), bindConfirmation: async () => {},
      confirm: async () => {}, cancel: async () => {}, enable: async () => {} } as any,
    send: async () => ({ chatId: "chat", messageId: "list" }), update: async (_id: string, card: unknown) => { updates.push(card); },
    display: () => wizard.displaySnapshot() } as any);
  const menu = handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  for (let i = 0; i < 20 && updates.length === 0; i++) { t.mock.timers.tick(500); await new Promise(resolve => setImmediate(resolve)); }
  await menu;
  assert.equal(updates.length, 1);
  assert.ok(plainOf(updates[0]).includes("m1"));
  assert.ok(plainOf(updates[0]).includes("daily"));
});

// ---------- Minor-1：旧提示卡点「放弃重来」时读不到配置，用 setupUnavailableCard ----------
test("P022-R1-m1 提示卡点「放弃重来」时读不到配置：换成和 m12 一样的 setupUnavailableCard", async t => {
  const root = await mkdtemp(join(tmpdir(), "p022-r1m1-"));
  const store = new BotOperationsStore({ root }); await store.load();
  let broken = false;
  const catalog = [{ provider: "antigravity", label: "Antigravity", enabled: true, status: "ready", modes: [{ id: "default", label: "Ask" }],
    models: [{ id: "g", label: "G", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }] }];
  const dirs = { version: 1 as const, directories: [], autoCreateRoot: "D:\\Assistant\\bots" };
  const sent: any[] = [];
  const makeWizard = () => createManagerMenu({ appId: "cli_manager", locale: "zh-CN", store, now: () => 1_000_000,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "v1" }),
    config: async () => { if (broken) throw new Error("config down"); return { directories: dirs }; },
    catalog: async () => { if (broken) throw new Error("catalog down"); return catalog; },
    send: async (_o: string, card: unknown) => { sent.push(card); return { messageId: `msg-${sent.length}`, chatId: "private" }; },
    update: async () => {}, start: async () => {}, cancel: async () => {}, randomId: (() => { let n = 0; return () => `id-${++n}`; })() } as any);
  let wizard = makeWizard();
  t.after(async () => { await wizard.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  await wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formId = Object.keys(store.get().wizardForms ?? {})[0]!;
  // Seed a legacy pre-upgrade prompt card targeting the open form (P026-G4 no longer sends prompt cards on menu tap).
  await store.update(d => {
    d.wizardPrompts = {
      "prompt-legacy": {
        appId: "cli_manager", owner: "owner", verifiedAt: "v1", messageId: "msg-2", chatId: "private",
        expiresAt: 2_000_000, targetKind: "form", targetId: formId,
      },
    };
  });
  await wizard.stop();
  wizard = makeWizard();
  broken = true;
  const res: any = await wizard.action({ operatorOpenId: "owner", chatId: "private", messageId: "msg-2", value: { action: "new_bot_prompt", promptId: "prompt-legacy", choice: "abandon" } } as any);
  assert.equal(res.toast.type, "error");
  assert.deepEqual(res.card.data, setupUnavailableCard("zh-CN"));
});

// ---------- Minor-3：出错提示卡的字节上限 ----------
test("P022-R1-m3a 出错回复在上限附近：每张卡都不超过 maxBytes，张数与 renderReply 一致", () => {
  for (const max of [18000, 4000]) {
    for (let n = max - 220; n <= max; n++) {
      const text = "x".repeat(n);
      const cards = replyCards(text, "error", { maxBytes: max });
      for (const card of cards) assert.ok(bytes(card) <= max, `max=${max} n=${n} bytes=${bytes(card)}`);
      assert.equal(cards.length, renderReply(text, { maxBytes: max }).length, `n=${n}`);
    }
  }
  const short = replyCards("出错了", "error")[0] as any;
  assert.equal(short.body.elements[0].icon.token, "warning_filled");
});

test("P022-R1-m3b 分段的长回复（多张卡）出错时，和改版前一样按 renderReply 分段，不换提示卡", () => {
  const text = Array.from({ length: 400 }, (_, i) => `第 ${i} 行：` + "内容".repeat(30)).join("\n");
  const expected = renderReply(text);
  assert.ok(expected.length > 1);
  assert.deepEqual(replyCards(text, "error"), expected);
  assert.deepEqual(replyCards(text, "reply"), expected);
});

// ---------- Minor-4：确认后身份变了返回 denied；空白名字 ----------
function fixture(onConfirm: () => void) {
  let identity = { appId: "manager", openId: "owner", verifiedAt: "v1" };
  let messages = 0;
  const handler = createManagementHandler({ appId: "manager", locale: "zh-CN", identity: () => identity,
    service: { list: async () => ({ rows: [row] }), prepare: async () => ({ token: "tok", inFlightCount: 0 }), bindConfirmation: async () => {},
      confirm: async () => { onConfirm(); identity = { ...identity, verifiedAt: "v2" }; },
      cancel: async () => { onConfirm(); identity = { ...identity, verifiedAt: "v2" }; }, enable: async () => {} } as any,
    send: async () => ({ chatId: "chat", messageId: ++messages === 1 ? "list" : "confirm" }), update: async () => {} } as any);
  const click = (messageId: string, value: object) => handler.action({ operatorOpenId: "owner", chatId: "chat", messageId, value } as any);
  return { handler, click };
}
for (const choice of ["confirm", "cancel"] as const) {
  test(`P022-R1-m4a ${choice} 返回后主人身份变了：只回 denied，不给结果卡`, async () => {
    let called = 0;
    const f = fixture(() => { called++; });
    await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
    await f.click("list", { action: "disable", appId: "cli_1", generation: "g1" });
    const res: any = await f.click("confirm", { action: choice, token: "tok" });
    assert.equal(called, 1);
    assert.deepEqual(res, { toast: { type: "error", content: t.unavailable } });
  });
}

test("P022-R1-m4b 名字是空白：列表、确认卡、结果卡和 toast 都显示「未命名」，不出现「**  **」", async () => {
  const blank = { ...row, name: "  " };
  const list = mgmtCards.managementListCard([blank], { locale: "zh-CN" });
  assert.ok(markdownOf(list).includes("**未命名**"));
  assert.ok(!JSON.stringify(list).includes("**  **"));
  const confirm = mgmtCards.managementConfirmCard({ action: "disable", token: "t", name: "  ", locale: "zh-CN", inFlightCount: 0 }) as any;
  assert.equal(confirm.header.title.content, "停用「未命名」？");
  const done = mgmtCards.managementResultCard({ action: "delete", name: " ", locale: "zh-CN" }) as any;
  assert.equal(done.header.title.content, "已移除「未命名」");
  assert.equal(mgmtCards.managementDoneToast("disable", "", "zh-CN"), "已停用「未命名」");
  assert.equal(mgmtCards.managementDoneToast("disable", "", "en"), "Disabled “Unnamed”");
  // 名字里的 markdown 符号和标签在列表里转义
  const evilRow = mgmtCards.managementListCard([{ ...row, name: " " + INJECTIONS.join("") + " " }], { locale: "zh-CN" });
  for (const content of markdownOf(evilRow)) assert.doesNotMatch(content, LIVE, content);
});

// ---------- 顺手清理：m3FormClosedTitle ----------
test("P022-R1-K1 没用到的键 m3FormClosedTitle 中英文都已删除", () => {
  assert.equal(Object.hasOwn(zhCN, "m3FormClosedTitle"), false);
  assert.equal(Object.hasOwn(en, "m3FormClosedTitle"), false);
});

