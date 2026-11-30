import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { managementListCard, type ManagementRow } from "../../server/bots/management-cards.ts";
import { createManagementHandler } from "../../server/bots/management-handler.ts";
import { ManagementService, roleGeneration } from "../../server/bots/management.ts";
import { setupResultCard, setupWelcomeFailureCard } from "../../server/bots/setup-cards.ts";
import { normalizeCardAction } from "../../server/channel/feishu/card-action.ts";
import { createRuntime } from "../../server/runtime.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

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

const AFTER_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/P025/cards/after";
const readAfter = (name: string) => JSON.parse(readFileSync(`${AFTER_DIR}/${name}`, "utf8"));
const APP_ID = "cli_a1b2c3d4e5f60001";
const APP_ID_2 = "cli_a1b2c3d4e5f60002";
const APPLINK = (id: string) => `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(id)}`;

const sampleSnapshot = createWizardSnapshot(
  [
    {
      provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
      modes: [{ id: "full-access", label: "Full access" }],
      models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true, thinkingOptions: [] }],
    },
    {
      provider: "codex", label: "Codex", enabled: true, status: "ready",
      modes: [{ id: "auto", label: "Auto" }],
      models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }],
    },
  ],
  {
    version: 1,
    directories: [{ key: "daily", name: "日常助手工作区", path: "D:\\Work\\daily" }],
    autoCreateRoot: "D:\\Assistant\\bots",
  },
);

const sampleRows: ManagementRow[] = [
  {
    appId: APP_ID,
    name: "测试bot",
    status: "online",
    model: "gemini-4-hydrogen",
    cwd: "D:\\Assistant\\bots\\测试bot-3ef3145f3f10ca0e9ee499ce7ba68ca1",
    generation: "g7",
  },
  {
    appId: APP_ID_2,
    name: "日报助手",
    status: "disabled",
    model: "gpt-5.4",
    cwd: "D:\\Work\\daily",
    generation: "g3",
  },
];

// ---------- M-01 ~ M-03: setup cards ----------

test("M-01 「已创建」卡带合法应用 ID 时与 3-created.json 结构一致（标题为已创建），失败卡不放按钮", () => {
  const card = setupResultCard({ locale: "zh-CN", state: "created", name: "测试bot", appId: APP_ID }) as Node;
  const expected = readAfter("3-created.json");
  expected.header.title.content = "「测试bot」已创建";
  assert.deepEqual(card, expected);
  assert.equal(card.body.elements[0].text.content, "它已经给你发了一条欢迎消息。");
  const btn = card.body.elements[1];
  assert.equal(btn.tag, "button");
  assert.equal(btn.text.content, "去聊天");
  assert.equal(btn.type, "primary_filled");
  assert.equal(btn.width, "fill");
  assert.deepEqual(btn.behaviors, [{ type: "open_url", default_url: APPLINK(APP_ID) }]);

  // Boundary: failed state must never carry a go-to-chat button even when appId is passed.
  const failed = setupResultCard({ locale: "zh-CN", state: "failed", name: "测试bot", appId: APP_ID }) as Node;
  assert.equal(nodes(failed).filter(n => n.tag === "button").length, 0);
  assert.equal(JSON.stringify(failed).includes("open_url"), false);
});

test("M-02 「已创建」卡缺应用 ID 或应用 ID 不合法时不放按钮，其余照常", () => {
  const invalidIds: (string | undefined)[] = [
    undefined, "", "   ", "app_123456", "cli_", "cli_bad&x=1", "cli_a b", "https://evil.test", "cli_" + "a".repeat(61),
  ];
  for (const appId of invalidIds) {
    const card = setupResultCard({ locale: "zh-CN", state: "created", name: "测试bot", appId }) as Node;
    assert.equal(card.header.title.content, "「测试bot」已创建");
    assert.equal(card.body.elements.length, 1, `unexpected button for appId=${String(appId)}`);
    assert.equal(card.body.elements[0].text.content, "它已经给你发了一条欢迎消息。");
    assert.equal(JSON.stringify(card).includes("open_url"), false);
  }
  // Boundary: welcome failure card with invalid/missing appId also omits button.
  for (const appId of [undefined, "", "bad_id", "cli_a&b=1"]) {
    const card = setupWelcomeFailureCard("zh-CN", "FEISHU_230002", "测试bot", appId) as Node;
    assert.equal(card.body.elements.length, 2, `unexpected button for welcome failure appId=${String(appId)}`);
    assert.equal(nodes(card).filter(n => n.tag === "button").length, 0);
    assert.equal(card.body.elements[1].text.content, "错误代码：FEISHU_230002");
  }
});

test("M-03 欢迎消息失败卡带合法应用 ID 时按钮在正文与错误代码之间，与 3-welcome-failed.json 一致", () => {
  const card = setupWelcomeFailureCard("zh-CN", "FEISHU_230002", "测试bot", APP_ID) as Node;
  assert.deepEqual(card, readAfter("3-welcome-failed.json"));
  assert.equal(card.body.elements.length, 3);
  assert.equal(card.body.elements[0].tag, "div");
  assert.equal(card.body.elements[1].tag, "button");
  assert.equal(card.body.elements[1].text.content, "去聊天");
  assert.equal(card.body.elements[1].width, "fill");
  assert.deepEqual(card.body.elements[1].behaviors, [{ type: "open_url", default_url: APPLINK(APP_ID) }]);
  assert.equal(card.body.elements[2].text.content, "错误代码：FEISHU_230002");

  // Boundary: WELCOME_RECEIPT_UNKNOWN uses unconfirmed copy and keeps button in middle.
  const unknown = setupWelcomeFailureCard("zh-CN", "WELCOME_RECEIPT_UNKNOWN", "测试bot", APP_ID) as Node;
  assert.match(unknown.body.elements[0].text.content, /不确定欢迎消息是否送达/);
  assert.equal(unknown.body.elements[1].tag, "button");
  assert.equal(unknown.body.elements[2].text.content, "错误代码：WELCOME_RECEIPT_UNKNOWN");
});

// ---------- M-04 ~ M-06: management list card rows ----------

test("M-04 列表在线行与 3-list.json 结构一致（含 E 段「设置」选项与 P026-G 看板状态及刷新按钮）；非法 appId 在线行与 error 行不放去聊天", () => {
  const card = managementListCard(sampleRows, {
    locale: "zh-CN",
    nextToken: "pg_sample_token_0002",
    display: sampleSnapshot,
  }) as Node;
  const expected = readAfter("3-list.json") as Node;
  // P026-G1: online idle status is now "空闲" and footer includes "刷新".
  expected.body.elements[0].columns[1].elements[0].content = "<text_tag color='green'>空闲</text_tag>";
  // Phase 2 (E01) prepends "settings" to online rows' overflow menu.
  expected.body.elements[3].columns[1].elements[0].options.unshift({
    text: { tag: "plain_text", content: "设置" },
    value: "settings",
  });
  expected.body.elements.at(-1).columns.push({
    tag: "column",
    width: "auto",
    elements: [{
      tag: "button",
      text: { tag: "plain_text", content: "刷新" },
      type: "default",
      behaviors: [{ type: "callback", value: { action: "refresh" } }],
      size: "small",
    }],
  });
  assert.deepEqual(card, expected);

  // Boundary 1: online row with invalid/missing appId omits 「去聊天」 and keeps 「…」 (settings, disable, delete).
  const badOnline = managementListCard(
    [{ appId: "not_cli_bad", name: "异常ID", status: "online", model: "m", cwd: "/a", generation: "g1" }],
    { locale: "zh-CN" },
  ) as Node;
  const badActionRow = badOnline.body.elements[3];
  assert.equal(badActionRow.columns.length, 1);
  assert.equal(badActionRow.columns[0].elements[0].tag, "overflow");
  assert.deepEqual(badActionRow.columns[0].elements[0].options.map((o: Node) => o.value), ["settings", "disable", "delete"]);

  // Boundary 2: error row omits 「去聊天」 and keeps 「…」 (disable, delete).
  const errCard = managementListCard(
    [{ appId: APP_ID, name: "出错bot", status: "error", model: "m", cwd: "/a", generation: "g1" }],
    { locale: "zh-CN" },
  ) as Node;
  const errActionRow = errCard.body.elements[3];
  assert.equal(errActionRow.columns.length, 1);
  assert.equal(errActionRow.columns[0].elements[0].tag, "overflow");
  assert.deepEqual(errActionRow.columns[0].elements[0].options.map((o: Node) => o.value), ["disable", "delete"]);
  assert.equal(JSON.stringify(errCard).includes("open_url"), false);
});

test("M-05 列表已停用行只有「启用」+「…（移除）」，没有「去聊天」和「停用」", () => {
  const card = managementListCard([sampleRows[1]], { locale: "zh-CN", display: sampleSnapshot }) as Node;
  const actionRow = card.body.elements[3];
  assert.equal(actionRow.tag, "column_set");
  assert.equal(actionRow.columns.length, 2);
  const enableBtn = actionRow.columns[0].elements[0];
  assert.equal(enableBtn.tag, "button");
  assert.equal(enableBtn.text.content, "启用");
  assert.equal(enableBtn.type, "primary");
  assert.equal(enableBtn.size, "small");
  assert.deepEqual(enableBtn.behaviors, [{ type: "callback", value: { action: "enable", appId: APP_ID_2, generation: "g3" } }]);
  const overflow = actionRow.columns[1].elements[0];
  assert.equal(overflow.tag, "overflow");
  assert.deepEqual(overflow.value, { action: "more", appId: APP_ID_2, generation: "g3" });
  assert.deepEqual(overflow.options, [{ text: { tag: "plain_text", content: "移除" }, value: "delete" }]);
  assert.equal(JSON.stringify(card).includes("open_url"), false);
  assert.equal(JSON.stringify(card).includes('"disable"'), false);
});

test("M-06 列表待修复行只有「…（移除）」，无其他按钮或选项", () => {
  const card = managementListCard(
    [{ appId: APP_ID, name: "待修bot", status: "repair", model: "-", cwd: "-", generation: "g9" }],
    { locale: "zh-CN" },
  ) as Node;
  const actionRow = card.body.elements[3];
  assert.equal(actionRow.tag, "column_set");
  assert.equal(actionRow.columns.length, 1);
  assert.equal(actionRow.columns[0].vertical_align, "center");
  const overflow = actionRow.columns[0].elements[0];
  assert.equal(overflow.tag, "overflow");
  assert.deepEqual(overflow.value, { action: "more", appId: APP_ID, generation: "g9" });
  assert.deepEqual(overflow.options, [{ text: { tag: "plain_text", content: "移除" }, value: "delete" }]);
  assert.deepEqual(nodes(card).filter(n => n.tag === "button").map(b => b.text.content), ["刷新"]);
});

// ---------- M-07 ~ M-11, M-13: management handler callbacks ----------

function makeHandlerFixture(opts: {
  rows?: ManagementRow[];
  pages?: Record<string, { rows: ManagementRow[]; previousToken?: string; nextToken?: string }>;
  locale?: "zh-CN" | "en";
} = {}) {
  const calls: { op: string; args: unknown[] }[] = [];
  const sent: object[] = [];
  const updated: { id: string; card: object }[] = [];
  let identity: { appId: string; openId: string; verifiedAt: string } | null = {
    appId: "cli_manager", openId: "owner", verifiedAt: "v1",
  };
  const rows = opts.rows ?? [sampleRows[0], sampleRows[1]];
  const service = {
    list: async (ctx: unknown, token?: string) => {
      calls.push({ op: "list", args: [ctx, token] });
      if (token && opts.pages?.[token]) return opts.pages[token];
      if (!token && opts.pages?.["__first__"]) return opts.pages["__first__"];
      return { rows };
    },
    prepare: async (ctx: unknown, action: "disable" | "delete", appId: string, generation: string) => {
      calls.push({ op: "prepare", args: [ctx, action, appId, generation] });
      return { token: `tok-${action}`, inFlight: false, inFlightCount: 2 };
    },
    bindConfirmation: async (ctx: unknown, token: string, messageId: string) => {
      calls.push({ op: "bindConfirmation", args: [ctx, token, messageId] });
    },
    confirm: async (ctx: unknown, token: string) => {
      calls.push({ op: "confirm", args: [ctx, token] });
    },
    cancel: async (ctx: unknown, token: string) => {
      calls.push({ op: "cancel", args: [ctx, token] });
    },
    enable: async (ctx: unknown, appId: string, generation: string) => {
      calls.push({ op: "enable", args: [ctx, appId, generation] });
    },
  };
  const handler = createManagementHandler({
    appId: "cli_manager",
    locale: opts.locale ?? "zh-CN",
    identity: () => identity,
    service: service as any,
    send: async (_owner, card) => {
      sent.push(card);
      return { chatId: "chat-1", messageId: sent.length === 1 ? "list-msg" : `confirm-${sent.length}` };
    },
    update: async (id, card) => { updated.push({ id, card }); },
  });
  return {
    handler, calls, sent, updated,
    setIdentity: (next: typeof identity) => { identity = next; },
  };
}

test("M-07 「…」选「停用」与点旧「停用」按钮调用 prepare 参数和确认卡完全一致", async () => {
  const viaMore = makeHandlerFixture();
  await viaMore.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  // Feed a real wire card.action.trigger overflow payload through normalizeCardAction.
  const normalized = normalizeCardAction({
    schema: "2.0",
    header: { event_id: "ev-more-disable", event_type: "card.action.trigger" },
    event: {
      operator: { open_id: "owner" },
      action: { tag: "overflow", option: "disable", value: { action: "more", appId: APP_ID, generation: "g7" } },
      context: { open_chat_id: "chat-1", open_message_id: "list-msg" },
    },
  });
  assert.ok(normalized);
  const moreRes = await viaMore.handler.action(normalized);

  const viaOld = makeHandlerFixture();
  await viaOld.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const oldRes = await viaOld.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "disable", appId: APP_ID, generation: "g7" },
  });

  assert.deepEqual(moreRes, oldRes);
  assert.deepEqual(viaMore.calls.filter(c => c.op === "prepare"), viaOld.calls.filter(c => c.op === "prepare"));
  assert.equal(viaMore.calls.filter(c => c.op === "prepare").length, 1);
  assert.equal(viaMore.sent.length, 1, "P026-G3: in-place confirmation sends no extra card");
  assert.equal(moreRes.card?.type, "raw");
  assert.ok(JSON.stringify(moreRes.card?.data).includes("确定停用 测试bot？"));
});

test("M-08 「…」选「移除」与点旧「移除」按钮调用 prepare 参数和原地确认一致", async () => {
  const viaMore = makeHandlerFixture();
  await viaMore.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const normalized = normalizeCardAction({
    schema: "2.0",
    header: { event_id: "ev-more-delete", event_type: "card.action.trigger" },
    event: {
      operator: { open_id: "owner" },
      action: { tag: "overflow", option: "delete", value: { action: "more", appId: APP_ID, generation: "g7" } },
      context: { open_chat_id: "chat-1", open_message_id: "list-msg" },
    },
  });
  assert.ok(normalized);
  const moreRes = await viaMore.handler.action(normalized);

  const viaOld = makeHandlerFixture();
  await viaOld.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const oldRes = await viaOld.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "delete", appId: APP_ID, generation: "g7" },
  });

  assert.deepEqual(moreRes, oldRes);
  assert.deepEqual(viaMore.calls.filter(c => c.op === "prepare"), viaOld.calls.filter(c => c.op === "prepare"));
  assert.equal(viaMore.calls.filter(c => c.op === "prepare").length, 1);
  assert.equal(viaMore.sent.length, 1, "P026-G3: in-place confirmation sends no extra card");
  assert.equal(moreRes.card?.type, "raw");
  assert.ok(JSON.stringify(moreRes.card?.data).includes("确定移除 测试bot？移除后这个机器人不再回复。"));
});

test("M-09 「…」选项未知、缺 appId、代次过期均拒绝且不调 prepare、零写盘", async t => {
  // Part A: mock service verifies prepare/send not called for all three categories.
  const f = makeHandlerFixture();
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const badActions = [
    // Unknown / missing / disallowed option values
    { value: { action: "more", appId: APP_ID, generation: "g7" }, option: "unknown" },
    { value: { action: "more", appId: APP_ID, generation: "g7" }, option: "" },
    { value: { action: "more", appId: APP_ID, generation: "g7" }, option: undefined },
    { value: { action: "more", appId: APP_ID, generation: "g7" }, option: "enable" },
    // Missing / empty / non-string appId
    { value: { action: "more", generation: "g7" }, option: "disable" },
    { value: { action: "more", appId: "", generation: "g7" }, option: "disable" },
    { value: { action: "more", appId: 123, generation: "g7" }, option: "delete" },
    // Stale generation
    { value: { action: "more", appId: APP_ID, generation: "stale-gen" }, option: "disable" },
    { value: { action: "more", appId: APP_ID, generation: "" }, option: "delete" },
  ];
  for (const bad of badActions) {
    const res = await f.handler.action({
      operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg", ...bad,
    });
    const isStaleGen = (bad.value as Record<string, unknown>).generation === "stale-gen";
    assert.deepEqual(
      res,
      { toast: { type: "error", content: isStaleGen ? managementZhCN.expired : managementZhCN.unavailable } },
      JSON.stringify(bad),
    );
  }
  assert.equal(f.calls.filter(c => c.op === "prepare").length, 0);
  assert.equal(f.sent.length, 1, "no confirmation card sent");

  // Part B: real ManagementService + disk store verifies zero disk writes on management.v1.json.
  const root = await mkdtemp(join(tmpdir(), "p025-m09-"));
  const catalog = new BotCatalogStore({ root });
  await catalog.load();
  const now = "2026-01-01T00:00:00.000Z";
  await catalog.update(draft => {
    draft.apps[APP_ID] = {
      appId: APP_ID, name: "Bot", description: "", enabled: true, origin: "import",
      managedBy: { appId: "cli_manager", openId: "owner" },
      target: { agentId: "agent-1", cwd: root, ownerOpenId: "owner", boundAt: now },
    };
  });
  const svc = new ManagementService({
    root, catalog, ownership: {} as any,
    runtime: {
      authorize: async ctx => ctx.managerAppId === "cli_manager" && ctx.ownerOpenId === "owner",
      status: async () => "online",
      modelName: async () => "m",
      inFlightTasks: async () => [],
      stopInFlight: async () => {},
      validateEnable: async () => {},
      start: async () => {},
      stop: async () => {},
      retire: async () => {},
      forget: async () => {},
      withQuiesced: async (_id, work) => work(),
    },
  });
  await svc.load();
  t.after(async () => { await svc.close(); await catalog.close(); await rm(root, { recursive: true, force: true }); });
  let prepareCalls = 0;
  const origPrepare = svc.prepare.bind(svc);
  svc.prepare = ((...args: Parameters<typeof origPrepare>) => { prepareCalls++; return origPrepare(...args); }) as typeof svc.prepare;

  const realHandler = createManagementHandler({
    appId: "cli_manager", locale: "zh-CN",
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: now }),
    service: svc,
    send: async () => ({ chatId: "chat-1", messageId: "list-real" }),
    update: async () => {},
  });
  await realHandler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const realGen = roleGeneration(catalog.get().apps[APP_ID]!);
  for (const input of [
    { value: { action: "more", appId: APP_ID, generation: realGen }, option: "bogus" },
    { value: { action: "more", generation: realGen }, option: "disable" },
    { value: { action: "more", appId: APP_ID, generation: "0".repeat(64) }, option: "delete" },
  ]) {
    const res = await realHandler.action({ operatorOpenId: "owner", chatId: "chat-1", messageId: "list-real", ...input });
    assert.equal(res.toast?.type, "error");
  }
  assert.equal(prepareCalls, 0);
  await assert.rejects(readFile(join(root, "management.v1.json"), "utf8"), { code: "ENOENT" });
});

test("M-10 旧列表卡的停用、移除、启用回调按钮照旧可用（回归）", async () => {
  const f = makeHandlerFixture();
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });

  const dis = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "disable", appId: APP_ID, generation: "g7" },
  });
  assert.equal(dis.card?.type, "raw");
  assert.ok(JSON.stringify(dis.card?.data).includes("确定停用 测试bot？"));

  const del = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "delete", appId: APP_ID_2, generation: "g3" },
  });
  assert.equal(del.card?.type, "raw");
  assert.ok(JSON.stringify(del.card?.data).includes("确定移除 日报助手？移除后这个机器人不再回复。"));

  const enRes = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "enable", appId: APP_ID_2, generation: "g3" },
  });
  assert.equal(enRes.toast?.type, "info");
  assert.equal(enRes.toast?.content, managementZhCN.enabled);
  assert.equal(f.calls.filter(c => c.op === "enable").length, 1);
  assert.deepEqual(f.calls.filter(c => c.op === "prepare").map(c => [c.args[1], c.args[2], c.args[3]]), [
    ["disable", APP_ID, "g7"],
    ["delete", APP_ID_2, "g3"],
  ]);
});

test("M-11 非主人点「…」或身份已换代被拒绝，不调 prepare，零副作用", async () => {
  const f = makeHandlerFixture();
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const callsAfterMenu = f.calls.length;
  const renderedOverflow = nodes(f.updated[0]!.card).find(n => n.tag === "overflow" && n.value?.appId === APP_ID)!;

  const intruder = await f.handler.action({
    operatorOpenId: "intruder", chatId: "chat-1", messageId: "list-msg",
    value: renderedOverflow.value, option: "disable",
  });
  assert.deepEqual(intruder, { toast: { type: "error", content: managementZhCN.unavailable } });
  assert.equal(f.calls.length, callsAfterMenu, "intruder must not trigger list or prepare");
  assert.equal(f.sent.length, 1);

  // Also test wrong chatId and changed verifiedAt generation (stateless via card button value).
  const wrongChat = await f.handler.action({
    operatorOpenId: "owner", chatId: "other-chat", messageId: "list-msg",
    value: renderedOverflow.value, option: "delete",
  });
  assert.equal(wrongChat.toast?.type, "error");
  f.setIdentity({ appId: "cli_manager", openId: "owner", verifiedAt: "v2" });
  const staleIdentity = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: renderedOverflow.value, option: "disable",
  });
  assert.equal(staleIdentity.toast?.type, "error");
  assert.equal(f.calls.filter(c => c.op === "prepare").length, 0);
  assert.equal(f.sent.length, 1);
});

// ---------- M-12: English locale ----------

test("M-12 英文界面：就绪卡、欢迎失败卡与列表卡按钮及选项均为英文", () => {
  const created = setupResultCard({ locale: "en", state: "created", name: "TestBot", appId: APP_ID }) as Node;
  assert.equal(created.body.elements[0].text.content, "It has sent you a welcome message.");
  assert.equal(created.body.elements[1].text.content, "Chat");
  assert.equal(created.body.elements[1].behaviors[0].default_url, APPLINK(APP_ID));

  const failed = setupWelcomeFailureCard("en", "FEISHU_230002", "TestBot", APP_ID) as Node;
  assert.equal(failed.body.elements[1].text.content, "Chat");
  assert.equal(failed.body.elements[2].text.content, "Error code: FEISHU_230002");

  const list = managementListCard(
    [
      sampleRows[0],
      sampleRows[1],
      { appId: "cli_a1b2c3d4e5f60003", name: "Broken", status: "repair", model: "-", cwd: "-", generation: "g4" },
    ],
    { locale: "en", previousToken: "p1", nextToken: "p3", display: sampleSnapshot },
  ) as Node;
  const overflows = nodes(list).filter(n => n.tag === "overflow");
  assert.equal(overflows.length, 3);
  // P026-G1 sorts error/repair before idle before disabled.
  assert.deepEqual(overflows[0].options.map((o: Node) => [o.text.content, o.value]), [["Remove", "delete"]]);
  assert.deepEqual(overflows[1].options.map((o: Node) => [o.text.content, o.value]), [["Settings", "settings"], ["Disable", "disable"], ["Remove", "delete"]]);
  assert.deepEqual(overflows[2].options.map((o: Node) => [o.text.content, o.value]), [["Remove", "delete"]]);
  const buttons = nodes(list).filter(n => n.tag === "button").map(b => b.text.content);
  assert.deepEqual(buttons, ["Chat", "Enable", managementEn.previous, managementEn.next, managementEn.refresh]);
});

// ---------- M-13: Pagination ----------

test("M-13 列表翻页：上一页、下一页按钮与回调行为不变", async () => {
  const page1 = { rows: [sampleRows[0]], nextToken: "tok-2" };
  const page2 = { rows: [sampleRows[1]], previousToken: "tok-1" };
  const f = makeHandlerFixture({ pages: { __first__: page1, "tok-2": page2, "tok-1": page1 } });
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const firstCard = f.updated[0].card as Node;
  const nextBtn = nodes(firstCard).find(n => n.tag === "button" && n.behaviors?.[0]?.value?.action === "page");
  assert.deepEqual(nextBtn?.behaviors[0].value, { action: "page", token: "tok-2", chatId: "chat-1", verifiedAt: "v1", seq: 1 });

  const nextRes = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: nextBtn?.behaviors[0].value,
  });
  assert.equal(nextRes.card?.type, "raw");
  const prevBtn = nodes(nextRes.card?.data).find(n => n.tag === "button" && n.behaviors?.[0]?.value?.action === "page");
  assert.deepEqual(prevBtn?.behaviors[0].value, { action: "page", token: "tok-1", chatId: "chat-1", verifiedAt: "v1", seq: 2 });

  const prevRes = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: prevBtn?.behaviors[0].value,
  });
  assert.equal(prevRes.card?.type, "raw");
  assert.equal(nodes(prevRes.card?.data).some(n => n.tag === "button" && n.text?.content === "去聊天"), true);
});

// ---------- M-14: Coordinator end-to-end ----------

async function coordinatorFixture(t: test.TestContext, opts: { welcomeResponse?: () => unknown } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p025-m14-"));
  const manager = "cli_0000000000000700";
  const createdApp = "cli_0000000000000799";
  const verifiedAt = "2026-01-01T00:00:00.000Z";
  for (const [appId, openId] of [[manager, "manager-owner"], [createdApp, "creator"]] as const) {
    const storage = assembleStorage(root, appId === manager ? undefined : appId);
    await storage.secrets.write({ appId, appSecret: "fixture" });
    await storage.state.update(state => {
      state.f6AppId = appId;
      state.verifiedFeishuIdentity = { appId, openId, verifiedAt };
    });
    await storage.close();
  }
  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => {
    state.apps[createdApp] = {
      appId: createdApp, name: "M14Bot", description: "", enabled: true, origin: "register",
      managedBy: { appId: manager, openId: "manager-owner" },
      target: { agentId: "reserved-agent", cwd: root, ownerOpenId: "creator", boundAt: verifiedAt },
    };
  });
  await catalog.close();
  const operations = new BotOperationsStore({ root });
  await operations.update(state => {
    state.operations.op = {
      id: "op", appId: createdApp, managerAppId: manager, managerOwnerOpenId: "manager-owner", managerVerifiedAt: verifiedAt,
      phase: "connecting", formMessageId: "form", formChatId: "manager-dm", confirmationMessageId: "original-card",
      name: "M14Bot", description: "", cwd: root, provider: "codex", model: "m",
      creatorOpenId: "creator", agentOwnerOpenId: "creator", plannedAgentId: "reserved-agent",
    };
  });
  await operations.close();

  const larks = { [manager]: new FakeLark(), [createdApp]: new FakeLark() };
  const clock = new FakeClock();
  const coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false,
    feishu: larks[manager].deps,
    connect: async () => new FakePaseo(clock),
    claimApplication: async () => async () => {},
    feishuForApp: async appId => {
      const deps = larks[appId].deps;
      return {
        ...deps,
        createClient(...args) {
          const client = deps.createClient(...args);
          const send = client.im.v1.message.create;
          client.im.v1.message.create = async req => {
            if (req.params.receive_id_type !== "open_id") return send(req);
            if (opts.welcomeResponse) return opts.welcomeResponse();
            return { code: 0, data: { message_id: "welcome-msg", chat_id: "role-dm" } };
          };
          return client;
        },
      };
    },
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "fixture", seq: 0 }),
        send: async () => "accepted",
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }) as any,
  }, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();
  const opsPath = join(root, "bot-operations.v1.json");
  const saved = async () => JSON.parse(await readFile(opsPath, "utf8")).operations.op;
  const savedIfPresent = async () =>
    (await readJsonIfPresent<{ operations?: { op?: { phase?: string; welcomeFailureReported?: boolean } } }>(opsPath))?.operations?.op;
  return { larks, manager, createdApp, coordinator, saved, savedIfPresent };
}

test("M-14 协调流程：已就绪卡与欢迎失败卡携带本次新建机器人的真实应用 ID 链接", async t => {
  // Path A: happy path -> ready card carries open_url with createdApp.
  const ok = await coordinatorFixture(t);
  for (let i = 0; i < 40 && (await ok.savedIfPresent())?.phase !== "complete"; i++) {
    await ok.coordinator.refreshProvisioning();
    await delay(10);
  }
  assert.equal((await ok.saved()).phase, "complete");
  const okPatch = ok.larks[ok.manager].patched.find(p => p.messageId === "original-card");
  assert.ok(okPatch, "ready card must patch original-card");
  const okBtn = nodes(okPatch.card).find(n => n.tag === "button");
  assert.ok(okBtn, "ready card must include chat button");
  assert.deepEqual(okBtn.behaviors, [{ type: "open_url", default_url: APPLINK(ok.createdApp) }]);
  assert.doesNotMatch(JSON.stringify(okPatch.card), /callback|launcher|example\.test/);

  // Path B: welcome rejected -> welcome failure card also carries open_url with createdApp.
  const fail = await coordinatorFixture(t, { welcomeResponse: () => ({ code: 230001 }) });
  for (let i = 0; i < 40 && !(await fail.savedIfPresent())?.welcomeFailureReported; i++) {
    await fail.coordinator.refreshProvisioning();
    await delay(10);
  }
  assert.equal((await fail.saved()).welcomeFailureReported, true);
  const failPatch = fail.larks[fail.manager].patched.find(p => p.messageId === "original-card");
  assert.ok(failPatch, "welcome failure card must patch original-card");
  const failElements = (failPatch.card as Node).body.elements;
  assert.equal(failElements.length, 3);
  assert.deepEqual(failElements[1].behaviors, [{ type: "open_url", default_url: APPLINK(fail.createdApp) }]);
  assert.match(failElements[2].text.content, /FEISHU_230001/);
  assert.doesNotMatch(JSON.stringify(failPatch.card), /callback|launcher|example\.test/);
});
