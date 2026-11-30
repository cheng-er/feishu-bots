import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createRuntime } from "../../server/runtime.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import type { SessionConfig } from "../../server/paseo/new-session.ts";
import { preferences } from "../../shared/settings.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { waitUntil } from "../helpers/wait.ts";

const appId = "cli_0000000000000264";
const managerId = "cli_0000000000000265";
const owner = "ou_owner";
const dm = "oc_private";
const group = "oc_group";
const now = "2026-01-01T00:00:00.000Z";
const old = "old-agent";
const next = "next-agent";
const summaryPrompt = "请用不超过 300 字总结我们到目前为止的对话：目标、已经做完的、还没做完的、涉及的关键文件。只输出摘要。";
const catalog = [
  ["codex", "Other GPT name", "gpt-model", ["auto", "full-access"]],
  ["antigravity", "Other Gemini name", "gemini-model", ["default", "plan", "full-access"]],
  ["terminal-claude", "Other Claude name", "claude-model", ["default", "plan", "bypassPermissions"]],
].map(([provider, label, id, modes]) => ({
  provider, label, enabled: true, status: "ready",
  modes: (modes as string[]).map(id => ({ id, label: id })),
  models: [{ id, label: id, isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }],
}));

function element(value: unknown, predicate: (node: Record<string, unknown>) => boolean): Record<string, any> | undefined {
  if (!value || typeof value !== "object") return;
  const node = value as Record<string, unknown>;
  if (predicate(node)) return node;
  for (const child of Object.values(node)) {
    const found = element(child, predicate);
    if (found) return found;
  }
}

async function fixture(t: TestContext, opts: {
  origin?: "import" | "register";
  provider?: string; modeId?: string;
  archived?: boolean; missing?: boolean; saved?: boolean; timeout?: boolean; stoppable?: boolean;
  createGate?: Promise<void>; replacementConnectFails?: boolean; applyDelay?: () => Promise<void>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "p026-n-role-"));
  const clock = new FakeClock(now);
  const lark = new FakeLark();
  const manager = new FakeLark();
  const agent = new FakePaseo(clock);
  const config: SessionConfig = {
    provider: opts.provider ?? "codex", model: opts.provider === "antigravity" ? "gemini-model" : "gpt-model",
    modeId: opts.modeId ?? "auto", thinkingOptionId: null, cwd: root, archived: !!opts.archived,
  };
  const configs = new Map([[old, config]]);
  if (opts.archived) agent.archivedAgents.add(old);
  if (opts.missing) agent.missingAgents.add(old);
  const created: { config: SessionConfig; initial?: string }[] = [];
  const cancelled: string[] = [];
  const timeline: string[] = [];
  const summaryWaits: number[] = [];
  let connections = 0;
  let activeTurn: string | null = null;
  const send = agent.send, finalReply = agent.finalReply;
  const runtimeAgent = Object.assign(agent, {
    send: async (...args: Parameters<typeof agent.send>) => {
      timeline.push("send:" + args[0] + ":" + args[1]);
      const outcome = await send(...args);
      if (opts.stoppable) activeTurn = args[2];
      return outcome;
    },
    finalReply: async (...args: Parameters<typeof agent.finalReply>) => {
      if (args[0] === old && args[3] === 180_000) summaryWaits.push(args[3]);
      return (opts.timeout && args[0] === old) || activeTurn !== null ? { kind: "pending" as const } : finalReply(...args);
    },
    stopSnapshot: async () => ({ archived: false, busy: activeTurn !== null, activeTurnId: activeTurn }),
    turnOf: async (_id: string, _cursor: unknown, key: string) => key === activeTurn ? key : null,
    cancelAgent: async (id: string) => { cancelled.push(id); activeTurn = null; },
  });
  for (const id of [managerId, appId]) {
    const storage = assembleStorage(root, id === managerId ? undefined : id);
    await storage.secrets.write({ appId: id, appSecret: "example" });
    await storage.state.update(state => {
      state.f6AppId = id;
      state.verifiedFeishuIdentity = { appId: id, openId: owner, verifiedAt: now };
      if (id === appId) state.bindings.push({ agentId: old, chatId: group, ownerOpenId: owner, boundAt: now });
    });
    await storage.close();
  }
  if (opts.saved) {
    const operations = new BotOperationsStore({ root });
    await operations.load();
    await operations.update(draft => { draft.operations.setup = {
      id: "setup", managerAppId: managerId, managerOwnerOpenId: owner, managerVerifiedAt: now,
      formMessageId: "setup-form", phase: "complete", name: "Test Bot", description: "",
      provider: config.provider, model: config.model!, cwd: root, modeId: config.modeId ?? undefined,
      appId, creatorOpenId: owner, agentOwnerOpenId: owner, plannedAgentId: old,
    }; });
    await operations.close();
  }
  const catalogPath = join(root, "bots.v2.json");
  await writeFile(catalogPath, JSON.stringify({
    version: 2, legacy: { layout: "root" },
    apps: { [appId]: {
      appId, enabled: true, origin: opts.origin ?? "register", name: "Test Bot", description: "",
      managedBy: { appId: managerId, openId: owner },
      target: { agentId: old, ownerOpenId: owner, boundAt: now, cwd: root },
    } },
  }));
  const coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false, streaming: false,
    preferences: new FakeSettings("zh-CN").registerSettings(preferences),
    claimApplication: async () => async () => {},
    feishu: manager.deps,
    feishuForApp: async () => ({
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
    connect: async () => new FakePaseo(clock),
    connectRole: async () => {
      if (++connections === 2 && opts.replacementConnectFails) throw Error("replacement connection failed");
      return { connected: () => true, close: async () => {}, agent: runtimeAgent };
    },
    botSettingsPort: {
      readCatalog: async () => catalog,
      readConfig: async id => configs.get(id) ?? null,
      supportsAgentConfigApply: () => true,
      applyAgentConfig: async () => {
        if (!opts.applyDelay) assert.fail("cross-provider settings must create a session");
        await opts.applyDelay();
      },
      setAgentModel: async () => { assert.fail("unexpected setter"); },
      setAgentThinkingOption: async () => { assert.fail("unexpected setter"); },
      setAgentMode: async () => { assert.fail("unexpected setter"); },
    },
    newSessionPort: {
      readConfig: async id => opts.missing ? null : configs.get(id) ?? null,
      create: async (config, initial) => {
        created.push({ config, initial });
        await opts.createGate;
        timeline.push("create:" + next + ":" + (initial ?? ""));
        configs.set(next, config);
        return next;
      },
    },
  }, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();
  let serial = 0;
  const emit = (text: string, chatId = dm, sender = owner, mention = false) => {
    const event = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: sender } },
      message: {
        message_id: "msg-" + ++serial, chat_id: chatId, chat_type: chatId === group ? "group" : "p2p",
        message_type: "text", create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text: mention ? "@_bot " + text : text }),
        mentions: mention ? [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }] : [],
      },
    });
    return lark.emit({ ...event, header: { ...event.header, app_id: appId, event_id: "event-" + serial } });
  };
  const invoke = async (card: object, label: string, extra: { option?: string; form_value?: object; chatId?: string; openId?: string; messageId?: string } = {}) => {
    const node = element(card, n => (n.text as { content?: string } | undefined)?.content === label && n.tag === "button" || n.name === label);
    assert.ok(node?.behaviors?.[0]?.value, "missing action " + label);
    const { chatId = dm, openId = owner, messageId = "out-1", ...form } = extra;
    const ev = wireCardAction(node.behaviors[0].value, { chatId, openId, messageId, eventId: "card-" + ++serial });
    return await lark.invoke({ ...ev, header: { ...ev.header, app_id: appId }, event: { ...ev.event, action: { ...ev.event.action, ...form } } }) as { card?: { data: object }; toast?: { content: string } };
  };
  const target = async () => JSON.parse(await readFile(catalogPath, "utf8")).apps[appId].target;
  const first = () => { assert.ok(lark.sent[0]); return lark.sent[0].card; };
  const until = (check: () => boolean) => waitUntil(() => { clock.advance(100); return check(); }, "role effect", { timeoutMs: 2500 });
  const switchCard = async (provider: string, model: string) => {
    await emit("设置");
    const selected = await invoke(first(), "provider", { option: provider });
    assert.ok(selected.card);
    const saved = await invoke(selected.card.data, "save", { form_value: { model } });
    assert.ok(saved.card);
    return saved.card.data;
  };
  return { root, agent, lark, coordinator, config, configs, cancelled, created, timeline, summaryWaits, emit, invoke, target, first, until, switchCard };
}

test("P026-N-01 私聊主人收到确认卡，确认前保持原绑定", async t => {
  const f = await fixture(t);
  await f.emit("  新对话  ");
  assert.match(JSON.stringify(f.first()), /开一个新对话？/);
  assert.match(JSON.stringify(f.first()), /开新对话后，它不再记得之前聊过的内容。目录、模型和权限都不变。/);
  assert.equal((await f.target()).agentId, old);
  assert.deepEqual(f.created, []);
});

test("P026-N-02 主人确认后，新消息走同配置的新会话，旧会话不接收新消息", async t => {
  const f = await fixture(t);
  await f.emit("新对话");
  const denied = await f.invoke(f.first(), "开新对话", { openId: "ou_other" });
  assert.match(denied.toast?.content ?? "", /只有主人能操作/);
  assert.deepEqual(f.created, []);
  await f.invoke(f.first(), "开新对话");
  await f.until(() => f.lark.patched.length === 1);
  assert.match(JSON.stringify(f.lark.patched[0].card), /已开新对话/);
  assert.deepEqual(f.created, [{ config: f.config, initial: undefined }]);
  assert.equal((await f.target()).agentId, next);
  assert.equal(f.agent.archivedAgents.has(old), false);
  await f.emit("换绑后的第一条消息");
  await f.until(() => f.agent.calls.length === 1);
  assert.deepEqual(f.agent.calls.map(c => c.id), [next]);
});

test("P026-N-06 角色群只有主人 @ 本机器人才能开新对话", async t => {
  const f = await fixture(t);
  await f.emit("新对话", group, "ou_other", true);
  await f.emit("新对话", group);
  assert.equal(f.lark.sent.length, 0);
  await f.emit("新对话", group, owner, true);
  assert.match(JSON.stringify(f.first()), /开一个新对话？/);
  assert.equal(f.lark.sent[0].chatId, group);
  assert.deepEqual(f.agent.calls, []);
  await f.invoke(f.first(), "开新对话", { chatId: group });
  await f.until(() => f.lark.patched.length === 1);
  await f.emit("继续群聊", group, owner, true);
  await f.until(() => f.agent.calls.length === 1);
  assert.deepEqual(f.agent.calls.map(call => call.id), [next]);
});

test("P026-N-09 归档后角色仍能收消息并用原设置重开", async t => {
  const f = await fixture(t, { archived: true });
  await f.emit("会话还在吗");
  await f.until(() => f.lark.sent.length > 0);
  assert.match(JSON.stringify(f.first()), /会话已被删除或归档/);
  await f.invoke(f.first(), "用原设置重开");
  await f.until(() => f.lark.patched.length === 1);
  assert.equal((await f.target()).agentId, next);
  assert.deepEqual(f.created, [{ config: { ...f.config, archived: false }, initial: undefined }]);
});

test("P026-N-10 在角色私聊设置切换到 Gemini，沿用目录，正确换算权限", async t => {
  const f = await fixture(t);
  const confirm = await f.switchCard("antigravity", "gemini-model");
  await f.invoke(confirm, "直接换（不带之前的聊天）");
  await f.until(() => f.lark.patched.length === 1);
  assert.equal((await f.target()).agentId, next);
  assert.equal(f.created[0].config.provider, "antigravity");
  assert.equal(f.created[0].config.model, "gemini-model");
  assert.equal(f.created[0].config.modeId, "default");
  assert.equal(f.created[0].config.cwd, f.config.cwd);
});

test("P026-N-11 带摘要换先提交摘要，再让下一条用户消息进入新会话", async t => {
  const f = await fixture(t);
  f.agent.response = "已完成测试方案";
  const confirm = await f.switchCard("antigravity", "gemini-model");
  await f.invoke(confirm, "带上摘要换");
  await f.until(() => f.lark.patched.length === 1);
  assert.equal(f.agent.calls[0].id, old);
  assert.equal(f.agent.calls[0].text, summaryPrompt);
  assert.equal(f.created[0].initial, "已完成测试方案");
  assert.match(JSON.stringify(f.lark.patched[0].card), /已换到 Gemini · gemini-model，并把摘要交给了它/);
  await f.emit("继续");
  await f.until(() => f.agent.calls.length === 2);
  assert.equal(f.agent.calls[1].id, next);
  assert.match(f.timeline[1], /^create:next-agent:已完成测试方案$/);
  assert.match(f.timeline[2], /^send:next-agent:/);
});

test("P026-N-12 摘要超时后不建会话，主人可取消或不带摘要直接换", async t => {
  const f = await fixture(t, { timeout: true });
  const confirm = await f.switchCard("antigravity", "gemini-model");
  const fallback = await f.invoke(confirm, "带上摘要换");
  assert.ok(fallback.card);
  assert.match(JSON.stringify(fallback.card), /不带摘要直接换/);
  assert.match(JSON.stringify(fallback.card), /取消/);
  assert.deepEqual(f.summaryWaits, [180_000]);
  assert.deepEqual(f.created, []);
  assert.equal((await f.target()).agentId, old);
  await f.invoke(fallback.card.data, "不带摘要直接换");
  await f.until(() => f.lark.patched.length === 1);
  assert.equal(f.created[0].initial, undefined);
  assert.equal((await f.target()).agentId, next);
});

test("P026-N-13 切到终端 Claude 后，消息与停止都走新会话", async t => {
  const f = await fixture(t, { stoppable: true });
  const confirm = await f.switchCard("terminal-claude", "claude-model");
  await f.invoke(confirm, "直接换（不带之前的聊天）");
  await f.until(() => f.lark.patched.length === 1);
  assert.equal(f.created[0].config.provider, "terminal-claude");
  await f.emit("继续任务");
  await f.until(() => f.agent.calls.length === 1);
  assert.equal(f.agent.calls[0].id, next);
  await f.emit("停止");
  await f.until(() => f.cancelled.length === 1);
  assert.deepEqual(f.cancelled, [next]);
});

test("P026-N-17 角色设置厂商下拉按目录显示三家标准名称", async t => {
  const f = await fixture(t);
  await f.emit("设置");
  const select = element(f.first(), n => n.name === "provider");
  assert.deepEqual(select?.options.map((o: any) => [o.value, o.text.content]), [
    ["codex", "GPT"], ["antigravity", "Gemini"], ["terminal-claude", "终端 Claude"],
  ]);
});

for (const [id, oldProvider, oldMode, newProvider, model, mode, notice] of [
  ["18", "antigravity", "plan", "codex", "gpt-model", "auto", "GPT 没有『只出方案』这一档，改成了『每步先问』"],
  ["19", "codex", "odd-mode", "antigravity", "gemini-model", "default", "读不懂原来的权限档，按『每步先问』处理"],
]) {
  test("P026-N-" + id + " 完成实际换绑并在结果卡解释权限变更", async t => {
    const f = await fixture(t, { provider: oldProvider, modeId: oldMode });
    const confirm = await f.switchCard(newProvider, model);
    await f.invoke(confirm, "直接换（不带之前的聊天）");
    await f.until(() => f.lark.patched.length === 1);
    assert.equal(f.created[0].config.modeId, mode);
    assert.equal((await f.target()).agentId, next);
    assert.ok(JSON.stringify(f.lark.patched[0].card).includes(notice));
  });
}

test("P026-N-02 换绑前迟到的新会话结果无法撤销已经停用的绑定", async t => {
  const gate = Promise.withResolvers<void>();
  const f = await fixture(t, { createGate: gate.promise });
  await f.emit("新对话");
  const pending = f.invoke(f.first(), "开新对话");
  await f.until(() => f.created.length === 1);
  await f.coordinator.setEnabled(appId, false);
  gate.resolve();
  await pending;
  assert.equal((await f.target()).agentId, old);
  assert.deepEqual(f.lark.patched, []);
});

test("P026-N-20 导入机器人拒绝在飞书开新对话或跨厂商，零创建和换绑", async t => {
  const f = await fixture(t, { origin: "import" });
  await f.emit("新对话");
  assert.match(JSON.stringify(f.first()), /这个机器人是导入的，暂时不支持在飞书里开新对话，请到电脑上的 Paseo 里处理/);
  assert.ok(!JSON.stringify(f.first()).includes("开一个新对话"));
  await f.emit("设置");
  const denied = await f.invoke(f.lark.sent.at(-1)!.card, "provider", { option: "antigravity" });
  assert.match(denied.toast?.content ?? "", /这个机器人是导入的/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.agent.calls, []);
  assert.equal((await f.target()).agentId, old);
});

test("P026-N-09 已删除会话从已完成的创建记录读取原配置", async t => {
  const f = await fixture(t, { missing: true, saved: true });
  await f.emit("会话还在吗");
  await f.until(() => f.lark.sent.length === 1);
  await f.invoke(f.first(), "用原设置重开");
  await f.until(() => f.lark.patched.length === 1);
  assert.deepEqual(f.created, [{ config: { ...f.config, archived: false }, initial: undefined }]);
  assert.equal((await f.target()).agentId, next);
});

test("P026-N-09 已删除且没有创建记录时，结果卡说明原因并保留绑定", async t => {
  const f = await fixture(t, { missing: true });
  await f.emit("会话还在吗");
  await f.until(() => f.lark.sent.length === 1);
  const result = await f.invoke(f.first(), "用原设置重开");
  assert.match(JSON.stringify(result.card), /没开成：读不到原来的设置。原来的对话不受影响。/);
  assert.deepEqual(f.created, []);
  assert.equal((await f.target()).agentId, old);
});

test("P026-N-02 角色换绑后，旧设置的迟到结果不更新新绑定或卡片", async t => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await fixture(t, { applyDelay: async () => { entered.resolve(); await gate.promise; } });
  await f.emit("设置");
  const pending = f.invoke(f.first(), "save", { form_value: { model: "gpt-model", modeId: "auto" } });
  await entered.promise;
  await f.emit("新对话");
  await f.invoke(f.lark.sent[1].card, "开新对话", { messageId: "out-2" });
  await f.until(() => f.lark.patched.length === 1);
  gate.resolve();
  assert.equal((await pending).card, undefined);
  assert.equal((await f.target()).agentId, next);
  assert.deepEqual(f.lark.patched.map(item => item.messageId), ["out-2"]);
});

test("P026-N-20 导入且归档的机器人点重开只解释限制", async t => {
  const f = await fixture(t, { origin: "import", archived: true });
  await f.emit("会话还在吗");
  await f.until(() => f.lark.sent.length === 1);
  const denied = await f.invoke(f.first(), "用原设置重开");
  assert.match(denied.toast?.content ?? "", /这个机器人是导入的/);
  assert.equal((await f.target()).agentId, old);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.lark.patched, []);
});

test("P026-N-08 新会话启动失败时回滚目录和群绑定，原角色能继续收消息", async t => {
  const f = await fixture(t, { replacementConnectFails: true });
  await f.emit("新对话");
  await f.invoke(f.first(), "开新对话");
  await f.until(() => f.lark.patched.length === 1);
  assert.match(JSON.stringify(f.lark.patched[0].card), /没开成：.+。原来的对话不受影响。/);
  assert.equal((await f.target()).agentId, old);
  const saved = JSON.parse(await readFile(join(f.root, "apps", appId, "state.json"), "utf8"));
  assert.equal(saved.bindings[0].agentId, old);
  await f.emit("继续原会话");
  await f.until(() => f.agent.calls.length === 1);
  assert.equal(f.agent.calls[0].id, old);
});

test("P026-N-12 设置打开后原会话归档，摘要选项降级但直接换可用", async t => {
  const f = await fixture(t);
  const confirm = await f.switchCard("antigravity", "gemini-model");
  f.config.archived = true;
  f.agent.archivedAgents.add(old);
  const fallback = await f.invoke(confirm, "带上摘要换");
  assert.ok(fallback.card);
  assert.match(JSON.stringify(fallback.card), /不带摘要直接换/);
  assert.deepEqual(f.agent.calls, []);
  assert.deepEqual(f.created, []);
  await f.invoke(fallback.card.data, "不带摘要直接换");
  await f.until(() => f.lark.patched.length === 1);
  assert.equal((await f.target()).agentId, next);
});

test("P026-N-05 角色确认卡发出后有任务在跑，点确认不建会话", async t => {
  const f = await fixture(t, { stoppable: true });
  await f.emit("新对话");
  await f.emit("执行当前任务");
  await f.until(() => f.agent.calls.length === 1);
  const result = await f.invoke(f.first(), "开新对话");
  assert.match(result.toast?.content ?? "", /还有任务在跑，先发『停止』再开新对话/);
  await f.emit("新对话");
  const busy = JSON.stringify(f.lark.sent.at(-1)!.card);
  assert.match(busy, /还有任务在跑，先发『停止』再开新对话/);
  assert.doesNotMatch(busy, /开一个新对话/);
  assert.equal((await f.target()).agentId, old);
  assert.deepEqual(f.created, []);
});
