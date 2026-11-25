import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { createNoticeManager } from "../../server/notices/manager.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { createFollowController } from "../../server/follow/controller.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { GCapabilitiesV1 } from "../../shared/g-common.ts";
import { G_FOLLOW_EVENT_TYPE, type FollowEvent } from "../../shared/g-follow.ts";
import { en } from "../../shared/i18n/en.ts";
import { emptyState, PluginStateSchema, type Approval, type PluginState } from "../../shared/state.ts";
import { preferences } from "../../shared/settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const owner = "ou_example_owner";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-01T00:01:00.000Z";

const declaration: GCapabilitiesV1 = {
  version: 1, appId,
  bindings: [
    { bindingId: "assistant", agentId: "agent-a", chatId: "oc_assistant", boundAt: T1, followSlotId: "assistant" },
  ],
  roleSlots: [{ slotId: "assistant", agentId: "agent-a", displayName: "Assistant", allowFollow: true }],
  capabilities: [], routes: [],
  producers: [{
    producerId: "local",
    destinations: [{ destinationAlias: "assistant", type: "role-follow", target: { slotId: "assistant" } }],
  }],
};

function event(payload: Partial<FollowEvent["payload"]> = {}, patch: Partial<FollowEvent> = {}): FollowEvent {
  return {
    appId, producerId: "local", eventId: "evt-1", type: G_FOLLOW_EVENT_TYPE, version: 1,
    expiresAt: "2026-01-01T00:10:00.000Z", receivedAt: T2, destinationAlias: "assistant",
    payload: { slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b", revision: 1, ...payload },
    ...patch,
  };
}

function approval(agentId = "agent-a", boundAt = T1, ownerOpenId = owner): Approval {
  return {
    id: "ap_0123456789abcdef01234567", jobId: "job-started", chatId: "oc_assistant", agentId,
    requestId: "req-1", kind: "tool", title: "Approval", body: "",
    choices: [{ id: "allow", label: "Allow", reply: { behavior: "allow" } }],
    nonce: "a".repeat(32), state: "open", chosen: null, note: null, messageId: "om_approval",
    attempts: 0, nextAt: T1, createdAt: T1, boundAt, appId, ownerOpenId,
  };
}

async function until(condition: () => boolean | Promise<boolean>, label: string) {
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(label);
}

async function interceptCard(t: TestContext, match: string) {
  const { defaultHttpInstance: http } = await loadLark();
  const paused = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const id = http.interceptors.request.use(async config => {
    if (JSON.stringify(config.data).includes(match)) {
      paused.resolve();
      await unblock.promise;
    }
    return config;
  });
  t.after(() => { unblock.resolve(); http.interceptors.request.eject(id); });
  return { paused, unblock };
}

type Runtime = ReturnType<typeof createRuntime>;

async function setup(t: TestContext, options: { approvals?: boolean; seed?: (state: PluginState) => void } = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g5-r2-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings();
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify(declaration), "utf8");
  const initial: PluginState = {
    ...emptyState(),
    bindings: [{ chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1 }],
    jobs: [{
      id: "job-started", chatId: "oc_assistant", agentId: "agent-a", text: "synthetic", createdAt: T1,
      dispatch: "sent", after: { epoch: "e", seq: 1 }, reply: null, card: null, boundAt: T1, appId,
    }],
    approvals: options.approvals === false ? [] : [approval()],
  };
  options.seed?.(initial);
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => { Object.assign(state, initial); });
  await seed.close();
  const runtimes: Runtime[] = [];
  function runtime() {
    const created = createRuntime({
      root, home, connect: async () => paseo, feishu, clock,
      preferences: settings.registerSettings(preferences), statusCards: false, approvals: true, streaming: false,
    });
    runtimes.push(created);
    return created;
  }
  t.after(async () => {
    for (const created of runtimes) {
      try { await created.stop(); } catch { /* already stopped */ }
    }
    await rm(home, { recursive: true, force: true });
  });
  return { runtime, lark, paseo, clock, root };
}

async function state(root: string): Promise<PluginState> {
  const store = new StateStore({ root });
  await store.load();
  const value = store.get();
  await store.close();
  return value;
}

async function started(runtime: Runtime) {
  await runtime.start();
  await until(() => runtime.follow.status() === "loaded" && runtime.status().state === "running", "runtime ready");
}

test("RR01 an ordinary reply is cancelled at the wire after follow and unbind", async t => {
  const f = await setup(t, { approvals: false });
  const text = "synthetic old reply held in SDK";
  f.paseo.finalReply = async () => ({ kind: "reply", text });
  const barrier = await interceptCard(t, text);
  const runtime = f.runtime();
  await started(runtime);
  await until(async () => {
    f.clock.advance(50);
    return await Promise.race([barrier.paused.promise.then(() => true), delay(5).then(() => false)]);
  }, "reply never reached SDK");
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  assert.deepEqual(await runtime.pairing.remove("oc_assistant"), { removed: true });
  barrier.unblock.resolve();
  await delay(100);
  assert.equal(f.lark.requests.filter(request => request.data?.content?.includes(text)).length, 0);
});

test("RR02 an approval card is cancelled at the wire after follow and unbind", async t => {
  const f = await setup(t, {
    seed(s) { s.approvals[0] = { ...approval(), state: "sending", messageId: null }; },
  });
  const key = "ap:ap_0123456789abcdef01234567";
  const barrier = await interceptCard(t, key);
  const runtime = f.runtime();
  await started(runtime);
  await until(async () => {
    f.clock.advance(50);
    return await Promise.race([barrier.paused.promise.then(() => true), delay(5).then(() => false)]);
  }, "approval never reached SDK");
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  await runtime.pairing.remove("oc_assistant");
  barrier.unblock.resolve();
  await delay(100);
  assert.equal(f.lark.requests.filter(request => request.data?.uuid === key).length, 0);
});

test("RR02b same-millisecond owner rebind advances generation and closes the old approval", async t => {
  const f = await setup(t, { approvals: false, seed(s) {
    s.approvals = [approval("agent-b", T2, "ou_old_owner")];
  } });
  const received: string[] = [];
  f.paseo.respondPermission = async (agentId, requestId) => {
    received.push(agentId + ":" + requestId);
    return { kind: "resolved" } as never;
  };
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  const code = (await runtime.pairing.create("agent-b")).pairCode;
  await f.lark.invoke(wireEvent({
    sender: { sender_id: { open_id: "ou_new_owner" }, sender_type: "user" },
    message: {
      message_id: "m_same_generation", chat_id: "oc_assistant", chat_type: "group", message_type: "text",
      create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ text: code }),
    },
  }));
  const live = (await state(f.root)).bindings.find(binding => binding.chatId === "oc_assistant");
  assert.equal(live?.ownerOpenId, "ou_new_owner");
  assert.notEqual(live?.boundAt, T2);
  await f.lark.invoke(wireCardAction(
    { fb: 1, a: "ap_0123456789abcdef01234567", n: "a".repeat(32), c: "allow" },
    { openId: "ou_new_owner", chatId: "oc_assistant", messageId: "om_approval" },
  ));
  await delay(50);
  assert.deepEqual(received, []);
});

test("RR05 a real G6 manager consumes the event and the new binding summary is sent", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-g5-g6-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let persisted: PluginState = {
    ...emptyState(),
    bindings: [{ chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1 }],
  };
  const store = {
    get: () => structuredClone(persisted),
    update: async (mutator: (draft: PluginState) => void) => {
      const draft = structuredClone(persisted);
      mutator(draft);
      persisted = PluginStateSchema.parse(draft);
      return structuredClone(persisted);
    },
  };
  const clock = new FakeClock();
  let posts = 0;
  const ctrl = createFollowController({
    store, clock, texts: () => en, declaration: () => declaration,
    session: () => ({ appId, generation: 1, check: () => null }),
    inspect: async () => ({ archived: false }), isActive: () => true, notify: () => {},
    deliver: async () => { posts++; return "sent"; },
  });
  const checks: Array<string | null> = [];
  const manager = createNoticeManager({
    root, clock, declaration: () => declaration, resolveSlot: ctrl.resolveBinding,
    consumers: [{
      ...ctrl.consumer,
      consume: delivery => ctrl.consumer.consume({
        ...delivery,
        session: { ...delivery.session, check: () => {
          const value = delivery.session.check();
          checks.push(value);
          return value;
        } },
      }),
    }],
    readSession: () => ({
      kind: "ready", appId, generation: 1, bindings: store.get().bindings,
      source: { sendCard: async () => ({ kind: "sent", messageId: "om_synthetic" }) },
    }),
  });
  t.after(async () => { await manager.close(); });
  await manager.resume();
  const { appId: _app, receivedAt: _received, ...wire } = event();
  await mkdir(join(root, "events"), { recursive: true });
  await writeFile(join(root, "events", "test.json"), JSON.stringify(wire));
  await manager.scan();
  assert.equal(store.get().bindings[0].agentId, "agent-b");
  assert.ok(checks.length > 0);
  assert.equal(posts, 1);
  assert.deepEqual(store.get().roleFollow?.summaries, []);
  assert.deepEqual(await readdir(join(root, "events")), []);
  assert.equal(manager.counts().events, 1);
});
