import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentToolContext, AgentToolDefinition, PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { gRequestKey } from "../../shared/g-common.ts";
import { renderTransferCard, transferCardUuid, transferMessageId } from "../../shared/g-transfer.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { TransferPaseo } from "../g/transfer/fake-transfer-paseo.ts";

const appId = "cli_00000000000000a1";
const otherApp = "cli_00000000000000b2";
const ownerOpenId = "ou_example_owner";
const question = { agentId: "example-question", chatId: "oc_example_question", boundAt: "2026-01-01T00:00:00.000Z" };
const assistant = { agentId: "example-assistant", chatId: "oc_example_assistant", boundAt: "2026-01-01T00:00:00.000Z" };
const toolName = "feishu_bots_transfer";
const requestId = (n: number) => "40000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");

const questionDeclaration = {
  version: 1,
  appId,
  bindings: [{ bindingId: "question", ...question }],
  roleSlots: [
    { slotId: "assistant", agentId: "example-assistant", displayName: "助理", allowFollow: false },
    { slotId: "coding", agentId: "example-coding", displayName: "编码", allowFollow: false },
    { slotId: "question", agentId: "example-question", displayName: "问答", allowFollow: false },
  ],
  capabilities: [{ bindingId: "question", capability: "transfer" }],
  routes: [
    { routeId: "to-assistant", sourceBindingId: "question", targetSlotId: "assistant" },
    { routeId: "to-coding", sourceBindingId: "question", targetSlotId: "coding" },
    { routeId: "to-question", sourceBindingId: "question", targetSlotId: "question" },
  ],
  producers: [],
};

const assistantDeclaration = {
  version: 1,
  appId,
  bindings: [{ bindingId: "assistant", ...assistant }],
  roleSlots: [{ slotId: "coding", agentId: "example-coding", displayName: "编码", allowFollow: false }],
  capabilities: [{ bindingId: "assistant", capability: "transfer" }],
  routes: [{ routeId: "to-coding", sourceBindingId: "assistant", targetSlotId: "coding" }],
  producers: [],
};

type Open = PluginHookPayload<"agent.open.before">["request"];
type Runtime = ReturnType<typeof createRuntime>;
type BindingSeed = { agentId: string; chatId: string; boundAt: string };

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function scopeDigest(binding: BindingSeed, id: string): string {
  return sha256(gRequestKey({
    agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    appId, operation: "transfer", requestId: id,
  }));
}

async function until(condition: () => boolean | Promise<boolean>, label: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(label);
}

async function setup(t: TestContext, manifest: object, bindings: BindingSeed[] = [question],
  locale: "en" | "zh-CN" = "en") {
  const home = await mkdtemp(join(tmpdir(), "feishu-g3c-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const path = join(root, "extensions", "capabilities.v1.json");
  const clock = new FakeClock();
  const paseo = new TransferPaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings(locale);
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);

  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => {
    state.bindings = bindings.map(binding => ({ ...binding, ownerOpenId }));
  });
  await seed.close();

  async function install(value: object) {
    await mkdir(join(root, "extensions"), { recursive: true });
    await writeFile(path, JSON.stringify(value), "utf8");
  }
  await install(manifest);

  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let runtime!: Runtime;
  const factoryKey = Symbol.for("feishu.test.g3.runtime");
  Reflect.set(globalThis, factoryKey, (deps: Parameters<typeof createRuntime>[0]) => {
    assert.equal(deps.root, root);
    runtime = createRuntime({ ...deps, claimApplication: async () => async () => {}, connect: async () => paseo, feishu, clock, statusCards: false });
    return runtime;
  });
  const resolve = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/runtime.ts" && context.parentURL?.includes("/index.server.ts")) {
        const code = 'export const createRuntime = (...args) => globalThis[Symbol.for("feishu.test.g3.runtime")](...args);';
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { default: contribute } = await import("../../index.server.ts?g3=" + encodeURIComponent(home));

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
  async function tool(agentId = question.agentId) {
    let found: AgentToolDefinition | undefined;
    assert.ok(hook, "agent.open.before registered");
    await until(async () => {
      found = (await open(agentId)).tools.find(value => value.name === toolName);
      return found !== undefined;
    }, "approved agent received the transfer tool");
    return found!;
  }
  function invoke(definition: AgentToolDefinition, input: unknown, agentId = question.agentId,
    signal = hostContext.signal) {
    return definition.execute(definition.input.parse(input), {
      ...hostContext, signal,
      agent: {
        id: agentId, workspaceId: null, parentAgentId: null, provider: "example-provider", cwd: home,
        title: null, background: false, metadata: {},
      },
    });
  }
  return {
    clock, lark, paseo, settings, path, root, home, load, open, tool, invoke, install,
    unload: async () => { await unload?.(); unload = undefined; },
    get hook() { return hook; },
    get runtime() { return runtime; },
    sentCards: () => lark.sent.filter(message => message.uuid.startsWith("g3c:")),
    state: async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState,
    elapsed: (ms: number) => { monotonic += ms; },
  };
}

test("G3-05 an accepted question-to-assistant transfer reaches Paseo and only the question group gets a receipt", async t => {
  const f = await setup(t, questionDeclaration);
  f.load();
  await f.runtime.start();
  assert.deepEqual((await f.open("example-assistant")).tools, []);
  const tool = await f.tool();
  const id = requestId(1);
  const input = { requestId: id, routeId: "to-assistant", text: "用户原话\n第二行" };
  assert.deepEqual(await f.invoke(tool, input), {
    structuredContent: { status: "confirmed" }, text: "Transferred to 助理",
  });
  assert.deepEqual(f.paseo.calls, [{
    id: "example-assistant", text: "用户原话\n第二行",
    messageId: transferMessageId(scopeDigest(question, id), id), sourceAgentId: "example-question",
  }]);
  assert.equal("activeTurnBehavior" in f.paseo.calls[0], false);
  assert.equal(f.paseo.history.get("example-assistant")?.[0].item.clientMessageId,
    transferMessageId(scopeDigest(question, id), id));
  assert.deepEqual(f.sentCards(), [{
    chatId: "oc_example_question", uuid: transferCardUuid(scopeDigest(question, id)),
    card: renderTransferCard("Transferred to 助理"),
  }]);
  assert.equal(f.lark.sent.length, 1);
  assert.deepEqual((await f.state()).jobs, []);
});

test("G3-06 an assistant-to-coding transfer needs no coding Feishu binding and shows the card in the assistant group", async t => {
  const f = await setup(t, assistantDeclaration, [assistant], "zh-CN");
  f.load();
  await f.runtime.start();
  assert.deepEqual((await f.open("example-coding")).tools, []);
  const tool = await f.tool(assistant.agentId);
  const id = requestId(2);
  const input = { requestId: id, routeId: "to-coding", text: "请编码处理" };
  assert.deepEqual(await f.invoke(tool, input, assistant.agentId), {
    structuredContent: { status: "confirmed" }, text: "已转给 编码",
  });
  assert.deepEqual(f.paseo.calls.map(call => [call.id, call.sourceAgentId]), [["example-coding", "example-assistant"]]);
  assert.deepEqual(f.sentCards(), [{
    chatId: "oc_example_assistant", uuid: transferCardUuid(scopeDigest(assistant, id)),
    card: renderTransferCard("已转给 编码"),
  }]);
  assert.equal(f.lark.sent.length, 1);
});

test("G3-07 editing the slot and reloading moves new transfers while the accepted one keeps its target", async t => {
  const f = await setup(t, questionDeclaration);
  f.load();
  await f.runtime.start();
  let tool = await f.tool();
  await f.invoke(tool, { requestId: requestId(1), routeId: "to-assistant", text: "第一段" });
  await f.install({
    ...questionDeclaration,
    roleSlots: [
      { slotId: "assistant", agentId: "example-assistant-new", displayName: "助理", allowFollow: false },
      ...questionDeclaration.roleSlots.slice(1),
    ],
  });
  await f.unload();
  f.load();
  await f.runtime.start();
  tool = await f.tool();
  await f.invoke(tool, { requestId: requestId(2), routeId: "to-assistant", text: "第二段" });
  assert.deepEqual(f.paseo.calls.map(call => call.id), ["example-assistant", "example-assistant-new"]);
  const replay = await f.invoke(tool, { requestId: requestId(1), routeId: "to-assistant", text: "第一段" });
  assert.deepEqual(replay.structuredContent, { status: "confirmed" });
  assert.equal(f.paseo.calls.length, 2);
  assert.equal(f.sentCards().length, 2);
});

test("G3-03k a restart replays the stored confirmation without submitting a second prompt", async t => {
  const f = await setup(t, questionDeclaration);
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  const input = { requestId: requestId(3), routeId: "to-assistant", text: "重放" };
  await f.invoke(tool, input);
  await f.runtime.stop();
  await f.runtime.start();
  const replay = await f.invoke(tool, input);
  assert.deepEqual(replay.structuredContent, { status: "confirmed" });
  assert.equal(f.paseo.calls.length, 1);
  assert.equal(f.sentCards().length, 1);
  const rows = (await f.state()).gTransferRequests ?? [];
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].state, { status: "confirmed" });
});

test("G3-01g the tool handles self transfer, a stale binding and a changed app without touching Paseo", async t => {
  const f = await setup(t, questionDeclaration);
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  const self = await f.invoke(tool, { requestId: requestId(4), routeId: "to-question", text: "自己" });
  assert.deepEqual(self.structuredContent, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(f.paseo.calls.length, 0);

  await f.runtime.stop();
  const store = new StateStore({ root: f.root });
  await store.load();
  await store.update(draft => {
    draft.bindings = draft.bindings.map(row => ({ ...row, boundAt: "2026-09-09T00:00:00.000Z" }));
  });
  await store.close();
  await f.runtime.start();
  const stale = await f.invoke(tool, { requestId: requestId(5), routeId: "to-assistant", text: "旧绑定" });
  assert.deepEqual(stale.structuredContent, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(f.paseo.calls.length, 0);

  await f.runtime.credentials.save({ appId: otherApp, appSecret: "fixture-b" });
  await f.runtime.start();
  const moved = await f.invoke(tool, { requestId: requestId(6), routeId: "to-assistant", text: "换应用" });
  assert.deepEqual(moved.structuredContent, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(f.paseo.calls.length, 0);
  assert.equal(f.lark.sent.length, 0);
});

test("G3-08f busy, pending approval, archived, missing and disconnected targets are reported exactly", async t => {
  const f = await setup(t, questionDeclaration);
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  const run = (n: number) => f.invoke(tool, { requestId: requestId(n), routeId: "to-assistant", text: "第" + n + "段" });

  f.paseo.finish = "timeout";
  assert.deepEqual((await run(7)).structuredContent, { status: "confirmed" });
  f.paseo.finish = "idle";
  f.paseo.pendingPermissionsByAgent.set("example-assistant", [
    { id: "fixture-permission", kind: "tool", name: "Bash", title: "Run ls" },
  ]);
  assert.deepEqual((await run(8)).structuredContent, { status: "confirmed" });
  assert.equal(f.paseo.calls.length, 2);

  f.paseo.archivedAgents.add("example-assistant");
  assert.deepEqual((await run(9)).structuredContent, { status: "rejected", code: "AGENT_GONE", retryAfterMs: null });
  f.paseo.archivedAgents.clear();
  f.paseo.missingAgents.add("example-assistant");
  assert.deepEqual((await run(10)).structuredContent, { status: "rejected", code: "AGENT_GONE", retryAfterMs: null });
  f.paseo.missingAgents.clear();
  f.paseo.online = false;
  assert.deepEqual((await run(11)).structuredContent,
    { status: "rejected", code: "PASEO_UNAVAILABLE", retryAfterMs: null });
  assert.equal(f.paseo.calls.length, 2);
  assert.equal(f.sentCards().length, 2);
});
