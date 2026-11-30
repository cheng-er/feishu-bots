import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntime } from "../../server/runtime.ts";
import { buildNewSessionCard, createGroupSessionActions } from "../../server/commands/new-session.ts";
import { PluginStateSchema } from "../../shared/state.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { preferences } from "../../shared/settings.ts";
import { waitUntil } from "../helpers/wait.ts";

const appId = "cli_0000000000000263";
const owner = "ou_owner";
const group = "oc_group";
const clockDate = "2026-01-01T00:00:00.000Z";
const target = { chatId: group, agentId: "old-agent", ownerOpenId: owner, boundAt: clockDate };
const other = { ...target, chatId: "oc_other", agentId: "other-agent" };

function buttonValue(card: unknown, label: string): unknown {
  if (!card || typeof card !== "object") return undefined;
  if (Reflect.get(card, "tag") === "button" && Reflect.get(Reflect.get(card, "text"), "content") === label) {
    return Reflect.get(card, "behaviors")[0].value;
  }
  for (const item of Object.values(card)) {
    const value = buttonValue(item, label);
    if (value !== undefined) return value;
  }
}

async function fixture(t: TestContext, options: { fail?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p026-n-group-"));
  const storage = assembleStorage(root);
  await storage.secrets.write({ appId, appSecret: "example" });
  await storage.state.update(state => { state.bindings.push(target, other); });
  await storage.close();
  const lark = new FakeLark();
  const clock = new FakeClock(clockDate);
  const paseo = new FakePaseo(clock);
  const source = { provider: "codex", model: "model", modeId: "auto", thinkingOptionId: "high", cwd: "test-workspace", archived: false };
  const created: unknown[] = [];
  const readIds: string[] = [];
  const runtime = createRuntime({
    home: root, root, clock, preferences: new FakeSettings("zh-CN").registerSettings(preferences), statusCards: false, streaming: false,
    claimApplication: async () => async () => {},
    connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, {
      ...lark.deps,
      createClient: (...args) => {
        const client = lark.deps.createClient(...args);
        client.im.v1.message.reply = async ({ data }) => {
          lark.sent.push({ chatId: group, card: JSON.parse(data.content), uuid: data.uuid });
          return { code: 0, data: { message_id: "out-" + lark.sent.length } };
        };
        return client;
      },
    }),
    newSessionPort: {
      readConfig: async id => { readIds.push(id); return source; },
      create: async (config: unknown) => {
        created.push(config);
        if (options.fail) throw new Error("create failed");
        return "new-agent";
      },
    },
  });
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  const emit = (id: string, text = "新对话", mention = true, sender = owner) => lark.emit(wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: sender } },
    message: {
      message_id: id, message_type: "text", chat_type: "group", chat_id: group,
      create_time: String(Date.parse(clockDate)), content: JSON.stringify({ text: mention ? "@_bot " + text : text }),
      mentions: mention ? [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }] : [],
    },
  }));
  const saved = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  const originalBindings = (await saved()).bindings;
  const click = async (label: string, openId = owner) => {
    const value = buttonValue(lark.sent[0]?.card, label);
    assert.ok(value, "missing button " + label);
    return lark.invoke(wireCardAction(value, { chatId: group, messageId: "out-1", openId, eventId: "click-" + label + openId }));
  };
  return { saved, emit, click, lark, paseo, source, created, originalBindings, runtime, clock, readIds };
}

test("P026-N-07 管家群只有主人 @ 才能确认新对话，只更新原群的绑定", async t => {
  const f = await fixture(t);
  await f.emit("no-mention", "新对话", false);
  await f.emit("non-owner", "新对话", true, "ou_other");
  assert.deepEqual(await f.saved().then(state => state.jobs), []);
  assert.equal(f.lark.sent.length, 0);
  await f.emit("open");
  assert.deepEqual(await f.saved().then(state => state.bindings), f.originalBindings);
  const denied = await f.click("开新对话", "ou_other");
  assert.match(JSON.stringify(denied), /只有主人能操作/);
  assert.deepEqual(f.created, []);
  const result = await f.click("开新对话");
  assert.match(JSON.stringify(result), /已开新对话/);
  assert.equal(f.created.length, 1);
  assert.deepEqual(f.created[0], f.source);
  const [changed, unchanged] = (await f.saved()).bindings;
  assert.equal(changed.agentId, "new-agent");
  assert.equal(changed.chatId, target.chatId);
  assert.equal(changed.ownerOpenId, target.ownerOpenId);
  assert.deepEqual(unchanged, f.originalBindings[1]);
});

test("P026-N-03 取消新对话没有建会话或换绑", async t => {
  const f = await fixture(t);
  await f.emit("open");
  assert.match(JSON.stringify(await f.click("取消")), /已取消/);
  assert.deepEqual(f.created, []);
  assert.deepEqual((await f.saved()).bindings, f.originalBindings);
});

test("P026-N-08 建会话失败时显示失败，原群绑定保持不变", async t => {
  const f = await fixture(t, { fail: true });
  await f.emit("open");
  assert.match(JSON.stringify(await f.click("开新对话")), /没开成：.+。原来的对话不受影响。/);
  assert.equal(f.created.length, 1);
  assert.deepEqual((await f.saved()).bindings, f.originalBindings);
});

test("P026-N-04 有工作在跑时回忙碌提示且没有确认按钮", async t => {
  const f = await fixture(t);
  f.paseo.finish = "timeout";
  await f.emit("task", "继续工作");
  await f.emit("open");
  assert.equal(f.lark.sent.length, 1);
  assert.match(JSON.stringify(f.lark.sent[0].card), /还有任务在跑，先发『停止』再开新对话/);
  assert.equal(buttonValue(f.lark.sent[0].card, "开新对话"), undefined);
  assert.deepEqual(f.created, []);
  assert.deepEqual((await f.saved()).bindings, f.originalBindings);
});

test("P026-N-05 确认卡之后来了任务，确认时不建会话也不换绑", async t => {
  const f = await fixture(t);
  await f.emit("open");
  f.paseo.finish = "timeout";
  await f.emit("task", "继续工作");
  assert.match(JSON.stringify(await f.click("开新对话")), /还有任务在跑，先发『停止』再开新对话/);
  assert.deepEqual(f.readIds, []);
  assert.deepEqual(f.created, []);
  assert.deepEqual((await f.saved()).bindings, f.originalBindings);
});

test("P026-N-09 管家群收到会话归档卡，主人能用旧配置重开", async t => {
  const f = await fixture(t);
  f.paseo.archived = true;
  f.source.archived = true;
  await f.emit("task", "继续工作");
  await waitUntil(() => { f.clock.advance(100); return f.lark.sent.length === 1; }, "closed session card", { timeoutMs: 2000 });
  assert.match(JSON.stringify(f.lark.sent[0].card), /这个机器人在电脑上的会话已被删除或归档/);
  await waitUntil(() => { f.clock.advance(100); return f.runtime.status().pendingJobs === 0; }, "closed job settled", { timeoutMs: 2000 });
  assert.match(JSON.stringify(await f.click("用原设置重开", "ou_other")), /只有主人能操作/);
  assert.deepEqual(f.created, []);
  assert.match(JSON.stringify(await f.click("用原设置重开")), /已开新对话/);
  assert.deepEqual(f.created, [f.source]);
  assert.equal((await f.saved()).bindings[0].agentId, "new-agent");
});
test("P026-N-07 建会话等待期间解绑，旧回调不能重写新绑定", async () => {
  const entered = Promise.withResolvers<void>();
  const created = Promise.withResolvers<string>();
  const state = PluginStateSchema.parse({ version: 1, bindings: [target], seen: [], jobs: [] });
  const action = createGroupSessionActions();
  const value = buttonValue(buildNewSessionCard("zh-CN", { ...target, appId }), "开新对话");
  const rebinds: string[] = [];
  const pending = action({ value, operatorOpenId: owner, chatId: group, messageId: "card" }, {
    appId, locale: "zh-CN", active: () => true, state: () => state,
    daemon: {
      readConfig: async () => ({ provider: "codex", model: "model", modeId: "auto", thinkingOptionId: null, cwd: "dir", archived: false }),
      create: () => { entered.resolve(); return created.promise; },
    },
    rebind: async (_scope, id) => { rebinds.push(id); },
    patch: async () => {},
  });
  await entered.promise;
  state.bindings[0] = { ...target, agentId: "external-agent" };
  created.resolve("new-agent");
  assert.match(JSON.stringify(await pending), /这个对话已换过/);
  assert.deepEqual(rebinds, []);
  assert.equal(state.bindings[0].agentId, "external-agent");
});
