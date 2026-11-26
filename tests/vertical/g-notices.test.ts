import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type PluginHookPayload,
  type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { GEventConsumer, GEventDelivery } from "../../shared/g-events.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const otherApp = "cli_00000000000000b2";
const ownerOpenId = "ou_example_owner";
const boundAt = "2026-01-01T00:00:00.000Z";
const question = { agentId: "example-question", chatId: "oc_example_question", ownerOpenId, boundAt };
const assistant = { agentId: "example-assistant", chatId: "oc_example_assistant", ownerOpenId, boundAt };
const toolName = "feishu_bots_notify";
const requestId = "10000000-0000-4000-8000-000000000001";
const declaration = {
  version: 1,
  appId,
  bindings: [
    { bindingId: "question", agentId: question.agentId, chatId: question.chatId, boundAt },
    { bindingId: "assistant", agentId: assistant.agentId, chatId: assistant.chatId, boundAt },
  ],
  roleSlots: [{ slotId: "assistant", agentId: assistant.agentId, displayName: "Assistant", allowFollow: false }],
  capabilities: [{ bindingId: "question", capability: "notify" }],
  routes: [],
  producers: [{
    producerId: "scheduler",
    destinations: [
      { destinationAlias: "reminder", type: "notice", target: { bindingId: "question" } },
      { destinationAlias: "assistant-reminder", type: "notice", target: { slotId: "assistant" } },
      { destinationAlias: "card-sync", type: "card-update", target: { bindingId: "question" } },
    ],
  }],
};
const event = (patch: Record<string, unknown> = {}) => ({
  producerId: "scheduler", eventId: "reminder-1", type: "notice", version: 1,
  expiresAt: "2026-01-01T01:00:00.000Z", destinationAlias: "reminder",
  payload: { text: "Synthetic coordinator reminder" }, ...patch,
});
type Open = PluginHookPayload<"agent.open.before">["request"];
type Runtime = ReturnType<typeof createRuntime>;

async function until(condition: () => boolean | Promise<boolean>, label: string, advance = () => {}) {
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    advance();
    await delay(5);
  }
  assert.fail(label);
}

async function setup(t: TestContext, options: { consumers?: readonly GEventConsumer[]; send?: FakeLarkHttp["send"];
  slotResolver?: (slotId: string) => { bindingId: string | null; agentId: string; chatId: string; boundAt: string } | null } = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g6-vertical-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: "group", name: "Example group" } } });
  if (options.send) lark.send = options.send;
  const settings = new FakeSettings();
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);

  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => {
    state.bindings = [question, assistant];
  });
  await seed.close();
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify(declaration));

  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let runtime!: Runtime;
  const factoryKey = Symbol.for("feishu.test.g6.runtime");
  Reflect.set(globalThis, factoryKey, (deps: Parameters<typeof createRuntime>[0]) => {
    assert.equal(deps.root, root);
    runtime = createRuntime({ ...deps, claimApplication: async () => async () => {}, connect: async () => paseo, feishu, clock, statusCards: false,
      eventConsumers: options.consumers, slotResolver: options.slotResolver });
    return runtime;
  });
  const resolve = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./server/runtime.ts" && context.parentURL?.includes("/index.server.ts")) {
        const code = 'export const createRuntime = (...args) => globalThis[Symbol.for("feishu.test.g6.runtime")](...args);';
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { default: contribute } = await import("../../index.server.ts?g6=" + encodeURIComponent(home));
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
    let result: AgentToolDefinition | undefined;
    assert.ok(hook, "agent.open.before registered");
    await until(async () => {
      result = (await open(agentId)).tools.find(value => value.name === toolName);
      return result !== undefined;
    }, "granted agent received the notify tool");
    return result!;
  }
  function invoke(definition: AgentToolDefinition, input: unknown, agentId = question.agentId,
    options: { background?: boolean; signal?: AbortSignal } = {}) {
    return definition.execute(definition.input.parse(input), {
      ...hostContext, signal: options.signal ?? hostContext.signal,
      agent: { id: agentId, workspaceId: null, parentAgentId: null, provider: "example-provider", cwd: home,
        title: null, background: options.background ?? false, metadata: {} },
    });
  }
  async function message(id: string, text: string) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: {
        message_id: id, chat_id: question.chatId, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text }),
      },
    }));
  }
  function eventFile(name: string, value: unknown) {
    return writeFile(join(root, "events", name), JSON.stringify(value)).catch(async () => {
      await mkdir(join(root, "events"), { recursive: true });
      await writeFile(join(root, "events", name), JSON.stringify(value));
    });
  }
  return {
    home, root, lark, paseo, clock, load, open, tool, invoke, message, eventFile,
    notices: () => runtime.notices,
    sent: () => lark.sent.filter(card => card.uuid.startsWith("g6:")),
    elapsed: (ms: number) => { monotonic += ms; },
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) =>
      until(condition, label, () => clock.advance(1000)),
    unloadNow: async () => { await unload?.(); unload = undefined; },
    get runtime() { return runtime; },
  };
}

test("G6-01a the notify tool is contributed only to a granted foreground session and sends to its own group", async t => {
  const f = await setup(t);
  f.load();
  await f.runtime.start();
  assert.deepEqual((await f.open(assistant.agentId)).tools, []);
  const tool = await f.tool();
  const existing = defineAgentTool({ ...tool, name: "existing" });
  const approved = await f.open(question.agentId, { tools: [existing], env: { FIXTURE: "value" } });
  assert.deepEqual(approved.tools, [existing, tool]);
  assert.deepEqual(approved.env, { FIXTURE: "value" });
  assert.deepEqual((await f.open(question.agentId, { background: true, tools: [existing] })).tools, [existing]);

  const queued = await f.invoke(tool, { requestId, text: "Synthetic notice" });
  assert.deepEqual(queued, { structuredContent: { status: "queued" }, text: "Notification queued" });
  await f.waitFor(() => f.sent().length === 1, "notice delivered");
  assert.deepEqual(f.sent().map(card => card.chatId), [question.chatId]);
  const repeated = await f.invoke(tool, { requestId, text: "Synthetic notice" });
  assert.deepEqual(repeated, { structuredContent: { status: "confirmed" }, text: "Notification sent" });
  assert.equal(f.sent().length, 1);

  const conflict = await f.invoke(tool, { requestId, text: "Changed notice" }) as {
    structuredContent: { status: string; code: string }; isError: boolean; text: string;
  };
  assert.deepEqual(conflict.structuredContent, { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  assert.equal(conflict.isError, true);
  assert.equal(f.sent().length, 1);

  const refused = await f.invoke(tool, { requestId: "10000000-0000-4000-8000-000000000002", text: "Other" },
    assistant.agentId) as { structuredContent: { code: string }; isError: boolean };
  assert.equal(refused.structuredContent.code, "G_NOT_AUTHORIZED");
  assert.equal(refused.isError, true);
  const background = await f.invoke(tool, { requestId: "10000000-0000-4000-8000-000000000003", text: "Hidden" },
    question.agentId, { background: true }) as { structuredContent: { code: string } };
  assert.equal(background.structuredContent.code, "G_NOT_AUTHORIZED");
  assert.equal(f.sent().length, 1);
});

test("G6-02a/G6-07a a synthetic coordinator event file from a non-Feishu producer is delivered once", async t => {
  const f = await setup(t, {
    slotResolver: slotId => slotId === "assistant"
      ? { bindingId: null, agentId: assistant.agentId, chatId: assistant.chatId, boundAt }
      : null,
  });
  f.load();
  await f.runtime.start();
  await until(() => f.notices().approved(question.agentId), "capabilities loaded");
  await f.eventFile("reminder.json", event());
  await f.notices().scan();
  await f.waitFor(() => f.sent().length === 1, "coordinator notice delivered");
  assert.deepEqual(f.sent().map(card => card.chatId), [question.chatId]);
  const body = JSON.stringify(f.sent()[0].card);
  assert.ok(body.includes("Synthetic coordinator reminder"));
  await f.eventFile("reminder-copy.json", event({ payload: { text: "Duplicate" } }));
  await f.notices().scan();
  await delay(20);
  assert.equal(f.sent().length, 1);
  await f.eventFile("slot.json", event({
    eventId: "reminder-slot", destinationAlias: "assistant-reminder", payload: { text: "Slot reminder" },
  }));
  await f.notices().scan();
  await f.waitFor(() => f.sent().length === 2, "slot-resolved notice delivered");
  assert.deepEqual(f.sent().map(card => card.chatId), [question.chatId, assistant.chatId]);
  assert.deepEqual(await readFile(join(f.root, "events", "reminder.json")).catch(() => null), null);
});

test("G6-03d a card event is handed to the injected G4 port with its destination binding", async t => {
  const deliveries: GEventDelivery[] = [];
  const consumer: GEventConsumer = {
    type: "card-update",
    payload: z.object({ key: z.string().max(64), version: z.number().int().positive() }).strict(),
    consume(delivery) { deliveries.push(delivery); },
  };
  const f = await setup(t, { consumers: [consumer] });
  f.load();
  await f.runtime.start();
  await until(() => f.notices().approved(question.agentId), "capabilities loaded");
  await f.eventFile("card.json", {
    producerId: "scheduler", eventId: "card-1", type: "card-update", version: 1,
    expiresAt: "2026-01-01T01:00:00.000Z", destinationAlias: "card-sync",
    payload: { key: "roadmap", version: 2 },
  });
  await f.notices().scan();
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].target, { kind: "binding", bindingId: "question" });
  assert.deepEqual(deliveries[0].binding, {
    bindingId: "question", agentId: question.agentId, chatId: question.chatId, boundAt,
  });
  assert.equal(f.sent().length, 0);
});

test("G6-06d a failing notice does not block a normal reply and reports a closed error", async t => {
  const f = await setup(t, {
    send: req => req.data.uuid?.startsWith("g6:")
      ? { body: { code: 99991, msg: "rejected" } }
      : { body: { code: 0, data: { message_id: "om_reply" } } },
  });
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  await f.invoke(tool, { requestId: "10000000-0000-4000-8000-000000000010", text: "Will fail" });
  await f.waitFor(() => f.sent().length === 1, "failed notice attempted");
  await f.waitFor(async () => {
    try {
      return JSON.parse(await readFile(join(f.root, "notices.json"), "utf8")).requests[0]?.result === "rejected";
    } catch {
      return false;
    }
  }, "failed notice settled");
  const request = JSON.parse(await readFile(join(f.root, "notices.json"), "utf8")).requests[0];
  assert.equal(request.result, "rejected");
  assert.equal(request.code, "FEISHU_REJECTED");
  await f.message("m_reply", "Normal message");
  await f.waitFor(() => f.lark.sent.some(card => card.uuid === "m_reply:0"), "reply still delivered");
  await f.waitFor(async () => {
    try {
      const job = JSON.parse(await readFile(join(f.root, "state.json"), "utf8")).jobs[0];
      return job?.reply?.state === "sent";
    } catch {
      return false;
    }
  }, "reply settled");
  const state = JSON.parse(await readFile(join(f.root, "state.json"), "utf8"));
  assert.deepEqual(state.approvals, []);
  assert.deepEqual(state.pairings, []);
});

test("G6-05a a rate-limited notice retries on the injected clock and then confirms", async t => {
  let limited = false;
  const f = await setup(t, {
    send: req => {
      if (!req.data.uuid?.startsWith("g6:")) return { body: { code: 0, data: { message_id: "om_reply" } } };
      if (!limited) {
        limited = true;
        return { status: 429, body: { code: 230020, msg: "rate limited" }, headers: { "retry-after": "1" } };
      }
      return { body: { code: 0, data: { message_id: "om_notice" } } };
    },
  });
  f.load();
  await f.runtime.start();
  const tool = await f.tool();
  await f.invoke(tool, { requestId: "10000000-0000-4000-8000-000000000020", text: "Limited once" });
  await f.waitFor(() => f.sent().length === 1, "first limited attempt");
  f.clock.advance(1000);
  await f.waitFor(() => f.sent().length === 2, "retried notice");
  await f.waitFor(async () => {
    try {
      return JSON.parse(await readFile(join(f.root, "notices.json"), "utf8")).requests[0]?.result === "confirmed";
    } catch {
      return false;
    }
  }, "notice confirmed");
  const requests = JSON.parse(await readFile(join(f.root, "notices.json"), "utf8")).requests;
  assert.equal(requests[0].result, "confirmed");
  assert.equal(f.sent().length, 2);
});

test("G6-R09 plugin unload returns within 2100 ms while a notice POST hangs", async t => {
  const pending = Promise.withResolvers<void>();
  const f = await setup(t, {
    send: async () => {
      await pending.promise;
      return { body: { code: 0, data: { message_id: "om_synthetic" } } };
    },
  });
  f.load();
  const tool = await f.tool();
  await f.waitFor(() => f.runtime.status().state === "running", "runtime running");
  const queued = await f.invoke(tool, { requestId, text: "synthetic delayed POST" });
  assert.equal((queued as { structuredContent: { status: string } }).structuredContent.status, "queued");
  await f.waitFor(() => f.sent().length === 1, "notice POST reached the fake");
  const closing = f.unloadNow();
  let early = false;
  try {
    early = await Promise.race([closing.then(() => true), delay(2100).then(() => false)]);
  } finally {
    pending.resolve();
    await closing;
  }
  assert.equal(early, true);
});
