import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as setup from "../../server/bots/setup-cards.ts";
import * as mgmtCards from "../../server/bots/management-cards.ts";
import { createManagementHandler } from "../../server/bots/management-handler.ts";
import { createManagerMenu } from "../../server/bots/manager-menu.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { acceptProvision } from "../../server/bots/provision.ts";
import * as status from "../../server/core/status-card.ts";
import * as render from "../../server/core/render.ts";
import { renderApprovalCard } from "../../server/core/approval.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
import { zhCN, managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { en } from "../../shared/i18n/en.ts";
import { waitUntil } from "../helpers/wait.ts";

const S = setup as Record<string, any>;
const M = mgmtCards as Record<string, any>;
const R = render as Record<string, any>;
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
const texts = (card: unknown) => nodes(card).filter(n => n.tag === "plain_text" || n.tag === "markdown").map(n => String(n.content));
const callbackValues = (card: unknown) => nodes(card).flatMap(n => (n.behaviors ?? []).filter((b: Node) => b.type === "callback").map((b: Node) => b.value));
const headerOf = (card: any) => ({ title: card.header?.title?.content, subtitle: card.header?.subtitle?.content, template: card.header?.template, icon: card.header?.icon?.token });

const catalog = [{
  provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
  modes: [{ id: "default", label: "Ask" }, { id: "full-access", label: "Full access" }],
  models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true,
    thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultThinkingOptionId: "high" }],
}];
const dirs = { version: 1 as const, directories: [{ key: "daily", name: "日常助手工作区", path: "D:\\Work\\daily" }], autoCreateRoot: "D:\\Assistant\\bots" };
const snapshot = createWizardSnapshot(catalog, dirs);
const URL_OK = "https://open.feishu.cn/page/launcher?user_code=X";

// ---------- A：卡片带上机器人名字 ----------
test("P022-A1 确认创建卡：副标题是名字，有效期按分钟，两按钮横排且 value 不变", () => {
  const card = setup.setupConfirmationCard({ locale: "zh-CN", operationId: "op-1", url: URL_OK, expiresInSeconds: 541, name: "测试bot" } as any);
  assert.deepEqual(headerOf(card), { title: "还差一步：确认创建", subtitle: "测试bot", template: "orange", icon: "robot-add_outlined" });
  assert.ok(texts(card).includes("链接 10 分钟内有效"));
  assert.deepEqual(callbackValues(card), [{ action: "new_bot_cancel", operationId: "op-1" }]);
  const row = nodes(card).find(n => n.tag === "column_set" && n.flex_mode === "none");
  assert.equal(row?.columns.length, 2);
  assert.deepEqual(row?.columns.map((c: Node) => c.elements[0].text.content), ["去确认", "取消"]);
  const noName = setup.setupConfirmationCard({ locale: "zh-CN", operationId: "op-1", url: URL_OK, expiresInSeconds: 60 } as any) as any;
  assert.equal(noName.header.subtitle, undefined);
  assert.ok(texts(noName).includes("链接 1 分钟内有效"));
});

test("P022-A2 成功卡带名字，没名字退回「机器人已就绪」；失败卡为红色", () => {
  assert.deepEqual(headerOf(setup.setupResultCard({ locale: "zh-CN", state: "created", name: "测试bot" } as any)),
    { title: "「测试bot」已就绪", subtitle: undefined, template: "green", icon: "succeed_filled" });
  const plain = setup.setupResultCard({ locale: "zh-CN", state: "created" });
  assert.equal((plain as any).header.title.content, "机器人已就绪");
  assert.ok(texts(plain).includes("它已经给你发了一条欢迎消息。"));
  assert.deepEqual(headerOf(setup.setupResultCard({ locale: "zh-CN", state: "failed" })),
    { title: "没能建好机器人", subtitle: undefined, template: "red", icon: "error_filled" });
  assert.equal((setup.setupResultCard({ locale: "en", state: "created", name: "Bot" } as any) as any).header.title.content, "“Bot” is ready");
});

test("P022-A3 欢迎卡：有名字时自我介绍，没名字时兜底标题", () => {
  const card = (setup.setupWelcomeCard as any)("zh-CN", "测试bot");
  assert.deepEqual(headerOf(card), { title: "你好，我是「测试bot」", subtitle: undefined, template: "wathet", icon: "robot_outlined" });
  assert.ok(texts(card).some(s => s.includes(zhCN.m3Welcome)));
  assert.equal((setup.setupWelcomeCard("zh-CN") as any).header.title.content, "你好，我已就绪");
});

test("P022-A4 取消、过期卡为灰色，各有标题、名字和补充说明", () => {
  const cancelled = (setup.setupWithdrawnCard as any)({ locale: "zh-CN", reason: "cancelled", name: "测试bot" });
  assert.deepEqual(headerOf(cancelled), { title: "已取消创建", subtitle: "测试bot", template: "grey", icon: "close_outlined" });
  assert.ok(texts(cancelled).includes("这次新建已取消。"));
  assert.ok(texts(cancelled).includes(zhCN.m3ConfirmationClosed));
  const expired = setup.setupWithdrawnCard({ locale: "zh-CN", reason: "expired" });
  assert.deepEqual(headerOf(expired), { title: "确认链接已过期", subtitle: undefined, template: "grey", icon: "time_outlined" });
  assert.equal(callbackValues(expired).length, 0);
});

test("P022-A5 欢迎消息失败卡：橙色「机器人已建好」，错误代码单独放底部", () => {
  const card = (setup.setupWelcomeFailureCard as any)("zh-CN", "FEISHU_230002", "测试bot");
  assert.deepEqual(headerOf(card), { title: "机器人已建好", subtitle: "测试bot", template: "orange", icon: "warning_filled" });
  assert.ok(texts(card).includes(zhCN.m3WelcomeRejected));
  assert.ok(texts(card).includes("错误代码：FEISHU_230002"));
  assert.ok(texts(setup.setupWelcomeFailureCard("zh-CN", "WELCOME_RECEIPT_UNKNOWN")).includes(zhCN.m3WelcomeUnconfirmed));
});

test("P022-A6 平台确认卡带名字发出；确认后原地换成蓝色「正在启动」卡（register-app）", async () => {
  const root = await mkdtemp(join(tmpdir(), "p022-a6-"));
  const store = new BotOperationsStore({ root }); await store.load();
  await acceptProvision(store, { id: "op1", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form1", name: "测试bot",
    description: zhCN.m3AppDescription, provider: "codex", model: "m", cwd: "/work" } as any);
  const sent: any[] = [], updated: any[] = [], presets: any[] = [];
  try {
    const svc = new ProvisionRegistration({ store, locale: "zh-CN", now: () => new Date("2026-01-01T00:00:00Z"),
      secrets: () => ({ read: async () => null, write: async () => {} }) as any,
      cards: { send: async (_o, card) => { sent.push(card); return "confirm1"; }, update: async (_m, card) => { updated.push(card); } },
      registerApp: async options => { presets.push(options.appPreset); await options.onQRCodeReady({ url: URL_OK, expireIn: 600 });
        return { client_id: "cli_a1b2c3d4e5f60001", client_secret: "s", user_info: { open_id: "ou_owner" } }; } });
    await svc.start("op1");
    assert.deepEqual(presets, [{ name: "测试bot", desc: "由 Paseo 驱动的 AI 机器人" }]);
    assert.equal(sent[0].header.subtitle.content, "测试bot");
    const starting = updated.find(card => card.header?.title?.content === "飞书已确认，正在启动机器人");
    assert.ok(starting, "确认后应把确认卡换成「正在启动」");
    assert.deepEqual(headerOf(starting), { title: "飞书已确认，正在启动机器人", subtitle: "测试bot", template: "blue", icon: "loading_outlined" });
    assert.ok(texts(starting).includes("机器人马上会给你发一条欢迎消息。"));
    assert.equal(JSON.stringify(updated).includes("应用已创建"), false);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

// ---------- B：已提交摘要卡 + 新建时的应用描述 ----------
async function menuFixture(t: { after(fn: () => Promise<void>): void }, locale: "zh-CN" | "en" = "zh-CN") {
  const root = await mkdtemp(join(tmpdir(), "p022-b-"));
  const store = new BotOperationsStore({ root }); await store.load();
  let seq = 0;
  const sent: any[] = [];
  const wizard = createManagerMenu({ appId: "cli_manager", locale, store, now: () => 1_000_000,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "v1" }),
    config: async () => ({ directories: dirs }), catalog: async () => catalog,
    send: async (_o, card) => { sent.push(card); return { messageId: `msg-${sent.length}`, chatId: "private" }; },
    update: async () => {}, start: async () => {}, cancel: async () => {}, randomId: () => `id-${++seq}` });
  t.after(async () => { await wizard.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  await wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formId = callbackValues(sent[0])[0].formId;
  const act = (revision: number, formValue: object, direction = "next") => wizard.action({ operatorOpenId: "owner", chatId: "private", messageId: "msg-1",
    value: { action: "new_bot_submit", formId, revision, direction }, formValue } as any);
  return { store, sent, act };
}

test("P022-B1 提交后表单原地换成「已提交」摘要卡，写明名字、模型、思考、权限（P024 起没有目录）", async t => {
  const f = await menuFixture(t);
  await f.act(0, { role: "测试bot", directoryKey: "__auto__", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) });
  const res: any = await f.act(1, { thinkingOptionId: "high", modeId: "full-access" });
  assert.equal(res.toast.content, "正在检查你的选择");
  const card = res.card.data;
  assert.deepEqual(headerOf(card), { title: "已提交", subtitle: "新建机器人 · 测试bot", template: "green", icon: "succeed_filled" });
  const all = texts(card);
  // P023：创建前名字只是预填，摘要里注明可在飞书页面里修改。
  assert.equal(all.includes("自动新建"), false, "P024：不再显示目录");
  for (const v of ["测试bot（可在飞书页面里修改）", "Antigravity · Gemini 4 Hydrogen", "高", "直接执行 · 不用问我", "正在准备确认链接，马上发到下方。"]) assert.ok(all.includes(v), v);
  assert.equal(JSON.stringify(card).includes("正在核对所选配置"), false);
  await waitUntil(() => Object.values(f.store.get().operations).length === 1, "operation accepted");
  assert.equal(Object.values(f.store.get().operations)[0].description, "由 Paseo 驱动的 AI 机器人");
});

test("P022-B2 第 2 步选项无效时不出摘要卡，仍是可重选的失效卡；英文环境写英文描述", async t => {
  const f = await menuFixture(t);
  await f.act(0, { role: "Bot", directoryKey: "__auto__", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) });
  const res: any = await f.act(1, { thinkingOptionId: "nope", modeId: "full-access" });
  assert.notEqual(res.card.data.header.title.content, "已提交");
  assert.deepEqual(callbackValues(res.card.data).map((v: Node) => v.direction), ["restart"]);
  const g = await menuFixture(t, "en");
  await g.act(0, { role: "Bot", directoryKey: "__auto__", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) });
  await g.act(1, { thinkingOptionId: "high", modeId: "full-access" });
  await waitUntil(() => Object.values(g.store.get().operations).length === 1, "en operation accepted");
  assert.equal(Object.values(g.store.get().operations)[0].description, "An AI bot powered by Paseo");
});

// ---------- C：失效卡按原因分三种 ----------
test("P022-C1 失效卡三种：选项变化橙、忙碌橙带分钟、失败红；按钮 value 都是 restart", () => {
  const changed = (setup.setupWizardInvalidCard as any)({ locale: "zh-CN", formId: "f", revision: 2 });
  assert.deepEqual(headerOf(changed), { title: "选项有变化", subtitle: undefined, template: "orange", icon: "warning_filled" });
  assert.ok(texts(changed).includes(zhCN.b6Invalid));
  const busy = (setup.setupWizardInvalidCard as any)({ locale: "zh-CN", formId: "f", revision: 2, kind: "busy", remainingSeconds: 412 });
  assert.deepEqual(headerOf(busy), { title: "上一个机器人还没建完", subtitle: undefined, template: "orange", icon: "warning_filled" });
  assert.ok(texts(busy).includes("它的确认链接还剩 7 分钟有效。"));
  const busyNoTime = (setup.setupWizardInvalidCard as any)({ locale: "zh-CN", formId: "f", revision: 2, kind: "busy" });
  assert.equal(texts(busyNoTime).some(s => s.includes("分钟")), false);
  const failed = (setup.setupWizardInvalidCard as any)({ locale: "zh-CN", formId: "f", revision: 2, kind: "failed" });
  assert.deepEqual(headerOf(failed), { title: "没能建好机器人", subtitle: undefined, template: "red", icon: "error_filled" });
  for (const card of [changed, busy, failed]) assert.deepEqual(callbackValues(card), [{ action: "new_bot_submit", formId: "f", revision: 2, direction: "restart" }]);
  assert.deepEqual(nodes(busy).filter(n => n.tag === "button").map(n => n.text.content), ["重新填写"]);
  assert.deepEqual(nodes(changed).filter(n => n.tag === "button").map(n => n.text.content), ["重新选择"]);
});

// ---------- D：列表显示模型友好名称和目录短名 ----------
const rows = [
  { appId: "cli_1", name: "测试bot", status: "online", model: "gemini-4-hydrogen", cwd: "D:\\Assistant\\bots\\测试bot-3ef3145f3f10ca0e9ee499ce7ba68ca1", generation: "g1" },
  { appId: "cli_2", name: "日报*助手", status: "disabled", model: "gpt-x", cwd: "D:\\Work\\daily", generation: "g2" },
] as const;
test("P022-D1 列表：友好模型名、目录短名、彩色状态标签、小号按钮；value 保留动作与身份", () => {
  const card = mgmtCards.managementListCard(rows as any, { locale: "zh-CN", nextToken: "tok", display: snapshot } as any) as any;
  assert.deepEqual(headerOf(card), { title: "我的机器人", subtitle: undefined, template: "blue", icon: "robot_outlined" });
  const all = texts(card);
  for (const v of ["Antigravity · Gemini 4 Hydrogen", "测试bot（自动新建）", "日常助手工作区", "<text_tag color='green'>空闲</text_tag>", "<text_tag color='neutral'>已停用</text_tag>", "**日报&#42;助手**"]) assert.ok(all.includes(v), v);
  assert.equal(JSON.stringify(card).includes("3ef3145f"), false);
  assert.equal(JSON.stringify(card).includes("删除本地记录"), false);
  assert.deepEqual(callbackValues(card), [
    { action: "enable", appId: "cli_2", generation: "g2" },
    { action: "page", token: "tok" },
    { action: "refresh" }]);
  assert.deepEqual(nodes(card).filter(n => n.tag === "overflow").map(n => ({ value: n.value, options: n.options.map((o: Node) => o.value) })), [
    { value: { action: "more", appId: "cli_1", generation: "g1" }, options: ["settings", "disable", "delete"] },
    { value: { action: "more", appId: "cli_2", generation: "g2" }, options: ["delete"] }]);
  assert.ok(nodes(card).filter(n => n.tag === "button").every(n => n.size === "small"));
});

test("P022-D2 查不到模型目录或目录预设时退回：模型显示 ID，目录显示文件夹名", () => {
  const card = mgmtCards.managementListCard(rows as any, { locale: "zh-CN" }) as any;
  const all = texts(card);
  for (const v of ["gemini-4-hydrogen", "gpt-x", "测试bot（自动新建）", "daily"]) assert.ok(all.includes(v), v);
  const empty = mgmtCards.managementListCard([], { locale: "zh-CN" });
  assert.ok(texts(empty).includes(managementZhCN.empty));
});

test("P022-D3 我的机器人菜单：handler 读模型目录后给列表友好名称；读失败照常出列表", async () => {
  const cases: [() => Promise<unknown>, string][] = [[async () => snapshot, "Antigravity · Gemini 4 Hydrogen"], [async () => { throw new Error("daemon down"); }, "gemini-4-hydrogen"]];
  for (const [display, expected] of cases) {
    const updates: any[] = [];
    const handler = createManagementHandler({ appId: "manager", locale: "zh-CN", identity: () => ({ appId: "manager", openId: "owner", verifiedAt: "v1" }),
      service: { list: async () => ({ rows: [rows[0]] as any }), prepare: async () => ({ token: "t", inFlightCount: 0 }), bindConfirmation: async () => {},
        confirm: async () => {}, cancel: async () => {}, enable: async () => {} } as any,
      send: async () => ({ chatId: "chat", messageId: "list" }), update: async (_id, card) => { updates.push(card); }, display } as any);
    await handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
    assert.equal(updates.length, 1);
    assert.ok(texts(updates[0]).includes(expected), expected);
    assert.equal(updates[0].header.title.content, "我的机器人");
  }
});

// ---------- E：确认卡点完后原地变成结果 ----------
function managementFixture(opts: { confirmFails?: boolean } = {}) {
  let messages = 0;
  const service = {
    list: async () => ({ rows: [rows[0]] as any }), prepare: async () => ({ token: "tok", inFlightCount: 2 }), bindConfirmation: async () => {},
    confirm: async () => { if (opts.confirmFails) throw new Error("confirm failed"); }, cancel: async () => {}, enable: async () => {},
  };
  const sent: any[] = [];
  const handler = createManagementHandler({ appId: "manager", locale: "zh-CN", identity: () => ({ appId: "manager", openId: "owner", verifiedAt: "v1" }),
    service: service as any, send: async (_o, card) => { sent.push(card); return { chatId: "chat", messageId: ++messages === 1 ? "list" : `confirm-${messages}` }; },
    update: async () => {} });
  const click = (messageId: string, value: object) => handler.action({ operatorOpenId: "owner", chatId: "chat", messageId, value } as any);
  return { handler, sent, click };
}
for (const action of ["disable", "delete"] as const) {
  test(`P022-E1 ${action} 确认后：列表卡原地确认并原地刷新，toast 写明动作和名字`, async () => {
    const f = managementFixture();
    await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
    const entered: any = await f.click("list", { action, appId: "cli_1", generation: "g1" });
    assert.equal(f.sent.length, 1, "P026-G3: in-place confirmation sends no extra card");
    const confirmCard = entered.card.data;
    assert.ok(texts(confirmCard).includes(action === "disable" ? "确定停用 测试bot？" : "确定移除 测试bot？移除后这个机器人不再回复。"));
    if (action === "delete") assert.ok(texts(confirmCard).includes("工作目录：" + rows[0].cwd));
    const okBtn = nodes(confirmCard).find(n => n.tag === "button" && n.text?.content === "确定")!;
    const res: any = await f.click("list", okBtn.behaviors[0].value);
    const expected = action === "disable" ? "已停用「测试bot」" : "已移除「测试bot」";
    assert.equal(res.toast.content, expected);
    assert.deepEqual(headerOf(res.card.data), { title: "我的机器人", subtitle: undefined, template: "blue", icon: "robot_outlined" });
    // Legacy managementResultCard remains intact for separate confirmation cards.
    const legacyResult = mgmtCards.managementResultCard({ action, name: "测试bot", locale: "zh-CN" }) as any;
    assert.deepEqual(headerOf(legacyResult), { title: expected, subtitle: undefined, template: "green", icon: "succeed_filled" });
    assert.ok(texts(legacyResult).includes(action === "disable" ? "可以在「我的机器人」里随时启用。" : "工作目录和飞书里的应用都已保留。"));
    assert.equal(callbackValues(legacyResult).length, 0);
  });
}
test("P022-E2 点取消：确认卡照渲染稿 m05c 变成灰色「取消」卡，toast 说明没做改动；确认失败：只有 error toast，不换卡", async () => {
  const f = managementFixture();
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f.click("list", { action: "disable", appId: "cli_1", generation: "g1" });
  const res: any = await f.click("confirm-2", { action: "cancel", token: "tok" });
  assert.deepEqual(headerOf(res.card.data), { title: "取消", subtitle: undefined, template: "grey", icon: "close_outlined" });
  assert.ok(texts(res.card.data).includes("已取消，没有做任何改动"));
  assert.equal(res.toast.content, "已取消，没有做任何改动");
  const g = managementFixture({ confirmFails: true });
  await g.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await g.click("list", { action: "disable", appId: "cli_1", generation: "g1" });
  const failed: any = await g.click("confirm-2", { action: "confirm", token: "tok" });
  assert.equal(failed.card, undefined);
  assert.equal(failed.toast.type, "error");
  assert.equal(failed.toast.content, "操作没有成功，请重新打开「我的机器人」再试");
});

// ---------- F：出错类回复走提示卡 ----------
test("P022-F1 出错类回复改用带提醒图标的提示卡，正常与中断回复不变", () => {
  const error = R.replyCards("这个机器人暂时无法回复。", "error");
  assert.equal(error.length, 1);
  assert.equal(error[0].header, undefined);
  assert.deepEqual(error[0].body.elements, [{ tag: "markdown", icon: { tag: "standard_icon", token: "warning_filled", color: "orange" }, content: "这个机器人暂时无法回复。" }]);
  assert.deepEqual(R.replyCards("正常回复 **粗体**", "reply"), render.renderReply("正常回复 **粗体**"));
  assert.deepEqual(R.replyCards("被打断", "interrupted"), render.renderReply("被打断"));
  assert.deepEqual(R.noticeCard("已停止当前任务。", "ok").body.elements[0].icon, { tag: "standard_icon", token: "succeed_filled", color: "green" });
});

// ---------- G：状态卡终态用标准图标，转圈图保留 ----------
test("P022-G1 终态用 standard_icon（不再用上传图片），进行中仍用转圈图，标签直接写阶段", () => {
  const icons: Record<string, [string, string, string]> = {
    done: ["succeed_filled", "green", "已回复"], stopped: ["warning_filled", "orange", "已中断"],
    cancelled: ["pause_filled", "grey", "已停止"], failed: ["error_filled", "red", "出错了"] };
  for (const [kind, [token, color, label]] of Object.entries(icons)) {
    const card = status.renderStatusCard({ kind: kind as any, endedAt: "2026-11-28T04:34:00.000Z" }, { texts: zhCN, timeZone: "Asia/Shanghai", badgeKey: "img_b" }) as any;
    const md = nodes(card).find(n => n.tag === "markdown" && n.icon);
    assert.deepEqual(md?.icon, { tag: "standard_icon", token, color });
    assert.equal(md?.content, `**${label}**`);
    assert.equal(nodes(card).some(n => n.tag === "img"), false);
    assert.ok(texts(card).includes("12:34"));
  }
  const thinking = status.renderStatusCard({ kind: "thinking", endedAt: null }, { texts: zhCN, spinnerKey: "img_s", entity: true }) as any;
  assert.ok(nodes(thinking).some(n => n.tag === "img" && n.img_key === "img_s"));
  assert.equal(nodes(thinking).find(n => n.element_id === "st")?.content, "<text_tag color='blue'>思考中</text_tag>");
  const waiting = status.renderStatusCard({ kind: "waiting", endedAt: null }, { texts: zhCN, entity: true }) as any;
  assert.equal(nodes(waiting).find(n => n.element_id === "st")?.content, "<text_tag color='orange'>等你确认</text_tag> <font color='grey'>确认后继续</font>");
  assert.equal(status.renderStatusLine({ kind: "tool", endedAt: null }, zhCN), "<text_tag color='blue'>正在操作</text_tag>");
  assert.equal(status.renderStatusLine({ kind: "queued", endedAt: null }, en), "<text_tag color='neutral'>Queued</text_tag> <font color='grey'>Earlier messages are still being handled</font>");
});

// ---------- 审批卡：标题随状态变色 ----------
test("P022-H1 审批卡：待处理橙色标题，已允许绿、已拒绝灰；按钮 value 不变", () => {
  const base = { id: "ap_1", jobId: "j", chatId: "c", agentId: "a", requestId: "r", kind: "tool", title: "运行命令：npm test", body: "说明", nonce: "n".repeat(32),
    choices: [{ id: "allow", label: "允许", reply: { behavior: "allow" } }, { id: "deny", label: "拒绝", reply: { behavior: "deny" } }],
    state: "open", chosen: null, note: null, messageId: "om", attempts: 0, nextAt: "x", createdAt: "x" } as any;
  const open = renderApprovalCard(base, zhCN) as any;
  assert.deepEqual(headerOf(open), { title: "需要你确认", subtitle: undefined, template: "orange", icon: "approval_outlined" });
  assert.deepEqual(callbackValues(open), [{ fb: 1, a: "ap_1", n: "n".repeat(32), c: "allow" }, { fb: 1, a: "ap_1", n: "n".repeat(32), c: "deny" }]);
  assert.deepEqual(headerOf(renderApprovalCard({ ...base, state: "answered", chosen: "allow" }, zhCN)), { title: "已允许", subtitle: undefined, template: "green", icon: "succeed_filled" });
  assert.deepEqual(headerOf(renderApprovalCard({ ...base, state: "answered", chosen: "deny" }, zhCN)), { title: "已拒绝", subtitle: undefined, template: "grey", icon: "reject_filled" });
  assert.equal(callbackValues(renderApprovalCard({ ...base, state: "answered", chosen: "deny" }, zhCN)).length, 0);
});

// ---------- 旧表单失效卡、读不到配置卡 ----------
test("P022-I1 旧表单失效卡带灰色标题和「已失效」标签；读不到配置卡为红色", () => {
  const closed = S.setupClosedCard({ locale: "zh-CN", reason: "expired" });
  assert.deepEqual(headerOf(closed), { title: "新建机器人", subtitle: undefined, template: "grey", icon: "robot-add_outlined" });
  assert.equal(closed.header.text_tag_list[0].text.content, "已失效");
  assert.ok(texts(closed).includes(zhCN.m3FormExpiredRestart));
  assert.deepEqual(headerOf(S.setupUnavailableCard("zh-CN")), { title: "暂时无法新建机器人", subtitle: undefined, template: "red", icon: "error_filled" });
  assert.equal(M.managementLoadingCard("zh-CN").header.title.content, "我的机器人");
});
