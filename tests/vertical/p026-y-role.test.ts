import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRoleRuntime, createRuntime, type RoleRuntimeDependencies } from "../../server/runtime.ts";
import * as core from "../../server/core/index.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { waitUntil } from "../helpers/wait.ts";

const appId = "cli_0000000000000261";
const owner = "ou_owner";
const group = "oc_group";
const dm = "oc_private";
const agentId = "agent-y";
const boundAt = "2026-01-01T00:00:00.000Z";
const config = { provider: "codex", model: "model", thinkingOptionId: null, modeId: null, archived: false };
const mention = { key: "@_user_1", name: "Bot", id: { open_id: "bot" }, mentioned_type: "bot" };

function message(id: string, text: string, options: { group?: boolean; sender?: string; mention?: boolean; thread?: boolean } = {}) {
  const event = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: options.sender ?? owner } },
    message: {
      message_type: "text", message_id: id, chat_id: options.group ? group : dm,
      chat_type: options.group ? "group" : "p2p", create_time: String(Date.parse(boundAt)),
      content: JSON.stringify({ text: options.mention ? "@_user_1 " + text : text }),
      mentions: options.mention ? [mention] : [],
      ...(options.thread ? { thread_id: "thread", root_id: "om_root" } : {}),
    },
  });
  return { ...event, header: { ...event.header, app_id: appId, event_id: "event-" + id } };
}

async function roleFixture(t: TestContext, input: {
  readConfig?: NonNullable<RoleRuntimeDependencies["botSettings"]>["port"]["readConfig"];
  validateTarget?: () => boolean;
  roleGeneration?: () => string;
  connected?: () => boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "p026-y-role-"));
  const clock = new FakeClock(boundAt);
  const storage = assembleStorage(root, appId);
  await storage.secrets.write({ appId, appSecret: "example" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: boundAt };
    draft.bindings.push({ chatId: group, ownerOpenId: owner, agentId, boundAt });
  });
  const lark = new FakeLark();
  const host = new FakePaseo(clock);
  host.receipts = true;
  const replies: { messageId: string; replyInThread: boolean | undefined; card: unknown }[] = [];
  const runtime = createRoleRuntime({
    appId, enabled: true, name: "Test", description: "", origin: "import",
    managedBy: { appId: "cli_0000000000000260", openId: owner },
    target: { cwd: root, agentId, ownerOpenId: owner, boundAt },
  }, storage, {
    home: root, clock, mediaLocale: () => "zh-CN", statusCards: false,
    claimApplication: async () => async () => {},
    feishuForApp: async () => ({
      ...lark.deps,
      createClient: (...args) => {
        const client = lark.deps.createClient(...args);
        client.im.v1.message.reply = async ({ path, data }) => {
          replies.push({ messageId: path.message_id, replyInThread: data.reply_in_thread, card: JSON.parse(data.content) });
          return { code: 0, data: { message_id: "reply-" + replies.length } };
        };
        return client;
      },
    }),
    connectRole: async () => ({ connected: input.connected ?? (() => true), close: async () => {}, agent: host }),
    botSettings: {
      validateTarget: input.validateTarget ?? (() => true),
      roleGeneration: input.roleGeneration ?? (() => "generation"),
      roleName: () => "Test",
      port: {
        readConfig: input.readConfig ?? (async () => config),
        readCatalog: async () => [],
        supportsAgentConfigApply: () => false,
        setAgentModel: async () => {},
        setAgentThinkingOption: async () => null,
        setAgentMode: async () => null,
      },
    },
  });
  t.after(async () => {
    await runtime.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  return { storage, runtime, lark, host, clock, replies };
}

for (const [id, label, readConfig, text] of [
  ["01", "归档", async () => ({ ...config, archived: true }), "这个机器人在电脑上的会话已关闭，暂时打不开设置。"],
  ["02", "模型列表为空", async () => config, "暂时读不到可选的模型，请确认电脑上的 Paseo 正在运行，再发一次「设置」。"],
  ["03", "配置读取出错", async () => { throw new Error("fixture"); }, "暂时打不开设置，请确认电脑上的 Paseo 正在运行，再发一次「设置」。"],
] as const) {
  test("P026-Y-" + id + " 私聊设置提示 " + label, async t => {
    const diagnostics = t.mock.method(console, "warn", () => {});
    const f = await roleFixture(t, { readConfig });
    await f.lark.emit(message("om_settings", "设置"));
    await f.lark.emit(message("om_settings", "设置"));
    assert.equal(f.lark.sent.length, 1);
    assert.equal(f.lark.sent[0].chatId, dm);
    assert.match(JSON.stringify(f.lark.sent[0].card), new RegExp(text));
    assert.equal(f.storage.state.get().jobs.length, 0);
    assert.equal(diagnostics.mock.calls.filter(c => Reflect.get(c.arguments[2] ?? {}, "operation") === "bot.dmSettings").length, id === "03" ? 1 : 0);
  });
}

test("P026-Y-04 设置读取中换绑后没有出站", async t => {
  const entered = Promise.withResolvers<void>();
  const read = Promise.withResolvers<typeof config>();
  let generation = "old";
  const f = await roleFixture(t, {
    readConfig: () => { entered.resolve(); return read.promise; },
    roleGeneration: () => generation,
  });
  const pending = f.lark.emit(message("om_changed", "设置"));
  await entered.promise;
  generation = "new";
  read.resolve(config);
  await pending;
  assert.equal(f.lark.sent.length, 0);
  assert.equal(f.storage.state.get().jobs.length, 0);
});

test("P026-Y-05 主人请求状态时回复原消息所在话题", async t => {
  const f = await roleFixture(t);
  await f.lark.emit(message("om_status", "状态", { group: true, mention: true, thread: true }));
  await waitUntil(() => f.replies.length === 1, "status in message thread", { timeoutMs: 2000 });
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].messageId, "om_status");
  assert.equal(f.replies[0].replyInThread, true);
  assert.match(JSON.stringify(f.replies[0].card), /最近一次回复/);
  assert.equal(f.lark.sent.length, 0);
  assert.equal(f.storage.state.get().jobs.length, 0);
  await f.lark.emit(message("om_status", "状态", { group: true, mention: true, thread: true }));
  assert.equal(f.replies.length, 1);
  f.clock.advance(10_000);
  await f.lark.emit(message("om_new_root", "状态", { group: true, mention: true }));
  await waitUntil(() => f.replies.length === 2, "new status thread", { timeoutMs: 2000 });
  assert.equal(f.replies[1].messageId, "om_new_root");
  assert.equal(f.replies[1].replyInThread, true);
});

test("P026-Y-05 群状态显示宿主实时断连", async t => {
  let connected = true;
  const f = await roleFixture(t, { connected: () => connected });
  connected = false;
  await f.lark.emit(message("om_disconnected", "状态", { group: true, mention: true }));
  await waitUntil(() => f.replies.length === 1, "disconnected status", { timeoutMs: 2000 });
  assert.match(JSON.stringify(f.replies[0].card), /连接：已断开/);
});

test("P026-Y-06 非主人请求状态时没有出站", async t => {
  const f = await roleFixture(t);
  await f.lark.emit(message("om_status", "状态", { group: true, mention: true, sender: "ou_other" }));
  assert.deepEqual([f.replies.length, f.lark.sent.length, f.storage.state.get().jobs.length], [0, 0, 0]);
});

test("P026-Y-17 管家私聊和群聊使用各自的未接入文案", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026-y-manager-"));
  const storage = assembleStorage(root);
  await storage.secrets.write({ appId, appSecret: "example" });
  await storage.close();
  const lark = new FakeLark();
  const clock = new FakeClock(boundAt);
  const runtime = createRuntime({
    root, home: root, preferences: new FakeSettings("zh-CN").registerSettings(preferences),
    clock, feishu: lark.deps, statusCards: false, claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(clock),
  });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  await runtime.start();
  await lark.emit(message("om_private", "你好"));
  await lark.emit(message("om_group", "你好", { group: true, mention: true }));
  await waitUntil(() => lark.sent.length === 2, "both unbound notices");
  assert.match(JSON.stringify(lark.sent.find(row => row.chatId === dm)?.card), /这个私聊还没接到电脑上的会话。要新建一个机器人，点下方菜单「新建机器人」；要接电脑上已有的会话，在 Paseo 里生成配对码发到这里。/);
  assert.match(JSON.stringify(lark.sent.find(row => row.chatId === group)?.card), /这个群还没接入机器人。/);
});

test("P026-Y-19 群里纯致谢不建任务、不出站", async t => {
  const f = await roleFixture(t);
  await f.lark.emit(message("om_thanks", "「谢谢！」", { group: true, mention: true }));
  assert.deepEqual([f.storage.state.get().jobs.length, f.host.received.size, f.lark.sent.length, f.replies.length], [0, 0, 0, 0]);
});

test("P026-Y-20 群里致谢带提问照常建任务", async t => {
  const f = await roleFixture(t);
  await f.lark.emit(message("om_thanks", "谢谢，再查一下日志", { group: true, mention: true }));
  assert.equal(f.storage.state.get().jobs[0]?.text, "谢谢，再查一下日志");
});

test("P026-Y-21 有未答提问卡时群里「好的」照常处理，答完后忽略", async t => {
  const f = await roleFixture(t);
  const job = {
    ...core.createJob({ messageId: "om_original", chatId: group, chatType: "group", senderOpenId: owner,
      senderType: "user", text: "run", mentions: [], createdAt: String(Date.parse(boundAt)) }, agentId, boundAt),
    appId, ownerOpenId: owner, boundAt, dispatch: "sent" as const,
  };
  const approval = core.newApproval(job, {
    requestId: "question", kind: "question", name: "question", title: null, description: null, detail: null,
    planText: null, actions: [],
    questions: [{ question: "Proceed?", header: null, options: ["好的"], multiSelect: false }],
  }, zhCN, boundAt, () => randomBytes(16).toString("hex"));
  await f.storage.state.update(draft => {
    draft.jobs.push(job);
    draft.approvals.push({ ...approval, appId, ownerOpenId: owner, boundAt, state: "open", messageId: "om_question" });
  });
  await f.lark.emit(message("om_answer", "好的", { group: true, mention: true }));
  assert.equal(f.storage.state.get().jobs.find(row => row.id === "om_answer")?.text, "好的");
  await f.storage.state.update(draft => { draft.approvals[0].state = "answered"; });
  await f.lark.emit(message("om_after_answer", "好的", { group: true, mention: true }));
  assert.equal(f.storage.state.get().jobs.some(row => row.id === "om_after_answer"), false);
});

test("P026-Y-22 私聊纯致谢照常建任务", async t => {
  const f = await roleFixture(t);
  await f.lark.emit(message("om_thanks", "谢谢"));
  assert.equal(f.storage.state.get().jobs[0]?.text, "谢谢");
});
