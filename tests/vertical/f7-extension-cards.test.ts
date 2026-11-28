import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type PluginServerContext } from "@getpaseo/plugin/server";
import type { PluginHookPayload } from "@getpaseo/plugin/server";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { CardTemplateRegistryV1, F7FailureCode } from "../../shared/f7-cards.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const otherApp = "cli_00000000000000b2";
const ownerOpenId = "ou_example_owner";
const registry: CardTemplateRegistryV1 = {
  version: 1,
  cards: [
    {
      id: "news.daily", appId, title: "合成资讯早报",
      binding: { agentId: "example-news", chatId: "oc_example_news", boundAt: "2026-01-01T00:00:00.000Z" },
      sections: [
        { key: "summary", label: "摘要", maxItems: 1 },
        { key: "highlights", label: "要闻", maxItems: 3 },
        { key: "watch", label: "关注点", maxItems: 2 },
      ],
    },
    {
      id: "coding.roadmap", appId, title: "合成编码路线图",
      binding: { agentId: "example-coding", chatId: "oc_example_coding", boundAt: "2026-01-01T00:00:00.000Z" },
      sections: [
        { key: "goal", label: "目标", maxItems: 1 },
        { key: "progress", label: "当前进展", maxItems: 3 },
        { key: "next", label: "接下来", maxItems: 3 },
        { key: "blocked", label: "阻塞", maxItems: 2 },
      ],
    },
  ],
};
const [news, coding] = registry.cards;
const newsInput = {
  cardId: "news.daily", requestId: "10000000-0000-4000-8000-000000000001",
  sections: [
    { key: "summary", items: ["今日为合成演练"] },
    { key: "highlights", items: ["示例站点发布月度摘要"] },
    { key: "watch", items: ["下周核对示例数据"] },
  ],
};
const codingInput = {
  cardId: "coding.roadmap", requestId: "10000000-0000-4000-8000-000000000002",
  sections: [
    { key: "goal", items: ["交付示例校验器"] },
    { key: "progress", items: ["完成输入校验"] },
    { key: "next", items: ["添加离线用例"] },
    { key: "blocked", items: ["暂无"] },
  ],
};
const toolName = "feishu_bots_send_card";
const groupResponse = { body: { code: 0, data: { chat_mode: "group", name: "Example group" } } };
const sentResponse = { body: { code: 0, data: { message_id: "om_example" } } };
const success = { structuredContent: { ok: true }, text: "Custom card sent" };
const failure = (code: F7FailureCode) => ({ ok: false, code, retryAfterMs: null });
type Open = PluginHookPayload<"agent.open.before">["request"];
type Runtime = ReturnType<typeof createRuntime>;

async function until(condition: () => boolean | Promise<boolean>, label: string, advance = () => {}) {
  for (let i = 0; i < 300; i++) {
    if (await condition()) return;
    advance();
    await delay(10);
  }
  assert.fail(label);
}

async function setup(t: TestContext, file: CardTemplateRegistryV1 | string | null = registry) {
  const home = await mkdtemp(join(tmpdir(), "feishu-f7c-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const path = join(root, "extensions", "cards.v1.json");
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => groupResponse;
  const settings = new FakeSettings();
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);

  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => {
    state.bindings = registry.cards.map(card => ({ ...card.binding, ownerOpenId }));
  });
  await seed.close();

  async function install(value: CardTemplateRegistryV1 | string) {
    await mkdir(join(root, "extensions"), { recursive: true });
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  }
  if (file !== null) await install(file);

  // Run the real contribution with the existing offline transports and clock.
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let runtime!: Runtime;
  const factoryKey = Symbol.for("feishu.test.f7c.runtime");
  Reflect.set(globalThis, factoryKey, (deps: Parameters<typeof createRuntime>[0]) => {
    assert.equal(deps.root, root);
    runtime = createRuntime({ ...deps, claimApplication: async () => async () => {}, connect: async () => paseo, feishu, clock, statusCards: false });
    return runtime;
  });
  const resolve = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/runtime.ts" && context.parentURL?.includes("/index.server.ts")) {
        const code = 'export const createRuntime = (...args) => globalThis[Symbol.for("feishu.test.f7c.runtime")](...args);';
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { default: contribute } = await import("../../index.server.ts?f7c=" + encodeURIComponent(home));

  let hook: ((payload: { request: Open }, context: Omit<AgentToolContext, "agent">) => Promise<Open | void>) | undefined;
  let unload: (() => Promise<void>) | undefined;
  const server = {
    registerSettings: settings.registerSettings,
    handle: () => {},
    addHook(name: string, handler: typeof hook) {
      assert.equal(name, "agent.open.before");
      assert.equal(hook, undefined);
      hook = handler;
      return () => { hook = undefined; };
    },
  };
  t.after(async () => {
    try {
      await unload?.();
    } finally {
      resolve.deregister();
      Reflect.deleteProperty(globalThis, factoryKey);
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  const hostContext = { paseo: paseo.api as unknown as AgentToolContext["paseo"], signal: new AbortController().signal };
  function load() {
    unload = contribute(server as unknown as PluginServerContext);
  }
  async function open(agentId: string, patch: Partial<Open> = {}) {
    const request: Open = {
      agentId, workspaceId: null, provider: "example-provider", cwd: home, reason: "resume",
      purpose: "interactive", title: null, background: false, labels: {}, metadata: {},
      tools: [], env: {}, mcpServers: {}, ...patch,
    };
    return await hook?.({ request }, hostContext) ?? request;
  }
  async function tool(agentId = news.binding.agentId) {
    let result: AgentToolDefinition | undefined;
    assert.ok(hook, "agent.open.before registered");
    await until(async () => {
      result = (await open(agentId)).tools.find(value => value.name === toolName);
      return result !== undefined;
    }, "approved agent received the card tool");
    return result!;
  }
  function invoke(definition: AgentToolDefinition, input: unknown = newsInput, id = news.binding.agentId, signal = hostContext.signal) {
    return definition.execute(definition.input.parse(input), {
      ...hostContext, signal,
      agent: { id, workspaceId: null, parentAgentId: null, provider: "example-provider", cwd: home, title: null, background: false, metadata: {} },
    });
  }
  async function message(id: string, text: string) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: {
        message_id: id, chat_id: news.binding.chatId, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text }),
      },
    }));
  }
  return {
    lark, paseo, clock, settings, path, install, load, open, tool, invoke, message,
    unload: async () => { await unload?.(); unload = undefined; },
    get hook() { return hook; },
    get runtime() { return runtime; },
    sent: () => lark.sent.filter(card => card.uuid.startsWith("f7:")),
    elapsed: (ms: number) => { monotonic += ms; },
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) =>
      until(condition, label, () => clock.advance(1000)),
    state: async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState,
  };
}

test("F7c-01 starts with an empty snapshot and relays on missing or malformed configuration", async t => {
  for (const [label, file] of [["missing", null], ["malformed", "{broken"]] as const) {
    await t.test(label, async t => {
      const f = await setup(t, file);
      const warn = t.mock.method(console, "warn", () => {});
      f.load();
      assert.ok(f.hook, 'agent.open.before registered');
      assert.deepEqual((await f.open(news.binding.agentId)).tools, []);
      await f.runtime.start();
      assert.equal(f.runtime.status().bindings, 2);
      await f.message("m_normal", "normal message");
      await f.waitFor(() => f.lark.sent.some(card => card.uuid === "m_normal:0"), "reply delivered");
      assert.ok(f.hook, 'agent.open.before registered');
      assert.deepEqual((await f.open(news.binding.agentId)).tools, []);
      const errors = warn.mock.calls.filter(call => call.arguments[1] === "F7_CONFIG_INVALID");
      assert.equal(errors.length, file === null ? 0 : 1);
      if (file !== null) assert.deepEqual(errors[0].arguments[2], { operation: "loadRegistry" });
    });
  }
});

test("F7c-02 adds only one tool for approved foreground interactive opens and preserves the request", async t => {
  const f = await setup(t);
  f.load();
  assert.deepEqual((await f.open(news.binding.agentId)).tools, []);
  const tool = await f.tool();
  const existing = defineAgentTool({ ...tool, name: "existing" });
  const fields = { tools: [existing], env: { FIXTURE: "value" }, metadata: { fixture: true } };
  const approved = await f.open(news.binding.agentId, fields);
  assert.deepEqual(approved.tools, [existing, tool]);
  assert.equal(approved.env, fields.env);
  assert.equal(approved.metadata, fields.metadata);
  assert.deepEqual(fields.tools, [existing]);
  assert.deepEqual((await f.open("other", fields)).tools, [existing]);
  assert.deepEqual((await f.open(news.binding.agentId, { ...fields, purpose: "history" })).tools, [existing]);
  assert.deepEqual((await f.open(news.binding.agentId, { ...fields, background: true })).tools, [existing]);
});

test("F7c-03 reauthorizes the calling agent, rejects route fields and localizes the result", async t => {
  const f = await setup(t);
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  const before = f.lark.requests.length;
  assert.throws(() => f.invoke(tool, { ...newsInput, chatId: coding.binding.chatId }));
  assert.deepEqual(await f.invoke(tool, newsInput, coding.binding.agentId), {
    structuredContent: failure("F7_CARD_UNAVAILABLE"), isError: true,
    text: "This card is unavailable. Check access, the app, and the group binding",
  });
  assert.equal(f.lark.requests.length, before);
  f.settings.change({ status: "ready", revision: "2", values: { locale: "zh-CN" } });
  assert.deepEqual(await f.invoke(tool), { structuredContent: { ok: true }, text: "专用卡片已发送" });
  assert.deepEqual(f.sent().map(card => card.chatId), ["oc_example_news"]);
});

async function sendExamples(t: TestContext, declaration: CardTemplateRegistryV1, inputs: unknown[]) {
  const f = await setup(t, declaration);
  f.load();
  await f.runtime.start();
  assert.deepEqual(await f.invoke(await f.tool(), inputs[0]), success);
  f.elapsed(10_000);
  assert.deepEqual(await f.invoke(await f.tool(coding.binding.agentId), inputs[1], coding.binding.agentId), success);
  assert.deepEqual(f.sent().map(({ chatId, card }) => ({ chatId, card })), [
    {
      chatId: "oc_example_news",
      card: {
        schema: "2.0", header: { title: { tag: "plain_text", content: "合成资讯早报" }, template: "wathet" },
        body: { elements: [
          { tag: "div", text: { tag: "plain_text", content: "摘要", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 今日为合成演练" } },
          { tag: "div", text: { tag: "plain_text", content: "要闻", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 示例站点发布月度摘要" } },
          { tag: "div", text: { tag: "plain_text", content: "关注点", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 下周核对示例数据" } },
        ] },
      },
    },
    {
      chatId: "oc_example_coding",
      card: {
        schema: "2.0", header: { title: { tag: "plain_text", content: "合成编码路线图" }, template: "wathet" },
        body: { elements: [
          { tag: "div", text: { tag: "plain_text", content: "目标", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 交付示例校验器" } },
          { tag: "div", text: { tag: "plain_text", content: "当前进展", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 完成输入校验" } },
          { tag: "div", text: { tag: "plain_text", content: "接下来", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 添加离线用例" } },
          { tag: "div", text: { tag: "plain_text", content: "阻塞", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• 暂无" } },
        ] },
      },
    },
  ]);
  const posts = f.lark.requests.filter(req => req.data?.uuid?.startsWith("f7:"));
  assert.equal(posts.length, 2);
  for (const post of posts) {
    assert.equal(post.method, "POST");
    assert.equal(post.params.receive_id_type, "chat_id");
    assert.equal(post.data.msg_type, "interactive");
    assert.match(post.data.uuid, /^f7:[a-f0-9]{40}$/);
  }
  const state = await f.state();
  assert.deepEqual(state.jobs, []);
  assert.deepEqual(state.approvals, []);
}

test("F7c-04 sends one expected static card to each of the two authorized groups", async t => {
  await sendExamples(t, registry, [newsInput, codingInput]);
});

test("F7c-05 takes replacements and removal on reload and revokes old handles", async t => {
  const f = await setup(t);
  f.load();
  await f.runtime.start();
  const old = await f.tool();
  await f.install({ version: 1, cards: [coding] });
  assert.equal((await f.open(news.binding.agentId)).tools[0], old);
  await f.unload();
  assert.equal(f.hook, undefined);
  assert.deepEqual((await f.invoke(old)).structuredContent, failure("STOPPED"));
  f.load();
  const current = await f.tool(coding.binding.agentId);
  assert.deepEqual((await f.open(news.binding.agentId)).tools, []);
  await rm(f.path);
  assert.equal((await f.open(coding.binding.agentId)).tools[0], current);
  await f.unload();
  f.load();
  await f.runtime.start();
  assert.deepEqual((await f.open(coding.binding.agentId)).tools, []);
  assert.deepEqual((await f.invoke(current, codingInput, coding.binding.agentId)).structuredContent, failure("STOPPED"));
  assert.equal(f.sent().length, 0);
});

test("F7c-06 refuses stale bindings, apps and cancellations before the POST", async t => {
  for (const boundary of ["group-query", "post-token"] as const) {
    for (const change of ["rebind", "app-change", "cancel"] as const) {
      await t.test(`${boundary} / ${change}`, { timeout: 8000 }, async t => {
        const f = await setup(t);
        f.load();
        await f.runtime.start();
        const tool = await f.tool();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const token = f.lark.token;
        if (boundary === "group-query") {
          f.lark.chat = async () => { entered.resolve(); await release.promise; return groupResponse; };
        } else {
          f.lark.chat = () => {
            f.lark.token = async req => {
              f.lark.token = token;
              entered.resolve();
              await release.promise;
              return token(req);
            };
            return groupResponse;
          };
        }
        const cancel = new AbortController();
        const sending = f.invoke(tool, newsInput, news.binding.agentId, cancel.signal);
        try {
          await entered.promise;
          if (change === "rebind") {
            await f.runtime.pairing.remove(news.binding.chatId);
            f.clock.advance(1000);
            const { pairCode } = await f.runtime.pairing.create(news.binding.agentId);
            await f.message("m_rebind", pairCode);
            const row = (await f.state()).bindings.find(row => row.agentId === news.binding.agentId);
            assert.equal(row?.chatId, news.binding.chatId);
            assert.notEqual(row?.boundAt, news.binding.boundAt);
          } else if (change === "app-change") {
            await f.runtime.credentials.save({ appId: otherApp, appSecret: "fixture-b" });
            await f.runtime.start();
            assert.equal((await f.runtime.credentials.get()).appId, otherApp);
          } else {
            cancel.abort();
          }
        } finally {
          release.resolve();
        }
        const code = change === "cancel" ? "STOPPED" : "F7_CARD_UNAVAILABLE";
        assert.deepEqual((await sending).structuredContent, failure(code));
        assert.equal(f.sent().length, 0);
      });
    }
  }
});

test("F7c-06 an exception, a rate limit and an uncertain send leave replies and approvals working", async t => {
  const f = await setup(t);
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  const get = StateStore.prototype.get;
  let failRead = true;
  t.mock.method(StateStore.prototype, "get", function (this: StateStore) {
    if (failRead) throw Error("fixture store failure");
    return get.call(this);
  });
  assert.deepEqual((await f.invoke(tool)).structuredContent, failure("INTERNAL"));
  failRead = false;
  assert.equal(f.sent().length, 0);

  const cancel = new AbortController();
  f.lark.send = () => { cancel.abort(); return sentResponse; };
  assert.deepEqual((await f.invoke(tool, newsInput, news.binding.agentId, cancel.signal)).structuredContent, failure("SEND_UNCERTAIN"));
  assert.deepEqual((await f.invoke(tool)).structuredContent, failure("SEND_UNCERTAIN"));
  assert.deepEqual((await f.invoke(tool, { ...newsInput, requestId: codingInput.requestId })).structuredContent,
    { ok: false, code: "FEISHU_RATE_LIMIT", retryAfterMs: 60_000 });
  assert.equal(f.sent().length, 1);
  f.lark.send = undefined;
  await f.message("m_reply", "normal reply after F7 errors");
  await f.waitFor(() => f.lark.sent.some(card => card.uuid === "m_reply:0"), "normal reply reached the group");

  f.paseo.finish = "permission";
  f.paseo.pendingPermissionsByAgent.set(news.binding.agentId, [
    { id: "fixture-permission", kind: "tool", name: "Bash", title: "Run ls", description: "List files" },
  ]);
  await f.message("m_approval", "approval after F7 errors");
  await f.waitFor(async () => (await f.state()).approvals[0]?.state === "open", "approval is open");
  const approval = (await f.state()).approvals[0];
  await f.lark.invoke(wireCardAction({ fb: 1, a: approval.id, n: approval.nonce, c: "allow" }, {
    openId: ownerOpenId, chatId: news.binding.chatId, messageId: approval.messageId!,
  }));
  await f.waitFor(() => f.paseo.responds.length === 1, "approval reached Paseo");
  assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow" });
});

test("F7c-07 installs the README declaration and runs its two documented payloads", async t => {
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const section = readme.split("## 专用卡片")[1]?.split("\n## ")[0];
  assert.ok(section);
  for (const term of ["授权", "安装", "重载", "手工触发", "限额", "原群核对"]) assert.ok(section.includes(term), term);
  const blocks = Array.from(section.matchAll(/\x60{3}json\s+([\s\S]*?)\x60{3}/g), match => JSON.parse(match[1]));
  assert.deepEqual(blocks, [registry, newsInput, codingInput]);
  await sendExamples(t, blocks[0], blocks.slice(1));
});

test("F7c-08 uses the locked Paseo 0.16.2 public agent tool hook for any provider", async t => {
  const lock = JSON.parse(await readFile(new URL("../../npm-shrinkwrap.json", import.meta.url), "utf8"));
  assert.equal(lock.packages["node_modules/@getpaseo/plugin"].version, "0.16.2");
  assert.equal(lock.packages["node_modules/@getpaseo/client"].version, "0.16.2");
  const f = await setup(t);
  f.load();
  const definition = await f.tool();
  for (const provider of ["example-a", "example-b"]) {
    assert.deepEqual((await f.open(news.binding.agentId, { provider })).tools, [definition]);
  }
});
